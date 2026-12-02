import { normalizeEmail } from '../modules/operator-auth/index.mjs'
import { CsvIntake } from '../modules/import-kit/src/door/intake/csv'
import { DoorError } from '../modules/import-kit/src/door/protocol'
import { parseDate } from './engine/dates'
import { guardedBatch } from './access'
import { canonical, CrankError, digest, id, stmt, type Actor, type CrankEnv } from './model'
import { auditStatement } from './ops/audit'

const columns = {
  email: ['Email address', 'Email Address', 'Email', 'email', 'email_address'],
  name: ['Full name', 'Full Name', 'Name', 'full_name', 'name'],
  role: ['Role', 'role'],
  login: ['Last login date', 'Last Login Date', 'Last login', 'Last Login', 'last_login', 'last_login_date'],
  status: ['Status', 'status'],
}
const fields = Object.values(columns).flat()
type Role = 'owner' | 'admin' | 'member'
type Person = { email: string; name: string; role: Role }
type Operator = { id: string; email: string; display_name: string; role: Role; status: string; version: number }
type Candidate = { row: number; person: Person; roleNote?: string }
type Skipped = { email?: string; row: number; status: 'not_carried'; reason: string }
type MemberRow = Candidate | Skipped

function parseMembers(text: string): MemberRow[] {
  const parser = new CsvIntake(fields, { maxBytes: 128 * 1024, maxRecords: 500, maxRecordBytes: 8192 })
  const records: Record<string, string>[] = []
  for (const char of text) {
    const line = parser.push(char)
    if (line !== undefined) records.push(JSON.parse(line))
  }
  const last = parser.finish()
  if (last !== undefined) records.push(JSON.parse(last))
  const header = parser.header
  const column = (aliases: string[]) => aliases.filter(key => header?.includes(key))
  if (!header || [columns.email, columns.name, columns.role, columns.login].some(keys => column(keys).length !== 1) || column(columns.status).length > 1) {
    throw new DoorError('zapier_member_export_required', 422, { reason: 'Upload the CSV from Zapier’s Download member data action, with email, name, role and last login columns.' })
  }
  return records.map((record, index) => {
    const row = index + 2
    const get = (aliases: string[]) => record[column(aliases)[0]]?.trim()
    let email: string
    try { email = normalizeEmail(get(columns.email)) }
    catch { return { row, status: 'not_carried', reason: 'The email is invalid for Crank.' } }
    const skip = (reason: string): Skipped => ({ row, email, status: 'not_carried', reason })
    const status = get(columns.status)?.toLowerCase()
    if (status !== undefined && status !== 'active') return skip('Source membership is not active or has an unrecognized status.')
    if (status !== 'active') {
      const login = parseDate(get(columns.login), 'UTC')
      if (!login || login.ms > Date.now()) return skip('The export does not establish that this member has signed in.')
    }
    const sourceRole = get(columns.role)?.toLowerCase()
    if (sourceRole !== 'owner' && sourceRole !== 'admin' && sourceRole !== 'member' && sourceRole !== 'super admin') {
      return skip('Source role has no recognized Crank membership equivalent.')
    }
    const name = get(columns.name)
    if (!name || name.length > 120 || /[\u0000-\u001f]/u.test(name)) return skip('The display name is invalid for Crank.')
    const role = sourceRole === 'super admin' ? 'admin' : sourceRole
    return { row, person: { email, name, role }, ...(sourceRole === 'super admin' ? { roleNote: 'Zapier Super Admin maps to Crank base Admin. Product grants require separate review.' } : {}) }
  })
}

/** Use only this roster’s named members. Existing accounts are never edited or
 * resurrected. New operators start active without an invitation, link or mail. */
export async function zapierMembers(env: CrankEnv, actor: Actor, text: string, reviewed?: string) {
  const rows = parseMembers(text)
  const source = await digest(canonical(['zapier-members', actor.id, await digest(text)]))
  const attempt = () => memberReceipt(env, actor, rows, source, reviewed)
  try { return await attempt() }
  catch (error) {
    // A simultaneous approval can win the write fence. Re-read under owner
    // authority once to acknowledge its receipt or refuse the changed review.
    if (reviewed === undefined || !(error instanceof CrankError) || error.status !== 403) throw error
    return attempt()
  }
}

async function memberReceipt(env: CrankEnv, actor: Actor, rows: MemberRow[], source: string, reviewed?: string) {
  const groups = new Map<string, MemberRow[]>()
  for (const row of rows) {
    const email = 'person' in row ? row.person.email : row.email
    if (!email) continue
    const group = groups.get(email) ?? []
    group.push(row)
    groups.set(email, group)
  }
  const [accounts, imports] = await guardedBatch(env, actor, 'owner', [
    stmt(env, 'SELECT id,email,display_name,role,status,version FROM oa_operators WHERE email IN (SELECT value FROM json_each(?))',
      JSON.stringify([...groups.keys()])),
    stmt(env, `SELECT id,json_extract(detail_json,'$.reviewed') AS reviewed,
      json_extract(detail_json,'$.appliedState') AS appliedState FROM crank_audit
      WHERE action='import.zapier_members' AND actor_id=? AND subject_id=? ORDER BY rowid DESC LIMIT 1`,
      actor.id, source),
  ])
  const operators = new Map((accounts.results as Operator[]).map(row => [row.email, row]))
  const latest = imports.results[0] as { id: string; reviewed: string; appliedState: string } | undefined
  const accepted: { person: Person; existing: Operator | null; operatorId: string }[] = []
  const records = rows.map(row => {
    if (!('person' in row)) return { row: row.row, status: row.status, reason: row.reason }
    const { person } = row, group = groups.get(person.email)!
    const reject = (reason: string): Skipped => ({ row: row.row, status: 'not_carried', reason })
    if (group.some(old => !('person' in old) || old.person.role !== person.role || old.person.name !== person.name || old.roleNote !== row.roleNote)) {
      return reject('Conflicting member rows share this email.')
    }
    if (group[0] !== row) return reject('Duplicate member row.')
    const existing = operators.get(person.email) ?? null
    if (person.role === 'owner' && existing?.id !== actor.id) return reject('The source owner must match the signed-in Crank owner.')
    if (existing && (existing.role !== person.role || existing.status !== 'active' || (person.role !== 'owner' && existing.display_name !== person.name))) {
      return reject('An existing Crank account differs in name, role or status. It was left as-is.')
    }
    const operatorId = existing?.id ?? id()
    accepted.push({ person, existing, operatorId })
    const note = existing && person.role === 'owner' && existing.display_name !== person.name
      ? 'The existing owner keeps their Crank display name.' : row.roleNote
    return { row: row.row, status: existing ? ('unchanged' as const) : ('ready' as const), operatorId: existing?.id ?? null, ...(note ? { note } : {}) }
  })
  const added = accepted.filter(row => !row.existing)
  // Bind the decision to each reviewed native identity and to the last import of
  // this file. A retry can acknowledge its committed result only while it still matches.
  const stateHash = (afterInsert: boolean) => digest(canonical([
    records.map(row => row.status === 'not_carried' ? row.reason : 'active'),
    accepted.map(({ existing, operatorId, person }) => existing
      ? [existing.id, existing.version, existing.display_name]
      : afterInsert ? [operatorId, 1, person.name] : null),
  ]))
  const currentState = await stateHash(false)
  const fingerprint = await digest(canonical([source, latest?.id ?? null, currentState]))
  if (reviewed !== undefined) {
    const retry = reviewed === latest?.reviewed && !added.length && currentState === latest.appliedState
    if (reviewed !== fingerprint && !retry) throw new DoorError('review_fingerprint_mismatch', 409)
    const snapshot = JSON.stringify(accepted.map(row => ({ ...row.person, existing: row.existing, id: row.operatorId })))
    const fence = id()
    // Recheck expected absences and exact existing bindings in the write batch.
    await guardedBatch(env, actor, 'owner', [
      stmt(env, `INSERT INTO crank_authority_guards(id,ok) SELECT ?,
        (SELECT id FROM crank_audit WHERE action='import.zapier_members' AND actor_id=? AND subject_id=?
          ORDER BY rowid DESC LIMIT 1) IS ? AND NOT EXISTS(
        SELECT 1 FROM json_each(?) a LEFT JOIN oa_operators o ON o.email=json_extract(a.value,'$.email')
        WHERE o.id IS NOT json_extract(a.value,'$.existing.id')
          OR o.version IS NOT json_extract(a.value,'$.existing.version')
          OR o.display_name IS NOT json_extract(a.value,'$.existing.display_name')
          OR o.status IS NOT json_extract(a.value,'$.existing.status')
          OR o.role IS NOT json_extract(a.value,'$.existing.role'))`, fence, actor.id, source, latest?.id ?? null, snapshot),
      stmt(env, `INSERT INTO oa_operators(id,email,display_name,role,status,version,created_at)
        SELECT json_extract(value,'$.id'),json_extract(value,'$.email'),json_extract(value,'$.name'),
          json_extract(value,'$.role'),'active',1,? FROM json_each(?) WHERE json_extract(value,'$.existing') IS NULL`, Date.now(), snapshot),
      ...(added.length ? [auditStatement(env, actor.id, 'import.zapier_members', 'import', source, { count: added.length, reviewed, appliedState: await stateHash(true) })] : []),
      stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', fence),
    ])
  }
  const counts = { in: rows.length, carried: reviewed === undefined ? accepted.length - added.length : accepted.length,
    ready: reviewed === undefined ? added.length : 0, created: reviewed === undefined ? 0 : added.length,
    reported_not_carried: rows.length - accepted.length }
  const newIds = new Map(added.map(({ person, operatorId }) => [person.email, operatorId]))
  return { fingerprint: reviewed ?? fingerprint, counts, records: records.map((record, index) => {
    const source = rows[index]
    return reviewed !== undefined && record.status === 'ready' && 'person' in source
      ? { ...record, status: 'created', operatorId: newIds.get(source.person.email)! } : record
  }), notes: ['Usage totals and last login remain source evidence. Crank product grants are separate from base membership.'] }
}

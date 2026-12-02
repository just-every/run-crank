import { DoorError } from '../modules/import-kit/src/door/protocol'
import { recordKey } from '../modules/import-kit/src/door/inventory'
import type { DoorSnapshot } from '../modules/import-kit/src/door/types'
import { authorize, requireOwner, requireWriteOrigin } from './access'
import { isObject } from './engine/values'
import { IMPORT_MAX_BYTES, importDoor, readZapierPlan, screenedZapierImport } from './import-door'
import { body, CrankError, json, requireValue, type CrankEnv } from './model'
import { applyReviewed, DoorRefusal, uploadAndPlan } from './ui/move-in'
import { zapierMembers } from './zapier-members'

async function readFile(request: Request, type: string) {
  requireValue(request.headers.get('content-type')?.split(';')[0].trim() === type, 'Use ' + type, 415)
  const reader = request.body?.getReader()
  requireValue(reader, 'An export file is required', 422)
  const bytes = new Uint8Array(IMPORT_MAX_BYTES)
  let length = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      if (length + part.value.length > bytes.length) {
        await reader.cancel()
        throw new DoorError('source_byte_limit', 413)
      }
      bytes.set(part.value, length)
      length += part.value.length
    }
  } finally { reader.releaseLock() }
  requireValue(length > 0, 'An export file is required', 422)
  return bytes.subarray(0, length)
}

function workflowReceipt(snapshot: DoorSnapshot, applied?: Reconciliation) {
  const records = new Map(snapshot.records.map(record => [recordKey(record), record]))
  const rejected = new Map(snapshot.plan.entries.filter(entry => entry.rejection).map(entry => [recordKey(entry.source), entry]))
  const conflicts = new Set(applied?.sourceIds.filter(row => row.status === 'mismatched').map(recordKey))
  const inputRecords = snapshot.plan.source.records
  const seen = new Set<string>()
  const workflows = [], steps = [], connections: { references: string[]; reason: string }[] = []
  for (const source of inputRecords) {
    const key = recordKey(source), target = records.get(key)?.targets.find(row => row.kind === 'workflow')
    const pointer = source.location.pointer ?? ''
    const duplicate = seen.has(key)
    const rejection = rejected.get(key)
    const manual = rejection?.unmapped.filter(note => note.reason.startsWith('Manual conversion required.')) ?? []
    const stepReasons = new Map(manual.map(note => [note.field?.split('.')[0], note.reason]))
    const reason = duplicate ? 'Duplicate source row.' : conflicts.has(key) ? 'Native readback differs from the import.' :
      manual[0]?.reason ?? rejection?.rejection ?? (target ? undefined : records.get(key)?.explanation ?? 'No native workflow mapping.')
    const status = reason ? 'not_carried' : applied ? 'carried' : 'ready'
    workflows.push({ sourceId: source.sourceId, pointer, status, ...(reason ? { reason } : { workflowId: target!.id }) })
    seen.add(key)
    const payload = source.payload, zap = isObject(payload) && isObject(payload.zap) ? payload.zap : undefined
    const nodes = Object.entries(isObject(zap?.nodes) ? zap.nodes : {})
    for (const [index, [stepId, step]] of nodes.entries()) {
      const stepPointer = pointer + '/nodes/' + stepId.replaceAll('~', '~0').replaceAll('/', '~1')
      steps.push({ pointer: stepPointer, status, ...(reason ? { reason: duplicate ? reason : stepReasons.get('Step ' + (index + 1)) ?? reason } : {}) })
      if (!isObject(step) || step.authentication_id == null || step.authentication_id === '') continue
      connections.push({ references: [stepPointer], reason: 'A Zapier connection reference conveys no Crank credentials or access. Rebind with fresh consent.' })
    }
  }
  const counts = <T extends { status: string }>(rows: T[]) => ({
    in: rows.length,
    carried: rows.filter(row => row.status === 'carried').length,
    ready: rows.filter(row => row.status === 'ready').length,
    reported_not_carried: rows.filter(row => row.status === 'not_carried').length,
  })
  return { counts: { workflows: counts(workflows), steps: counts(steps),
    connection_references: { in: connections.length, carried: 0, ready: 0, reported_not_carried: connections.length } },
    workflows, steps, connection_references: connections,
    notes: [
      'Crank creates inactive drafts. Source activation, owner IDs, folders, descriptions and timestamps remain in the export.',
      'Crank gives published workflows new webhook addresses. Source webhook addresses and external sender settings stay at the source.',
    ],
  }
}

type Reconciliation = { ok: boolean; sourceIds: { kind: string; sourceId: string; status: string }[] }

/** File transport for an owner-authorized agent. Planning and applying use the
 * same namespace, immutable approval fingerprint and audit as Move in. */
export async function zapierMoveInApi(request: Request, env: CrankEnv): Promise<Response | null> {
  const path = new URL(request.url).pathname
  const action = /^\/api\/operator\/zapier\/(plan|apply|members\/plan|members\/apply)$/.exec(path)?.[1]
  if (!action) return null
  try {
    requireValue(request.method === 'POST', 'Method not allowed', 405)
    const actor = await authorize(request, env)
    requireOwner(actor)
    requireWriteOrigin(request, env, actor)
    if (action.startsWith('members/')) {
      const bytes = await readFile(request, 'text/csv')
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch { throw new DoorError('source_malformed_utf8', 422) }
      const reviewed = action === 'members/apply' ? request.headers.get('X-Reviewed-Fingerprint') ?? '' : undefined
      return json(await zapierMembers(env, actor, text, reviewed))
    }
    if (action === 'plan') {
      const bytes = await readFile(request, 'application/json')
      const call = await screenedZapierImport(request, env, bytes)
      const plan = await uploadAndPlan(call, bytes, 'zapier')
      const snapshot = await readZapierPlan(env, actor, plan)
      return json({ ...plan, receipt: workflowReceipt(snapshot) })
    }
    const { planId, reviewedFingerprint } = await body(request)
    requireValue(typeof planId === 'string' && typeof reviewedFingerprint === 'string' && /^[a-f0-9]{64}$/.test(reviewedFingerprint),
      'Supply the plan ID and reviewed fingerprint.', 422)
    const snapshot = await readZapierPlan(env, actor, { planId, fingerprint: reviewedFingerprint })
    const call = async (route: string, input: unknown) => {
      const headers = new Headers(request.headers)
      headers.delete('content-length')
      headers.set('X-Import-Source', 'zapier')
      return (await importDoor(new Request(new URL(route, request.url), { method: 'POST', headers, body: JSON.stringify(input) }), env))!
    }
    const result = await applyReviewed(call, planId, reviewedFingerprint)
    return json({ ...result, receipt: workflowReceipt(snapshot, result.report) }, result.report.ok ? 200 : 409)
  } catch (error) {
    if (error instanceof DoorRefusal) return json(error.body, error.status)
    if (error instanceof DoorError) return json({ error: error.code, details: error.details }, error.status)
    if (error instanceof CrankError) return json({ error: error.message }, error.status)
    throw error
  }
}

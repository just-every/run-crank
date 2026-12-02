import { createImportDoorHandler, createImportOperatorHandler, readImportDoorHistory, writeImportDoorSettings } from '../modules/import-kit/src/door/index.ts'
import { authorized, doorFence, erasures, loadSnapshot, planRow, schemaCurrent, sql } from '../modules/import-kit/src/door/store.ts'
import { DoorError } from '../modules/import-kit/src/door/protocol.ts'
import type { DoorRequest, ImportDoorSource } from '../modules/import-kit/src/door/types.ts'
import type { D1Sql } from '../modules/import-kit/src/d1/types.ts'
import { runtimeBindings } from '../auth.server'
import { authority, authorize, requireOwner, requireWriteOrigin } from './access'
import { IMPORT_DESTINATION, importFlowTargets } from './import-target.ts'
import { N8N_MAX_WORKFLOWS, n8nSource } from './n8n.ts'
import { readZapierNumbers, screenZapierUpload } from './zapier-classic'
import { previewZapierDrafts, ZAPIER_NAMESPACE, zapierSource } from './zapier'
import { makeSource, screenMakeBlueprint } from './make-blueprint'
import { makeSource as makeRouterSource } from './make'
import { workatoSource } from './workato'
import { stmt, type Actor, type CrankEnv } from './model'
import { auditStatement, auditStatementWhen } from './ops/audit'

/** Permanent door key for settings, lineage and history. Never change it. */
export const IMPORT_DOOR_KEY = 'crank'
export const IMPORT_MAX_BYTES = 128 * 1024
const OPERATOR = '/api/operator/import/'
const sources: Record<string, (env: CrankEnv, ownerId: string) => ImportDoorSource> = {
  n8n: n8nSource,
  make: makeSource,
  'make-router': makeRouterSource,
  workato: workatoSource,
  zapier: zapierSource,
}
/** The one server-owned allow-list of import sources; each is its own namespace. */
export const importSource = (env: CrankEnv, name: string, ownerId: string) => Object.hasOwn(sources, name) ? sources[name](env, ownerId) : null

const SETTINGS = '/api/operator/import-settings'
const limits = { maxBytes: IMPORT_MAX_BYTES, maxRecords: N8N_MAX_WORKFLOWS, maxRecordBytes: IMPORT_MAX_BYTES }
const zapierLimits = { ...limits, maxRecords: 100 }
const runtime = (env: CrankEnv, ownerPrincipalId: string) => ({ database: env.DB as never, targets: importFlowTargets, destination: IMPORT_DESTINATION, format: 'json' as const,
  limits, ownerPrincipalId })
const owner = (env: CrankEnv) => stmt(env, "SELECT id,email FROM oa_operators WHERE role='owner' AND status='active' ORDER BY id LIMIT 1").first<{ id: string; email: string }>()
const predicate = (actor: Actor): D1Sql => { const fence = authority(actor, 'owner'); return { sql: fence.sql, params: fence.args } }

/** The owner's browser screens the whole Zapier file before the kit stores it in chunks. */
export async function screenedZapierImport(request: Request, env: CrankEnv, bytes: Uint8Array, format: 'file' | 'version2' = 'file') {
  if (format === 'file') await screenZapierUpload(bytes, zapierLimits)
  else {
    if (bytes.length > IMPORT_MAX_BYTES) throw new DoorError('source_byte_limit', 413)
    let source
    try { source = readZapierNumbers(new TextDecoder().decode(bytes), true) }
    catch (error) { if (error instanceof DoorError) throw error; throw new DoorError('source_parser_failed', 422) }
    if (source?.metadata?.version !== 2) throw new DoorError('zapier_version_required', 422, { reason: 'Paste a version 2 Zapier export or upload the classic export file.' })
  }
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  headers.set('X-Import-Source', 'zapier')
  return async (path: string, input: unknown) => {
    const forwarded = new Request(new URL(path, request.url), { method: 'POST', headers, body: JSON.stringify(input) })
    return (await handleImportDoor(forwarded, env, 'zapier'))!
  }
}

export function makeImportCall(request: Request, env: CrankEnv, bytes?: Uint8Array) {
  if (bytes) screenMakeBlueprint(bytes)
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  headers.set('X-Import-Source', 'make')
  return async (path: string, input: unknown) => {
    const forwarded = new Request(new URL(path, request.url), { method: 'POST', headers, body: JSON.stringify(input) })
    return (await handleImportDoor(forwarded, env, bytes === undefined ? undefined : 'make'))!
  }
}

/** Private Move in readback. The sample stays in this request. */
export async function readZapierPlan(original: CrankEnv, actor: Actor, plan: { planId: string; fingerprint: string }) {
  requireOwner(actor)
  const env = runtimeBindings(original) as CrankEnv
  const principal = await owner(env)
  if (!principal || actor.tokenId) throw new DoorError('owner_required', 401)
  const options = { ...runtime(env, principal.id), limits: zapierLimits, ...zapierSource(env, principal.id) }
  const epoch = await erasures(options.database, options.destination)
  const current = predicate(actor), fence = doorFence(IMPORT_DOOR_KEY, ZAPIER_NAMESPACE, options.destination, epoch)
  const request: DoorRequest = { options, epoch, via: 'operator',
    authority: sql(`(${current.sql}) AND (${fence.sql})`, ...current.params ?? [], ...fence.params ?? []),
    access: { action: 'plan', installationId: IMPORT_DOOR_KEY, namespace: ZAPIER_NAMESPACE, email: principal.email,
      maxBytes: options.limits.maxBytes, maxRecords: options.limits.maxRecords, maxChunks: 1024 },
  }
  await authorized(request)
  const row = await planRow(request, plan.planId)
  if (row.fingerprint !== plan.fingerprint) throw new DoorError('review_fingerprint_mismatch', 409)
  const snapshot = await loadSnapshot(request, row)
  await authorized(request)
  return snapshot
}

export async function reviewZapierPlan(env: CrankEnv, actor: Actor, plan: { planId: string; fingerprint: string }, sample?: Record<string, unknown>) {
  return previewZapierDrafts((await readZapierPlan(env, actor, plan)).plan.entries, sample)
}

/** The signed-in owner's move-in door: upload, plan, reviewed apply, status, reconcile, undo. */
export const importDoor = (request: Request, env: CrankEnv) => handleImportDoor(request, env)

async function handleImportDoor(request: Request, original: CrankEnv, screenedSource?: 'zapier' | 'make'): Promise<Response | null> {
  const path = new URL(request.url).pathname
  const env = runtimeBindings(original) as CrankEnv
  if (path === SETTINGS) return importSettings(request, env)
  if (path.startsWith('/api/rer/import/')) {
    // Business grants: only with RER's trusted key ring, and only once the owner enables them.
    const principal = await owner(env)
    if (!env.RER_OWNER_CLAIM_PUBLIC_KEYS || !principal) return Response.json({ error: 'not_found' }, { status: 404 })
    return createImportDoorHandler({ ...runtime(env, principal.id), source: name => name === 'n8n' ? importSource(env, name, principal.id) : null, installationId: IMPORT_DOOR_KEY,
      claim: { issuer: env.RER_OWNER_CLAIM_ISSUER ?? '', installationId: env.RER_OWNER_CLAIM_INSTALLATION_ID ?? '', appOrigin: env.AUTH_ORIGIN, expectedEmail: env.OWNER_EMAIL, publicKeys: JSON.parse(env.RER_OWNER_CLAIM_PUBLIC_KEYS) },
    })(request)
  }
  if (!path.startsWith(OPERATOR)) return null
  const name = request.headers.get('X-Import-Source') ?? '', principal = await owner(env)
  const source = principal ? importSource(env, name, principal.id) : null
  if (!principal || !source) return Response.json({ error: 'unknown_import_source' }, { status: 400 })
  const action = path.slice(OPERATOR.length)
  let actor: Actor | undefined
  const response = await createImportOperatorHandler({
    ...runtime(env, principal.id), ...(name === 'zapier' ? { limits: zapierLimits } : {}), ...source, installationId: IMPORT_DOOR_KEY, appOrigin: env.AUTH_ORIGIN, ownerEmail: principal.email, namespace: name,
    async authorize(incoming) {
      let signedIn: Actor
      try {
        signedIn = await authorize(incoming, env); requireOwner(signedIn); requireWriteOrigin(incoming, env, signedIn)
        if (signedIn.tokenId) return null
      } catch { return null }
      if (name === 'zapier' && action === 'uploads' && screenedSource !== 'zapier') {
        throw new DoorError('zapier_file_upload_required', 415, { reason: 'Upload the complete Zapier JSON file from Move in.' })
      }
      if (name === 'make' && action === 'uploads' && screenedSource !== 'make') {
        throw new DoorError('make_file_upload_required', 415, { reason: 'Upload the complete Make blueprint from Move in.' })
      }
      actor = signedIn
      return predicate(signedIn)
    },
  })(request)
  // SEC-003: the finished apply and undo are audited once each, value-free. The plan comes
  // from the door's answer: the request body is read only by the door, after authorization.
  if (response?.ok && actor && (action === 'apply' || action === 'undo')) {
    const result = await response.clone().json() as { planId?: unknown; job?: { state?: string } }
    if (typeof result.planId === 'string' && result.job?.state === (action === 'apply' ? 'completed' : 'undone'))
      await auditStatementWhen(env, 'NOT EXISTS(SELECT 1 FROM crank_audit WHERE action=? AND subject_id=?)', [`import.${action}`, result.planId], actor.id, `import.${action}`, 'import', result.planId, { source: name }).run()
  }
  return response
}

/** Owner history: door imports with their approvals, newest first. */
export async function importHistory(env: CrankEnv, actor: Actor) {
  return readImportDoorHistory(env.DB as never, IMPORT_DOOR_KEY, predicate(actor))
}

/** The owner's Business-import setting: off until the owner turns it on; revoked
 * signing keys stay revoked when it is turned on again. */
async function importSettings(request: Request, env: CrankEnv) {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'method_not_allowed' }, 405)
  try {
    const actor = await authorize(request, env); requireOwner(actor)
    if (request.method === 'POST') requireWriteOrigin(request, env, actor)
    if (actor.tokenId) return json({ error: 'owner_required' }, 401)
    const db = env.DB as never, ownerSql = predicate(actor)
    await schemaCurrent(db)
    if (request.method === 'POST') {
      const input = await request.json().catch(() => null) as { enabled?: unknown; revokedKids?: unknown } | null
      if (!input || typeof input.enabled !== 'boolean' || (input.revokedKids !== undefined && !Array.isArray(input.revokedKids))) return json({ error: 'invalid_settings' }, 400)
      await writeImportDoorSettings(db, IMPORT_DOOR_KEY, { enabled: input.enabled, revokedKids: input.revokedKids as string[] | undefined }, ownerSql)
      await auditStatement(env, actor.id, 'import.settings', 'import', IMPORT_DOOR_KEY, { enabled: input.enabled, revoked_keys: (input.revokedKids as string[] | undefined)?.length ?? 0 }).run()
    }
    const enabled = await stmt(env, 'SELECT enabled FROM ik_door_settings WHERE installation_id=?', IMPORT_DOOR_KEY).first<{ enabled: number }>()
    const revoked = await stmt(env, 'SELECT kid FROM ik_door_revoked_keys WHERE installation_id=? ORDER BY kid', IMPORT_DOOR_KEY).all<{ kid: string }>()
    return json({ enabled: enabled?.enabled === 1, revokedKids: revoked.results.map(row => row.kid), businessKeys: Boolean(env.RER_OWNER_CLAIM_PUBLIC_KEYS) })
  } catch (error: any) {
    return json({ error: error instanceof DoorError ? error.code : error.message || 'import_settings_refused' }, error.status ?? 409)
  }
}

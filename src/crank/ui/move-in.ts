import { IMPORT_MAX_BYTES } from '../import-door'

/** The move-in screen drives the shared import door with the owner's own
 * session: upload original bytes, plan, apply the reviewed fingerprint in
 * bounded calls, reconcile, and undo. It never mints an import grant. */
type Call = (path: string, input: unknown) => Promise<Response>
export type ImportProvider = 'n8n' | 'zapier' | 'workato' | 'make-router'
const CHUNK = 65536
const hex = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), b => b.toString(16).padStart(2, '0')).join('')
const base64 = (bytes: Uint8Array) => { let text = ''; for (const byte of bytes) text += String.fromCharCode(byte); return btoa(text) }

export class DoorRefusal extends Error {
  constructor(readonly status: number, readonly body: any) { super(body?.details?.reason ?? body?.error ?? 'Import refused') }
}
async function door(call: Call, action: string, input: unknown) {
  const response = await call('/api/operator/import/' + action, input), body: any = await response.json()
  if (!response.ok) throw new DoorRefusal(response.status, body)
  return body
}

export async function readZapierFile(request: Request) {
  const reader = request.body?.getReader()
  const body = new Uint8Array(IMPORT_MAX_BYTES + 16 * 1024)
  let length = 0
  while (reader) {
    const part = await reader.read()
    if (part.done) break
    if (length + part.value.length > body.length) {
      await reader.cancel()
      throw new DoorRefusal(413, { error: 'source_byte_limit', details: { reason: 'Choose a Zapier JSON file up to 128 KiB.' } })
    }
    body.set(part.value, length)
    length += part.value.length
  }
  const form = await new Request(request.url, {
    method: 'POST',
    headers: { 'content-type': request.headers.get('content-type')! },
    body: body.subarray(0, length),
  }).formData().catch(() => null)
  const [file, extra] = form?.getAll('export') ?? []
  if (!file || extra !== undefined || typeof file === 'string' || !file.size) {
    throw new DoorRefusal(422, { error: 'zapier_export_required', details: { reason: 'Choose the JSON file downloaded from Zapier.' } })
  }
  if (file.size > IMPORT_MAX_BYTES) {
    throw new DoorRefusal(413, { error: 'source_byte_limit', details: { reason: 'Choose a Zapier JSON file up to 128 KiB.' } })
  }
  return new Uint8Array(await file.arrayBuffer())
}

/** A source already imported plans as a reviewed catch-up of that history. */
export async function uploadAndPlan(call: Call, source: string | Uint8Array, provider: ImportProvider = 'n8n') {
  const bytes = typeof source === 'string' ? new TextEncoder().encode(source) : source
  // The Zapier preview compares every repeat upload with the applied head.
  // The default planning mode can return the original preview for identical bytes.
  const catchup = provider !== 'n8n'
  try { return await upload(call, bytes, provider, catchup) }
  catch (error) {
    const retry = catchup ? 'catchup_requires_baseline' : 'catchup_required'
    if (error instanceof DoorRefusal && error.body?.error === retry) return upload(call, bytes, provider, !catchup)
    throw error
  }
}
async function upload(call: Call, bytes: Uint8Array, provider: ImportProvider, catchup: boolean) {
  const totalChunks = Math.max(1, Math.ceil(bytes.length / CHUNK)), bundleSha256 = await hex(bytes)
  let uploadId: string | undefined
  for (let index = 0; index < totalChunks; index++) {
    const chunk = bytes.subarray(index * CHUNK, (index + 1) * CHUNK)
    uploadId = (await door(call, 'uploads', { ...(uploadId ? { uploadId } : {}), name: provider === 'workato' ? 'workato-recipes.json' : `${provider}-workflows.json`, bundleSha256, totalBytes: bytes.length, totalChunks, index, chunkSha256: await hex(chunk), base64: base64(chunk) })).uploadId
  }
  return door(call, 'plan', { uploadId, ...(catchup ? { catchup } : {}) })
}

/** Repeat bounded calls until the job reaches `state`. */
async function until(call: Call, action: string, input: unknown, state: string) {
  for (let batch = 0; batch < 100; batch++) {
    const result = await door(call, action, input)
    if (action === 'undo' && result.state === 'cancelled') return result
    if (result.job?.state === state) return result.job
  }
  throw new DoorRefusal(409, { error: `${action} did not finish; open Move in to continue` })
}

export async function applyReviewed(call: Call, planId: string, reviewedFingerprint: string) {
  const job = await until(call, 'apply', { planId, reviewedFingerprint }, 'completed')
  return { job, report: await door(call, 'reconcile', { planId }) }
}
export const cancelPlan = (call: Call, planId: string) => door(call, 'undo', { planId, cancelOnly: true })
export const undoPlan = (call: Call, planId: string) => until(call, 'undo', { planId }, 'undone')

import { Buffer } from 'node:buffer'
import { DoorError } from '../../modules/import-kit/src/door/protocol'
import type { preview } from '../../modules/import-kit/src/door/planning'
import { sha256 } from '../../modules/import-kit/src/provenance/identity'
import { IMPORT_MAX_BYTES, makeImportCall } from '../import-door'
import { MAKE_BLUEPRINT_NAME } from '../make-blueprint'
import type { CrankEnv } from '../model'
import { rawBody } from '../triggers/inbound'
import { chip, esc, hidden } from './document'
import { appliedView, refusalView } from './move-in-view'
import { applyReviewed, DoorRefusal, undoPlan } from './move-in'

const path = '/app/import/make'
const chunkSize = 64 * 1024
type HistoryEntry = { planId: string; caption: string; state: string; error?: string }
type MakePlan = ReturnType<typeof preview>
type ImportCall = ReturnType<typeof makeImportCall>

export function makeMoveInView(entries: HistoryEntry[]) {
  const history = entries.map(entry => `<li class="settings-row"><span class="row-main"><strong>Make</strong><span class="muted">${esc(entry.caption)}</span><span class="mono flow-id">Plan ${esc(entry.planId)}</span>${entry.error ? `<span>${esc(entry.error)}</span>` : ''}</span>${chip(entry.state)}${entry.state === 'completed' ? `<form method="post" action="${path}/undo">${hidden('planId', entry.planId)}<button class="btn btn-secondary">Undo unused import</button></form>` : ''}</li>`)
  return `<section class="panel"><h2>Move from Make</h2>
    <p class="muted">In the Make scenario editor, choose Export blueprint from the three-dot menu. Upload the downloaded JSON to review a draft of a Custom webhook followed by JSON POST requests.</p>
    <form method="post" action="${path}/preview" enctype="multipart/form-data">
      <label>Make blueprint JSON<input type="file" name="blueprint" accept=".json,application/json" required></label>
      <button class="btn btn-primary">Upload and plan Make import</button>
    </form>
    <form method="post" action="/app/import/preview">
      <label>Blueprint format<select name="importSource"><option value="make-router">Make</option></select></label>
      <label>Make blueprint JSON with route filters<textarea name="source" required rows="6" spellcheck="false"></textarea></label>
      <button class="btn btn-secondary">Preview Make routes</button>
    </form>${history.length ? `<h3>Make import history</h3><ul class="list">${history.join('')}</ul>` : ''}</section>`
}

function previewView(plan: MakePlan) {
  const fields = hidden('planId', plan.planId)
  const counts = plan.summary
  const blocked = plan.rejected.length > 0
  const notes = plan.diagnostics.filter(item => item.code !== 'REJECTED')
  return `<section class="panel import-review"><h2>Review before importing</h2>
    <p>${esc(counts.sourceRecords)} workflows in the upload: ${esc(counts.created)} new, ${esc(counts.updated)} replaced, ${esc(counts.unchanged)} unchanged.</p>
    ${counts.gone ? `<p>${esc(counts.gone)} earlier Make workflows remain in Crank.</p>` : ''}
    ${blocked ? `<h3>Changes needed before import</h3><ul class="list">${plan.rejected.map(item => `<li>${esc(item.reason)}</li>`).join('')}</ul>` : ''}
    ${notes.length ? `<h3>Import notes</h3><ul class="list">${notes.map(item => `<li><strong>${esc(item.field ?? '')}</strong> ${esc(item.message ?? '')}</li>`).join('')}</ul>` : ''}
    <p class="notice">Review and test the inactive draft. Use a new Crank webhook address when you switch senders.</p>
    ${blocked
      ? `<form method="post" action="${path}/undo">${fields}<button class="btn btn-secondary">Cancel plan</button></form>`
      : `<form method="post" action="${path}/apply">${fields}${hidden('reviewedFingerprint', plan.fingerprint)}<p class="mono flow-id">Plan ${esc(plan.fingerprint)}</p><div class="actions"><button class="btn btn-primary">Approve this plan</button><button class="btn btn-secondary" formaction="${path}/undo" formnovalidate>Cancel plan</button></div></form>`}</section>`
}

async function readMakeBlueprint(request: Request): Promise<Uint8Array> {
  const type = request.headers.get('content-type') ?? ''
  if (!type.startsWith('multipart/form-data;')) throw new DoorRefusal(400, { error: 'Choose a Make blueprint JSON file.' })
  const bytes = await rawBody(request, IMPORT_MAX_BYTES + 4096).catch(() => {
    throw new DoorRefusal(413, { error: 'The Make blueprint must be 128 KiB or smaller.' })
  })
  const form = await new Response(bytes, { headers: { 'content-type': type } }).formData().catch(() => null)
  const [file, extra] = form?.getAll('blueprint') ?? []
  if (!file || extra !== undefined || typeof file === 'string' || !file.size) {
    throw new DoorRefusal(400, { error: 'Choose one Make blueprint JSON file.' })
  }
  if (file.size > IMPORT_MAX_BYTES) throw new DoorRefusal(413, { error: 'The Make blueprint must be 128 KiB or smaller.' })
  return new Uint8Array(await file.arrayBuffer())
}

async function stageMakeBlueprint(call: ImportCall, bytes: Uint8Array): Promise<MakePlan> {
  async function send<T>(action: 'uploads' | 'plan', input: unknown): Promise<T> {
    const response = await call('/api/operator/import/' + action, input)
    const body = await response.json()
    if (!response.ok) throw new DoorRefusal(response.status, body)
    return body as T
  }
  const totalChunks = Math.ceil(bytes.length / chunkSize), bundleSha256 = sha256(bytes)
  let uploadId: string | undefined
  for (let index = 0; index < totalChunks; index++) {
    const chunk = bytes.subarray(index * chunkSize, (index + 1) * chunkSize)
    const result = await send<{ uploadId: string }>('uploads', {
      ...(uploadId ? {uploadId} : {}), name: MAKE_BLUEPRINT_NAME, bundleSha256, totalBytes: bytes.length, totalChunks,
      index, chunkSha256: sha256(chunk), base64: Buffer.from(chunk).toString('base64'),
    })
    uploadId = result.uploadId
  }
  try { return await send<MakePlan>('plan', { uploadId, catchup: true }) }
  catch (error) {
    if (error instanceof DoorRefusal && error.body?.error === 'catchup_requires_baseline') return send<MakePlan>('plan', { uploadId })
    throw error
  }
}

export async function makeMoveInAction(request: Request, env: CrankEnv, readForm: (request: Request) => Promise<Record<string, string>>) {
  const action = new URL(request.url).pathname
  try {
    if (action === path + '/preview') {
      const bytes = await readMakeBlueprint(request)
      const plan = await stageMakeBlueprint(makeImportCall(request, env, bytes), bytes)
      return { title: 'Import preview', content: previewView(plan) }
    }
    if (action !== path + '/apply' && action !== path + '/undo') {
      return { title: 'Not found', content: '<p>This import action does not exist.</p>', status: 404 }
    }
    const form = await readForm(request)
    const call = makeImportCall(request, env)
    if (action === path + '/undo') {
      await undoPlan(call, form.planId ?? '')
      return new Response(null, { status: 303, headers: { location: '/app/import', 'cache-control': 'no-store' } })
    }
    const { report } = await applyReviewed(call, form.planId ?? '', form.reviewedFingerprint ?? '')
    return { title: 'Import applied', content: appliedView(report) + '<p><a href="/app">Open workflows</a></p>' }
  } catch (error) {
    if (!(error instanceof DoorRefusal || error instanceof DoorError)) throw error
    const body = error instanceof DoorRefusal ? error.body : { error: error.code, details: error.details }
    return { title: 'Import refused', content: refusalView(body), status: error.status }
  }
}

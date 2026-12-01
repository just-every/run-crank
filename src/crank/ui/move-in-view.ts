import type { Graph } from '../engine/graph'
import { action, chip, esc, hidden, json, timestamp } from './document'
import { DEFAULT_REPLAY_MATCHES, isReplayMatchTarget, replayDraftProblem, REPLAY_EVENT_LIMIT, type sideBySideReplay } from '../workflows/runs'

const list = (items:string[], empty='') => items.length ? `<ul class="list">${items.join('')}</ul>` : empty

type ReplayDraft = { id: string; name: string }
type ReplayReport = Awaited<ReturnType<typeof sideBySideReplay>>
const exampleWrite = { method: 'POST', url: 'https://receiver.example/leads' }
export const replayExample = { name: 'Example lead replay', graph: {
  trigger: { type: 'webhook', methods: ['POST'] },
  steps: [{ id: 'send', type: 'http', input: { ...exampleWrite, body: { $ref: 'trigger.body' } } }],
} satisfies Graph }

const exampleBody = { name: 'Example' }
const exampleCapture = { events: [{ event_id: 'lead-1', trigger: { body: exampleBody } }],
  source_results: [{ event_id: 'lead-1', write: { ...exampleWrite, body: exampleBody } }] }

export function replayPanel(drafts: ReplayDraft[], draft?: ReplayDraft & { draft_digest: string; draft: Graph; restore: unknown }, matches?: number) {
  const target = isReplayMatchTarget(matches) ? matches : DEFAULT_REPLAY_MATCHES
  const picker = drafts.length ? `<form method="get" action="/app/import#side-by-side"><label>Draft workflow<select name="replay" required><option value="">Choose a draft</option>${drafts.map(row => `<option value="${esc(row.id)}"${draft?.id === row.id ? ' selected' : ''}>${esc(row.name)}</option>`).join('')}</select></label><button class="btn btn-secondary">Choose draft</button></form>` : '<p>Import a native workflow draft or create the example below.</p>'
  const review = draft ? `<p><a href="/app/workflows/${encodeURIComponent(draft.id)}">Review ${esc(draft.name)} in the workflow editor</a></p>` : ''
  const problem = draft?.restore ? 'This restored draft needs adoption before replay.' : draft && replayDraftProblem(draft.draft)
  const form = draft && !problem ? `<form method="post" action="/app/import/replay">
      ${hidden('workflow_id', draft.id)}${hidden('draft_digest', draft.draft_digest)}
      <p>Supply up to ${REPLAY_EVENT_LIMIT} trigger events in oldest-first order and up to ${REPLAY_EVENT_LIMIT} source results. Replay compares the method, URL and JSON body. Leave credentials out of the capture.</p>
      <details><summary>Capture JSON example</summary><pre>${json(exampleCapture)}</pre></details>
      <label>Capture JSON<textarea name="capture" required rows="8" spellcheck="false"></textarea></label>
      <label>Required consecutive matches<input type="number" name="required_consecutive_matches" min="1" max="${REPLAY_EVENT_LIMIT}" step="1" value="${target}" required></label>
      <button class="btn btn-primary">Compare captured events</button>
    </form>` : ''
  return `<section class="panel" id="side-by-side"><h2>Side-by-side replay</h2><p>Compare captured source results against an inactive draft. Replay sends no requests to the receiver.</p>${picker}${review}${problem ? `<p class="notice">${esc(problem)}</p>` : ''}${form}<details><summary>Try an example replay</summary><p>Create an inactive example draft and compare it with one synthetic capture.</p><form method="post" action="/app/import/replay-example"><button class="btn btn-secondary">Create example draft</button></form></details></section>`
}

export function replayReportView(report: ReplayReport) {
  const counts = report.counts
  const events = report.events.map(event => {
    const differences = event.status === 'mismatched' ? `<details open><summary>Field differences</summary>${list(event.differences.map(change =>
      `<li><code>${esc(change.field)}</code><div class="grid grid-2"><div><strong>Source</strong><pre>${Object.hasOwn(change, 'source') ? json(change.source) : 'Missing'}</pre></div><div><strong>Draft</strong><pre>${Object.hasOwn(change, 'draft') ? json(change.draft) : 'Missing'}</pre></div></div></li>`))}</details>` : ''
    return `<li><strong>${esc(event.event_id)}</strong> ${chip(event.status)}${event.status === 'unpaired' ? `<p>${esc(event.reason)}</p>` : ''}${differences}</li>`
  })
  return `<section class="panel"><h2>${esc(report.workflow_name)}</h2><p class="notice" role="status">${report.cutover_eligible ? 'Draft eligible for cutover review' : 'Cutover blocked'}</p>
    <p>${counts.matched} matched · ${counts.mismatched} mismatched · ${counts.unpaired} unpaired</p>
    <p>${report.consecutive_matches} of ${report.required_consecutive_matches} required consecutive matches.${counts.mismatched || counts.unpaired ? ' Resolve mismatched and unpaired events before cutover.' : ''}</p>
    <p>Replay sent zero requests to the receiver.</p><h3>Events</h3>${list(events)}
    <a href="/app/import?replay=${encodeURIComponent(report.workflow_id)}&amp;matches=${report.required_consecutive_matches}#side-by-side">Return to side-by-side replay</a></section>`
}

/** Move in: one door for every import, plus history from either authority. */
export function importView(entries:any[], settings:{enabled:boolean;revokedKids:string[];businessKeys:boolean}, replay: string) {
  const door = (j:any) => `<li class="settings-row"><span class="row-main"><strong>${esc(j.namespace)}</strong><span class="muted">${esc(j.caption)}</span><span class="mono flow-id">Plan ${esc(j.planId)}</span>${j.error?`<span>${esc(j.error)}</span>`:''}</span>${chip(j.state)}${j.state==='completed'?`<form method="post" action="/app/import/undo">${hidden('planId',j.planId)}<button class="btn btn-secondary">Undo unused import</button></form>`:''}</li>`
  const legacy = (j:any) => `<li class="settings-row"><span class="row-main"><strong>${esc(j.namespace)}</strong><span class="muted">Approved by ${esc(j.approvedBy)} · ${timestamp(j.approvedAt)}</span><span class="muted">${esc(j.checkpoint)} of ${esc(j.total)} records</span><span class="mono flow-id">Job ${esc(j.id)}</span>${j.error?`<span>${esc(j.error)}</span>`:''}</span>${chip(j.state)}${j.state==='undone'?'':action(`/api/crank/imports/${j.id}/undo`,'Undo unused import',{},'secondary')}</li>`
  return `<section class="panel"><h2>Move from n8n</h2><p class="muted">Import supported multi-step graphs as inactive drafts. Review every manual conversion before publishing. Two-node Webhook → HTTP Request flows keep their human approval step. Credential references require fresh account binding; secret material is refused and source expressions are never executed.</p><p><a href="/fixtures/n8n-workflow.json" download>Download the documented-shape example</a>. Paste its JSON below. The example targets the local Operations inbox.</p><form method="post" action="/app/import/preview"><label>Workflow export JSON<textarea name="source" required rows="10" spellcheck="false"></textarea></label><button class="btn btn-primary">Upload and plan</button></form></section>${replay}<section class="panel"><h2>Business imports</h2><p class="muted">${settings.businessKeys?'Run Edit Run Business can bring records in through this same door with grants it signs, only while this is on.':'This installation has no Run Edit Run Business key ring, so no grant can reach the door.'} Your own imports above work either way.</p><div class="settings-row"><span class="row-main"><strong>${settings.enabled?'On':'Off'}</strong>${settings.revokedKids.length?`<span class="muted">Revoked signing keys: ${esc(settings.revokedKids.join(', '))}</span>`:''}</span><form method="post" action="/app/import/settings">${hidden('enabled',String(!settings.enabled))}<button class="btn btn-secondary">${settings.enabled?'Turn off Business imports':'Turn on Business imports'}</button></form></div></section><section class="panel"><h2>Import history</h2>${list(entries.map(j=>j.authority==='door'?door(j):legacy(j)),'<div class="empty-state compact"><h3>No imports yet</h3><p>Uploading and planning change no data.</p></div>')}</section>`
}

/** The owner reviews counts, rejections, removed credentials and differences before approving this exact plan. */
export function previewView(plan:any) {
  const s = plan.summary, d = plan.differences
  const rejected = plan.rejected.map((r:any)=>`<li>${esc(r.sourceId)}: ${esc(r.reason)}</li>`)
  const supported = plan.diagnostics.filter((n:any)=>String(n.message ?? '').startsWith('Supported '))
  const omitted = plan.diagnostics.filter((n:any)=>String(n.message ?? '').startsWith('Omitted '))
  const notes = plan.diagnostics.filter((n:any)=>!supported.includes(n) && !omitted.includes(n)).map((n:any)=>`<li><span class="mono">${esc(n.code)}</span> ${esc(n.sourceId ?? '')} ${esc(n.field ?? n.location?.pointer ?? '')} ${esc(n.message ?? '')}</li>`)
  const fields = (diagnostics: any[]) => list(diagnostics.map(n=>`<li>${esc(n.field ?? '')}: ${esc(n.message ?? '')}</li>`))
  return `<section class="panel import-review"><h2>Review before importing</h2><p>${esc(s.sourceRecords)} workflows in the upload: ${esc(s.created)} new, ${esc(s.updated)} replaced, ${esc(s.unchanged)} unchanged, ${esc(s.gone)} gone from the source.</p>
  ${rejected.length?`<h3>Rejected</h3>${list(rejected)}`:''}${notes.length?`<h3>Manual conversions</h3>${list(notes)}`:''}${omitted.length?`<details><summary>Omitted source fields (${omitted.length})</summary>${fields(omitted)}</details>`:''}${supported.length?`<details><summary>Supported fields (${supported.length})</summary>${fields(supported)}</details>`:''}
  ${d.additions.length?`<h3>New drafts</h3>${list(d.additions.map((id:string)=>`<li class="mono">${esc(id)}</li>`))}`:''}
  <p class="notice">All imports remain inactive drafts. Review native workflow steps and explicitly publish them; two-node flows require activation and human approval. The original n8n webhook URL is not retained as a live endpoint.</p>
  ${rejected.length?`<p class="notice">Resolve every manual conversion and upload the complete graph again.</p><form method="post" action="/app/import/undo">${hidden('planId',plan.planId)}<button class="btn btn-secondary">Cancel plan</button></form></section>`:`<form method="post" action="/app/import/apply">${hidden('planId',plan.planId)}${hidden('reviewedFingerprint',plan.fingerprint)}<p class="mono flow-id">Plan ${esc(plan.fingerprint)}</p><div class="actions"><button class="btn btn-primary">Approve this plan</button><button class="btn btn-secondary" formaction="/app/import/undo" formnovalidate>Cancel plan</button></div></form></section>`}`
}

export function appliedView(report:any) {
  const c = report.counts
  return `<section class="panel"><h2>Import applied</h2><p class="notice">${report.ok?`Reconciled: ${esc(c.sourceRecords)} source workflows; ${esc(c.nativeTargets)} native drafts verified.${c.explained?` Mapping explanations retained for ${esc(c.explained)} source workflows.`:''}`:'Reconciliation found differences. Review the history before activating anything.'}</p><a class="btn btn-secondary" href="/app/import">Back to move in</a></section>`
}

export function refusalView(body:any) {
  const where = body?.details?.row ? ` (record ${esc(body.details.row)}${body.details.pointer?` at ${esc(body.details.pointer)}`:''})` : ''
  return `<p class="notice">${esc(body?.details?.reason ?? body?.error ?? 'Import refused')}${where}</p><p class="muted mono">${esc(body?.error ?? '')}</p><p>No success was reported and no data changed.</p><a href="/app/import">Back to move in</a>`
}

import { action, chip, esc, hidden, timestamp } from './document'
import type { ImportProvider } from './move-in'
import { workatoMoveIn } from './workato-move-in'

const list = (items:string[], empty='') => items.length ? `<ul class="list">${items.join('')}</ul>` : empty
const undoAction = (provider: string) => provider === 'workato' ? '/app/import/workato/undo' : '/app/import/undo'
const providerField = (provider: string) => provider === 'zapier' ? hidden('importProvider', provider) : ''

/** Move in: one door for every import, plus history from either authority. */
export function importView(entries:any[], settings:{enabled:boolean;revokedKids:string[];businessKeys:boolean}) {
  const door = (j:any) => `<li class="settings-row"><span class="row-main"><strong>${esc(j.namespace)}</strong><span class="muted">${esc(j.caption)}</span><span class="mono flow-id">Plan ${esc(j.planId)}</span>${j.error?`<span>${esc(j.error)}</span>`:''}</span>${chip(j.state)}${j.state==='completed'?`<form method="post" action="${undoAction(j.namespace)}">${hidden('planId',j.planId)}${providerField(j.namespace)}<button class="btn btn-secondary">Undo unused import</button></form>`:''}</li>`
  const legacy = (j:any) => `<li class="settings-row"><span class="row-main"><strong>${esc(j.namespace)}</strong><span class="muted">Approved by ${esc(j.approvedBy)} · ${timestamp(j.approvedAt)}</span><span class="muted">${esc(j.checkpoint)} of ${esc(j.total)} records</span><span class="mono flow-id">Job ${esc(j.id)}</span>${j.error?`<span>${esc(j.error)}</span>`:''}</span>${chip(j.state)}${j.state==='undone'?'':action(`/api/crank/imports/${j.id}/undo`,'Undo unused import',{},'secondary')}</li>`
  return `${workatoMoveIn}<section class="panel"><h2>Move from Zapier</h2>
  <p class="muted">Upload the classic workflow JSON from Zapier Team or Enterprise. Crank maps Catch Hook → JSON POST Zaps to inactive drafts and flags other Zaps for manual conversion. Remove private hook URLs and credentials before uploading.</p>
  <form method="post" action="/app/import/preview" enctype="multipart/form-data">
    <label>Zapier workflow export <input type="file" name="export" accept=".json,application/json" required></label>
    <button class="btn btn-primary">Plan Zapier import</button>
  </form></section>
  <section class="panel"><h2>Move from n8n</h2><p class="muted">Import supported multi-step graphs as inactive drafts. Review every manual conversion before publishing. Two-node Webhook → HTTP Request flows keep their human approval step. Credential references require fresh account binding; secret material is refused and source expressions are never executed.</p><p><a href="/fixtures/n8n-workflow.json" download>Download the documented-shape example</a>. Paste its JSON below. The example targets the local Operations inbox.</p><form method="post" action="/app/import/preview"><label>Workflow export JSON<textarea name="source" required rows="10" spellcheck="false"></textarea></label><button class="btn btn-primary">Upload and plan</button></form></section><section class="panel"><h2>Business imports</h2><p class="muted">${settings.businessKeys?'Run Edit Run Business can bring records in through this same door with grants it signs, only while this is on.':'This installation has no Run Edit Run Business key ring, so no grant can reach the door.'} Your own imports above work either way.</p><div class="settings-row"><span class="row-main"><strong>${settings.enabled?'On':'Off'}</strong>${settings.revokedKids.length?`<span class="muted">Revoked signing keys: ${esc(settings.revokedKids.join(', '))}</span>`:''}</span><form method="post" action="/app/import/settings">${hidden('enabled',String(!settings.enabled))}<button class="btn btn-secondary">${settings.enabled?'Turn off Business imports':'Turn on Business imports'}</button></form></div></section><section class="panel"><h2>Import history</h2>${list(entries.map(j=>j.authority==='door'?door(j):legacy(j)),'<div class="empty-state compact"><h3>No imports yet</h3><p>Uploading and planning change no data.</p></div>')}</section>`
}

/** The owner reviews counts, rejections, removed credentials and differences before approving this exact plan. */
export function previewView(plan:any, provider:ImportProvider = 'n8n') {
  const s = plan.summary, d = plan.differences
  const rejected = plan.rejected.map((r:any)=>`<li>${esc(r.sourceId)}: ${esc(r.reason)}</li>`)
  const supported = plan.diagnostics.filter((n:any)=>String(n.message ?? '').startsWith('Supported '))
  const notes = plan.diagnostics.filter((n:any)=>!supported.includes(n)).map((n:any)=>`<li><span class="mono">${esc(n.code)}</span> ${esc(n.sourceId ?? '')} ${esc(provider === 'zapier' ? [n.location?.pointer,n.field].filter(Boolean).join(' ') : n.field ?? n.location?.pointer ?? '')} ${esc(n.message ?? '')}</li>`)
  const mapped = supported.map((n:any)=>`<li>${esc(provider === 'zapier' ? n.sourceId : n.field ?? '')}: ${esc(n.message)}</li>`)
  return `<section class="panel import-review"><h2>Review before importing</h2><p>${esc(s.sourceRecords)} workflows in the upload: ${esc(s.created)} new, ${esc(s.updated)} replaced, ${esc(s.unchanged)} unchanged, ${esc(s.gone)} gone from the source.</p>
  ${rejected.length?`<h3>Rejected</h3>${list(rejected)}`:''}${notes.length?`<h3>${provider === 'zapier' ? 'Import notes' : 'Manual conversions'}</h3>${list(notes)}`:''}${mapped.length?`<details><summary>${provider === 'zapier' ? 'Mapped Zaps' : 'Supported fields'} (${esc(mapped.length)})</summary>${list(mapped)}</details>`:''}
  ${d.additions.length?`<h3>New drafts</h3>${list(d.additions.map((id:string)=>`<li class="mono">${esc(id)}</li>`))}`:''}
  ${provider === 'zapier' ? '<p class="muted">Drafts use Crank’s owner, timestamps and inactive state. Zapier account and owner IDs, timestamps, on/off and pause states, folders, descriptions, and file-level metadata stay in the source export. Unchanged Zaps keep their previous disposition. Zaps absent from this upload remain in Crank.</p>' : ''}
  <p class="notice">${provider === 'zapier'
    ? 'Review and test the inactive drafts with a sender that posts one JSON object per request. Other Catch Hook request shapes and methods need manual review. Use the new Crank webhook address when you switch senders. Zaps marked for manual conversion create no drafts.'
    : 'All imports remain inactive drafts. Review native workflow steps and explicitly publish them. The two-node flows require activation and human approval. Use the new Crank webhook address.'}</p>
  ${rejected.length?`<p class="notice">Resolve every manual conversion and upload the complete graph again.</p><form method="post" action="/app/import/undo">${hidden('planId',plan.planId)}${providerField(provider)}<button class="btn btn-secondary">Cancel plan</button></form></section>`:`<form method="post" action="/app/import/apply">${hidden('planId',plan.planId)}${providerField(provider)}${hidden('reviewedFingerprint',plan.fingerprint)}<p class="mono flow-id">Plan ${esc(plan.fingerprint)}</p><div class="actions"><button class="btn btn-primary">Approve this plan</button><button class="btn btn-secondary" formaction="/app/import/undo" formnovalidate>Cancel plan</button></div></form></section>`}`
}

export function workatoPreviewView(plan:any) {
  const workato = true
  const path = '/app/import/workato'
  const s = plan.summary, d = plan.differences
  const rejected = plan.rejected.map((r:any)=>`<li>${esc(r.sourceId)}: ${esc(r.reason)}</li>`)
  const supported = plan.diagnostics.filter((n:any)=>String(n.message ?? '').startsWith('Supported '))
  const notes = plan.diagnostics.filter((n:any)=>!supported.includes(n)).map((n:any)=>`<li><span class="mono">${esc(n.code)}</span> ${esc(n.sourceId ?? '')} ${esc(n.field ?? n.location?.pointer ?? '')} ${esc(n.message ?? '')}</li>`)
  const mapped = supported.map((n:any)=>`<li>${esc(n.field ?? '')}: ${esc(n.message)}</li>`)
  const names = new Map<string, string>(supported.map((n:any)=>[JSON.stringify([n.kind,n.sourceId]),n.field]))
  const draftNames = (ids: string[]) => list(ids.map(id=>`<li>${esc(names.get(id) ?? id)}</li>`))
  return `<section class="panel import-review"><h2>Review before importing</h2><p>${esc(s.sourceRecords)} ${workato?'Workato assets':'workflows'} in the upload: ${esc(s.created)} new, ${esc(s.updated)} replaced, ${esc(s.unchanged)} unchanged, ${esc(s.gone)} gone from the source.</p>
  ${rejected.length?`<h3>Rejected</h3>${list(rejected)}`:''}${notes.length?`<h3>${workato?'Import notes':'Manual conversions'}</h3>${list(notes)}`:''}${mapped.length?`<details${workato?' open':''}><summary>${workato?'Scheduled draft mappings':'Supported fields'} (${esc(mapped.length)})</summary>${list(mapped)}</details>`:''}
  ${d.additions.length?`<h3>New drafts</h3>${workato?draftNames(d.additions):list(d.additions.map((id:string)=>`<li class="mono">${esc(id)}</li>`))}`:''}
  ${workato&&d.replacements.length?`<h3>Drafts to replace</h3>${draftNames(d.replacements)}`:''}
  ${workato?'<p>Crank keeps supported recipe names, descriptions, schedules, concurrency and literal action inputs, including exact JSON request bodies. Recreate project folders, tags, access policies, editor schemas and display settings separately. Recipe version and timestamps, running state, step aliases and UUIDs, connection configuration and the original ZIP stay with the source.</p><p>Identical entries with the same recipe ID share one draft. Earlier drafts stay when a later upload omits them. Crank skips missed schedule occurrences and parses HTTP responses according to their content type.</p>':''}
  <p class="notice">${workato?'Review and explicitly publish the drafts in Crank to start their schedules. Recipes listed for manual conversion create no drafts.':'All imports remain inactive drafts. Review native workflow steps and explicitly publish them; two-node flows require activation and human approval. The original n8n webhook URL is not retained as a live endpoint.'}</p>
  ${rejected.length?`<p class="notice">Resolve every manual conversion and upload the complete graph again.</p><form method="post" action="${path}/undo">${hidden('planId',plan.planId)}<button class="btn btn-secondary">Cancel plan</button></form></section>`:`<form method="post" action="${path}/apply">${hidden('planId',plan.planId)}${hidden('reviewedFingerprint',plan.fingerprint)}<p class="mono flow-id">Plan ${esc(plan.fingerprint)}</p><div class="actions"><button class="btn btn-primary">Approve this plan</button><button class="btn btn-secondary" formaction="${path}/undo" formnovalidate>Cancel plan</button></div></form></section>`}`
}

export function appliedView(report:any, source = 'n8n') {
  const records = source === 'workato' ? 'Workato assets' : 'source workflows'
  const c = report.counts
  return `<section class="panel"><h2>Import applied</h2><p class="notice">${report.ok?`Reconciled: ${esc(c.sourceRecords)} ${records}; ${esc(c.nativeTargets)} native drafts verified.${c.explained?` Mapping explanations retained for ${esc(c.explained)} ${records}.`:''}`:'Reconciliation found differences. Review the history before activating anything.'}</p><a class="btn btn-secondary" href="/app/import">Back to move in</a></section>`
}

export function refusalView(body:any, provider:ImportProvider = 'n8n') {
  const where = body?.details?.row ? ` (record ${esc(body.details.row)}${body.details.pointer?` at ${esc(body.details.pointer)}`:''})` : ''
  const reason = provider === 'zapier' && body?.error === 'source_parser_failed'
    ? 'Choose a Zapier Team or Enterprise workflow export containing at least one Zap.'
    : body?.details?.reason ?? body?.error ?? 'Import refused'
  return `<p class="notice">${esc(reason)}${where}</p><p class="muted mono">${esc(body?.error ?? '')}</p><p>Check import history for the plan’s current state.</p><a href="/app/import">Back to move in</a>`
}

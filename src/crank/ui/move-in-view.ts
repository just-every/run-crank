import { action, chip, esc, hidden, timestamp } from './document'
import type { previewZapierDrafts } from '../zapier'

const list = (items:string[], empty='') => items.length ? `<ul class="list">${items.join('')}</ul>` : empty
const hookField = (field:string) => field.replace(/^trigger\.body\./,'')

function zapierDraftView(draft:ReturnType<typeof previewZapierDrafts>[number]) {
  const rules = draft.rules.map(group=>group.map(rule=>{
    const operand = (rule.value as {$literal:string}).$literal
    return `<code>${esc(hookField(rule.field))}</code> ${rule.op==='text.equals'?'equals':'contains'} <code>${esc(JSON.stringify(operand))}</code>`
  }).join(' and '))
  const fields = Object.entries(draft.fields).map(([key,mapping])=>`<li><code>${esc(key)}</code> ← <code>${esc(mapping.$ref ? hookField(mapping.$ref) : JSON.stringify(mapping.$literal))}</code></li>`)
  return `<li style="overflow-wrap:anywhere"><strong>${esc(draft.name)}</strong>
  <p>Filter (case-insensitive)</p>${list(rules.map((rule,index)=>`<li>${index?'or ':''}${rule}</li>`))}
  <p>POST <code>${esc(draft.url)}</code></p>${list(fields)}
  ${draft.outcome?`<p>${esc(draft.outcome)}</p>`:''}
  ${draft.body?`<p>Sample JSON POST body</p><pre style="white-space:pre-wrap">${esc(JSON.stringify(draft.body,null,2))}</pre>`:''}
  ${draft.omitted?.length?`<p>Fields missing from this sample: ${esc(draft.omitted.join(', '))}.</p>`:''}</li>`
}

/** Move in: one door for every import, plus history from either authority. */
export function importView(entries:any[], settings:{enabled:boolean;revokedKids:string[];businessKeys:boolean}) {
  const door = (j:any) => `<li class="settings-row"><span class="row-main"><strong>${esc(j.namespace==='zapier'?'Zapier':j.namespace)}</strong><span class="muted">${esc(j.caption)}</span><span class="mono flow-id">Plan ${esc(j.planId)}</span>${j.error?`<span>${esc(j.error)}</span>`:''}</span>${chip(j.state)}${j.state==='completed'?`<form method="post" action="/app/import/undo">${hidden('planId',j.planId)}${hidden('importSource',j.namespace)}<button class="btn btn-secondary">Undo unused import</button></form>`:''}</li>`
  const legacy = (j:any) => `<li class="settings-row"><span class="row-main"><strong>${esc(j.namespace)}</strong><span class="muted">Approved by ${esc(j.approvedBy)} · ${timestamp(j.approvedAt)}</span><span class="muted">${esc(j.checkpoint)} of ${esc(j.total)} records</span><span class="mono flow-id">Job ${esc(j.id)}</span>${j.error?`<span>${esc(j.error)}</span>`:''}</span>${chip(j.state)}${j.state==='undone'?'':action(`/api/crank/imports/${j.id}/undo`,'Undo unused import',{},'secondary')}</li>`
  return `<section class="panel"><h2>Move from Zapier</h2><p class="muted">Preview a Catch Hook → Filter → JSON POST Zap. Paste a Zapier JSON export from a Team or Enterprise account. Other steps and settings appear in the review as manual conversions.</p>
  <p><a href="/fixtures/zapier-zap.json" download>Download a synthetic Zapier example</a>. Try it on a local installation with the sample body <code>{"lead":{"status":"qualified"}}</code>.</p>
  <form method="post" action="/app/import/preview">${hidden('importSource','zapier')}
  <label>Zapier export JSON<textarea name="source" required rows="10" spellcheck="false"></textarea></label>
  <label>Catch Hook body JSON (optional)<textarea name="sample" rows="3" spellcheck="false"></textarea></label>
  <button class="btn btn-primary">Preview Zapier import</button></form></section>
  <section class="panel"><h2>Move from n8n</h2><p class="muted">Import supported multi-step graphs as inactive drafts. Review every manual conversion before publishing. Two-node Webhook → HTTP Request flows keep their human approval step. Credential references require fresh account binding; secret material is refused and source expressions are never executed.</p><p><a href="/fixtures/n8n-workflow.json" download>Download the documented-shape example</a>. Paste its JSON below. The example targets the local Operations inbox.</p><form method="post" action="/app/import/preview"><label>Workflow export JSON<textarea name="source" required rows="10" spellcheck="false"></textarea></label><button class="btn btn-primary">Upload and plan</button></form></section><section class="panel"><h2>Business imports</h2><p class="muted">${settings.businessKeys?'Run Edit Run Business can bring records in through this same door with grants it signs, only while this is on.':'This installation has no Run Edit Run Business key ring, so no grant can reach the door.'} Your own imports above work either way.</p><div class="settings-row"><span class="row-main"><strong>${settings.enabled?'On':'Off'}</strong>${settings.revokedKids.length?`<span class="muted">Revoked signing keys: ${esc(settings.revokedKids.join(', '))}</span>`:''}</span><form method="post" action="/app/import/settings">${hidden('enabled',String(!settings.enabled))}<button class="btn btn-secondary">${settings.enabled?'Turn off Business imports':'Turn on Business imports'}</button></form></div></section><section class="panel"><h2>Import history</h2>${list(entries.map(j=>j.authority==='door'?door(j):legacy(j)),'<div class="empty-state compact"><h3>No imports yet</h3><p>Uploading and planning change no data.</p></div>')}</section>`
}

/** The owner reviews counts, rejections, removed credentials and differences before approving this exact plan. */
export function previewView(plan:any, source:string, drafts:ReturnType<typeof previewZapierDrafts>) {
  const s = plan.summary, d = plan.differences
  const rejected = plan.rejected.map((r:any)=>`<li>${esc(r.sourceId)}: ${esc(r.reason)}</li>`)
  const supported = plan.diagnostics.filter((n:any)=>String(n.message ?? '').startsWith('Supported '))
  const retained = plan.diagnostics.filter((n:any)=>/^(Export timestamp|Source activation|Empty source metadata)/.test(n.message))
  const note = (n:any)=>`<li><span class="mono">${esc(n.code)}</span> ${esc(n.sourceId ?? '')} ${esc(n.field ?? n.location?.pointer ?? '')} ${esc(n.message ?? '')}</li>`
  const notes = plan.diagnostics.filter((n:any)=>!supported.includes(n) && !retained.includes(n)).map(note)
  const mapped = supported.map((n:any)=>`<li>${esc(n.field ?? '')}: ${esc(n.message)}</li>`)
  const fields = hidden('planId',plan.planId) + hidden('importSource',source)
  const zapier = source==='zapier'
  return `<section class="panel import-review"><h2>Review before importing</h2><p>${esc(s.sourceRecords)} workflows in the upload: ${esc(s.created)} new, ${esc(s.updated)} replaced, ${esc(s.unchanged)} unchanged, ${esc(s.gone)} gone from the source.</p>
  ${rejected.length?`<h3>Rejected</h3>${list(rejected)}`:''}${notes.length?`<h3>Manual conversions</h3>${list(notes)}`:''}${retained.length?`<h3>Source metadata</h3>${list(retained.map(note))}`:''}${mapped.length?(zapier?`<h3>Mapped Zapier steps</h3>${list(mapped)}`:`<details><summary>Supported fields (${esc(mapped.length)})</summary>${list(mapped)}</details>`):''}
  ${drafts.length?`<h3>Zapier draft review</h3><p class="muted">Preview sends no HTTP requests. Go back and replace the sample body to try another input.</p>${list(drafts.map(zapierDraftView))}`:''}
  ${d.additions.length?`<h3>New drafts</h3>${list(d.additions.map((id:string)=>`<li class="mono">${esc(id)}</li>`))}`:''}
  <p class="notice">${zapier?'Approval saves inactive drafts. Review the destination in Flows and explicitly publish before setting up a new Crank webhook.':'All imports remain inactive drafts. Review native workflow steps and explicitly publish them; two-node flows require activation and human approval. The original n8n webhook URL is not retained as a live endpoint.'}</p>
  ${rejected.length?`<p class="notice">Cancel this plan, resolve the manual conversions and upload the complete graph again.</p><form method="post" action="/app/import/undo">${fields}<button class="btn btn-secondary">Cancel plan</button></form></section>`:`<form method="post" action="/app/import/apply">${fields}${hidden('reviewedFingerprint',plan.fingerprint)}<p class="mono flow-id">Plan ${esc(plan.fingerprint)}</p><div class="actions"><button class="btn btn-primary">Approve this plan</button><button class="btn btn-secondary" formaction="/app/import/undo" formnovalidate>Cancel plan</button></div></form></section>`}`
}

export function appliedView(report:any, source:string) {
  const c = report.counts
  return `<section class="panel"><h2>Import applied</h2><p class="notice">${report.ok?`Reconciled: ${esc(c.sourceRecords)} source workflows; ${esc(c.nativeTargets)} native drafts verified.${c.explained?` Mapping explanations retained for ${esc(c.explained)} source workflows.`:''}`:'Reconciliation found differences. Review the history before activating anything.'}</p><div class="actions">${source==='zapier'&&report.ok?'<a class="btn btn-primary" href="/app">Open Flows</a>':''}<a class="btn btn-secondary" href="/app/import">Back to move in</a></div></section>`
}

export function refusalView(body:any) {
  const where = body?.details?.row ? ` (record ${esc(body.details.row)}${body.details.pointer?` at ${esc(body.details.pointer)}`:''})` : ''
  return `<p class="notice">${esc(body?.details?.reason ?? body?.error ?? 'Import refused')}${where}</p><p class="muted mono">${esc(body?.error ?? '')}</p><p>No success was reported and no data changed.</p><a href="/app/import">Back to move in</a>`
}

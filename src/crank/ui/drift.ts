import { action, esc, hidden, json, timestamp } from './document'
import { costInputs } from './usage'
import type { DriftRename } from '../agents/drift-step'
import type { listDrift } from '../agents/drift-store'
const reviewLink=(id:string)=>'/app/drift/'+encodeURIComponent(id)
const start=(path:string,back:string)=>`<form method="post" action="/app/action">${hidden('path',path)}${hidden('return_to',back)}`

const renameLabel=(change:DriftRename)=>`${esc(change.from)} → ${esc(change.to)} (${esc(change.type)})`

export function driftListView(workflow:{id:string;name:string},data:Awaited<ReturnType<typeof listDrift>>) {
 const back='/app/workflows/'+workflow.id+'/drift'
 const {incidents,proposals}=data
 const rows=incidents.map(i=>{
  let controls=''
  if(i.state==='open'&&i.kind==='schema') {
   const changes=i.changelog??[], labels=[...new Set(changes.map(renameLabel))]
   const draft=proposals.find(p=>p.drafted_from_changelog && p.version_id===i.version_id && p.step_id===i.path
     && p.source_before===i.field && ['proposed','testing','tested','approving'].includes(p.status))
   const evidence=labels.length?`<details open><summary>Provider changelog</summary><ul>${labels.map(label=>`<li>${label}</li>`).join('')}</ul></details>`:''
   if(draft&&draft.source_after===i.changelog_replacement) controls=`${evidence}<p><a href="${esc(reviewLink(draft.id))}">Review the changelog draft</a></p>`
   else {
    const options=Object.entries(JSON.parse(i.schema_json)).filter(([field,type])=>field!==i.field&&type===i.expected_type)
    const conflict=labels.length>1?'The changelog gives conflicting replacements.':draft&&i.changelog_replacement?'This changelog names a different replacement from the existing draft.':''
    controls=`${evidence}${conflict?`<p>${conflict} Choose the field with equivalent business meaning.</p>`:''}
      ${start('/api/crank/drift',back)}${hidden('incident_id',i.id)}<label>Equivalent replacement field<select name="source_after" required><option value="">Choose a field with the same business meaning</option>
      ${options.map(([field])=>`<option value="${esc(field)}">${esc(field)}</option>`).join('')}</select></label><button class="btn btn-secondary">Propose mapping repair</button></form>`
   }
  }
  if(i.state==='open'&&i.kind==='permission') controls=`${action('/api/crank/drift/incidents/'+i.id+'/recheck','Recheck restored read permission',{return_to:back})}<details><summary>Review requested scopes</summary>${start('/api/crank/drift',back)}${hidden('incident_id',i.id)}${hidden('kind','scope')}<label>Requested provider scopes (JSON list)<textarea name="scopes" required rows="3"></textarea></label><button class="btn btn-secondary">Prepare scope choice</button></form></details>`
  return `<article class="history-item"><h3>${i.kind==='schema'?'Changed field':'Changed permission'} · ${esc(i.state)}</h3><p><a href="/app/workflow-runs/${esc(i.run_id)}">Inspect affected run</a> · ${esc(i.path)}${i.field?' · '+esc(i.field):''}</p>${controls}</article>`
 })
 return `<p class="back-link"><a href="/app/workflows/${esc(workflow.id)}">← ${esc(workflow.name)}</a></p><section class="panel"><h2>Detected provider changes</h2>${rows.join('')||'<p>No provider changes detected for this workflow.</p>'}</section>
 <section class="panel"><h2>Versioned repair proposals</h2><ul class="list">${proposals.map(p=>`<li><a href="${esc(reviewLink(p.id))}">${p.kind==='mapping'?esc(p.source_before)+' → '+esc(p.source_after):'Requested permission change'}</a> · ${esc(p.status)}${p.drafted_from_changelog?' · Drafted from provider changelog':''} · ${timestamp(p.created_at)}</li>`).join('')||'<li>No proposals yet.</li>'}</ul></section>`
}
export function driftReviewView(data:any,connections:any[]) {
 const p=data.proposal,back=reviewLink(p.id),path='/api/crank/drift/'+p.id,sourceConnections=[...new Set(data.before.steps.flatMap((s:any)=>s.connection_id?[s.connection_id]:[]))] as string[]
 const statusText=p.status==='approved'?'The tested mapping is published. Held work has been released under its approved authority.':p.status==='rolled_back'?'The previous mapping is restored and production writes are held for review.':p.status==='inactive'?'This imported review is inactive. Reconnect providers and prepare a fresh review before deployment.':'Production writes remain held until an approved tested repair or explicit permission recovery.'
 const ready=p.status==='tested'&&data.cases.length===20&&data.cases.every((c:any)=>c.result==='succeeded'&&!c.expired)
 return `<p class="back-link"><a href="/app/workflows/${esc(p.workflow_id)}/drift">← Provider drift</a></p><section class="panel"><h2>${p.kind==='mapping'?'Review mapping repair':'Review requested scopes'}</h2><p>Status: ${esc(p.status)}. ${esc(statusText)}</p>${p.kind==='mapping'?`<dl class="facts"><dt>Business field</dt><dd>${esc(p.field)}</dd><dt>Previous source</dt><dd>${esc(p.source_before)}</dd><dt>Proposed source</dt><dd>${esc(p.source_after)}</dd></dl><p>${esc(data.business_meaning)}</p>`:`<p>New scopes require fresh provider consent and an exact new grant. This review cannot grant them.</p><pre>${json(data.new_scopes)}</pre>`}<details${data.drafted_from_changelog?' open':''}><summary>Observed schema and provider changelog</summary>${data.drafted_from_changelog?`<p>Crank drafted this repair from the <a href="/app/workflow-runs/${esc(data.provider_evidence.source_run_id)}">affected run's provider changelog</a>.</p>`:''}<pre>${json(data.provider_evidence)}</pre></details><details><summary>Exact versioned change</summary><pre>${json(data.changed_fields)}</pre></details>${['proposed','tested'].includes(p.status)?action(path+'/reject',p.kind==='scope'?'Reject new scope':'Reject repair',{digest:data.digest,return_to:back},'danger'):''}</section>
 <section class="panel"><h2>Retained sandbox results</h2><p>${data.cases.length} of 20 retained source runs. Every result must pass before approval.</p>${data.cases.length?`<ul class="list">${data.cases.map((c:any)=>`<li class="history-item"><a href="/app/workflow-runs/${esc(c.source_run_id)}">Source ${esc(c.source_run_id.slice(0,8))}</a> → ${c.test_run_id?`<a href="/app/workflow-runs/${esc(c.test_run_id)}">Sandbox ${esc(c.result)}</a>`:'Not run'}${c.expired?' · expired':''}</li>`).join('')}</ul>`:''}${p.kind==='mapping'&&p.status==='proposed'?`${start(path+'/test',back)}${hidden('digest',data.digest)}${sourceConnections.map(id=>{const source=connections.find(c=>c.id===id);return `<label>Sandbox account for ${esc(source?.label??id)}<select name="binding_${esc(id)}" required><option value="">Choose an authorized test account</option>${connections.filter(c=>c.app===source?.app&&c.purpose==='test'&&c.environment==='sandbox'&&c.status==='active').map(c=>`<option value="${esc(c.id)}">${esc(c.label)} · ${esc(c.account_name)}</option>`).join('')}</select></label>`}).join('')}<button class="btn btn-primary">Replay retained cases</button></form>`:''}${p.status==='testing'?action(path+'/results','Refresh sandbox results',{return_to:back}):''}</section>
 ${ready?`<section class="panel"><h2>Approve and resume held work</h2>${start(path+'/approve',back)}${hidden('digest',data.digest)}<label><span><input type="checkbox" name="business_meaning_confirmed" value="true" required> The replacement field has the same business meaning.</span></label><details open><summary>Reviewed USD estimates</summary>${costInputs(null)}</details><button class="btn btn-primary">Approve mapping and resume</button></form></section>`:''}
 ${p.status==='approved'?`<section class="panel"><h2>Repair deployed</h2><p>Completed checkpoints retain their original identities. Pending work uses the approved mapping.</p><ul>${data.continuations.map((c:any)=>`<li><a href="/app/workflow-runs/${esc(c.run_id)}">Inspect continued run ${esc(c.run_id.slice(0,8))}</a></li>`).join('')}</ul>${action(path+'/rollback','Roll back mapping and hold writes',{digest:data.digest,return_to:back},'danger')}</section>`:''}`
}

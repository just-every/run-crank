import { action, chip, esc, hidden, timestamp } from './document'
import { causeHtml } from './failure'
import { tile } from './editor/canvas'
import { appOf, type Connection } from './editor/model'
import { RUN_STATE, duration, runListCells } from './editor/runs'
import type { Graph } from '../engine/graph'
import { icon } from './icons'

const STATUS: Record<string, string> = { published: 'Live', paused: 'Paused', draft: 'Draft' }
const EXAMPLE = JSON.stringify({ trigger: { type: 'manual', name: 'Started by hand' }, steps: [{ id: 'only_paid', type: 'filter', name: 'Paid orders only', when: [[{ field: 'trigger.input.status', op: 'text.equals', value: 'paid' }]] }] }, null, 2)

function workflowRow(w: any, connections: Connection[]) {
  const trigger = appOf({ path: 'trigger', step: null, trigger: { type: w.trigger ?? 'manual' } }, connections)
  return `<li><a class="list-row" href="/app/workflows/${esc(w.id)}">${tile(trigger)}<span class="row-main"><strong>${esc(w.name)}</strong><span class="muted">${esc(w.description || `${trigger.title} trigger`)}</span></span>${w.folder ? `<span class="row-meta">${esc(w.folder)}</span>` : ''}<span class="pill" data-state="${w.status === 'published' ? 'live' : w.status}"><span class="pill-dot"></span>${STATUS[w.status] ?? w.status}</span>${icon('chevron', 'icon row-chevron')}</a></li>`
}

export function flowsView(state: any, target: string, workflows: any[], connections: Connection[], params = new URLSearchParams()) {
  const owner = state.actor.role === 'owner', prepare = ['owner', 'admin'].includes(state.actor.role)
  const flows = [...state.flows].sort((a: any, b: any) => Number(b.status === 'active') - Number(a.status === 'active'))
  const filtered = Boolean(params.get('q') || params.get('folder'))
  const workflowList = workflows.length
    ? `<ul class="list">${workflows.map(w => workflowRow(w, connections)).join('')}</ul>`
    : `<div class="empty-state compact">${icon('flows', 'icon empty-icon')}<h3>${filtered ? 'No matching workflows' : 'No workflows yet'}</h3><p>${filtered ? 'Try another name or folder.' : 'A workflow connects a trigger to steps, paths and optional approvals.'}</p></div>`
  return `<section class="panel workflow-library" aria-labelledby="workflows-title">
    <div class="panel-head"><h2 id="workflows-title">Workflows <span class="library-count">${workflows.length}</span></h2>
      <form method="get" action="/app" class="run-filters" role="search">
        <label class="search-field">${icon('search')}<span class="sr-only">Search workflows</span><input type="search" name="q" value="${esc(params.get('q'))}" placeholder="Search by name or description"></label>
        <label><span class="sr-only">Folder</span><input name="folder" value="${esc(params.get('folder'))}" placeholder="Any folder"></label>
        <button class="btn btn-secondary">Find workflows</button>${filtered ? '<a href="/app">Clear filters</a>' : ''}
      </form>
    </div>${workflowList}
  </section>
  ${prepare ? `<section class="panel workflow-start" aria-labelledby="start-title">
    <h2 id="start-title">${icon('flows')}What do you want to automate?</h2>
    <p class="muted" id="draft-help">Name your workflow to start a manual draft. You’ll add the steps in the editor.</p>
    <form method="post" action="/app/workflows/create">
      <label><span class="sr-only">Workflow name</span><input name="name" required maxlength="200" aria-describedby="draft-help" placeholder="Workflow name, e.g. Route new leads"></label>
      <button class="btn btn-primary">${icon('plus')}Create manual workflow</button>
      <details class="draft-options"><summary>Add a description or folder</summary>
        <div class="grid"><label>Description<input name="description" maxlength="2000" placeholder="What should happen?"></label>
        <label>Folder<input name="folder" maxlength="100"></label></div>
      </details>
    </form>
    <details class="graph-import"><summary>Advanced graph import</summary><form method="post" action="/app/action">${hidden('path', '/api/crank/workflows')}
    <div class="grid"><label>Workflow name<input name="name" required maxlength="200" placeholder="Paid orders to the team"></label><label>Description<input name="description" maxlength="2000" placeholder="What this workflow does, in one line"></label></div>
    <label>Workflow graph (JSON)<textarea name="graph" required rows="10" spellcheck="false">${esc(EXAMPLE)}</textarea></label>
    <p class="form-help">Drafts are validated on save and authorize nothing until an owner publishes them. Step types and limits are in the API reference.</p><button class="btn btn-primary">Create draft workflow</button></form></details></section>` : ''}
  <section class="approval-library" aria-labelledby="flows-title">
    <div class="panel-head"><h2 id="flows-title">Approval flows <span class="library-count">${flows.length}</span></h2>
      <p class="muted">Each event waits for an owner’s approval before delivery to one HTTP destination.</p>
    </div>
    ${owner && flows.length ? '<p class="form-help">Activation requires an owner quote for orchestration, connectors, models and executors.</p>' : ''}
    ${flows.length ? `<ul class="approval-grid">${flows.map((f: any) => `<li class="panel flow-row">
      <div class="panel-head"><h3>${esc(f.name)}</h3>${chip(f.status)}</div>
      <div class="approval-route">
        <span>${icon('hook')}<span class="sr-only">From </span>${esc(f.source_app)}</span>${icon('chevron')}
        <span>${icon('approval')}Human approval</span>${icon('chevron')}
        <span>${icon('http')}<span class="sr-only">To </span>${esc(f.destination_app)}</span>
      </div>
      <details class="flow-details"><summary>Delivery details</summary><div class="mono flow-url">${esc(f.target_url)}</div><div class="flow-id">Flow ID <code>${esc(f.id)}</code></div></details>
      ${owner ? `<p class="form-help"><a href="/app/operations?workflow=${esc(f.id)}#usage">Review estimate and budget</a></p>` : ''}
      <div class="flow-controls">${owner ? action(`/api/crank/flows/${f.id}/${f.status === 'active' ? 'pause' : 'activate'}`, f.status === 'active' ? 'Pause flow' : 'Activate flow', {}, 'secondary', 'btn-small') : ''}<a class="btn btn-secondary btn-small" href="/app/runs?flow=${esc(f.id)}">View runs</a></div>
      ${f.status === 'active' && prepare ? `<details class="inline-disclosure"><summary>Prepare a run</summary><form method="post" action="/app/action">${hidden('path', `/api/crank/flows/${f.id}/runs`)}
        <div class="grid"><label>Event ID<input name="event_id" required maxlength="128" placeholder="ticket-1042"></label><label>Event input (JSON object)<textarea name="input" required rows="3" placeholder='{"customer":"Harbor Workshop","task":"Book a callback"}'></textarea></label></div>
        <button class="btn btn-primary">Prepare for approval</button></form></details>` : ''}
    </li>`).join('')}</ul>` : `<div class="empty-state">${icon('approval', 'icon empty-icon')}<h3>No flows yet</h3>${prepare ? '<p>Create your first flow below. Start the Operations inbox from the README for a local destination.</p>' : ''}</div>`}</section>
  ${prepare ? `<details class="panel disclosure"${flows.length ? '' : ' open'}><summary><h2>Create a flow</h2><span class="muted">One event, one HTTP destination, an owner’s approval</span></summary><form method="post" action="/app/action">${hidden('path', '/api/crank/flows')}
    <div class="grid"><label>Flow name<input name="name" required maxlength="100" placeholder="Support follow-up"></label><label>Source app<input name="source_app" required maxlength="100" placeholder="Support desk"></label><label>Destination app<input name="destination_app" required maxlength="100" placeholder="Operations inbox"></label><label>Destination URL<input name="target_url" type="url" required value="${esc(target)}/events"></label></div>
    <p class="form-help">Activation requires an owner. The destination must preserve Idempotency-Key and acknowledge it in its response.</p><button class="btn btn-primary">Create draft flow</button>
  </form></details>` : ''}`
}

type Live = { graph: Graph; number: number }
const cellText = (v: { text: string; by?: number } | undefined) => !v ? '<span class="muted">—</span>' : v.by ? `<span title="Read with version ${v.by}’s mapping; this run’s version could not read it">${esc(v.text)}</span>` : esc(v.text)
/** The most common label among the rows' values, so a list of mixed workflows still names its column. */
const heading = (values: ({ label: string } | undefined)[], fallback: string) => {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v.label, (counts.get(v.label) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback
}

export function runsView(state: any, flow: string | null, wf: { runs: any[]; next: string | null; workflows: any[]; q: string; status: string; workflow: string; graphs: Map<string, Graph>; live: Map<string, Live>; params: URLSearchParams }) {
  const rows = state.runs.filter((r: any) => !flow || r.flow_id === flow).sort((a: any, b: any) => Number(b.state === 'pending') - Number(a.state === 'pending'))
  const names = new Map(wf.workflows.map(w => [w.id, w.name]))
  const statuses = ['', 'succeeded', 'failed', 'uncertain', 'queued', 'running', 'awaiting_approval', 'waiting', 'paused', 'stopped_by_filter', 'stopped_by_search', 'cancelled', 'rejected', 'business_complete']
  const search = `<form class="run-filters" id="run-search" method="get" action="/app/runs" role="search"><label class="search-field">${icon('search')}<span class="sr-only">Search runs</span><input type="search" name="q" value="${esc(wf.q)}" placeholder="Search runs, customers or errors"></label><label><span class="sr-only">Workflow</span><select name="workflow"><option value="">All workflows</option>${wf.workflows.map(w => `<option value="${esc(w.id)}"${wf.workflow === w.id ? ' selected' : ''}>${esc(w.name)}</option>`).join('')}</select></label><label><span class="sr-only">Status</span><select name="status">${statuses.map(s => `<option value="${s}"${wf.status === s ? ' selected' : ''}>${s ? esc(RUN_STATE[s]) : 'All statuses'}</option>`).join('')}</select></label><label>Business key<input name="business_key" value="${esc(wf.params.get('business_key') ?? '')}"></label><label>From<input name="from" type="date" value="${esc(wf.params.get('from') ?? '')}"></label><label>Through<input name="to" type="date" value="${esc(wf.params.get('to') ?? '')}"></label><label>Error category<input name="error" value="${esc(wf.params.get('error') ?? '')}"></label><button class="btn btn-secondary">Search</button></form>`
  // Each run leads with what its own version declares (Customer and Amount on the demo flow); a run
  // with no such column leads with its workflow, and one with no amount shows its run ID in that place,
  // so phone rows stay tellable apart.
  const cells = wf.runs.map(r => runListCells(r, wf.graphs.get(r.version_id), wf.live.get(r.workflow_id) ?? null))
  const mixed = [
    { label: 'Customer', numeric: false, values: cells.map(c => c.lead) },
    { label: 'Amount', numeric: true, values: cells.map(c => c.amount) },
  ]
  const columns = wf.workflow
    ? [...new Set(cells.flatMap(c => c.values.map(v => v.label)))].map(label => {
        const values = cells.map(c => c.values.find(v => v.label === label))
        return { label, values, numeric: values.every(v => !v || v.numeric) }
      })
    : mixed.filter(c => c.values.some(Boolean)).map(c => ({ ...c, label: heading(c.values, c.label) }))
  const workflowRuns = wf.runs.length ? `<div class="table-scroll"><table class="runs-table compact-rows"><thead><tr><th>Run</th><th>Workflow</th>${columns.map(c => `<th${c.numeric ? ' class="num"' : ''}>${esc(c.label)}</th>`).join('')}<th>Duration</th><th>Received</th><th>Status</th><th><span class="sr-only">Open</span></th></tr></thead><tbody>${wf.runs.map((r, i) => { const { lead, amount } = cells[i]
    const dataCells = columns.map(c => {
      const cell = c.values[i]
      let kind = 'cell-aside'
      if (cell) {
        if (cell === lead) kind = 'cell-lead'
        else if (cell === amount) kind = 'cell-amount'
        else kind = 'cell-field'
      }
      return `<td class="${c.numeric ? 'num ' : ''}${kind}" data-label="${esc(cell?.label ?? c.label)}">${cellText(cell)}</td>`
    }).join('')
    return `<tr><td class="${amount ? 'cell-aside' : 'cell-amount'}" data-label="Run"><a class="mono" href="/app/workflow-runs/${esc(r.id)}">${esc(r.id.slice(0, 8))}</a></td><td class="${lead ? 'cell-aside' : 'cell-lead'}" data-label="Workflow">${esc(names.get(r.workflow_id) ?? r.workflow_id)}</td>${dataCells}<td class="cell-aside" data-label="Duration">${duration(r.received_at, r.finished_at)}</td><td class="cell-time" data-label="Received">${timestamp(r.received_at)}</td><td class="run-status" data-label="Status"><span class="status" data-tone="${r.status === 'succeeded' ? 'good' : r.status === 'failed' || r.status === 'rejected' ? 'bad' : ['awaiting_approval', 'waiting', 'paused', 'queued', 'running'].includes(r.status) ? 'wait' : 'quiet'}">${r.mode === 'test' ? 'Test · ' : ''}${esc(r.mode === 'test' && r.status === 'awaiting_approval' ? 'Approval' : RUN_STATE[r.status] ?? r.status)}</span>${r.error?.message ? `<small>${causeHtml(r.error, null)}</small>` : ''}</td><td class="cell-open"><a class="row-open control-tooltip" href="/app/workflow-runs/${esc(r.id)}" aria-label="Open run ${esc(r.id.slice(0, 8))}" aria-describedby="run-tooltip-${esc(r.id)}"><span class="control-tooltip-label" role="tooltip" id="run-tooltip-${esc(r.id)}">Open run</span>${icon('chevron')}</a></td></tr>` }).join('')}</tbody></table></div>${wf.next ? `<a class="strip-more" href="/app/runs?${esc(new URLSearchParams([...wf.params.entries()].filter(([key]) => key !== 'before').concat([['before',wf.next]])).toString())}">Older runs</a>` : ''}`
    : `<div class="empty-state compact"><h3>${wf.q || wf.status || wf.workflow ? 'No runs match this search' : 'No workflow runs yet'}</h3><p>${wf.q || wf.status || wf.workflow ? 'Change the search or clear a filter.' : 'Publish a workflow; its runs appear here as events arrive.'}</p></div>`
  return `<section class="panel" aria-labelledby="wf-runs-title"><div class="panel-head"><h2 id="wf-runs-title">Workflow runs</h2>${search}</div>${workflowRuns}</section>
  <section class="panel" aria-labelledby="approval-runs-title"><div class="panel-head"><h2 id="approval-runs-title">Approval flow runs</h2><span class="muted">Review inputs, approve an action, then follow its delivery. Failed delivery may be replayed once.</span></div>${rows.length ? `<ul class="list">${rows.map((r: any) => `<li><a class="list-row" href="/app/runs/${esc(r.id)}">${tile({ tile: 'tool', glyph: r.state === 'pending' ? 'clock' : 'approval' })}<span class="row-main"><strong>${esc(r.event_id ?? 'Restricted run')}</strong><span class="muted">${r.payload === 'restricted' ? 'Details restricted for your role' : `${esc(r.source_app)} → ${esc(r.destination_app)}`}</span></span><span class="row-meta">${timestamp(r.created_at)} · ${r.replay_count ? 'Replay used' : r.state === 'failed' ? 'One replay available' : r.state === 'pending' || r.state === 'running' ? 'Awaiting outcome' : 'Delivery closed'}</span>${chip(r.state)}${icon('chevron', 'icon row-chevron')}</a></li>`).join('')}</ul>` : `<div class="empty-state compact"><h3>No runs yet</h3><p>Activate a flow, then prepare its first event from the Flows page.</p><a class="btn btn-secondary" href="/app">Open flows</a></div>`}</section>`
}

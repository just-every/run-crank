import { id } from '../model'
import type { presentState, Table } from '../tables/state'
import { action, chip, esc, hidden } from './document'

export function tablesView(tables: Table[]) {
  const list = tables.length ? `<ul>${tables.map(table =>
    `<li><a href="/app/tables/${encodeURIComponent(table.id)}">${esc(table.name)}</a> ${chip(table.active ? 'active' : 'paused')}</li>`).join('')}</ul>` : '<p>No operational tables yet.</p>'
  return `<section class="panel"><h2>Operational tables</h2>${list}</section>
    <section class="panel"><h2>Create an operational table</h2>
    <form method="post" action="/app/action">
      ${hidden('path', '/api/crank/tables')}
      <label>Table name<input name="name" required maxlength="100"></label>
      <label><input type="checkbox" name="confirm" value="OPERATIONAL_NUMBERS_ONLY" required> I will store only non-sensitive operational numbers and lists of numbers.</label>
      <button class="btn btn-primary">Create table</button>
    </form></section>`
}

type Choice = { id: string; name: string; runnable: number }
type Snapshot = { table: Table; records: ReturnType<typeof presentState>[]; digest: string }

export function tableView({ table, records, digest }: Snapshot, choices: Choice[], ownerId: string) {
  const path = '/api/crank/tables/' + encodeURIComponent(table.id)
  const back = '/app/tables/' + encodeURIComponent(table.id)
  const active = table.active === 1 && table.owner_id === ownerId
  const workflow = choices.find(choice => choice.id === table.row_workflow_id)
  const canRun = active && workflow?.runnable === 1
  const workflowForm = active ? `<form method="post" action="/app/action">
      ${hidden('path', path + '/workflow')}${hidden('return_to', back)}
      <label>Workflow for the row button<select name="workflow_id">
        <option value="">No workflow</option>
        ${table.row_workflow_id && !workflow ? `<option value="${esc(table.row_workflow_id)}" selected disabled>Unavailable workflow</option>` : ''}
        ${choices.map(choice => `<option value="${esc(choice.id)}"${choice.id === table.row_workflow_id ? ' selected' : ''}${choice.runnable ? '' : ' disabled'}>${esc(choice.name)}${choice.runnable ? '' : ' (unavailable)'}</option>`).join('')}
      </select></label>
      <p class="form-help">The published workflow receives the selected record as <code>trigger.input</code>.</p>
      <button class="btn btn-primary">Save workflow</button>
    </form>` : ''
  const status = table.active
    ? action(path + '/pause', 'Pause table', { return_to: back }, 'secondary')
    : action(path + '/adopt', 'Adopt and activate table', { digest, confirm: 'ADOPT_OPERATIONAL_STATE', return_to: back }, 'secondary')
  const rows = records.map(record => {
    const run = canRun ? action(path + '/records/' + encodeURIComponent(record.key) + '/run', 'Run workflow', {
      workflow_id: workflow.id, click_id: id(), return_to: back,
    }, 'secondary') : ''
    return `<tr><th scope="row">${esc(record.key)}</th><td>${esc(JSON.stringify(record.value))}</td><td>${esc(record.revision)}</td><td>${run}</td></tr>`
  }).join('')
  return `<section class="panel"><h2>Table workflow</h2>
    <p>${chip(table.active ? 'active' : 'paused')}${workflow ? ` ${esc(workflow.name)}` : ''}</p>
    ${table.row_workflow_id && !workflow?.runnable ? '<p>The selected workflow is unavailable. Resume it or choose another published workflow.</p>' : ''}
    ${workflowForm}${status}</section>
    <section class="panel"><h2>Records</h2>
    ${records.length ? `<div class="table-scroll"><table class="runs-table state-records"><thead><tr><th scope="col">Key</th><th scope="col">Value</th><th scope="col">Revision</th><th scope="col">Action</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>No records yet.</p>'}</section>
    ${active ? `<section class="panel"><h2>Add or update a record</h2>
    <form method="post" action="/app/action">
      ${hidden('path', path + '/records')}${hidden('return_to', back)}
      ${hidden('operation', 'upsert')}${hidden('operation_id', id())}
      <label>Key<input name="key" required maxlength="60" pattern="[a-z][a-z0-9_]*"></label>
      <label>Value<input name="value" required placeholder="12 or [12, 15]"></label>
      <button class="btn btn-primary">Save record</button>
    </form></section>` : ''}`
}

import type { IntakeField } from '../tables/intake-schema'
import { action, chip, esc, hidden, json, timestamp } from './document'

export const intakePath = '/app/intake-forms'
export const intakeApiPath = '/api/crank/intake-forms'

interface Form { id: string; workflow_id: string; version_id: string; name: string; active: boolean; receiving_enabled?: boolean; fields: IntakeField[]; member_ids?: string[] }
interface Workflow { id: string; version_id: string; version: number; name: string }
interface Person { id: string; name: string }
interface RecordSummary { id: string; business_key: string; status: string; received_at: string }

function publish(workflows: Workflow[], people: Person[], form?: Form) {
  if (!workflows.length) return '<p>Publish an unclassified workflow with intake fields first. <a href="/app">Open workflows</a>.</p>'
  const members = people.map(person => `<label class="check"><input type="checkbox" name="member_${esc(person.id)}" value="true"${form?.member_ids?.includes(person.id) ? ' checked' : ''}> ${esc(person.name)}</label>`).join('')
  const options = workflows.map(workflow => `<option value="${esc(workflow.id)}/${esc(workflow.version_id)}">${esc(workflow.name)} · version ${workflow.version}</option>`).join('')
  return `<form method="post" action="${intakePath}${form ? '/' + esc(form.id) + '/publish' : ''}">
    ${form ? '' : '<label>Form name<input name="name" required maxlength="100"></label>'}
    <label>Published workflow version<select name="workflow" required>${options}</select></label>
    <fieldset><legend>Members who can submit</legend>${members}</fieldset>
    <label class="check"><input name="confirm" type="checkbox" value="PUBLISH_NON_SENSITIVE" required> Confirm this form collects only non-sensitive data.</label>
    <button class="btn btn-primary">Publish ${form ? 'access' : 'form'}</button></form>`
}

export function intakeList({ forms, workflows, people }: { forms: Form[]; workflows: Workflow[]; people: Person[] }) {
  return `<section class="panel"><h2>Published forms</h2>${forms.length ? `<ul>${forms.map(form => `<li><a href="${intakePath}/${esc(form.id)}">${esc(form.name)}</a> ${chip(form.active ? 'active' : 'inactive')}</li>`).join('')}</ul>` : '<p>No forms yet.</p>'}</section>
    <section class="panel"><h2>Publish an intake form</h2><p>Add typed intake fields in a workflow’s Trigger settings, map them in its steps and publish the workflow.</p>${publish(workflows, people)}</section>`
}

export function intakeDetails(form: Form, { workflows, people }: { workflows: Workflow[]; people: Person[] }, submissions: { records: RecordSummary[]; next: string | null }, origin: string, businessKey: string) {
  const path = intakePath + '/' + form.id
  return `<section class="panel"><h2>Access</h2><p>${chip(form.active ? 'active' : 'inactive')}</p>
    <p><a href="/app/workflows/${esc(form.workflow_id)}">Open workflow</a></p>
    ${form.active ? `<label>Share with the selected members<input type="url" readonly value="${esc(origin + formLink(form.id))}"></label>
      <p><a href="${esc(formLink(form.id))}">Open submission page</a></p>` : ''}
    ${form.receiving_enabled ? action(intakeApiPath + '/' + form.id + '/pause', 'Pause intake', { return_to: path }, 'secondary') : ''}
    <details${form.active ? '' : ' open'}><summary>Publish access for a reviewed version</summary>${publish(workflows.filter(workflow => workflow.id === form.workflow_id), people, form)}</details></section>
    <section class="panel"><h2>Form fields</h2><ul>${form.fields.map(field => `<li>${esc(field.label)} · ${esc(field.type)} <code>trigger.input.${esc(field.name)}</code></li>`).join('')}</ul></section>
    <section class="panel"><h2>Submissions</h2><p>Each business key starts one run. Submission values follow workflow retention and are included in the workspace archive.</p>
    <form action="${path}" method="get"><label>Business key<input name="business_key" value="${esc(businessKey)}" maxlength="120"></label>
      <button class="btn btn-secondary">Find submission</button>${businessKey ? ` <a href="${path}">Clear search</a>` : ''}</form>
    ${submissions.records.length ? `<ul>${submissions.records.map(record => `<li><a href="${path}/records/${esc(record.id)}">${esc(record.business_key)}</a> · ${timestamp(record.received_at)} · ${chip(record.status)}</li>`).join('')}</ul>` : '<p>No submissions on this page.</p>'}
    ${submissions.next ? `<a href="${path}?before=${encodeURIComponent(submissions.next)}">Older submissions</a>` : ''}</section>`
}

const formLink = (id: string) => intakePath + '/' + id + '/submit'

export function intakeRecord(form: Form, record: RecordSummary & { payload: unknown }) {
  const path = intakePath + '/' + form.id
  return `<section class="panel"><h2>Submission</h2><p>${timestamp(record.received_at)} · ${chip(record.status)}</p>
    <p><a href="/app/workflow-runs/${esc(record.id)}">Open run</a></p>
    ${record.payload === null ? '<p>Submission values expired under the workflow retention policy.</p>' : `<pre>${json(record.payload)}</pre>`}
    <h2>Erase submission</h2><p>Pause the workflow, finish or cancel the run, and erase any linked repairs first. A legal hold prevents erasure.</p>
    <form method="post" action="/app/action">
      ${hidden('path', intakeApiPath + '/' + form.id + '/records/' + record.id + '/erase')}${hidden('return_to', path)}
      <label>Type ERASE to confirm<input name="confirm" required autocomplete="off"></label><button class="btn btn-danger">Erase submission</button>
    </form></section>`
}

export function intakeSubmit(form: Pick<Form, 'id' | 'version_id' | 'fields'>, values: Record<string, string> = {}, error?: string) {
  const fields = form.fields.map(field => {
    const name = 'field_' + field.name, required = field.required ? ' required' : ''
    const input = field.type === 'boolean'
      ? `<select name="${esc(name)}"${required}><option value="">Choose</option><option value="true"${values[name] === 'true' ? ' selected' : ''}>Yes</option><option value="false"${values[name] === 'false' ? ' selected' : ''}>No</option></select>`
      : `<input name="${esc(name)}" value="${esc(values[name])}"${required} ${field.type === 'number' ? 'type="number" step="any"' : 'type="text" maxlength="1000"'}>`
    return `<label>${esc(field.label)}${field.required ? '' : ' (optional)'}${input}</label>`
  }).join('')
  return `<section class="panel">${error ? `<p class="notice">${esc(error)}</p>` : ''}<form method="post" action="${esc(formLink(form.id))}">
    ${hidden('version_id', form.version_id)}
    <label>Business key<input name="business_key" value="${esc(values.business_key)}" maxlength="120" required></label>
    <p>Use a reference such as an internal request number. Reusing a key keeps its first submission.</p>${fields}<button class="btn btn-primary">Submit</button>
  </form></section>`
}

export function browserIntakeValues(fields: IntakeField[], form: Record<string, string>) {
  return Object.fromEntries(Object.entries(form).flatMap<[string, string | number | boolean]>(([control, value]) => {
    if (!control.startsWith('field_')) return []
    const name = control.slice(6), field = fields.find(field => field.name === name)
    if (!field) return [[name, value]]
    if (value === '') return []
    if (field.type === 'number' && /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) {
      const number = Number(value)
      return [[field.name, Number.isFinite(number) ? number : value]]
    }
    if (field.type === 'boolean' && ['true', 'false'].includes(value)) return [[field.name, value === 'true']]
    return [[field.name, value]]
  }))
}

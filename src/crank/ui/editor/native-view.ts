import { esc, hidden } from '../document'
import { formatDate } from '../../engine/dates'
import type { Graph } from '../../engine/graph'
import type { Step } from '../../engine/types'
import { isObject } from '../../engine/values'
import { nextOccurrence } from '../../triggers/schedule'
import { approvalTimeoutBranches, ARITHMETIC, DEFAULT_SUMMARY_SOURCE, emailMappingText, destinations, EDIT_OPERATORS, fieldFormat, isRunInputField, namedFields, nativeGraph, NATIVE_TYPES, positionOf, reference, reservedTimeoutBranch, ROUNDING, runInputFields, scheduleMode, type NamedField } from './native'
import { intakeFields, type IntakeField } from '../../tables/intake-schema'

export interface EditFeedback { form: Record<string,string>; field?: string; message?: string; schedulePreview?: Graph['trigger'] }
export interface NativeContext { workflowId: string; graph: Graph; digest: string; feedback?: EditFeedback; triggerSample?: {id: string; payload: unknown}; fieldPreview?: string }
type Values = Record<string, unknown>
let serial = 0
function builder(ctx: NativeContext, operation: string, identity: Values = {}) {
  const fields = {operation,...identity}, submitted = ctx.feedback?.form
  const active = submitted && Object.entries(fields).every(([key,value]) => String(value) === submitted[key])
  const error = active && ctx.feedback?.message ? ctx.feedback : undefined
  const draftDigest = active ? submitted.draft_digest : ctx.digest
  const formId = 'native-' + ++serial
  const value = (key: string, fallback: unknown) => active && submitted[key] !== undefined ? submitted[key] : fallback
  const input = (key: string, label: string, initial: unknown, attrs = '') => {
    const invalid = error?.field === key, errorId = formId + '-' + key + '-error'
    return `<label for="${formId}-${key}">${esc(label)}</label><input id="${formId}-${key}" name="${key}" value="${esc(value(key,initial))}" ${attrs}${invalid ? ` aria-invalid="true" aria-describedby="${errorId}"` : ''}>${invalid ? `<p class="field-error" id="${errorId}">${esc(error.message)}</p>` : ''}`
  }
  const select = (key: string, label: string, initial: unknown, options: {value:string;label:string}[]) => {
    const invalid = error?.field === key, errorId = formId + '-' + key + '-error'
    return `<label for="${formId}-${key}">${esc(label)}</label><select id="${formId}-${key}" name="${key}"${invalid ? ` aria-invalid="true" aria-describedby="${errorId}"` : ''}>${options.map(o=>`<option value="${esc(o.value)}"${String(value(key,initial))===o.value?' selected':''}>${esc(o.label)}</option>`).join('')}</select>${invalid ? `<p class="field-error" id="${errorId}">${esc(error.message)}</p>` : ''}`
  }
  const textarea = (key: string, label: string, initial: string, rows: number) => {
    const invalid = error?.field === key, errorId = formId + '-' + key + '-error'
    return `<label for="${formId}-${key}">${esc(label)}</label><textarea id="${formId}-${key}" name="${key}" rows="${rows}"${invalid ? ` aria-invalid="true" aria-describedby="${errorId}"` : ''}>\n${esc(value(key,initial))}</textarea>${invalid ? `<p class="field-error" id="${errorId}">${esc(error.message)}</p>` : ''}`
  }
  const form = (body: string, label: string, danger=false, extra='') => `<form class="native-form" method="post" action="/app/workflows/${esc(ctx.workflowId)}/edit" novalidate>${hidden('draft_digest',draftDigest)}${Object.entries(fields).map(([k,v])=>hidden(k,v)).join('')}${error?.message && !body.includes('aria-invalid') ? `<p role="alert" class="field-error">${esc(error.message)}</p>` : ''}${body}<button class="btn btn-${danger?'danger':'secondary'} btn-small">${esc(label)}</button>${extra}</form>`
  return {input,select,textarea,form}
}
const options = (items: Record<string,string>) => Object.entries(items).map(([value,label])=>({value,label}))
function nextRun(trigger: Graph['trigger'], now: number) {
  const zone = String(trigger.timezone)
  const next = nextOccurrence(trigger, now)
  return next ? `${formatDate(next.at, 'ddd, MMM D YYYY [at] h:mm A [UTC]Z', zone)} · ${zone}` : 'No upcoming run found.'
}

export function scheduleSettings(ctx: NativeContext, now: number, canPrepare: boolean) {
  const trigger = ctx.graph.trigger, mode = scheduleMode(trigger)
  const saved = trigger.type === 'schedule' && trigger.timezone
    ? `<p><strong>Next draft run</strong><br>${esc(nextRun(trigger, now))}</p>` : ''
  if (!canPrepare) return saved ? `<section class="inspector-block">${saved}</section>` : ''

  const forms = (['interval', 'weekdays'] as const).map(kind => {
    const b = builder(ctx, 'schedule', { schedule_mode: kind })
    const submitted = ctx.feedback?.form.operation === 'schedule' && ctx.feedback.form.schedule_mode === kind
    const preview = submitted && ctx.feedback?.schedulePreview
    const recurrence = kind === 'interval'
      ? b.input('every_minutes', 'Minutes between runs', trigger.every_minutes ?? 15, 'type="number" min="1" max="1440" step="1" required')
      : b.input('at', 'Local run time', trigger.at ?? '09:00', 'type="time" required')
    const zone = b.input('timezone', 'Timezone', trigger.timezone || 'UTC', 'maxlength="100" placeholder="America/New_York" required')
    return `<details${(submitted || (!ctx.feedback && mode === kind)) ? ' open' : ''}><summary>${kind === 'interval' ? 'Interval' : 'Weekdays (Monday to Friday)'}</summary>${b.form(
      recurrence + zone + '<button class="btn btn-secondary btn-small" name="intent" value="preview">Preview next run</button>', 'Save schedule')}${preview ? `<p role="status"><strong>Next run preview</strong><br>${esc(nextRun(preview, now))}</p>` : ''}</details>`
  })
  return `<section id="schedule-settings" class="inspector-block native-settings"><h3>Schedule settings</h3>${saved}<p>${trigger.type !== 'schedule' || !mode ? 'Saving a schedule replaces the current draft trigger. ' : ''}The schedule takes effect when published.</p>${forms.join('')}</section>`
}

function sourceOptions(fields: NamedField[], selected: string | null, placeholder: string) {
  const choices = [{value:'',label:placeholder}, ...fields.map(f=>({value:f.ref,label:f.label+' · '+f.kind}))]
  if (isRunInputField(selected) && !fields.some(f=>f.ref===selected)) choices.push({value:selected,label:'Run input · '+selected.slice('trigger.input.'.length)})
  return choices
}
function valueControls(b: ReturnType<typeof builder>, value: unknown, fields: NamedField[], mapField = false) {
  const format = mapField ? fieldFormat(value) : null, math = format?.kind === 'arithmetic' ? format : null
  const ref = format?.source ?? reference(value), literal = isObject(value) && '$literal' in value ? value.$literal : value
  const type = format?.kind ?? (ref?'field':literal===null?'null':typeof literal==='number'?'number':typeof literal==='boolean'?'boolean':'text')
  const types = {text:'Text',number:'Number',boolean:'Boolean',null:'Null',field:'Named field'}
  const select = b.select('value_kind','Value type',type,options(mapField ? {...types,arithmetic:'Decimal arithmetic',default:'Default when blank'} : types))
  const literalControl = b.input('value','Literal value',ref?'':String(literal??''),'maxlength="4000"')
  const sourceControl = b.select('reference','Named source field',ref??'',sourceOptions(fields,ref,mapField?'Choose a source field':'Choose an earlier field'))
  if (!mapField) return select + literalControl + sourceControl
  return `<div class="native-map-value">${select}<div class="native-value-literal">${literalControl}</div><div class="native-value-source">${sourceControl}</div>
    <div class="native-value-arithmetic">${b.select('math_operator','Operation',math?.operator??'number.divide',options(ARITHMETIC))}
    <div class="native-value-operand">${b.select('operand_reference','Second source field',math?.rightRef??'',sourceOptions(fields,math?.rightRef??null,'Use a decimal literal'))}
    <div class="native-value-decimal">${b.input('operand','Decimal operand',math?.literal??'','maxlength="100" inputmode="decimal"')}</div></div>
    ${b.input('scale','Decimal places',math?.scale??2,'type="number" min="0" max="20" step="1"')}
    ${b.select('rounding','Rounding',math?.rounding??'half_up',options(ROUNDING))}</div>
    <div class="native-value-default">${b.input('fallback','Default text',format?.kind==='default'?format.fallback:'','maxlength="4000"')}
    <p>Used when the source is missing, null, or blank.</p></div></div>`
}
export function addStepPanel(ctx: NativeContext) {
  if(!nativeGraph(ctx.graph))return ''
  const b=builder(ctx,'add'), selected=ctx.feedback?.form.operation==='add'
  return `<details class="panel native-add"${selected?' open':''}><summary>Add step</summary><p>Choose a connection by step or route name. Changes stay in the draft.</p>${b.form(
    b.select('type','Step type','map',options(NATIVE_TYPES))+
    b.select('after','Connect after',destinations(ctx.graph).at(-1)!.value,destinations(ctx.graph)), 'Add step')}</details>`
}
function conditionControls(ctx: NativeContext, step: Step, holder: any, branch?: string) {
  const fields=namedFields(ctx.graph,step.id), identity={step:step.id,...(branch?{branch}:{})}
  const groups=holder.when as any[][]
  return groups.map((group,g)=>`<fieldset class="native-rules"><legend>${g?'OR group '+(g+1):'When'}</legend>${group.map((rule,r)=>{
    const b=builder(ctx,'rule',{...identity,group:g,rule:r}), remove=builder(ctx,'remove-rule',{...identity,group:g,rule:r})
    const supported=rule.op in EDIT_OPERATORS && fields.some(f=>f.ref===rule.field) && (rule.value===undefined || reference(rule.value) || rule.value===null || typeof rule.value!=='object' || isObject(rule.value)&&'$literal' in rule.value)
    return `<details${ctx.feedback?.form.operation==='rule' && ctx.feedback.form.step===step.id?' open':''}><summary>${r?'AND · ':''}${esc(fields.find(f=>f.ref===rule.field)?.label??'Existing condition')} · ${esc(EDIT_OPERATORS[rule.op]??rule.op)}</summary>${supported?b.form(
      b.select('source','Condition field',rule.field,fields.map(f=>({value:f.ref,label:f.label+' · '+f.kind})))+
      b.select('operator','Condition',rule.op,options(EDIT_OPERATORS))+
      valueControls(b,rule.value,fields),'Save condition'):'<p>This existing condition is preserved. Its advanced options are outside the native controls.</p>'}${remove.form('','Remove condition',true)}</details>`
  }).join('')}${builder(ctx,'add-rule',{...identity,group:g}).form('','Add AND condition')}</fieldset>`).join('')+
    builder(ctx,'add-group',identity).form('','Add OR group')
}
function deadlineSettings(ctx: NativeContext, step: Step) {
  const b = builder(ctx, 'approval-deadline', {step: step.id})
  const calendar = isObject(step.calendar) ? step.calendar : null
  const choice = calendar ? calendar.federal === true ? 'custom_federal' : 'custom' : step.calendar ?? 'us_federal'
  const branches = approvalTimeoutBranches(ctx.graph, step.id)
  return `<section class="inspector-block native-settings"><h3>Approval deadline</h3><p>Leave business days blank for an open-ended approval. To route expiry, choose a named branch in the next Paths step. The run ends after that branch.</p>${b.form(
    b.input('business_days', 'Business days', isObject(step.timeout) ? step.timeout.amount : '', 'type="number" min="1" max="366" step="1"') +
    b.input('deadline_timezone', 'Time zone (optional)', step.timezone ?? '', 'placeholder="Use workflow or workspace time zone"') +
    b.select('business_calendar', 'Business calendar', choice, options({us_federal:'US federal holidays and weekends', weekends:'Weekends only', custom:'Custom calendar', custom_federal:'Custom calendar with US federal holidays'})) +
    b.input('holidays', 'Custom holidays (YYYY-MM-DD, comma-separated)', Array.isArray(calendar?.holidays) ? calendar.holidays.join(', ') : '') +
    b.input('weekend', 'Custom weekend days (0 = Sunday, 6 = Saturday)', (Array.isArray(calendar?.weekend) ? calendar.weekend : [0, 6]).join(', ')) +
    b.select('timeout_branch', 'When the deadline passes', step.timeout_branch ?? '', [{value:'', label:'Stop the run'}, ...branches.map(branch => ({value:branch.id, label:'Follow ' + branch.name}))]),
    'Save approval deadline')}</section>`
}

export function nativeSettings(ctx: NativeContext, step: Step | null) {
  if (!step) return ''
  const deadline = step.type === 'approval' ? deadlineSettings(ctx, step) : ''
  if (!nativeGraph(ctx.graph)) return deadline
  const fields=namedFields(ctx.graph,step.id), b=builder(ctx,'save-step',{step:step.id})
  let body=b.input('name','Step name',step.name??NATIVE_TYPES[step.type as keyof typeof NATIVE_TYPES],'maxlength="80" required')
  if (step.type === 'ai.summarize') {
    const sources = [{ref: DEFAULT_SUMMARY_SOURCE, label: 'Run input · text'}, ...fields.filter(f => f.kind === 'text')]
    const list = 'summary-sources-' + step.id
    body += b.input('model', 'Local Ollama model tag', step.model, 'maxlength="129" required')
      + b.input('text_source', 'Text source', reference((step.input as Record<string, unknown>).text) ?? '', `list="${esc(list)}" spellcheck="false"`)
      + `<datalist id="${esc(list)}">${sources.map(f => `<option value="${esc(f.ref)}">${esc(f.label)}</option>`).join('')}</datalist>`
      + '<p class="form-help">Use a run input path such as <code>trigger.input.text</code> or select an earlier text field.</p>'
  }
  if(step.type==='email.send' && isObject(step.input)) {
    body+='<p>Uses the installation’s SMTP relay. Enter one email address per line or a mapping to a recipient list. Subject and body accept workflow mappings.</p>'+
      b.textarea('recipients','Recipients',emailMappingText(step.input.recipients),3)+
      b.input('subject','Subject',emailMappingText(step.input.subject),'required')+
      b.textarea('text','Plain-text body',emailMappingText(step.input.text),5)+
      b.input('max_recipients','Recipient cap (optional)',isObject(step.cap)?step.cap.max_recipients??'':'','type="number" min="0" step="1"')
  }
  if(step.type==='delay')body+=b.input('amount','Delay amount',(step.input as any)?.amount??0,'type="number" min="0" step="1" required')+b.select('unit','Delay unit',(step.input as any)?.unit??'seconds',options({seconds:'Seconds',minutes:'Minutes',hours:'Hours',days:'Days'}))
  if(step.type==='respond')body+=b.input('status','Response status',(step.input as any)?.status??200,'type="number" min="200" max="599" required')+valueControls(b,(step.input as any)?.body,fields)
  if(step.type==='paths')body+=b.select('mode','Matching routes',step.mode,options({exclusive:'First matching route',parallel:'All matching routes'}))+b.select('otherwise','Extra route',step.fallback?'fallback':step.always?'always':'none',options({fallback:'Fallback when none match',always:'Always run',none:'No extra route'}))
  let settings=b.form(body,'Save step')
  if(step.type==='map' && isObject(step.input)) {
    const sampleFields = runInputFields(ctx.triggerSample?.payload), sources = [...sampleFields, ...fields]
    const previewButton = ctx.triggerSample ? hidden('sample_id',ctx.triggerSample.id) + '<button class="btn btn-secondary btn-small" name="intent" value="preview">Preview mapping</button>' : ''
    const row=(key:string,value:unknown) => {
      const b=builder(ctx,'field',{step:step.id,key}), remove=builder(ctx,'remove-field',{step:step.id,key})
      const format=fieldFormat(value), ref=format?.source ?? reference(value)
      const sourceAvailable=(path: string) => isRunInputField(path) || sources.some(field=>field.ref===path)
      const supported=ref ? sourceAvailable(ref) && (format?.kind!=='arithmetic' || !format.rightRef || sourceAvailable(format.rightRef)) : value===null || (typeof value!=='object' && !(typeof value==='string' && value.includes('{{'))) || isObject(value)&&Object.keys(value).length===1&&'$literal' in value && (value.$literal===null || typeof value.$literal!=='object')
      const active=ctx.feedback?.form.operation==='field' && ctx.feedback.form.key===key
      return `<details${active?' open':''}><summary>${esc(key||'Add a field')}</summary>${supported?b.form(b.input('field_name','Field name',key,'maxlength="40" required')+valueControls(b,value,sources,true),key?'Save field':'Add field',false,previewButton):'<p>This mapping uses options outside the visual controls.</p>'}${active ? ctx.fieldPreview ?? '' : ''}${key?remove.form('','Remove field',true):''}</details>`
    }
    settings+=`<h3>Mapped output fields</h3>${sampleFields.length?'':'<p><a href="?step=trigger&amp;tab=test">Save a trigger sample</a> to pick fields from run input.</p>'}${Object.entries(step.input).map(([k,v])=>row(k,v)).join('')}${row('','')}`
  }
  if(step.type==='filter')settings+=conditionControls(ctx,step,step)
  if(step.type==='paths') {
    const timeoutBranch = reservedTimeoutBranch(ctx.graph, step.id)
    settings+=(step.branches as any[]).map(branch=>{
      const rename=builder(ctx,'rename-branch',{step:step.id,branch:branch.id})
      const conditions = branch.id === timeoutBranch ? '<p>This route runs when the preceding approval expires.</p>' : conditionControls(ctx,step,branch,branch.id)
      return `<details class="native-route"${ctx.feedback?.form.branch===branch.id?' open':''}><summary>${esc(branch.name??branch.id)}</summary>${rename.form(rename.input('branch_name','Route name',branch.name??branch.id,'maxlength="80" required'),'Rename route')}${conditions}${builder(ctx,'branch-up',{step:step.id,branch:branch.id}).form('','Route earlier')}${builder(ctx,'branch-down',{step:step.id,branch:branch.id}).form('','Route later')}${builder(ctx,'remove-branch',{step:step.id,branch:branch.id}).form('<p>Removing this route also removes its draft steps.</p>','Remove route',true)}</details>`
    }).join('')
    const branch=builder(ctx,'add-branch',{step:step.id})
    settings+=branch.form(branch.input('branch_name','New route name','','maxlength="80" required'),'Add route')
  }
  const move=builder(ctx,'move',{step:step.id})
  settings+=`<details><summary>Order and connections</summary>${move.form(move.select('after','Connect after',positionOf(ctx.graph,step.id),destinations(ctx.graph,step.id)),'Connect step')}<div class="native-actions">${builder(ctx,'up',{step:step.id}).form('','Move earlier')}${builder(ctx,'down',{step:step.id}).form('','Move later')}</div>${builder(ctx,'remove',{step:step.id}).form('<p>Remove this step and any routes it contains from the draft.</p>','Remove step',true)}</details>`
  return deadline + `<section class="inspector-block native-settings" id="native-settings"><h3>Step settings</h3><p>Saved changes do not run or change a published version.</p>${settings}</section>`
}

export function nativeIntakeSettings(ctx: NativeContext) {
  if (!nativeGraph(ctx.graph)) return ''
  const enabled = ctx.graph.trigger.type === 'intake_form'
  const fields = enabled ? intakeFields(ctx.graph.trigger.fields) : []
  const row = (field?: IntakeField) => {
    const identity = { key: field?.name ?? '' }, editor = builder(ctx, 'intake-field', identity)
    return `<details${ctx.feedback?.form.key === identity.key ? ' open' : ''}><summary>${esc(field?.label ?? (enabled ? 'Add form field' : 'Use an intake form'))}</summary>
      ${editor.form(editor.input('field_name','Field name',field?.name ?? '','maxlength="40" required') +
        editor.input('label','Question label',field?.label ?? '','maxlength="80" required') +
        editor.select('type','Answer type',field?.type ?? 'text',options({text:'Text',number:'Number',boolean:'Yes or no'})) +
        editor.select('required','Answer required',field?.required ?? true,options({true:'Required',false:'Optional'})),field ? 'Save form field' : 'Add form field')}
      ${field && fields.length > 1 ? builder(ctx,'remove-intake-field',identity).form('','Remove form field',true) : ''}</details>`
  }
  return `<section class="inspector-block native-settings"><h3>Intake form fields</h3>
    <p>${enabled ? 'Map these answers from Named source field in your steps.' : 'Add a question to start this workflow from an intake form.'}</p>
    ${fields.map(row).join('')}${row()}${enabled ? '<p>Publish this workflow, then choose who can submit in <a href="/app/intake-forms">Intake forms</a>.</p>' : ''}</section>`
}

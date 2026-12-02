import { branchesOf, validateGraph, type Graph } from '../../engine/graph'
import { SUMMARIZER } from '../../engine/steps/ai'
import { parseDecimal } from '../../engine/decimal'
import { isCalendarDate } from '../../engine/calendar'
import { PAYMENT_RECONCILIATION } from '../../engine/steps/reconcile-payments'
import type { Step } from '../../engine/types'
import { isObject } from '../../engine/values'
import { id } from '../../model'
import { intakeFields } from '../../tables/intake-schema'
import { requireZone } from '../../engine/dates'
import { DAYS } from '../../triggers/definition'

export const NATIVE_TYPES = { map: 'Map fields', filter: 'Filter', paths: 'Paths', delay: 'Delay', approval: 'Approval', 'ai.summarize': 'Summarize', respond: 'Respond', 'email.send': 'Send Email', [PAYMENT_RECONCILIATION]: 'Reconcile payments and invoices' } as const
export const DEFAULT_SUMMARY_SOURCE = 'trigger.input.text'
type NativeType = keyof typeof NATIVE_TYPES
export class EditError extends Error {
  status = 422
  constructor(public field: string, message: string) { super(message) }
}
const fail = (field: string, message: string): never => { throw new EditError(field, message) }
const generated = () => 's_' + id().replaceAll('-', '').slice(0, 30)
const title = (value: string | undefined, field = 'name') => {
  if (!value?.trim() || value.length > 80) return fail(field, 'Enter a name of 1 to 80 characters.')
  return value.trim()
}
interface Location { step: Step; list: Step[]; index: number; path: string }
export function locations(graph: Graph): Location[] {
  const walk = (list: Step[], prefix = ''): Location[] => list.flatMap((step, index) => [
    { step, list, index, path: prefix + step.id },
    ...(step.type === 'paths' ? branchesOf(step).flatMap(b => walk(b.steps, prefix + step.id + '/' + b.id + '/')) :
      step.type === 'loop' ? walk(step.steps as Step[], prefix + step.id + '/items/*/') : []),
  ])
  return walk(graph.steps)
}
export const nativeGraph = (graph: Graph) => ['manual','intake_form','schedule'].includes(graph.trigger.type) && locations(graph).every(({step}) => Object.hasOwn(NATIVE_TYPES,step.type) && (step.type !== 'delay' || step.mode === 'for'))

export function approvalTimeoutBranches(graph: Graph, stepId: string) {
  const location = locations(graph).find(l => l.step.id === stepId)
  const next = location?.list[location.index + 1]
  return next?.type === 'paths' ? branchesOf(next).filter(branch => branch.kind === 'rule' && branch.id !== next.on_type_mismatch) : []
}

export function reservedTimeoutBranch(graph: Graph, stepId: string) {
  const location = locations(graph).find(l => l.step.id === stepId)
  const previous = location?.list[location.index - 1]
  return previous?.type === 'approval' ? previous.timeout_branch : undefined
}

type Kind = 'text' | 'number' | 'boolean' | 'null' | 'object' | 'list'
export interface NamedField { ref: string; label: string; kind: Kind }
const kindOf = (value: unknown): Kind => value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : typeof value === 'object' ? 'object' : 'text'
export const reference = (value: unknown): string | null => isObject(value) && typeof value.$ref === 'string' ? value.$ref : typeof value === 'string' ? /^\{\{\s*([\w.\-[\]]+)\s*\}\}$/.exec(value)?.[1] ?? null : null

export const ARITHMETIC = {
  'number.add': 'Add', 'number.subtract': 'Subtract', 'number.multiply': 'Multiply',
  'number.divide': 'Divide', 'number.negate': 'Negate',
} as const
export const ROUNDING = {half_up: 'Half up', half_even: 'Half even', up: 'Away from zero', down: 'Toward zero'} as const
const MAX_SCALE = 20
const MAX_OPERAND_LENGTH = 100
const isScale = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_SCALE
const operand = (value: unknown) => typeof value === 'string' && value.length <= MAX_OPERAND_LENGTH ? parseDecimal(value) : null
export const isRunInputField = (ref: unknown): ref is string => typeof ref === 'string' && ref.length <= 160 && /^trigger\.input(?:\.[\w-]+|\[\d+\])+$/.test(ref)
const argumentRef = (value: unknown) => isObject(value) && Object.keys(value).length === 1 && typeof value.$ref === 'string' ? value.$ref : null
const literalText = (value: unknown) => isObject(value) && Object.keys(value).length === 1 && typeof value.$literal === 'string' ? value.$literal : null

/** Only expressions fully represented by the visual controls can be reopened here. */
export function fieldFormat(value: unknown) {
  if (!isObject(value) || Object.keys(value).length !== 2 || typeof value.$fn !== 'string' || !isObject(value.args)) return null
  const args = value.args, keys = Object.keys(args).length
  if (value.$fn === 'text.default') {
    const source = argumentRef(args.value), fallback = literalText(args.default)
    return source && fallback !== null && keys === 2 ? {kind:'default' as const, source, fallback} : null
  }
  if (!Object.hasOwn(ARITHMETIC,value.$fn) || !isScale(args.scale) || typeof args.rounding !== 'string' || !Object.hasOwn(ROUNDING,args.rounding)) return null
  const unary = value.$fn === 'number.negate', source = argumentRef(unary ? args.value : args.a)
  const rightRef = argumentRef(args.b), literal = literalText(args.b)
  if (!source || keys !== (unary ? 3 : 4) || (!unary && !rightRef && !operand(literal))) return null
  return {kind:'arithmetic' as const, source, operator:value.$fn, scale:args.scale, rounding:args.rounding, rightRef, literal}
}

/** The sample supplies paths and types for the picker. Its values never enter the draft. */
export function runInputFields(sample: unknown): NamedField[] {
  if (!isObject(sample)) return []
  const fields: NamedField[] = []
  const visit = (value: unknown, ref: string, depth: number) => {
    if (fields.length >= 100 || depth > 8 || ref.length > 160) return
    if (isRunInputField(ref)) fields.push({ref, label: 'Run input · ' + ref.slice('trigger.input.'.length), kind: kindOf(value)})
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && fields.length < 100; i++) visit(value[i], ref + '[' + i + ']', depth + 1)
    } else if (isObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (fields.length >= 100) break
        if (/^[\w-]+$/.test(key)) visit(item, ref + '.' + key, depth + 1)
      }
    }
  }
  if (isObject(sample.input)) visit(sample.input, 'trigger.input', 0)
  return fields
}

/** Only declared outputs that are guaranteed earlier on this route are offered.
 * A sibling route never supplies an unconditional mapping source. */
export function namedFields(graph: Graph, target: string): NamedField[] {
  let found: NamedField[] = []
  const walk = (steps: Step[], incoming: NamedField[]) => {
    const fields = [...incoming]
    for (const step of steps) {
      if (step.id === target) { found = fields; return true }
      if (step.type === 'paths') {
        for (const branch of branchesOf(step)) if (walk(branch.steps, fields)) return true
      }
      const name = String(step.name ?? NATIVE_TYPES[step.type as NativeType] ?? step.type)
      if (step.type === 'map' && isObject(step.input)) {
        const leaves = (value: unknown, path: string, label: string, depth = 0) => {
          if (depth > 8) return
          const format = fieldFormat(value), ref = reference(value), literal = isObject(value) && '$literal' in value ? value.$literal : value
          if (format?.kind === 'arithmetic') fields.push({ref: path, label, kind: 'number'})
          else if (ref || format?.kind === 'default') fields.push({ref: path, label, kind: fields.find(f => f.ref === (ref ?? format?.source))?.kind ?? 'text'})
          else if (isObject(literal) && !('$fn' in literal)) {
            fields.push({ref: path, label, kind: 'object'})
            for (const [key, item] of Object.entries(literal)) if (/^[\w-]+$/.test(key)) leaves(item, path + '.' + key, label + ' · ' + key, depth + 1)
          } else fields.push({ref: path, label, kind: kindOf(literal)})
        }
        for (const [key, value] of Object.entries(step.input)) if (/^[\w-]+$/.test(key)) leaves(value, 'steps.' + step.id + '.' + key, name + ' · ' + key)
      }
      if (step.type === 'filter') fields.push({ref:'steps.' + step.id + '.passed',label:name + ' · passed',kind:'boolean'})
      if (step.type === 'delay') for (const key of ['due_at','released_at']) fields.push({ref:'steps.' + step.id + '.' + key,label:name + ' · ' + key.replaceAll('_',' '),kind:'text'})
      if (step.type === 'ai.summarize') fields.push({ref:'steps.' + step.id + '.summary',label:name + ' · summary',kind:'text'})
      if (step.type === 'approval') {
        fields.push({ref:'steps.' + step.id + '.approved',label:name + ' · approved',kind:'boolean'})
        for (const [key, value] of Object.entries(isObject(step.input) ? step.input : {}))
          fields.push({ref:'steps.' + step.id + '.proposal.' + key,label:name + ' · ' + key,kind:fields.find(f => f.ref === reference(value))?.kind ?? kindOf(value)})
      }
      if (step.type === 'respond') for (const [key,kind] of [['status','number'],['body','object']] as const) fields.push({ref:'steps.' + step.id + '.' + key,label:name + ' · ' + key,kind})
      if (step.type === 'email.send') for (const [key,kind] of [['status','text'],['message_id','text'],['recipient_count','number']] as const) fields.push({ref:'steps.' + step.id + '.' + key,label:name + ' · ' + key.replaceAll('_',' '),kind})
      if (step.type === PAYMENT_RECONCILIATION) for (const [key, kind] of [['totals', 'object'], ['exceptions', 'list']] as const) fields.push({ ref: `steps.${step.id}.${key}`, label: `${name} · ${key}`, kind })
    }
    return false
  }
  const triggerFields: NamedField[] = graph.trigger.type === 'intake_form' ? intakeFields(graph.trigger.fields).map(field => ({
    ref: 'trigger.input.' + field.name, label: 'Intake form · ' + field.label, kind: field.type,
  })) : []
  walk(graph.steps, [{ref:'run.id',label:'Run · identifier',kind:'text'}, ...triggerFields])
  return found
}
export function destinations(graph: Graph, exclude?: string) {
  const out = [{value:'start',label:'Start of workflow'}]
  const excluded = new Set<string>()
  const selected = locations(graph).find(l => l.step.id === exclude)
  if (selected) for (const l of locations({trigger:graph.trigger,steps:[selected.step]})) excluded.add(l.step.id)
  for (const {step} of locations(graph)) {
    if (excluded.has(step.id)) continue
    out.push({value:'after:' + step.id,label:'After ' + String(step.name ?? NATIVE_TYPES[step.type as NativeType])})
    if (step.type === 'paths') for (const branch of branchesOf(step)) out.push({value:'branch:' + step.id + ':' + branch.id,label:String(step.name ?? 'Paths') + ' → ' + branch.name + ' · start'})
  }
  return out
}
export function positionOf(graph: Graph, target: string) {
  const l = locations(graph).find(l => l.step.id === target)!
  if (l.index) return 'after:' + l.list[l.index - 1].id
  if (l.list === graph.steps) return 'start'
  for (const {step} of locations(graph)) if (step.type === 'paths') for (const b of branchesOf(step)) if (b.steps === l.list) return 'branch:' + step.id + ':' + b.id
  return 'start'
}
function insert(graph: Graph, step: Step, destination: string) {
  if (!destinations(graph).some(d => d.value === destination)) return fail('after', 'Choose a current connection.')
  if (destination === 'start') { graph.steps.unshift(step); return }
  const [kind, target, branch] = destination.split(':')
  const at = locations(graph).find(l => l.step.id === target)!
  if (kind === 'after') at.list.splice(at.index + 1, 0, step)
  else branchesOf(at.step).find(b => b.id === branch)!.steps.unshift(step)
}
export const EDIT_OPERATORS: Record<string, string> = {
  'text.equals':'Text equals', 'text.not_equals':'Text differs', 'text.contains':'Text contains', 'text.starts_with':'Text starts with',
  'number.eq':'Number equals', 'number.gt':'Number greater than', 'number.gte':'Number at least', 'number.lt':'Number less than', 'number.lte':'Number at most',
  'boolean.is_true':'Boolean is true', 'boolean.is_false':'Boolean is false', exists:'Has a value', not_exists:'Has no value', is_empty:'Is empty', not_empty:'Is not empty',
}
function valueOf(form: Record<string,string>, fields: NamedField[], mapField = false): unknown {
  if (form.value_kind === 'field') {
    if (!fields.some(f => f.ref === form.reference) && !(mapField && isRunInputField(form.reference))) return fail('reference', 'Choose a named source field.')
    return {$ref:form.reference}
  }
  if (form.value_kind === 'null') return null
  if (form.value_kind === 'boolean') {
    if (!['true','false'].includes(form.value ?? '')) return fail('value', 'Choose true or false.')
    return form.value === 'true'
  }
  if (form.value_kind === 'number') {
    if (!form.value?.trim() || !Number.isFinite(Number(form.value))) return fail('value', 'Enter a finite number.')
    return Number(form.value)
  }
  if (form.value_kind !== 'text') return fail('value_kind', 'Choose a value type.')
  if ((form.value ?? '').length > 4000) return fail('value', 'Text is limited to 4000 characters.')
  // Text entered in a literal control is data, even when it resembles a mapping.
  return {$literal:form.value ?? ''}
}
function mapValue(form: Record<string,string>, fields: NamedField[]): unknown {
  const kind = form.value_kind
  if (kind !== 'arithmetic' && kind !== 'default') return valueOf(form,fields,true)
  const source = valueOf({...form, value_kind:'field'},fields,true)
  if (kind === 'default') {
    if ((form.fallback ?? '').length > 4000) return fail('fallback', 'Text is limited to 4000 characters.')
    return {$fn:'text.default', args:{value:source, default:{$literal:form.fallback ?? ''}}}
  }
  const operator = form.math_operator, scale = Number(form.scale), rounding = form.rounding
  if (!Object.hasOwn(ARITHMETIC,operator)) return fail('math_operator','Choose an arithmetic operation.')
  if (!form.scale?.trim() || !isScale(scale)) return fail('scale', 'Enter a whole number from 0 to ' + MAX_SCALE + '.')
  if (!Object.hasOwn(ROUNDING,rounding)) return fail('rounding','Choose a rounding mode.')
  if (operator === 'number.negate') return {$fn:operator, args:{value:source, scale, rounding}}
  if (form.operand_reference) {
    if (!fields.some(f => f.ref === form.operand_reference) && !isRunInputField(form.operand_reference)) return fail('operand_reference','Choose a named source field.')
    return {$fn:operator, args:{a:source, b:{$ref:form.operand_reference}, scale, rounding}}
  }
  const decimal = operand(form.operand)
  if (!decimal) return fail('operand','Enter a valid decimal of at most ' + MAX_OPERAND_LENGTH + ' characters.')
  if (operator === 'number.divide' && decimal.units === 0n) return fail('operand','The divisor must be nonzero.')
  return {$fn:operator, args:{a:source, b:{$literal:form.operand}, scale, rounding}}
}
function ruleOf(form: Record<string,string>, fields: NamedField[]) {
  const source = fields.find(f => f.ref === form.source)
  if (!source) return fail('source', 'Choose an earlier named field on this route.')
  const op = form.operator
  if (!Object.hasOwn(EDIT_OPERATORS,op)) return fail('operator', 'Choose a supported condition.')
  const family = op.split('.')[0], expected = family === 'text' ? 'text' : family
  if (['text','number','boolean'].includes(family) && source.kind !== expected) return fail('operator', 'Choose a condition matching the field type: ' + source.kind + '.')
  if (family === 'boolean' || !op.includes('.')) return {field:source.ref,op}
  const value = valueOf(form, fields), ref = reference(value), literal = isObject(value) && '$literal' in value ? value.$literal : value
  const rightKind = ref ? fields.find(f => f.ref === ref)!.kind : kindOf(literal)
  if (rightKind !== expected) return fail('value_kind', 'The comparison value must be ' + expected + '.')
  return {field:source.ref,op,value,value_type:family === 'text' ? 'string' : 'number'}
}
function links(graph: Graph) {
  for (const {step} of locations(graph)) {
    const available = new Set(namedFields(graph, step.id).map(f => f.ref))
    const check = (value: unknown) => {
      if (Array.isArray(value)) { value.forEach(check); return }
      if (isObject(value) && '$literal' in value) return
      const ref = reference(value)
      const isNamed = (field: string) => field.startsWith('steps.') || graph.trigger.type === 'intake_form' && field.startsWith('trigger.input.')
      if (ref && isNamed(ref) && !available.has(ref)) fail('after', 'This change disconnects a field used by ' + String(step.name ?? step.type) + '. Reconnect its mapping first.')
      if (isObject(value)) {
        if (typeof value.field === 'string' && isNamed(value.field) && !available.has(value.field)) fail('after','This change disconnects a condition in ' + String(step.name ?? step.type) + '.')
        Object.values(value).forEach(check)
      }
      if (typeof value === 'string') for (const match of value.matchAll(/\{\{\s*([\w.\-[\]]+)\s*\}\}/g)) if (isNamed(match[1]) && !available.has(match[1])) fail('after', 'This change disconnects a mapped field. Reconnect it first.')
    }
    check(step.input)
    check(step.when)
    if (step.type === 'paths') for (const branch of branchesOf(step)) check(branch.when)
  }
}
const defaultRule = () => [[{field:'run.id',op:'exists'}]]
const EMAIL_INPUT = { recipients: '{{trigger.input.recipients}}', subject: '{{trigger.input.subject}}', text: '{{trigger.input.text}}' }

export function emailMappingText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join('\n')
  const ref = reference(value)
  if (ref) return '{{' + ref + '}}'
  if (isObject(value) && typeof value.$literal === 'string') return value.$literal
  return JSON.stringify(value) ?? ''
}

function editEmail(step: Step, form: Record<string, string>) {
  const previous = step.input as typeof EMAIL_INPUT
  const input: Record<string, unknown> = {}
  for (const field of Object.keys(EMAIL_INPUT) as (keyof typeof EMAIL_INPUT)[]) {
    const value = (form[field] ?? '').replace(/\r\n?/g, '\n')
    if (!value.trim()) return fail(field, 'Enter a value or a workflow mapping.')
    if (value === emailMappingText(previous[field]).replace(/\r\n?/g, '\n')) {
      input[field] = previous[field]
    } else if (field === 'recipients' && !reference(value.trim())) {
      input[field] = value.split('\n').map(line => line.trim()).filter(Boolean)
    } else {
      input[field] = field === 'recipients' ? value.trim() : value
    }
  }
  step.input = input
  const cap = form.max_recipients?.trim()
  if (!cap) delete step.cap
  else if (!/^\d+$/.test(cap) || !Number.isSafeInteger(Number(cap))) return fail('max_recipients', 'Enter a nonnegative whole number.')
  else step.cap = {max_recipients: Number(cap)}
}

const WEEKDAYS = DAYS.slice(1, 6)

export function scheduleMode(trigger: Graph['trigger']) {
  if (trigger.type !== 'schedule') return null
  if (trigger.every_minutes !== undefined) return 'interval'
  const days = trigger.days
  if (!trigger.business_days_only && trigger.day_of_month === undefined && Array.isArray(days) &&
      days.length === WEEKDAYS.length && WEEKDAYS.every(day => days.includes(day))) return 'weekdays'
  return null
}

function scheduleEdit(source: Graph, form: Record<string, string>): Graph {
  const zone = form.timezone?.trim() ?? ''
  if (zone.length > 100 || !/^[A-Za-z]/.test(zone)) return fail('timezone', 'Enter a named timezone such as America/New_York or UTC.')
  try { requireZone(zone) } catch { return fail('timezone', 'Enter a named timezone such as America/New_York or UTC.') }

  const previous: Record<string, unknown> = source.trigger.type === 'schedule' ? source.trigger : {}
  const { every_minutes, at, days, calendar, business_days_only, day_of_month, ...settings } = previous
  const trigger: Graph['trigger'] = { ...settings, type: 'schedule', timezone: zone }
  if (form.schedule_mode === 'interval') {
    const minutes = Number(form.every_minutes)
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return fail('every_minutes', 'Enter a whole number from 1 to 1440.')
    trigger.every_minutes = minutes
  } else if (form.schedule_mode === 'weekdays') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(form.at ?? '')) return fail('at', 'Enter a local time in HH:MM format.')
    trigger.at = form.at
    trigger.days = WEEKDAYS
  } else return fail('schedule_mode', 'Choose an interval or weekday schedule.')

  const graph = { ...source, trigger }
  try { validateGraph(graph) } catch (error) { return fail('operation', (error as Error).message) }
  return graph
}

/** Edits build a new graph only. The caller saves via the authorized draft API. */
export function editNative(source: Graph, form: Record<string,string>): {graph: Graph; selected: string} {
  if (form.operation === 'schedule') return { graph: scheduleEdit(source, form), selected: 'trigger' }
  const graph = structuredClone(source), operation = form.operation
  const location = locations(graph).find(l => l.step.id === form.step)
  if (operation === 'approval-deadline') {
    if (!location || location.step.type !== 'approval') return fail('step', 'Choose an approval step.')
    const {step} = location, days = form.business_days?.trim()
    if (!days) {
      delete step.timeout
      delete step.timeout_branch
    } else {
      if (!/^\d{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 366) return fail('business_days', 'Enter 1 to 366 business days.')
      const calendar = form.business_calendar
      if (!['us_federal', 'weekends', 'custom', 'custom_federal'].includes(calendar)) return fail('business_calendar', 'Choose a business calendar.')
      step.timeout = {amount: Number(days), unit: 'business_days'}
      if (calendar === 'custom' || calendar === 'custom_federal') {
        const holidays = (form.holidays ?? '').split(/[,\s]+/).filter(Boolean)
        const weekend = (form.weekend ?? '').split(/[,\s]+/).filter(Boolean)
        if (weekend.some(day => !/^[0-6]$/.test(day))) return fail('weekend', 'Enter weekend days as numbers from 0 (Sunday) to 6 (Saturday).')
        if (new Set(weekend).size === 7) return fail('weekend', 'Leave at least one working day.')
        if (!holidays.every(isCalendarDate))
          return fail('holidays', 'Enter holiday dates as YYYY-MM-DD, separated by commas.')
        step.calendar = {holidays, weekend: weekend.map(Number), federal: calendar === 'custom_federal'}
      } else step.calendar = calendar
      if (form.deadline_timezone?.trim()) step.timezone = form.deadline_timezone.trim()
      else delete step.timezone
      if (form.timeout_branch) {
        if (!approvalTimeoutBranches(graph, step.id).some(branch => branch.id === form.timeout_branch)) return fail('timeout_branch', 'Choose a named branch in the next Paths step.')
        step.timeout_branch = form.timeout_branch
      } else delete step.timeout_branch
    }
    try { validateGraph(graph) } catch (error) { return fail('operation', (error as Error).message) }
    return {graph, selected: location.path}
  }
  if (!nativeGraph(source)) return fail('operation', 'This editor supports manual, intake and scheduled workflows with native steps.')
  let selected = form.step ?? 'trigger'
  if (operation === 'intake-field' || operation === 'remove-intake-field') {
    const fields = graph.trigger.type === 'intake_form' ? intakeFields(graph.trigger.fields) : []
    const index = fields.findIndex(field => field.name === form.key)
    if (form.key && index < 0) return fail('operation', 'Choose a current intake field.')
    const next = fields.filter((_, i) => i !== index)
    if (operation === 'intake-field') next.splice(index < 0 ? next.length : index, 0, {
      name: form.field_name?.trim(), label: form.label?.trim(), type: form.type as typeof fields[number]['type'], required: form.required === 'true',
    })
    try { graph.trigger = { type: 'intake_form', fields: intakeFields(next) } }
    catch (error) { return fail('operation', (error as Error).message) }
  } else if (operation === 'add') {
    if (!Object.hasOwn(NATIVE_TYPES,form.type)) return fail('type','Choose a native step type.')
    const type = form.type as NativeType, step:Step = {id:generated(),type,name:NATIVE_TYPES[type]}
    if (type === 'map') step.input = {}
    if (type === 'filter') step.when = defaultRule()
    if (type === 'paths') { step.mode='exclusive'; step.branches=[{id:generated(),name:'Matching route',when:defaultRule(),steps:[]}]; step.fallback={steps:[]} }
    if (type === 'delay') { step.mode='for'; step.input={amount:0,unit:'seconds'} }
    if (type === 'ai.summarize') { step.model = SUMMARIZER.model; step.input = { text: { $ref: DEFAULT_SUMMARY_SOURCE } } }
    if (type === 'respond') step.input={status:200,body:{$literal:''}}
    if (type === 'email.send') step.input={...EMAIL_INPUT}
    if (type === PAYMENT_RECONCILIATION) step.input = { payments: '{{trigger.input.payments}}', invoices: '{{trigger.input.invoices}}' }
    insert(graph,step,form.after)
    selected=step.id
  } else {
    if (!location) return fail('step','Select a current step.')
    const {step,list,index} = location, fields = namedFields(graph,step.id)
    if (operation === 'remove') { list.splice(index,1); selected='trigger' }
    else if (operation === 'move') {
      if (!destinations(graph, step.id).some(d=>d.value===form.after)) return fail('after','A step cannot connect to itself or one of its descendants.')
      list.splice(index,1);insert(graph,step,form.after)
    } else if (operation === 'up' || operation === 'down') {
      const next=index+(operation==='up'?-1:1)
      if (next<0 || next>=list.length) return fail('after','This step is already at the end of this route.')
      ;[list[index],list[next]]=[list[next],list[index]]
    } else if (operation === 'save-step') {
      step.name=title(form.name)
      if (step.type === 'ai.summarize') {
        step.model = form.model?.trim()
        const source = form.text_source?.trim()
        const existing = (step.input as Record<string, unknown>).text
        if (source || reference(existing)) {
          if (!source || !/^trigger\.input(?:\.[\w-]+|\[\d+\])+$/.test(source) && !fields.some(f => f.ref === source && f.kind === 'text'))
            return fail('text_source', 'Enter a run input field or choose an earlier text field on this route.')
          step.input = { text: { $ref: source } }
        }
      }
      if (step.type === 'email.send') editEmail(step, form)
      if (step.type === 'delay') {
        const amount=Number(form.amount), units:Record<string,number>={seconds:1,minutes:60,hours:3600,days:86400}
        if (!form.amount?.trim() || !Number.isSafeInteger(amount) || amount<0 || !units[form.unit] || amount*units[form.unit]>366*86400) return fail('amount','Choose a whole duration from zero to 366 days.')
        step.mode='for';step.input={...step.input as object,amount,unit:form.unit}
      }
      if (step.type === 'respond') {
        const status=Number(form.status)
        if (!/^\d{3}$/.test(form.status) || status<200 || status>599) return fail('status','Choose a response status from 200 to 599.')
        step.input={...step.input as object,status,body:valueOf(form,fields)}
      }
      if (step.type === 'paths') {
        if (!['exclusive','parallel'].includes(form.mode)) return fail('mode','Choose first matching or all matching routes.')
        if (!['fallback','always','none'].includes(form.otherwise)) return fail('otherwise','Choose a fallback policy.')
        const extra=(step.fallback ?? step.always) as {steps:Step[]} | undefined
        if (form.otherwise==='none' && extra?.steps.length) return fail('otherwise','Move or remove the steps in the extra route before removing it.')
        delete step.fallback;delete step.always
        if (form.otherwise!=='none') step[form.otherwise]=extra??{steps:[]}
        step.mode=form.mode
      }
    } else if (operation === 'field' || operation === 'remove-field') {
      if (step.type !== 'map' || !isObject(step.input)) return fail('operation','Choose a map step.')
      const input=step.input
      if (form.key && !Object.hasOwn(input,form.key)) return fail('field_name','That field no longer exists.')
      if (operation==='remove-field') delete input[form.key]
      else {
        const key=form.field_name?.trim()
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key??'') || ['__proto__','constructor','prototype'].includes(key)) return fail('field_name','Use a field name starting with a letter, with up to 40 letters, digits or underscores.')
        if (key!==form.key && Object.hasOwn(input,key)) return fail('field_name','That field name is already used.')
        const value=mapValue(form,fields)
        if (form.key && form.key!==key) delete input[form.key]
        input[key]=value
      }
    } else if (['add-branch','remove-branch','rename-branch','branch-up','branch-down'].includes(operation)) {
      if (step.type!=='paths') return fail('operation','Choose a paths step.')
      const branches=step.branches as any[], at=branches.findIndex(b=>b.id===form.branch)
      if (operation==='add-branch') branches.push({id:generated(),name:title(form.branch_name,'branch_name'),when:defaultRule(),steps:[]})
      else {
        if (at<0) return fail('branch_name','Choose a current route.')
        if (operation==='rename-branch') branches[at].name=title(form.branch_name,'branch_name')
        else if (operation==='branch-up' || operation==='branch-down') {
          const next=at+(operation==='branch-up'?-1:1)
          if(next<0 || next>=branches.length)return fail('branch_name','This route is already at the end of the matching order.')
          ;[branches[at],branches[next]]=[branches[next],branches[at]]
        }
        else if (branches.length===1) return fail('branch_name','Keep at least one matching route.')
        else branches.splice(at,1)
      }
    } else if (['rule','add-rule','remove-rule','add-group'].includes(operation)) {
      const holder=step.type==='filter'?step:step.type==='paths'?(step.branches as any[]).find(b=>b.id===form.branch):null
      if (!holder) return fail('source','Choose a filter or a matching route.')
      const groups=holder.when as any[][], g=Number(form.group??0), r=Number(form.rule??0)
      if (operation==='add-group') groups.push(defaultRule()[0])
      else {
        if (!Number.isInteger(g) || !groups[g]) return fail('source','Choose a current condition group.')
        if (operation==='add-rule') groups[g].push(defaultRule()[0][0])
        else {
          if (!Number.isInteger(r) || !groups[g][r]) return fail('source','Choose a current condition.')
          if (operation==='rule') groups[g][r]={...groups[g][r],...ruleOf(form,fields),...(!form.operator?.includes('.') || form.operator.startsWith('boolean.')?{value:undefined,value_type:undefined}:{})}
          else if (groups[g].length>1) groups[g].splice(r,1)
          else if (groups.length>1) groups.splice(g,1)
          else return fail('source','Keep at least one condition.')
        }
      }
    } else return fail('operation','Choose an editing action.')
  }
  links(graph)
  try {validateGraph(graph)} catch(error:any) {return fail('operation',error.message)}
  const selectedLocation=locations(graph).find(l=>l.step.id===selected)
  return {graph,selected:selectedLocation?.path??'trigger'}
}

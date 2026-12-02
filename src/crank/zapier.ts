import { zapierSource as classicZapierSource } from './zapier-classic'
import { canonicalJson, sha256 } from '../modules/import-kit/src/provenance/identity.ts'
import { removeCredentials } from '../modules/import-kit/src/provenance/credentials.ts'
import type { ImportDoorSource } from '../modules/import-kit/src/door/types.ts'
import type { Json, PlanEntry } from '../modules/import-kit/src/types.ts'
import { evaluate, type Groups, type Rule } from './engine/conditions'
import { validateGraph, type Graph } from './engine/graph'
import { resolve } from './engine/mapping'
import { isObject } from './engine/values'
import { validateImportTargetUrl, type ImportTargetEnv } from './import-target'

const KIND = 'zapier-zap'
const WORKFLOW_VERSION = 'crank-zapier-hook-filter-json-v2'
export const ZAPIER_NAMESPACE = 'zapier'
const NODE_FIELDS = ['id', 'parent_id', 'root_id', 'paused', 'type_of', 'action', 'selected_api', 'title', 'authentication_id', 'params', 'meta', 'triple_stores']
const ZAP_STATE = ['paused', 'status', 'is_enabled']
const EXPORT_METADATA = ['timestamp', 'exported_at']
const EMPTY: unknown[] = [undefined, null, '']
const EVENTS = ['WebHookCLIAPI/read/hook_v2', 'FilterAPI/filter/filter', 'WebHookCLIAPI/write/post']

function object(value: unknown, message: string): Record<string, unknown> {
  if (!isObject(value)) throw new Error(message)
  return value
}

function extraFields(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).filter(key => !allowed.includes(key))
}

function only(value: Record<string, unknown>, allowed: string[], message: string) {
  const fields = extraFields(value, allowed)
  if (fields.length) throw new Error(message + ': ' + fields.join(', '))
}

function validTitle(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= 160 && !/[\u0000-\u001f\u007f]/u.test(value)
}

function emptySetting(value: unknown) {
  return EMPTY.includes(value) || (Array.isArray(value) && !value.length) || (isObject(value) && !Object.keys(value).length)
}

// Actual Classic editor files include these book-keeping fields even on
// simple hook Zaps. Configuration with runtime meaning still needs review.
function editorOnly(value: unknown, field: 'meta' | 'triple_stores') {
  if (emptySetting(value)) return true
  if (!isObject(value)) return false
  if (field === 'meta') return Object.entries(value).every(([key, setting]) => {
    if (key === '$editor') return isObject(setting) && Object.keys(setting).length === 1 && setting.has_automatic_issues === false
    if (key === 'timezone') return typeof setting === 'string'
    if (key === 'stepTitle') return emptySetting(setting) || validTitle(setting)
    return key === 'parammap' && emptySetting(setting)
  })
  const defaults: Record<string, unknown> = {
    copied_from: null, created_by: null, polling_interval_override: 0,
    block_and_release_limit_override: 0, spread_tasks: 1,
  }
  return Object.entries(value).every(([key, setting]) => Object.hasOwn(defaults, key) && setting === defaults[key])
}

function zapId(value: unknown): string | null {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null
  if (typeof value !== 'number' && typeof value !== 'string') return null
  return /^[A-Za-z0-9_-]{1,80}$/.test(String(value)) ? String(value) : null
}

function parse(value: Json) {
  const bundle = object(value, 'Expected a Zapier export')
  const metadata = object(bundle.metadata, 'Expected Zapier export metadata')
  if (metadata.version !== 2 || !Array.isArray(bundle.zaps)) throw new Error('Expected Zapier version 2 with a zaps array')
  const exportFields = extraFields(bundle, ['metadata', 'zaps'])
  const metadataFields = extraFields(metadata, ['version'])
  return bundle.zaps.map((value: Json, index) => {
    const zap = object(value, 'Expected a Zap object')
    const sourceId = zapId(zap.id)
    if (!sourceId) throw new Error('A Zap must have a stable export ID')
    // The reader removes these values before staging the record. A flag keeps
    // their removal from turning an authenticated action into a different one.
    const removedAuthority = removeCredentials(value).removed.length > 0
    return { kind: KIND, sourceId, pointer: '/zaps/' + index, payload: { zap: value, exportFields, metadataFields, removedAuthority } }
  })
}

/** Zapier flattens nested Catch Hook fields with double underscores. */
function hookField(value: string, hookId: string): string {
  const prefix = hookId + '__'
  const names = value.slice(prefix.length).split('__')
  if (!value.startsWith(prefix) || value.length > 240 || names.some(name => !/^[A-Za-z0-9_-]+$/.test(name)))
    throw new Error('Use a direct field from the Catch Hook')
  return 'trigger.body.' + names.join('.')
}

function filterGroups(value: unknown, hookId: string): Groups {
  if (!Array.isArray(value) || !value.length) throw new Error('Add at least one Filter rule')
  const groups = new Map<string, Rule[]>()
  for (const [index, valueOfRule] of value.entries()) {
    try {
      const rule = object(valueOfRule, 'Expected a Filter rule object')
      only(rule, ['id', 'group', 'key', 'value', 'match', 'action'], 'Unsupported Filter rule setting')
      const group = zapId(rule.group)
      if (!group || typeof rule.key !== 'string' || rule.action !== 'continue') throw new Error('Expected a grouped Continue rule on a Catch Hook field')
      const field = hookField(rule.key, hookId)
      const op = rule.match === 'iexact' ? 'text.equals' : rule.match === 'icontains' ? 'text.contains' : null
      if (!op || typeof rule.value !== 'string' || rule.value.includes('{{')) throw new Error('Use a literal Text (Exactly matches) or Text (Contains) operand')
      const mapped = groups.get(group) ?? []
      mapped.push({ field, op, value: { $literal: rule.value }, keep_whitespace: true })
      groups.set(group, mapped)
    } catch (error) {
      throw new Error(`Filter rule ${index + 1}. ${(error as Error).message}`)
    }
  }
  return [...groups.values()]
}

function jsonPost(params: Record<string, unknown>, hookId: string, env: ImportTargetEnv): Graph['steps'][number] {
  only(params, ['url', 'payload_type', 'data', 'wrap_in_array', 'unflatten', 'headers', 'basic_auth', 'file'], 'Unsupported POST option')
  const { data, headers, basic_auth, wrap_in_array, unflatten } = params
  if (!emptySetting(params.file)) throw new Error('Attachments require manual conversion')
  const disabled = [...EMPTY, false, 'no']
  if (params.payload_type !== 'json' || !disabled.includes(wrap_in_array) || ![...disabled, true, 'yes'].includes(unflatten))
    throw new Error('Use JSON without array wrapping')
  if (!EMPTY.includes(basic_auth) || (!EMPTY.includes(headers) && Object.keys(object(headers, 'Headers require manual conversion')).length))
    throw new Error('Headers and authentication require manual conversion')
  let url: string
  try { url = validateImportTargetUrl(env, params.url) }
  catch { throw new Error('Use a literal POST URL at the configured import destination origin') }
  if (/%7[bd]/i.test(url)) throw new Error('Dynamic POST URLs require manual conversion')
  const body = Object.fromEntries(Object.entries(object(data, 'Use named JSON data fields')).map(([key, value]) => {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(key) || key.includes('__') || ['constructor', 'prototype'].includes(key))
      throw new Error('Use flat, literal POST field names')
    if (typeof value === 'string' && value.includes('{{')) {
      const ref = /^\{\{\s*([A-Za-z0-9_-]+)\s*\}\}$/.exec(value)
      if (!ref) throw new Error('Use a single Catch Hook reference per mapped POST field')
      return [key, { $ref: hookField(ref[1], hookId) }]
    }
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new Error('Use scalar JSON POST literals or direct Catch Hook references')
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value))
      throw new Error('Export large integer POST values as strings to preserve their digits: ' + key)
    return [key, { $literal: value }]
  }))
  return { id: 'json_post', name: 'JSON POST', type: 'http', body_kind: 'json', input: { method: 'POST', url: { $literal: url }, body } }
}

function compile(value: Json, env: ImportTargetEnv) {
  const record = object(value, 'Expected Zapier source data')
  const zap = object(record.zap, 'Expected a Zap object')
  const notes: { field: string; reason: string }[] = []
  const gap = (field: string, reason: string) => notes.push({ field, reason: 'Manual conversion required. ' + reason })
  const supported = (field: string, name: string) => notes.push({ field, reason: 'Supported ' + name })
  const failed = () => ({ notes, draft: null })
  if (record.removedAuthority) gap('Credentials', 'Source credentials were removed. Remove authenticated steps or configure a fresh connection manually.')
  for (const field of record.exportFields as string[]) gap(field, 'Unsupported export setting')
  for (const field of record.metadataFields as string[]) {
    if (EXPORT_METADATA.includes(field)) notes.push({ field: 'metadata.' + field, reason: 'Export timestamp remains source provenance only.' })
    else gap('metadata.' + field, 'Unsupported export metadata')
  }
  for (const field of extraFields(zap, ['id', 'title', 'nodes', ...ZAP_STATE])) gap(field, 'Unsupported Zap setting')
  for (const field of ZAP_STATE.filter(name => Object.hasOwn(zap, name))) notes.push({ field, reason: 'Source activation state is left behind. The workflow is imported as a draft.' })
  if (!validTitle(zap.title)) {
    gap('title', 'Enter a Zap title of up to 160 characters')
    return failed()
  }
  if (!isObject(zap.nodes)) {
    gap('nodes', 'Expected the export’s node map')
    return failed()
  }

  const nodes = new Map<string, { event: string; parent: string | null; root: unknown; title?: string; params: Record<string, unknown> }>()
  for (const [index, [key, valueOfNode]] of Object.entries(zap.nodes).entries()) {
    const at = `Step ${index + 1}`
    try {
      const node = object(valueOfNode, 'Expected a step object')
      if (zapId(node.id) !== key || (node.parent_id !== null && !zapId(node.parent_id))) throw new Error('Invalid Zapier step ID or parent')
      const api = typeof node.selected_api === 'string' ? node.selected_api.split('@', 1)[0] : ''
      const event = `${api}/${node.type_of}/${node.action}`
      if (!EVENTS.includes(event)) {
        const label = /^[A-Za-z0-9_/]{1,120}$/.test(event) ? ` (${event})` : ''
        throw new Error(`Unsupported step${label}. Only Catch Hook, Filter and Webhooks by Zapier POST are mapped`)
      }
      only(node, NODE_FIELDS, 'Unsupported step setting')
      if (node.paused != null && node.paused !== false) throw new Error('Paused steps require manual conversion')
      if (!EMPTY.includes(node.authentication_id)) throw new Error('The source account requires fresh connection review')
      if (!EMPTY.includes(node.title) && !validTitle(node.title)) throw new Error('The step title must be at most 160 characters')
      for (const field of ['meta', 'triple_stores']) {
        if (!editorOnly(node[field], field as 'meta' | 'triple_stores')) gap(at + '.' + field, 'Unsupported step metadata')
        else if (Object.hasOwn(node, field)) notes.push({ field: at + '.' + field, reason: 'Zapier editor metadata and timezone remain source evidence.' })
      }
      const editorTitle = isObject(node.meta) ? node.meta.stepTitle : undefined
      const title = validTitle(editorTitle) ? editorTitle : validTitle(node.title) ? node.title : undefined
      if (validTitle(editorTitle) && validTitle(node.title) && editorTitle !== node.title)
        notes.push({ field: at + '.title', reason: 'The native step uses the custom editor title. The other title remains in the export.' })
      const params = object(node.params, 'Expected step settings')
      nodes.set(key, { event, parent: zapId(node.parent_id), root: node.root_id, title, params })
    } catch (error) { gap(at, (error as Error).message) }
  }
  const hook = [...nodes].find(([, node]) => node.event === EVENTS[0] && node.parent === null)
  const filter = [...nodes].find(([, node]) => node.event === EVENTS[1] && node.parent === hook?.[0])
  const post = [...nodes].find(([, node]) => node.event === EVENTS[2] && node.parent === (filter?.[0] ?? hook?.[0]))
  if (Object.keys(zap.nodes).length !== (filter ? 3 : 2) || !hook || !post ||
    (!EMPTY.includes(hook[1].root) && zapId(hook[1].root) !== hook[0]) ||
    ![filter?.[1], post[1]].every(node => node?.root === undefined || zapId(node.root) === hook[0])) {
    gap('nodes', 'Connect exactly one Catch Hook, an optional Filter, and one POST in that order')
    return failed()
  }
  const graph: Graph = { trigger: { type: 'webhook', methods: ['POST'], name: hook[1].title ?? 'Catch Hook' }, steps: [] }
  try {
    only(hook[1].params, ['child_key'], 'Unsupported Catch Hook option')
    if (!EMPTY.includes(hook[1].params.child_key)) throw new Error('Picking off a child key requires manual conversion')
    supported('Catch Hook', 'incoming JSON POST body')
  } catch (error) { gap('Catch Hook', (error as Error).message) }
  if (filter) {
    try {
      only(filter[1].params, ['filter_criteria'], 'Unsupported Filter option')
      graph.steps.push({ id: 'filter', name: filter[1].title ?? 'Filter', type: 'filter', when: filterGroups(filter[1].params.filter_criteria, hook[0]) })
      supported('Filter', 'literal text rules with AND/OR groups')
    } catch (error) { gap('Filter', (error as Error).message) }
  }
  try {
    const step = jsonPost(post[1].params, hook[0], env)
    if (!filter) step.id = 'post'
    graph.steps.push({ ...step, name: post[1].title ?? step.name })
    supported('JSON POST', 'JSON body with literal values and Catch Hook fields')
  } catch (error) { gap('JSON POST', (error as Error).message) }
  if (notes.some(note => note.reason.startsWith('Manual'))) return failed()
  try { validateGraph(graph) }
  catch (error) { gap('nodes', (error as Error).message); return failed() }
  return { notes, draft: { name: zap.title, graph } }
}

export function zapierSource(env: ImportTargetEnv, ownerId: string): ImportDoorSource {
  const classic = classicZapierSource(ownerId)
  return {
    parse(value, index) {
      return isObject(value) && isObject(value.metadata) && value.metadata.version === 2
        ? parse(value)
        : classic.parse(value, index)
    },
    requireCompleteMapping: true,
    mapping: { version: WORKFLOW_VERSION, map(record) {
      if (isObject(record.payload) && Object.hasOwn(record.payload, 'hasHeaders'))
        return classic.mapping.map(record)
      const { notes, draft } = compile(record.payload, env)
      if (!draft) return { effects: [], rejection: 'Resolve every manual conversion before importing this Zap', unmapped: notes }
      const targetId = 'import-graph-' + sha256(canonicalJson([ZAPIER_NAMESPACE, record.sourceId]))
      return { effects: [{ targetKind: 'workflow', targetId, value: {
        name: draft.name, graph: draft.graph as unknown as Json, created_by: ownerId, status: 'draft',
      } }], unmapped: notes }
    } },
  }
}

type PostFields = Record<string, { $ref?: string; $literal?: Json }>
interface DraftReview {
  name: string
  url: string
  fields: PostFields
  rules: Groups
  outcome?: string
  body?: Record<string, unknown>
  omitted?: string[]
}

/** Preview the exact native draft effect the owner would approve. */
export function previewZapierDrafts(entries: PlanEntry[], sample?: Record<string, unknown>): DraftReview[] {
  return entries.flatMap(entry => entry.effects.flatMap(effect => {
    const draft = effect.value as unknown as { name: string; graph: Graph }
    const [first, second] = draft.graph.steps
    const filter = first?.type === 'filter' ? first : undefined
    const post = filter ? second : first
    if (post?.type !== 'http') return []
    const input = post.input as { url: { $literal: string }; body: PostFields }
    const rules = filter ? filter.when as Groups : []
    const review = { name: draft.name, url: input.url.$literal, fields: input.body, rules }
    if (!sample) return review
    const scope = { trigger: { body: sample }, steps: {}, run: {} }
    // The admitted rules are text-only and have no time or time zone dependency.
    if (filter) {
      const result = evaluate(rules, scope, 'UTC', 0)
      if (result.mismatch) return { ...review, outcome: 'Filter type mismatch' }
      if (!result.pass) return { ...review, outcome: 'Stopped by filter.' }
    }
    const body = resolve(input.body, scope) as Record<string, unknown>
    const omitted = Object.keys(input.body).filter(key => !Object.hasOwn(body, key))
    return { ...review, outcome: filter ? 'Filter passed. Reached JSON POST.' : 'Reached JSON POST.', body, omitted }
  }))
}

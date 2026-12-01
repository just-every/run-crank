import { canonicalJson, sha256 } from '../modules/import-kit/src/provenance/identity.ts'
import type { ImportDoorSource } from '../modules/import-kit/src/door/types.ts'
import type { Json } from '../modules/import-kit/src/types.ts'
import { evaluate, type Groups, type Rule } from './engine/conditions'
import { validateGraph, type Graph } from './engine/graph'
import { isObject } from './engine/values'
import { validateImportTargetUrl, type ImportTargetEnv } from './import-target'

const KIND = 'zapier-zap'
const WORKFLOW_VERSION = 'crank-zapier-hook-filter-json-v1'
const NODE_FIELDS = ['id', 'parent_id', 'root_id', 'paused', 'type_of', 'action', 'selected_api', 'title', 'authentication_id', 'params', 'meta', 'triple_stores']
const EMPTY: unknown[] = [undefined, null, '']
const EVENTS = ['WebHookCLIAPI/read/hook_v2', 'FilterAPI/filter/filter', 'WebHookCLIAPI/write/post']

function object(value: unknown, message: string): Record<string, unknown> {
  if (!isObject(value)) throw new Error(message)
  return value
}

function only(value: Record<string, unknown>, allowed: string[], message: string) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(message)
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
  return bundle.zaps.map((value: Json) => {
    const zap = object(value, 'Expected a Zap object')
    const sourceId = zapId(zap.id)
    if (!sourceId) throw new Error('A Zap must have a stable export ID')
    return { kind: KIND, sourceId, payload: value }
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
  only(params, ['url', 'payload_type', 'data', 'wrap_in_array', 'unflatten', 'headers', 'basic_auth'], 'Unsupported POST option')
  const { data, headers, basic_auth, wrap_in_array, unflatten } = params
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
    return [key, { $literal: value }]
  }))
  return { id: 'json_post', name: 'JSON POST', type: 'http', body_kind: 'json', input: { method: 'POST', url: { $literal: url }, body } }
}

function compile(value: Json, env: ImportTargetEnv) {
  const zap = object(value, 'Expected a Zap object')
  const notes: { field: string; reason: string }[] = []
  const gap = (field: string, reason: string) => notes.push({ field, reason: 'Manual conversion required. ' + reason })
  const supported = (field: string, name: string) => notes.push({ field, reason: 'Supported ' + name })
  const failed = () => ({ notes, draft: null })
  if (typeof zap.title !== 'string' || !zap.title.trim() || zap.title.length > 160 || /[\u0000-\u001f\u007f]/u.test(zap.title)) {
    gap('title', 'Enter a Zap title of up to 160 characters')
    return failed()
  }
  if (!isObject(zap.nodes)) {
    gap('nodes', 'Expected the export’s node map')
    return failed()
  }

  const nodes = new Map<string, { event: string; parent: string | null; root: unknown; params: Record<string, unknown> }>()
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
      if (!EMPTY.includes(node.authentication_id)) throw new Error('The source account requires fresh connection review')
      const params = object(node.params, 'Expected step settings')
      nodes.set(key, { event, parent: zapId(node.parent_id), root: node.root_id, params })
    } catch (error) { gap(at, (error as Error).message) }
  }
  if (notes.length) return failed()

  const hook = [...nodes].find(([, node]) => node.event === EVENTS[0] && node.parent === null)
  const filter = [...nodes].find(([, node]) => node.event === EVENTS[1] && node.parent === hook?.[0])
  const post = [...nodes].find(([, node]) => node.event === EVENTS[2] && node.parent === filter?.[0])
  if (nodes.size !== 3 || !hook || !filter || !post || ![filter[1], post[1]].every(node => node.root === undefined || zapId(node.root) === hook[0])) {
    gap('nodes', 'Connect exactly one Catch Hook, one Filter, and one POST in that order')
    return failed()
  }
  const graph: Graph = { trigger: { type: 'webhook', methods: ['POST'], name: 'Catch Hook' }, steps: [] }
  try {
    only(hook[1].params, ['child_key'], 'Unsupported Catch Hook option')
    if (!EMPTY.includes(hook[1].params.child_key)) throw new Error('Picking off a child key requires manual conversion')
    supported('Catch Hook', 'incoming JSON POST body')
  } catch (error) { gap('Catch Hook', (error as Error).message) }
  try {
    only(filter[1].params, ['filter_criteria'], 'Unsupported Filter option')
    graph.steps.push({ id: 'filter', name: 'Filter', type: 'filter', when: filterGroups(filter[1].params.filter_criteria, hook[0]) })
    supported('Filter', 'literal text rules with AND/OR groups')
  } catch (error) { gap('Filter', (error as Error).message) }
  try {
    graph.steps.push(jsonPost(post[1].params, hook[0], env))
    supported('JSON POST', 'JSON body with literal values and Catch Hook fields')
  } catch (error) { gap('JSON POST', (error as Error).message) }
  if (notes.some(note => note.reason.startsWith('Manual'))) return failed()
  try { validateGraph(graph) }
  catch (error) { gap('nodes', (error as Error).message); return failed() }
  return { notes, draft: { name: zap.title, graph } }
}

export function zapierSource(env: ImportTargetEnv, ownerId: string): ImportDoorSource {
  return {
    parse,
    mapping: { version: WORKFLOW_VERSION, map(record) {
      const { notes, draft } = compile(record.payload, env)
      if (!draft) return { effects: [], rejection: 'Resolve every manual conversion before importing this Zap', unmapped: notes }
      const targetId = 'import-graph-' + sha256(canonicalJson(['zapier', record.sourceId]))
      return { effects: [{ targetKind: 'workflow', targetId, value: {
        name: draft.name, graph: draft.graph as unknown as Json, created_by: ownerId, status: 'draft',
      } }], unmapped: notes }
    } },
  }
}

/** Runs the mapped native filter on an ephemeral Catch Hook body. The shared
 * door has already validated these exact export bytes and planned inert drafts. */
export function previewZapierSample(source: string, sample: Record<string, unknown>, changed: string[], env: ImportTargetEnv) {
  const input: Json = JSON.parse(source)
  const records = (Array.isArray(input) ? input : [input]).flatMap(parse)
  const seen = new Set<string>()
  return records.flatMap(record => {
    const key = canonicalJson([record.kind, record.sourceId])
    if (!changed.includes(key) || seen.has(key)) return []
    seen.add(key)
    const { draft } = compile(record.payload, env)
    if (!draft) return []
    const scope = { trigger: { body: sample }, steps: {}, run: {} }
    // The admitted rules are text-only and have no time or time zone dependency.
    const result = evaluate(draft.graph.steps[0].when as Groups, scope, 'UTC', 0)
    return [{ name: draft.name, outcome: result.mismatch ? 'Filter type mismatch' : result.pass ? 'Filter passed. Reached JSON POST.' : 'Stopped by filter.' }]
  })
}

import type { ImportDoorSource } from '../modules/import-kit/src/door/types'
import { canonicalJson, sha256 } from '../modules/import-kit/src/provenance/identity'
import { ReaderError } from '../modules/import-kit/src/readers/errors'
import type { Json, MappingResult } from '../modules/import-kit/src/types'
import { checkEgress } from './engine/egress'
import { validateGraph } from './engine/graph'

type ObjectValue = Record<string, Json>
const object = (value: Json | undefined): ObjectValue | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const id = (value: Json | undefined) => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return typeof text === 'string' && /^[1-9][0-9]{0,23}$/.test(text) ? text : undefined
}
const label = (value: Json | undefined, limit: number) =>
  typeof value === 'string' && value.trim() && value.trim().length <= limit && !/[\u0000-\u001f\u007f]/u.test(value.trim())
    ? value.trim() : undefined
const empty = (value: Json | undefined) =>
  value === undefined || value === null || value === '' || (typeof value === 'object' && !Object.keys(value).length)

function hasPrivateWebhookData(value: Json): boolean {
  if (typeof value === 'string') return /https:\/\/(?:hooks\.zapier\.com\/hooks\/(?:catch|standard)\/|hooks\.slack\.com\/services\/)/i.test(value)
  return !!value && typeof value === 'object' && Object.entries(value).some(([key, child]) =>
    (['basic_auth', '_zap_static_hook_code', '_zap_static_hook_seed'].includes(key.toLowerCase()) && !empty(child)) ||
    hasPrivateWebhookData(child))
}

const webhookApp = (value: Json | undefined) => typeof value === 'string' && /^WebHookCLIAPI(?:@\d+\.\d+\.\d+)?$/.test(value)
const fieldName = (key: string) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key)
const manual = (field: string, reason: string): MappingResult => ({ effects: [], unmapped: [{ field, reason }] })

function mapZap(zap: ObjectValue, sourceId: string, ownerId: string, hasHeaders: boolean): MappingResult {
  const name = label(zap.title, 200) ?? (empty(zap.title) || (typeof zap.title === 'string' && !zap.title.trim()) ? `Zap ${sourceId}` : undefined)
  if (!name) return manual('title', 'Use a Zap title of at most 200 characters without control characters.')
  const nodes = object(zap.nodes)
  if (!nodes || Object.keys(nodes).length !== 2) return manual('nodes', 'Rebuild this Zap manually. Automatic conversion supports a two-step Catch Hook → POST Zap.')
  const entries = Object.entries(nodes).map(([key, value]) => [key, object(value)] as const)
  if (entries.some(([key, node]) => id(node?.id) !== key)) return manual('nodes', 'Each Zap step needs a unique matching numeric ID.')
  const [, trigger] = entries.find(([, node]) => node?.type_of === 'read') ?? []
  const [, action] = entries.find(([, node]) => node?.type_of === 'write') ?? []
  const triggerId = id(trigger?.id)
  if (!trigger || !action || !triggerId || trigger.parent_id !== null || trigger.root_id !== null ||
      id(action.parent_id) !== triggerId || id(action.root_id) !== triggerId) {
    return manual('nodes', 'Rebuild this Zap manually. The POST action must directly follow the Catch Hook trigger.')
  }
  if (!webhookApp(trigger.selected_api) || trigger.action !== 'hook_v2' || !webhookApp(action.selected_api) || action.action !== 'post') {
    return manual('nodes', 'Rebuild this Zap manually. Only Webhooks by Zapier Catch Hook and POST are mapped.')
  }
  if (!empty(trigger.authentication_id) || !empty(action.authentication_id)) {
    return manual('nodes', 'Rebuild this Zap and bind its accounts in Crank. Zapier app connections grant no access here.')
  }
  const catchHook = object(trigger.params)
  if (!catchHook || Object.entries(catchHook).some(([key, value]) => key !== 'child_key' || !empty(value))) {
    return manual('nodes', 'Rebuild this Catch Hook manually. Picking a child key or changing trigger options requires a native mapping.')
  }
  const params = object(action.params)
  if (!params || params.payload_type !== 'json') return manual('nodes', 'Set the Webhooks POST payload type to JSON and supply its data fields.')
  if (hasHeaders || Object.entries(params).some(([key, value]) =>
    !['url', 'data', 'payload_type', 'wrap_in_array', 'unflatten', 'headers', 'file', 'basic_auth'].includes(key) ||
    (['headers', 'file', 'basic_auth'].includes(key) && !empty(value))) ||
    ![undefined, 'no'].includes(params.wrap_in_array as string | undefined) ||
    ![undefined, 'yes', 'no'].includes(params.unflatten as string | undefined)) {
    return manual('nodes', 'Rebuild this POST manually. Header overrides, attachments, wrapped arrays and additional request options require review.')
  }
  const data = object(params.data)
  if (!data || !Object.keys(data).length) return manual('nodes', 'Supply explicit JSON POST data fields. Blank bodies and raw templates require manual conversion.')
  const body: ObjectValue = {}
  for (const [key, value] of Object.entries(data)) {
    if (!fieldName(key) || (params.unflatten !== 'no' && key.includes('__'))) {
      return manual('nodes', 'Rebuild the POST body manually. Only simple field names without automatic nesting are mapped.')
    }
    const match = typeof value === 'string' ? /^\{\{([1-9][0-9]*)__([A-Za-z_][A-Za-z0-9_-]*)\}\}$/.exec(value) : null
    if (match?.[1] === triggerId && fieldName(match[2]) && !match[2].includes('__')) body[key] = { $ref: `trigger.body.${match[2]}` }
    else if (!JSON.stringify(value).includes('{{')) body[key] = { $literal: value }
    else return manual('nodes', 'Rebuild the POST body manually. Only literal values and whole references to a top-level Catch Hook field are mapped.')
  }
  let url: string
  try {
    if (typeof params.url !== 'string' || params.url.length > 2048 || /[\s\\?#{}]/u.test(params.url)) throw new Error('URL must be static')
    url = checkEgress(params.url).href
  } catch {
    return manual('nodes', 'Set the POST URL to a static public HTTP or HTTPS address without authentication, a query or a fragment.')
  }
  const graph = {
    trigger: { type: 'webhook', name: label(trigger.title, 80) ?? 'Catch Hook', methods: ['POST'] },
    steps: [{ id: 'post', type: 'http', name: label(action.title, 80) ?? 'POST', body_kind: 'json',
      input: { method: 'POST', url: { $literal: url }, body } }],
  }
  validateGraph(graph)
  return {
    effects: [{ targetKind: 'workflow', targetId: 'import-graph-' + sha256(canonicalJson(['zapier', sourceId])),
      value: { name, graph, created_by: ownerId, status: 'draft' } }],
    unmapped: [{ reason: `Supported draft: ${name}` }],
  }
}

/** The Team/Enterprise workflow download wraps classic Zap graphs in `zaps`. */
export function zapierSource(ownerId: string): ImportDoorSource {
  return {
    parse(value) {
      const zaps = object(value)?.zaps
      if (!Array.isArray(zaps) || !zaps.length) throw new Error('ZAPIER_WORKFLOW_EXPORT_REQUIRED')
      return zaps.map((zap, index) => {
        const sourceId = id(object(zap)?.id)
        const nodes = Object.values(object(object(zap)?.nodes) ?? {})
        // The kit can remove credential headers before mapping. Keep a flag so
        // the resulting draft cannot silently drop configured headers.
        const hasHeaders = nodes.some(node => !empty(object(object(node)?.params)?.headers))
        return { kind: 'zapier-zap', sourceId: sourceId ?? `row-${index + 1}`, pointer: `/zaps/${index}`,
          payload: { zap, hasHeaders, hasPrivateWebhookData: hasPrivateWebhookData(zap) } }
      })
    },
    mapping: { version: 'crank-zapier-webhook-post-v1', map(record) {
      const payload = object(record.payload)!
      if (payload.hasPrivateWebhookData) throw new ReaderError('CREDENTIAL_IN_SOURCE_DATA', record.location, 'Zapier webhook secret, private webhook address or basic authentication value')
      const zap = object(payload.zap)
      if (!zap || !id(zap.id)) return manual('id', 'This Zap has no valid ID. Download its workflow export again.')
      return mapZap(zap, record.sourceId, ownerId, payload.hasHeaders === true)
    } },
  }
}

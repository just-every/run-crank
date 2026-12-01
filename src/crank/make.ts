import type { ImportDoorSource } from '../modules/import-kit/src/door/types.ts'
import { liveCredentialRemoved, removeCredentials } from '../modules/import-kit/src/provenance/credentials.ts'
import { canonicalJson, sha256 } from '../modules/import-kit/src/provenance/identity.ts'
import type { Json, MappingResult } from '../modules/import-kit/src/types.ts'
import type { Groups, Rule } from './engine/conditions'
import { checkEgress } from './engine/egress'
import { PATH_LIMITS, validateGraph } from './engine/graph'
import type { Step } from './engine/types'
import { validateImportTargetUrl, type ImportTargetEnv } from './import-target'

type ObjectValue = Record<string, Json>
type Note = { field: string; reason: string }
type Report = (field: string, reason: string) => void
type CheckFields = (item: ObjectValue, allowed: string[], at: string) => boolean
const WEBHOOK = 'gateway:CustomWebHook'
const ROUTER = 'builtin:BasicRouter'
const HTTP = 'http:MakeRequest'
const LEGACY_HTTP = 'http:ActionSendData'
const object = (value: Json | undefined): ObjectValue | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const label = (value: Json | undefined, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value)
const moduleId = (value: Json | undefined): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const moduleName = (value: Json | undefined) =>
  typeof value === 'string' && /^[a-z][\w-]{0,39}:[a-z][\w-]{0,59}$/i.test(value) ? value : 'unknown module'
const empty = (value: Json | undefined) => value === undefined || value === '' || value === null ||
  (Array.isArray(value) && value.length === 0)
// Make includes these values in a default export. Changed scenario policies
// require a native choice instead of silently inheriting Crank's defaults.
const scenarioDefaults: ObjectValue = {
  roundtrips: 1, maxErrors: 3, autoCommit: true, autoCommitTriggerLast: true,
  sequential: false, confidential: false, dataloss: false, dlq: false, freshVariables: false,
}

const numeric = new Map([
  ['equal', 'eq'], ['notequal', 'ne'], ['greater', 'gt'], ['less', 'lt'],
  ['greaterorequal', 'gte'], ['lessorequal', 'lte'],
])
const textual = new Map([
  ['equal', 'equals'], ['notequal', 'not_equals'], ['contain', 'contains'], ['notcontain', 'not_contains'],
  ['startwith', 'starts_with'], ['notstartwith', 'not_starts_with'], ['endwith', 'ends_with'], ['notendwith', 'not_ends_with'],
])
const DATA_PATH = /^\s*(\d+)\.([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*)\s*$/
const path = (expression: string, hook: number) => {
  const match = DATA_PATH.exec(expression)
  if (!match || match[1] !== String(hook)) throw Error('Use a direct field path from the custom webhook')
  return 'trigger.body.' + match[2]
}
const reference = (value: Json | undefined, hook: number) => {
  const match = typeof value === 'string' && /^\{\{([^{}]+)\}\}$/.exec(value)
  if (!match) throw Error('Use a direct field path from the custom webhook')
  return path(match[1], hook)
}

function condition(value: Json, hook: number): Rule {
  const rule = object(value)
  if (!rule || Object.keys(rule).some(key => !['a', 'o', 'b'].includes(key))) throw Error('Unsupported filter shape')
  const field = reference(rule.a, hook)
  if (rule.o === 'exist' || rule.o === 'notexist') {
    if (!empty(rule.b)) throw Error('Existence operators take no second operand')
    return { field, op: rule.o === 'exist' ? 'exists' : 'not_exists' }
  }
  const operator = typeof rule.o === 'string' && /^([a-z]+):([a-z]+)(:ci)?$/.exec(rule.o)
  const textOp = operator && operator[1] === 'text' && textual.get(operator[2])
  const numberOp = operator && operator[1] === 'number' && !operator[3] && numeric.get(operator[2])
  if (!textOp && !numberOp) throw Error('Filter operator ' + (typeof rule.o === 'string' && /^[a-z:]{1,45}$/.test(rule.o) ? rule.o : 'unknown') + ' needs manual conversion')
  if (typeof rule.b !== 'string' && typeof rule.b !== 'number') throw Error('Filter needs a text or numeric second operand')
  const operand = typeof rule.b === 'string' && rule.b.includes('{{') ? { $ref: reference(rule.b, hook) } : { $literal: rule.b }
  return textOp
    ? { field, op: 'text.' + textOp, value: operand, case_sensitive: !operator[3], keep_whitespace: true }
    : { field, op: 'number.' + numberOp, value: operand }
}

/** Make's JSON string editor substitutes mapped fields into the original text.
 * Validate the template as JSON and translate only direct webhook references. */
function jsonBody(source: Json | undefined, hook: number): Json {
  if (typeof source !== 'string') throw Error('Use the JSON string body editor')
  const token = /\{\{([^{}]+)\}\}/g
  const sample = source.replace(token, '0')
  if (sample.includes('{{')) throw Error('Unsupported JSON body expression')
  let parsed: unknown
  try { parsed = JSON.parse(sample) } catch { throw Error('HTTP body must be a JSON object or array template') }
  if (!parsed || typeof parsed !== 'object') throw Error('HTTP body must be a JSON object or array template')
  return source.replace(token, (_, expression: string) => '{{' + path(expression, hook) + '}}')
}

function httpStep(node: ObjectValue, hook: number, env: ImportTargetEnv, at: string, fields: CheckFields, difference: Report): Step {
  const legacy = node.module === LEGACY_HTTP
  if (node.version !== (legacy ? 3 : 4)) throw Error('Unsupported HTTP module version')
  const config = object(node.parameters ?? {}), mapper = object(node.mapper)
  if (!config || !mapper) throw Error('HTTP parameters and mapper must be objects')
  const parameterKeys = legacy ? ['handleErrors', 'useNewZLibDeCompress'] : ['authenticationType', 'tlsType', 'proxyKeychain']
  fields(config, parameterKeys, at + '.parameters')
  if (legacy ? (config.handleErrors ?? true) !== true : (config.authenticationType ?? 'noAuth') !== 'noAuth' || !empty(config.tlsType) || !empty(config.proxyKeychain))
    throw Error('Use an unauthenticated HTTP action with native error handling')
  const common = ['url', 'method', 'headers', 'contentType', 'parseResponse', 'shareCookies', 'timeout']
  const options = legacy
    ? ['bodyType', 'data', 'qs', 'gzip', 'authUser', 'authPass', 'ca', 'serializeUrl', 'useMtls', 'followRedirect', 'followAllRedirects', 'rejectUnauthorized', 'useQuerystring']
    : ['inputMethod', 'jsonStringBodyContent', 'queryParameters', 'paginationType', 'allowRedirects', 'stopOnHttpError', 'requestCompressedContent']
  fields(mapper, [...common, ...options], at + '.mapper')
  const switches = legacy ? ['gzip', 'serializeUrl', 'useMtls', 'followRedirect', 'followAllRedirects', 'rejectUnauthorized', 'useQuerystring']
    : ['allowRedirects', 'stopOnHttpError', 'requestCompressedContent']
  for (const key of [...switches, 'shareCookies', 'parseResponse']) {
    if (mapper[key] !== undefined && typeof mapper[key] !== 'boolean') throw Error(key + ' must be a literal boolean')
  }
  if (config.useNewZLibDeCompress !== undefined && typeof config.useNewZLibDeCompress !== 'boolean')
    throw Error('useNewZLibDeCompress must be a literal boolean')
  if (mapper.shareCookies === true || !empty(mapper.timeout) ||
      (legacy
        ? !empty(mapper.qs) || !empty(mapper.authUser) || !empty(mapper.authPass) || !empty(mapper.ca) ||
          mapper.useMtls === true || mapper.followAllRedirects === true || mapper.rejectUnauthorized === false || mapper.serializeUrl === true || mapper.useQuerystring === true
        : !empty(mapper.queryParameters) || !empty(mapper.paginationType) || mapper.stopOnHttpError === false))
    throw Error('HTTP authentication, query, pagination or transport settings need manual conversion')
  if (!empty(mapper.headers)) {
    const header = Array.isArray(mapper.headers) && mapper.headers.length === 1 ? object(mapper.headers[0]) : undefined
    if (typeof header?.name !== 'string' || header.name.toLowerCase() !== 'content-type' ||
        header.value !== 'application/json' || Object.keys(header).length !== 2)
      throw Error('Only the application/json Content-Type header is supported')
  }
  if (legacy ? mapper.bodyType !== 'raw' || mapper.contentType !== 'application/json' : mapper.contentType !== 'json' || mapper.inputMethod !== 'jsonString')
    throw Error('Use a raw application/json body or the JSON string body editor')
  const method = typeof mapper.method === 'string' && mapper.method.toUpperCase()
  if (!method || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw Error('Use POST, PUT, PATCH or DELETE with a JSON body')
  const url = validateImportTargetUrl(env, mapper.url)
  try { checkEgress(url) } catch { throw Error('Configure a public HTTPS import destination that Crank HTTP actions can reach') }
  const redirect = legacy ? 'followRedirect' : 'allowRedirects'
  if (mapper[redirect] !== false) difference(at + '.mapper.' + redirect, 'Crank stops on redirects for these requests.')
  if (mapper.parseResponse !== undefined) difference(at + '.mapper.parseResponse', 'Crank parses the response according to its Content-Type.')
  const compression = legacy ? 'gzip' : 'requestCompressedContent'
  if (mapper[compression] !== undefined) difference(at + '.mapper.' + compression, 'Crank uses its HTTP transport’s compression settings.')
  if (config.useNewZLibDeCompress !== undefined) difference(at + '.parameters.useNewZLibDeCompress', 'Crank uses its HTTP transport’s decompressor.')
  return {
    id: 'm' + node.id, name: 'HTTP request', type: 'http', body_kind: 'raw', content_type: 'application/json',
    input: { method, url: { $literal: url }, body: { $fn: 'make.json_text', args: { value: jsonBody(legacy ? mapper.data : mapper.jsonStringBodyContent, hook) } } },
  }
}

/** Recognize Basic Auth aliases even when an HTTP module has no native mapping. */
function normalizeLegacyAuth(value: Json): Json {
  if (Array.isArray(value)) return value.map(normalizeLegacyAuth)
  const node = object(value)
  if (!node) return value
  const normalized = Object.fromEntries(Object.entries(node).map(([key, item]) => [key, normalizeLegacyAuth(item)]))
  if (typeof node.module === 'string' && node.module.startsWith('http:')) {
    const mapper = object(node.mapper)
    if (mapper && (!empty(mapper.authPass) || !empty(mapper.authUser))) {
      return { ...normalized, basic_user_secret: mapper.authUser ?? '', basic_password: mapper.authPass ?? '', mapper: Object.fromEntries(
        Object.entries(object(normalized.mapper)!).filter(([key]) => key !== 'authUser' && key !== 'authPass'),
      ) }
    }
  }
  return normalized
}

function blueprint(value: Json, sourceId: string, ownerId: string, env: ImportTargetEnv): MappingResult {
  const gaps: Note[] = [], supported: Note[] = [], differences: Note[] = []
  const gap = (field: string, reason: string) => gaps.push({ field, reason: 'Manual conversion required: ' + reason })
  const covered = (field: string, reason: string) => supported.push({ field, reason: 'Supported ' + reason })
  const difference = (field: string, reason: string) => differences.push({ field, reason: 'Source difference: ' + reason })
  const fields: CheckFields = (item, allowed, at) => {
    const extras = Object.keys(item).filter(key => !allowed.includes(key))
    if (!extras.length) return true
    const names = extras.slice(0, 10).map(key => /^[A-Za-z_][\w-]{0,40}$/.test(key) ? key : 'unnamed setting')
    gap(at, 'Unsupported settings: ' + names.join(', ') + (extras.length > names.length ? ' and others' : ''))
    return false
  }
  const root = object(value) ?? {}
  const named = label(root.name, 160)
  if (root.name !== undefined && !named) gap('blueprint.name', 'Expected a blueprint name of up to 160 characters')
  fields(root, ['id', 'name', 'flow', 'subflows', 'metadata'], 'blueprint')
  if (root.id !== undefined && !moduleId(root.id) && !label(root.id, 160)) gap('blueprint.id', 'Expected a stable blueprint ID')
  const meta = object(root.metadata)
  if (root.metadata !== undefined && !meta) gap('blueprint.metadata', 'Expected blueprint metadata')
  if (meta) {
    fields(meta, ['version', 'instant', 'scenario', 'designer', 'zone', 'notes'], 'blueprint.metadata')
    if (meta.version !== undefined && meta.version !== 1) gap('blueprint.metadata.version', 'Unsupported blueprint version')
    if (meta.instant !== undefined && meta.instant !== true) gap('blueprint.metadata.instant', 'Only instant webhook scenarios are supported')
    const designer = object(meta.designer)
    if (meta.designer !== undefined && !designer) gap('blueprint.metadata.designer', 'Expected designer metadata')
    if (designer && !empty(designer.orphans)) gap('blueprint.metadata.designer.orphans', 'Disconnected modules need manual conversion')
    for (const key of ['designer', 'zone', 'notes']) if (meta[key] !== undefined)
      difference('blueprint.metadata.' + key, 'Make editor metadata stays in import provenance.')
    if (meta.scenario !== undefined) {
      const scenario = object(meta.scenario)
      const at = 'blueprint.metadata.scenario'
      if (!scenario) gap(at, 'Expected scenario settings')
      else if (fields(scenario, Object.keys(scenarioDefaults), at)) {
        const changed = Object.keys(scenario).filter(key => scenarioDefaults[key] !== scenario[key])
        if (changed.length) gap(at, 'Nondefault scenario settings: ' + changed.join(', '))
        else difference(at, 'Crank uses native execution policies in place of Make’s scenario defaults (' + Object.keys(scenario).join(', ') + ').')
      }
    }
  }
  const subflow = Array.isArray(root.subflows) && root.subflows.length === 1 ? object(root.subflows[0]) : undefined
  if (subflow) fields(subflow, ['flow'], 'blueprint.subflows[0]')
  const flow = root.subflows === undefined ? root.flow : root.flow === undefined ? subflow?.flow : undefined
  const seen = new Set<number>()
  function readModule(value: Json, at: string, allowed: string[], expected: string[]) {
    const node = object(value)
    if (!node) { gap(at, 'Expected a Make module'); return }
    const name = moduleName(node.module)
    if (!expected.includes(name)) { gap(at, name + ' has no native mapping at this position'); return }
    if (!moduleId(node.id) || seen.has(node.id)) { gap(at, name + ' needs a unique numeric module ID'); return }
    seen.add(node.id)
    fields(node, ['id', 'module', 'version', 'parameters', 'mapper', 'metadata', 'onerror', ...allowed], at)
    if (node.metadata !== undefined) {
      const metadata = object(node.metadata)
      if (!metadata) gap(at + '.metadata', 'Expected module metadata')
      else if (fields(metadata, ['designer', 'restore', 'parameters', 'expect', 'interface', 'advanced'], at + '.metadata'))
        difference(at + '.metadata', 'Make editor and schema metadata stays in import provenance (' + Object.keys(metadata).join(', ') + ').')
    }
    if (node.onerror !== undefined) {
      const modules = Array.isArray(node.onerror) ? node.onerror.map(module => moduleName(object(module)?.module)) : []
      gap(at + '.onerror', 'Error routes need manual conversion' + (modules.length ? ': ' + modules.slice(0, 10).join(', ') : ''))
    }
    return node as ObjectValue & { id: number }
  }
  const steps: Step[] = []
  if (!Array.isArray(flow) || flow.length < 2) gap('flow', 'Expected a custom webhook followed by a router')
  else {
    const hook = readModule(flow[0], 'flow[0]', [], [WEBHOOK])
    const router = readModule(flow[1], 'flow[1]', ['routes'], [ROUTER])
    for (let i = 2; i < flow.length; i++) gap('flow[' + i + ']', moduleName(object(flow[i])?.module) + ' after the router needs manual conversion')
    if (hook) {
      const config = object(hook.parameters ?? {}), mapper = object(hook.mapper ?? {})
      if (!config || !mapper || Object.keys(mapper).length || hook.version !== 1 ||
          (config.hook !== undefined && config.hook !== '' && !moduleId(config.hook)) ||
          (config.maxResults !== undefined && config.maxResults !== 1))
        gap('flow[0]', 'Unsupported custom webhook options')
      else {
        fields(config, ['hook', 'maxResults'], 'flow[0].parameters')
        if (!empty(config.hook)) difference('flow[0].parameters.hook', 'The Make hook reference stays in import provenance. Create a Crank webhook after publishing.')
        covered('flow[0]', 'custom webhook as a POST trigger. Create a new Crank URL after publishing.')
      }
    }
    if (hook && router) {
      const config = object(router.parameters ?? {}), routes = router.routes, fallbackIndex = config?.else
      if (router.version !== 1 || !empty(router.mapper) || !config || !Array.isArray(routes) || routes.length < 2 || routes.length > PATH_LIMITS.branches ||
          (fallbackIndex !== undefined && (typeof fallbackIndex !== 'number' || !Number.isInteger(fallbackIndex) || fallbackIndex < 0 || fallbackIndex >= routes.length)))
        gap('flow[1]', 'Unsupported router options, route count or fallback index')
      else {
        fields(config, ['else'], 'flow[1].parameters')
        const branches: { id: string; name: string; when: Groups; steps: Step[] }[] = []
        let fallback: { steps: Step[] } | undefined
        for (const [index, entry] of routes.entries()) {
          const at = 'flow[1].routes[' + index + ']', route = object(entry)
          if (!route || !Array.isArray(route.flow) || !route.flow.length) { gap(at, 'Expected a route with HTTP actions'); continue }
          fields(route, ['flow'], at)
          const name = 'Route ' + (index + 1), children: Step[] = []
          let routeName = name
          let when: Groups = [[{ field: 'trigger', op: 'exists' }]]
          for (const [position, raw] of route.flow.entries()) {
            const here = at + '.flow[' + position + ']'
            const node = readModule(raw, here, position === 0 ? ['filter'] : [], [HTTP, LEGACY_HTTP])
            if (!node) continue
            if (position === 0 && node.filter !== undefined) {
              const filter = object(node.filter)
              if (!filter || !Array.isArray(filter.conditions)) gap(here + '.filter', 'Expected a condition group list')
              else {
                const validFields = fields(filter, ['name', 'conditions'], here + '.filter')
                if (filter.name !== undefined && filter.name !== '') {
                  if (label(filter.name, 80)) routeName = filter.name
                  else gap(here + '.filter', 'Expected a route name of up to 80 characters')
                }
                if (filter.conditions.length) {
                  try {
                    when = filter.conditions.map(group => {
                      if (!Array.isArray(group)) throw Error('Expected an AND group within the OR condition list')
                      return group.map(rule => condition(rule, hook.id))
                    })
                    if (index === fallbackIndex) children.push({ id: 'm' + router.id + '_fallback_filter', name: routeName, type: 'filter', when })
                    if (validFields) covered(here + '.filter', 'route filter and its AND/OR groups')
                  } catch (error) { gap(here + '.filter', (error as Error).message) }
                }
              }
            }
            try {
              const priorGaps = gaps.length
              children.push(httpStep(node, hook.id, env, here, fields, difference))
              if (gaps.length === priorGaps) covered(here, 'JSON HTTP action ' + node.id)
            } catch (error) { gap(here, moduleName(node.module) + ': ' + (error as Error).message) }
          }
          if (index === fallbackIndex) {
            fallback = { steps: children }
            covered(at, 'fallback route ' + routeName)
            if (routeName !== name) difference(at, 'The draft displays this branch as Fallback. The Make route label stays in import provenance.')
          } else branches.push({ id: 'route_' + (index + 1), name: routeName, when, steps: children })
        }
        steps.push({ id: 'm' + router.id, name: 'Make router', type: 'paths', mode: 'parallel', branches, ...(fallback ? { fallback } : {}) })
        covered('flow[1]', 'router. Every matching route runs in source order.')
      }
    }
  }
  const graph = { trigger: { type: 'webhook', methods: ['POST'] }, steps }
  if (!gaps.length) try { validateGraph(graph) } catch (error) { gap('flow', (error as Error).message) }
  if (gaps.length) return { effects: [], rejection: 'Resolve every manual conversion before importing this blueprint', unmapped: [...supported, ...differences, ...gaps] }
  return { effects: [{
    targetKind: 'workflow', targetId: 'import-graph-' + sha256(canonicalJson(['make', sourceId])),
    value: { name: named ? root.name : 'Make blueprint', graph: graph as unknown as Json, created_by: ownerId, status: 'draft' },
  }], unmapped: [...supported, ...differences] }
}

export function makeSource(env: ImportTargetEnv, ownerId: string): ImportDoorSource {
  return {
    blockRejectedPlans: true,
    parse(value) {
      const root = object(value)
      const normalized = normalizeLegacyAuth(value)
      const screened = removeCredentials(normalized)
      const needsRebinding = screened.removed.some(liveCredentialRemoved)
      const sourceId = moduleId(root?.id) || label(root?.id, 160) ? 'id:' + root.id
        : 'blueprint:' + sha256(canonicalJson(screened.value))
      return { kind: 'make-blueprint', sourceId, payload: { blueprint: normalized, needs_rebinding: needsRebinding } }
    },
    mapping: {
      version: 'crank-make-blueprint-v2',
      map({ payload, sourceId }) {
        const stored = object(payload)!
        const result = blueprint(stored.blueprint, sourceId, ownerId, env)
        if (stored.needs_rebinding) return { ...result, effects: [], rejection: 'Remove authentication material and upload the blueprint again' }
        return result
      },
    },
  }
}

import { assertNoCredentials, CredentialError, credentialPlaceholder, removeCredentials, withholdsOriginal } from '../modules/import-kit/src/provenance/credentials'
import { canonicalJson, sha256 } from '../modules/import-kit/src/provenance/identity'
import { validateJson } from '../modules/import-kit/src/provenance/validate-json'
import { parseJson } from '../modules/import-kit/src/readers/json'
import { DoorError } from '../modules/import-kit/src/door/protocol'
import { sourceRefusal } from '../modules/import-kit/src/door/refusals'
import type { ImportDoorSource } from '../modules/import-kit/src/door/types'
import type { Json } from '../modules/import-kit/src/types'
import { checkEgress } from './engine/egress'
import { validateGraph } from './engine/graph'

type Fields = Record<string, Json>
type Note = { field: string; reason: string }
export const MAKE_BLUEPRINT_NAME = 'make-scenario.blueprint.json'
const maxModules = 50
const scenarioDefaults: Fields = {
  roundtrips: 1, maxErrors: 3, autoCommit: true, autoCommitTriggerLast: true,
  sequential: false, confidential: false, dataloss: false, dlq: false, freshVariables: false,
}

class ManualConversion extends Error {}

function object(value: Json | undefined, where: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ManualConversion(`${where} must be an object.`)
  return value
}

function fields(value: Fields, allowed: string[], where: string) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new ManualConversion(`${where} has additional settings that need manual conversion.`)
}

function empty(value: Json | undefined) {
  return value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
}

function routeNotes(value: Json | undefined, field: string, notes: Note[]) {
  if (!Array.isArray(value)) return
  value.forEach((child, index) => {
    const childField = `${field}, module ${index + 1}`
    notes.push({ field: childField, reason: 'Rebuild this nested module with its route settings in Crank.' })
    if (!child || typeof child !== 'object' || Array.isArray(child)) return
    routeNotes(child.onerror, `${childField} error route`, notes)
    if (Array.isArray(child.routes)) child.routes.forEach((route, routeIndex) => {
      if (route && typeof route === 'object' && !Array.isArray(route)) routeNotes(route.flow, `${childField}, route ${routeIndex + 1}`, notes)
    })
  })
}

function inspectCredentials(value: Json): void {
  if (removeCredentials(value).removed.some(withholdsOriginal)) {
    throw new CredentialError('CREDENTIAL_IN_DURABLE_DATA', { kind: 'field', name: 'Make connection or request' })
  }
  assertNoCredentials(value)
  inspectMakeFields(value)
}

function inspectMakeFields(value: Json): void {
  if (typeof value === 'string') {
    if (/(?:https?:\/\/)?hook(?:\.[a-z0-9-]+)?\.(?:make\.com|integromat\.com)\/[^\s"']+/i.test(value)) {
      throw new CredentialError('CREDENTIAL_IN_DURABLE_DATA', { kind: 'field', name: 'Make webhook URL' })
    }
    return
  }
  if (!value || typeof value !== 'object') return
  if (!Array.isArray(value)) {
    // Make can represent credentials as legacy basic-auth fields or hide fields
    // inside the JSON text of a request. The import kit sees that text as opaque.
    for (const [key, child] of Object.entries(value)) {
      if (['authUser', 'authPass'].includes(key) && typeof child === 'string' && !credentialPlaceholder(child)) {
        throw new CredentialError('CREDENTIAL_IN_DURABLE_DATA', { kind: 'field', name: 'Make HTTP authentication' })
      }
      if (['jsonStringBodyContent', 'data'].includes(key) && typeof child === 'string' && /^\s*(?:\{(?!\{)|\[)/u.test(child)) {
        const decoded = parseJson(child, { artifact: MAKE_BLUEPRINT_NAME })
        validateJson(decoded)
        inspectCredentials(decoded)
      }
    }
  }
  for (const child of Object.values(value)) inspectMakeFields(child)
}

/** Screen one complete editor export before the browser starts staging bytes. */
export function screenMakeBlueprint(bytes: Uint8Array) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const value = parseJson(text, { artifact: MAKE_BLUEPRINT_NAME })
    validateJson(value)
    object(value, 'Make blueprint')
    inspectCredentials(value)
  } catch (error) {
    throw sourceRefusal(error) ?? new DoorError('make_blueprint_required', 422, {
      reason: 'Choose a single Make scenario blueprint in UTF-8 JSON. Remove any credentials and ambiguous JSON request bodies before uploading.',
    })
  }
}

function requestBody(value: Json | undefined, where: string): string {
  if (typeof value !== 'string') throw new ManualConversion(`${where} needs a JSON request body.`)
  if (value.includes('{{')) {
    throw new ManualConversion(`${where} uses a Make expression. Rebuild the mapping manually. The blueprint does not establish whether a webhook data field contains the entire request.`)
  }
  try {
    const body = parseJson(value, { artifact: MAKE_BLUEPRINT_NAME })
    validateJson(body)
    if (body && typeof body === 'object') return value
  } catch { /* Malformed or ambiguous literal. */ }
  throw new ManualConversion(`${where} needs an unambiguous JSON object or array.`)
}

function postModule(module: Fields, where: string, notes: Note[]) {
  const modern = module.module === 'http:MakeRequest' && module.version === 4
  if (!modern && !(module.module === 'http:ActionSendData' && module.version === 3)) {
    throw new ManualConversion(`${where} must be HTTP > Make a request (version 3 or 4). Routers and other apps need manual conversion.`)
  }
  const params = object(module.parameters ?? {}, where), mapper = object(module.mapper, where)
  const inherited = ['url', 'method', 'headers', 'contentType', 'parseResponse', 'timeout', 'shareCookies']
  if (modern) {
    fields(params, ['authenticationType', 'tlsType'], where)
    fields(mapper, [...inherited, 'inputMethod', 'jsonStringBodyContent', 'queryParameters', 'allowRedirects', 'stopOnHttpError', 'requestCompressedContent', 'paginationType'], where)
    if (params.authenticationType !== 'noAuth' || !empty(params.tlsType)) throw new ManualConversion(`${where} needs a fresh Crank connection for its authentication or TLS settings.`)
    if (mapper.contentType !== 'json' || mapper.inputMethod !== 'jsonString' || !empty(mapper.paginationType) || !empty(mapper.queryParameters) || mapper.stopOnHttpError === false) {
      throw new ManualConversion(`${where} must use a JSON string body, no pagination or query fields, and stop on HTTP errors.`)
    }
  } else {
    fields(params, ['handleErrors', 'useNewZLibDeCompress'], where)
    fields(mapper, [...inherited, 'bodyType', 'data', 'qs', 'serializeUrl', 'authUser', 'authPass', 'ca', 'rejectUnauthorized', 'followRedirect', 'followAllRedirects', 'useQuerystring', 'gzip', 'useMtls'], where)
    if (mapper.bodyType !== 'raw' || mapper.contentType !== 'application/json' || !empty(mapper.qs) || params.handleErrors === false || mapper.rejectUnauthorized === false ||
        mapper.useMtls === true || mapper.useQuerystring === true || !empty(mapper.authUser) || !empty(mapper.authPass) || !empty(mapper.ca)) {
      throw new ManualConversion(`${where} must use raw application/json, verified TLS, no authentication or query fields, and stop on HTTP errors.`)
    }
  }
  if (mapper.method !== 'post' || !empty(mapper.headers) || !empty(mapper.timeout) || mapper.shareCookies === true) {
    throw new ManualConversion(`${where} must be POST without custom headers, cookie sharing, or a timeout override.`)
  }
  const booleans = modern
    ? ['parseResponse', 'shareCookies', 'allowRedirects', 'stopOnHttpError', 'requestCompressedContent']
    : ['parseResponse', 'shareCookies', 'serializeUrl', 'rejectUnauthorized', 'followRedirect', 'followAllRedirects', 'useQuerystring', 'gzip', 'useMtls']
  if (booleans.some(key => mapper[key] !== undefined && typeof mapper[key] !== 'boolean') ||
      (!modern && Object.values(params).some(value => typeof value !== 'boolean'))) {
    throw new ManualConversion(`${where} must use literal HTTP settings.`)
  }
  const rawUrl = mapper.url
  let url: URL
  try {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048 || !rawUrl.startsWith('https://') || /[\s\\?#{}]/u.test(rawUrl)) throw new Error()
    url = checkEgress(rawUrl)
  } catch { throw new ManualConversion(`${where} needs a literal public HTTPS destination URL without query fields or fragments.`) }
  const body = requestBody(mapper[modern ? 'jsonStringBodyContent' : 'data'], where)
  notes.push({ field: where, reason: `Supported JSON POST to ${url.href}. The literal request body is preserved.` })
  if (mapper.allowRedirects === true || mapper.followRedirect === true || mapper.followAllRedirects === true) {
    notes.push({ field: where, reason: 'Make enables redirects. Crank does not follow redirects for POST requests. Verify the destination URL before publishing.' })
  }
  return {
    id: `make_${module.id}`, name: `HTTP request ${module.id}`, type: 'http', body_kind: 'raw', content_type: 'application/json',
    input: { method: 'POST', url: { $literal: url.href }, body: { $literal: body } },
  }
}

function webhookModule(hook: Fields) {
  if (hook.module !== 'gateway:CustomWebHook' || hook.version !== 1) throw new ManualConversion('Module 1 must be Webhooks > Custom webhook (version 1).')
  const params = object(hook.parameters ?? {}, 'Custom webhook')
  fields(params, ['hook', 'maxResults'], 'Custom webhook')
  fields(object(hook.mapper ?? {}, 'Custom webhook'), [], 'Custom webhook mappings')
  if ((params.hook !== undefined && (typeof params.hook !== 'number' || !Number.isSafeInteger(params.hook) || params.hook < 0)) ||
      (params.maxResults !== undefined && params.maxResults !== 1)) throw new ManualConversion('Custom webhook options need manual conversion.')
  return { type: 'webhook', name: 'Custom webhook', methods: ['POST'] }
}

function compile(value: Json) {
  const root = object(value, 'Make blueprint')
  const notes: Note[] = []
  let blocked = false
  function review<T>(field: string, action: () => T): T | undefined {
    try { return action() }
    catch (error) {
      if (!(error instanceof ManualConversion)) throw error
      blocked = true
      notes.push({ field, reason: error.message })
    }
  }
  review('Blueprint', () => {
    fields(root, ['name', 'flow', 'metadata'], 'Make blueprint')
    const metadata = object(root.metadata, 'Blueprint metadata')
    fields(metadata, ['instant', 'version', 'scenario', 'designer', 'zone', 'notes'], 'Blueprint metadata')
    if (metadata.version !== 1 || (metadata.instant !== undefined && metadata.instant !== true)) {
      throw new ManualConversion('Export a version 1 scenario blueprint with an instant webhook trigger.')
    }
  })
  review('Scenario settings', () => {
    const metadata = object(root.metadata, 'Blueprint metadata')
    const scenario = object(metadata.scenario ?? {}, 'Scenario settings')
    if (Object.entries(scenario).some(([key, value]) => !Object.hasOwn(scenarioDefaults, key) || value !== scenarioDefaults[key])) {
      throw new ManualConversion('Non-default scenario settings need manual conversion.')
    }
    const designer = object(metadata.designer ?? {}, 'Scenario layout')
    if (!empty(designer.orphans)) throw new ManualConversion('Disconnected modules need manual conversion.')
  })
  const name = typeof root.name === 'string' ? root.name.trim() : ''
  review('Scenario name', () => {
    if (name.length > 160 || /[\u0000-\u001f\u007f]/u.test(name) || (root.name !== undefined && typeof root.name !== 'string')) {
      throw new ManualConversion('Use a scenario name of up to 160 characters without control characters.')
    }
  })
  if (!Array.isArray(root.flow) || root.flow.length < 2 || root.flow.length > maxModules) {
    return { ok: false as const, notes, rejection: `The blueprint needs a Custom webhook followed by 1–${maxModules - 1} HTTP requests in one route.` }
  }
  const ids = new Set<number>()
  function moduleFields(value: Json, where: string) {
    const module = object(value, where)
    const topology = ['filter', 'routes', 'onerror']
    fields(module, ['id', 'module', 'version', 'parameters', 'mapper', 'metadata', ...topology], where)
    for (const field of topology) {
      if (!Object.hasOwn(module, field)) continue
      blocked = true
      const label = field === 'onerror' ? 'error route' : field === 'routes' ? 'router' : 'filter'
      notes.push({ field: where, reason: `${where} has a ${label}. The ${label} needs manual conversion.` })
    }
    routeNotes(module.onerror, `${where} error route`, notes)
    if (Array.isArray(module.routes)) module.routes.forEach((route, index) => {
      if (route && typeof route === 'object' && !Array.isArray(route)) routeNotes(route.flow, `${where}, route ${index + 1}`, notes)
    })
    if (typeof module.id !== 'number' || !Number.isSafeInteger(module.id) || module.id <= 0 || ids.has(module.id)) {
      throw new ManualConversion(`${where} needs a unique positive Make module ID.`)
    }
    ids.add(module.id)
    return module
  }
  const [hook, ...requests] = root.flow
  const trigger = review('Module 1', () => webhookModule(moduleFields(hook, 'Module 1')))
  const steps = requests.flatMap((value, index) => {
    const where = `Module ${index + 2}`
    const step = review(where, () => postModule(moduleFields(value, where), where, notes))
    return step ? [step] : []
  })
  notes.push(
    { field: 'Custom webhook', reason: 'The Make webhook ID, source binding and data structure stay in the original. Recreate sender configuration and verify that it sends one JSON POST per event to the new Crank URL.' },
    { field: 'Scenario and module metadata', reason: 'Designer layout, annotations, zone, schemas and Make execution defaults stay in the original. Crank uses its own scheduling and failure policy.' },
    { field: 'HTTP response settings', reason: 'Make response parsing and compression settings stay in the original. Crank handles response parsing, compression and status codes with its native HTTP policy.' },
  )
  if (blocked || !trigger) return { ok: false as const, notes, rejection: 'Convert every flagged module or setting before importing this scenario.' }
  const graph = { trigger, steps }
  validateGraph(graph)
  notes.unshift({ field: name || 'Imported Make scenario', reason: `Supported Custom webhook followed by ${steps.length} JSON POST requests.` })
  return { ok: true as const, name: name || 'Imported Make scenario', graph, notes }
}

/** Editor exports have no stable scenario ID. Treat each distinct canonical blueprint as a snapshot. */
export function makeSource(_env: unknown, ownerId: string): ImportDoorSource {
  return {
    parse: value => ({ kind: 'make-scenario', sourceId: sha256(canonicalJson(value)), payload: value }),
    mapping: {
      version: 'crank-make-blueprint-v2',
      map(record) {
        try {
          const compiled = compile(record.payload)
          if (!compiled.ok) return { effects: [], rejection: compiled.rejection, unmapped: compiled.notes }
          const { name, graph, notes } = compiled
          return {
            effects: [{ targetKind: 'workflow', targetId: `import-make-${record.sourceId}`, value: { name, graph, created_by: ownerId, status: 'draft' } }],
            unmapped: notes,
          }
        } catch (error) {
          if (error instanceof ManualConversion) return { effects: [], rejection: error.message }
          throw error
        }
      },
    },
  }
}

import { assertNoCredentials, CredentialError } from '../modules/import-kit/src/provenance/credentials'
import { canonicalJson, sha256 } from '../modules/import-kit/src/provenance/identity'
import { validateJson } from '../modules/import-kit/src/provenance/validate-json'
import { parseJson } from '../modules/import-kit/src/readers/json'
import type { ImportDoorSource } from '../modules/import-kit/src/door/types'
import type { Json } from '../modules/import-kit/src/types'
import { validateGraph } from './engine/graph'
import { validateImportTargetUrl, type ImportTargetEnv } from './import-target'

type Fields = Record<string, Json>
const blueprintName = 'make-scenario.blueprint.json'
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
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new ManualConversion(`${where} has settings that need manual conversion.`)
}

function empty(value: Json | undefined) {
  return value === undefined || value === '' || (Array.isArray(value) && value.length === 0)
}

// Make stores literal JSON request bodies inside strings. Inspect that inner
// data too, including when another module would cause the plan to be rejected.
function inspectRequestBodies(value: Json) {
  if (!value || typeof value !== 'object') return
  if (!Array.isArray(value) && (value.module === 'http:MakeRequest' || value.module === 'http:ActionSendData')) {
    const mapper = value.mapper
    if (mapper && typeof mapper === 'object' && !Array.isArray(mapper)) {
      const body = mapper[value.module === 'http:MakeRequest' ? 'jsonStringBodyContent' : 'data']
      if (typeof body === 'string') {
        let decoded: Json | undefined
        try { decoded = JSON.parse(body) as Json; validateJson(decoded) }
        catch { decoded = undefined }
        if (decoded !== undefined) assertNoCredentials(decoded)
      }
    }
  }
  for (const child of Object.values(value)) inspectRequestBodies(child)
}

function requestBody(value: Json | undefined, hookId: number, where: string): Json {
  if (typeof value !== 'string') throw new ManualConversion(`${where} needs a JSON request body.`)
  if (value.trim() === `{{${hookId}.data}}`) return { $ref: 'trigger.body' }
  if (value.includes('{{')) throw new ManualConversion(`${where} uses a Make expression that needs manual conversion.`)
  try {
    const body = parseJson(value, { artifact: blueprintName })
    validateJson(body)
    if (body && typeof body === 'object') return { $literal: body }
  } catch { /* Malformed or ambiguous literal. */ }
  throw new ManualConversion(`${where} needs an unambiguous JSON object or array.`)
}

function postModule(module: Fields, hookId: number, env: ImportTargetEnv, where: string) {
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
  let url: string
  try { url = validateImportTargetUrl(env, mapper.url) }
  catch { throw new ManualConversion(`${where} needs a literal destination URL under the configured CRANK_TARGET_ORIGIN.`) }
  return {
    id: `make_${module.id}`, name: `HTTP request ${module.id}`, type: 'http', body_kind: 'json',
    input: { method: 'POST', url: { $literal: url }, body: requestBody(mapper[modern ? 'jsonStringBodyContent' : 'data'], hookId, where) },
  }
}

function compile(value: Json, env: ImportTargetEnv) {
  const root = object(value, 'Make blueprint')
  fields(root, ['name', 'flow', 'metadata'], 'Make blueprint')
  const metadata = object(root.metadata, 'Blueprint metadata')
  fields(metadata, ['instant', 'version', 'scenario', 'designer', 'zone', 'notes'], 'Blueprint metadata')
  if (metadata.version !== 1 || (metadata.instant !== undefined && metadata.instant !== true)) {
    throw new ManualConversion('Export a version 1 scenario blueprint with an instant webhook trigger.')
  }
  const scenario = object(metadata.scenario ?? {}, 'Scenario settings')
  const designer = object(metadata.designer ?? {}, 'Scenario layout')
  if (Object.entries(scenario).some(([key, value]) => !Object.hasOwn(scenarioDefaults, key) || value !== scenarioDefaults[key]) || !empty(designer.orphans)) {
    throw new ManualConversion('Non-default scenario settings or disconnected modules need manual conversion.')
  }
  if (!Array.isArray(root.flow) || root.flow.length < 2 || root.flow.length > maxModules) {
    throw new ManualConversion(`The blueprint needs a Custom webhook followed by 1–${maxModules - 1} HTTP requests in one route.`)
  }
  const ids = new Set<number>()
  const modules = root.flow.map((value, index): Fields & { id: number } => {
    const where = `Module ${index + 1}`, module = object(value, where)
    fields(module, ['id', 'module', 'version', 'parameters', 'mapper', 'metadata'], where)
    if (typeof module.id !== 'number' || !Number.isSafeInteger(module.id) || module.id <= 0 || ids.has(module.id)) {
      throw new ManualConversion(`${where} needs a unique positive Make module ID.`)
    }
    ids.add(module.id)
    return { ...module, id: module.id }
  })
  const [hook, ...requests] = modules
  if (hook.module !== 'gateway:CustomWebHook' || hook.version !== 1) throw new ManualConversion('Module 1 must be Webhooks > Custom webhook (version 1).')
  const params = object(hook.parameters ?? {}, 'Custom webhook')
  fields(params, ['hook', 'maxResults'], 'Custom webhook')
  fields(object(hook.mapper ?? {}, 'Custom webhook'), [], 'Custom webhook mappings')
  if ((params.hook !== undefined && (typeof params.hook !== 'number' || !Number.isSafeInteger(params.hook) || params.hook < 0)) ||
      (params.maxResults !== undefined && params.maxResults !== 1)) throw new ManualConversion('Custom webhook options need manual conversion.')
  const name = typeof root.name === 'string' ? root.name.trim() : ''
  if (name.length > 160 || /[\u0000-\u001f\u007f]/u.test(name) || (root.name !== undefined && typeof root.name !== 'string')) {
    throw new ManualConversion('Use a scenario name of up to 160 characters without control characters.')
  }
  const graph = {
    trigger: { type: 'webhook', name: 'Custom webhook', methods: ['POST'] },
    steps: requests.map((module, index) => postModule(module, hook.id, env, `Module ${index + 2}`)),
  }
  validateGraph(graph)
  return { name: name || 'Imported Make scenario', graph }
}

/** Make's editor exports named scenarios without a stable scenario ID. The
 * canonical blueprint is the source identity and is scoped by the import door. */
export function makeSource(env: ImportTargetEnv, ownerId: string): ImportDoorSource {
  return {
    parse: value => ({ kind: 'make-scenario', sourceId: sha256(canonicalJson(value)), payload: value }),
    mapping: {
      version: 'crank-make-blueprint-v1',
      map(record) {
        try {
          inspectRequestBodies(record.payload)
          const { name, graph } = compile(record.payload, env)
          return {
            effects: [{ targetKind: 'workflow', targetId: `import-make-${record.sourceId}`, value: { name, graph, created_by: ownerId, status: 'draft' } }],
            unmapped: [{ field: name, reason: `Supported Custom webhook followed by ${graph.steps.length} JSON POST requests.` }],
          }
        } catch (error) {
          if (error instanceof CredentialError) throw error
          if (error instanceof ManualConversion) return { effects: [], rejection: error.message }
          throw error
        }
      },
    },
  }
}

import { Uint8ArrayReader, ZipReader, type FileEntry } from '@zip.js/zip.js'
import { canonicalJson, sha256, assertNoCredentials } from '../modules/import-kit/src/provenance/identity.ts'
import { parseJson } from '../modules/import-kit/src/readers/json.ts'
import type { ImportDoorSource } from '../modules/import-kit/src/door/types.ts'
import type { Json, MappingResult } from '../modules/import-kit/src/types.ts'
import { requireZone } from './engine/dates'
import { checkEgress } from './engine/egress'
import { validateGraph } from './engine/graph'
import { validateImportTargetUrl, type ImportTargetEnv } from './import-target'

export const WORKATO_MAX_BYTES = 128 * 1024
const MAX_RECIPE_BYTES = 64 * 1024
const MAX_EXPANDED_BYTES = 1024 * 1024
const MAX_ASSETS = 20
const MAX_ACTIONS = 24
const STEP_METADATA = ['number', 'keyword', 'provider', 'name', 'as', 'uuid', 'input', 'unfinished',
  'disabled', 'extended_input_schema', 'extended_output_schema', 'dynamicPickListSelection',
  'visible_config_fields', 'toggleCfg', 'wizardFinished']

type ObjectValue = Record<string, Json>
const object = (value: unknown): ObjectValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined
const only = (value: ObjectValue, keys: string[]) => Object.keys(value).every(key => keys.includes(key))
const plainText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value)
const blank = (value: unknown) => value === undefined || value === null || value === ''
const enabled = (value: Json | undefined) => value === true || value === 'true'
const disabled = (value: Json | undefined) => value === false || value === 'false'
const disabledOrUnset = (value: Json | undefined) => value === undefined || disabled(value)
const name = (value: unknown): value is string => plainText(value, 160)
const time = /^(?:[01]\d|2[0-3]):[0-5]\d:00\.000$/
const minute = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const schemaMetadata = ['name', 'type', 'label', 'optional', 'control_type', 'parent', 'hint']

class ManualConversion extends Error {}
const manual = (message: string): never => { throw new ManualConversion(message) }

export function workatoTimezone(value: unknown): string {
  if (!plainText(value, 80) || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) throw new Error('Invalid timezone')
  return requireZone(value)
}

function literal(value: Json, depth = 0): boolean {
  if (depth > 16) return false
  if (typeof value === 'string') return !/^\s*=|#\{|_dp\(/u.test(value)
  if (Array.isArray(value)) return value.every(item => literal(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.entries(value).every(([key, item]) => !['__proto__', 'constructor', 'prototype'].includes(key) && literal(item, depth + 1))
  }
  return value === null || typeof value === 'boolean' || Number.isFinite(value)
}

function variable(input: ObjectValue): Json {
  const values = object(input.variables), data = object(values?.data)
  if (!only(input, ['variables']) || !values || !only(values, ['schema', 'data']) ||
    typeof values.schema !== 'string' || !data) return manual('Set up the variable declaration manually.')
  let schema: unknown
  try { schema = parseJson(values.schema, { artifact: 'Workato variable schema' }) }
  catch { return manual('Set up the invalid variable schema manually.') }
  if (!Array.isArray(schema) || !schema.length || schema.length > 40) return manual('Set up the variable schema manually.')
  const defaults: ObjectValue = {}
  for (const entry of schema) {
    const field = object(entry), key = field?.name
    if (typeof key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(key) ||
      Object.hasOwn(defaults, key) || field?.type !== 'string' || !only(field, schemaMetadata))
      return manual('Only string variable declarations have a native conversion.')
    const value = Object.hasOwn(data, key) ? data[key] : null
    if (value === null && disabled(field.optional)) return manual('Set a default for the required Workato variable manually.')
    if (value !== null && (typeof value !== 'string' || !literal(value)))
      return manual('Convert the variable formula or datapill manually.')
    defaults[key] = value
  }
  if (Object.keys(data).some(key => !Object.hasOwn(defaults, key))) return manual('Review undeclared variable fields.')
  return { kind: 'variables', defaults }
}

function validateJsonBody(text: string): void {
  let body: ObjectValue | undefined
  try { body = object(parseJson(text, { artifact: 'Workato HTTP body' })) }
  catch { return manual('Supply valid JSON with unique keys for the HTTP body.') }
  if (!body || !literal(body)) return manual('Convert the HTTP body formula or non-object JSON body manually.')
  try { assertNoCredentials(body) }
  catch { return manual('Remove credential values and rebind connections before importing this recipe.') }
}

function http(input: ObjectValue): Json {
  const request = object(input.request), response = object(input.response)
  if (!only(input, ['request_name', 'request', 'response', 'wait_for_response', 'disable_retries']) ||
    !request || !only(request, ['method', 'content_type', 'url', 'body']) ||
    request.method !== 'POST' || request.content_type !== 'application/json' ||
    typeof request.url !== 'string' || !/^https?:\/\//.test(request.url) || !literal(request.url) ||
    typeof request.body !== 'string' || !literal(request.body) ||
    !response || !only(response, ['output_type', 'expected_encoding', 'ignore_http_errors']) ||
    response.output_type !== 'json' || (response.expected_encoding !== undefined && response.expected_encoding !== 'UTF-8') ||
    !disabledOrUnset(response.ignore_http_errors) ||
    !enabled(input.wait_for_response) ||
    !enabled(input.disable_retries))
    return manual('Rebuild the HTTP request, response handling or retry options manually.')
  validateJsonBody(request.body)
  const label = plainText(input.request_name, 160) ? input.request_name : undefined
  if (!blank(input.request_name) && !label) return manual('Review the HTTP action name manually.')
  return { kind: 'post', url: request.url, body: request.body, ...(label ? { label } : {}) }
}

function recipe(root: ObjectValue, accountTimezone?: string): ObjectValue {
  if (!only(root, ['id', 'name', 'version', 'version_no', 'private', 'concurrency', 'config', 'code',
    'created_at', 'updated_at', 'running', 'description', 'parameters', 'parameters_schema']))
    return manual('Review additional Workato recipe settings manually.')
  if (!name(root.name)) return manual('Give the recipe a nonblank name of at most 160 characters.')
  if (!blank(root.description) && (typeof root.description !== 'string' || root.description.length > 2000 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(root.description)))
    return manual('Review the recipe description manually.')
  if (root.concurrency !== undefined && (!Number.isInteger(root.concurrency) || Number(root.concurrency) < 1 || Number(root.concurrency) > 100))
    return manual('Set the recipe concurrency manually.')
  const parameters = object(root.parameters)
  if ((!blank(root.parameters) && (!parameters || Object.keys(parameters).length)) ||
    (!blank(root.parameters_schema) && (!Array.isArray(root.parameters_schema) || root.parameters_schema.length)))
    return manual('Recreate the recipe parameters manually.')
  if (!Array.isArray(root.config)) return manual('Review the missing recipe connection configuration.')
  const providers = new Set<Json>()
  for (const entry of root.config) {
    const config = object(entry)
    if (!config || config.keyword !== 'application' || !['clock', 'workato_variable', 'rest'].includes(String(config.provider)) ||
      !blank(config.account_id) || providers.has(config.provider) || !only(config, ['keyword', 'name', 'provider', 'skip_validation', 'account_id']))
      return manual('Rebind the recipe connections and review their configuration manually.')
    providers.add(config.provider)
  }
  let raw = root.code
  if (typeof raw === 'string') {
    try { raw = parseJson(raw, { artifact: 'Workato recipe code' }) }
    catch { return manual('The recipe code is invalid, truncated or has duplicate keys.') }
  }
  const trigger = object(raw), input = object(trigger?.input)
  if (!trigger || trigger.keyword !== 'trigger' || trigger.provider !== 'clock' || trigger.name !== 'scheduled_event' || trigger.number !== 0 || !only(trigger, [...STEP_METADATA, 'block']))
    return manual('Rebuild the trigger manually. Crank can convert the Workato Scheduler daily trigger.')
  if (!input || !only(input, ['time_unit', 'trigger_every', 'trigger_at', 'timezone', 'start_after']) ||
    input.time_unit !== 'days' || input.trigger_every !== '1' ||
    typeof input.trigger_at !== 'string' || !time.test(input.trigger_at) || !blank(input.start_after) ||
    !disabledOrUnset(trigger.unfinished) || !disabledOrUnset(trigger.disabled))
    return manual('Set the daily time, start date or recurrence manually.')
  const inherited = blank(input.timezone)
  if (inherited && !accountTimezone) return manual('Enter the Workato account timezone to convert this daily trigger.')
  let timezone: string
  try { timezone = workatoTimezone(inherited ? accountTimezone : input.timezone) }
  catch { return manual('Set an IANA timezone on the daily trigger.') }
  if (!Array.isArray(trigger.block) || !trigger.block.length || trigger.block.length > MAX_ACTIONS)
    return manual('Review the missing or oversized action list.')
  const actions = trigger.block.map((value, index) => {
    const step = object(value), settings = object(step?.input)
    if (!step || !settings || step.keyword !== 'action' || step.number !== index + 1 ||
      !disabledOrUnset(step.disabled) || !disabledOrUnset(step.unfinished) || !only(step, STEP_METADATA))
      return manual(`Rebuild step ${index + 1} and its control flow manually.`)
    try {
      if (step.provider === 'workato_variable' && step.name === 'declare_variable') return variable(settings)
      if (step.provider === 'rest' && step.name === 'make_request_v2' && providers.has('rest')) return http(settings)
      return manual('Rebuild the unsupported connector or action.')
    } catch (error) {
      if (error instanceof ManualConversion) return manual(`Step ${index + 1}: ${error.message}`)
      throw error
    }
  })
  return { name: root.name, ...(root.description ? { description: root.description } : {}),
    at: input.trigger_at.slice(0, 5), timezone, ...(inherited ? { inherited: true } : {}),
    concurrency: root.concurrency ?? 1, actions }
}

type Projected = { kind: 'workato-recipe' | 'workato-asset'; sourceId: string; payload: ObjectValue }

/** Read the downloaded RLCM package in memory. Only projected recipe fields and
 * manual-conversion dispositions reach the shared door, never the original ZIP. */
export async function readWorkatoPackage(bytes: Uint8Array, accountTimezone?: string): Promise<Projected[]> {
  if (bytes.length > WORKATO_MAX_BYTES) return manual('Choose a Workato ZIP of at most 128 KiB.')
  const zip = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false })
  const records: Projected[] = [], paths = new Set<string>()
  let expanded = 0, recipes = 0
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      const path = entry.filename
      const parts = path.replace(/\/$/, '').split('/')
      if (!plainText(path, 300) || paths.has(path) || /[:\\]/u.test(path) ||
        parts.some(part => !part || part === '.' || part === '..'))
        return manual('The Workato ZIP has an invalid or repeated entry path.')
      if (paths.size === 80) return manual('The Workato ZIP has more than 80 entries.')
      paths.add(path)
      if (entry.directory) continue
      const mode = (entry.unixMode ?? 0) & 0o170000
      if ((mode && mode !== 0o100000) || entry.encrypted)
        return manual('Use a Workato ZIP with ordinary, unencrypted files.')
      if (records.length === MAX_ASSETS) return manual('Choose a Workato package with at most 20 assets.')
      if (!path.endsWith('.recipe.json')) {
        records.push({ kind: 'workato-asset', sourceId: path, payload: { manual: 'Recreate this Workato package asset separately.' } })
        continue
      }
      recipes++
      expanded += entry.uncompressedSize
      if (entry.uncompressedSize > MAX_RECIPE_BYTES || expanded > MAX_EXPANDED_BYTES)
        return manual('The Workato ZIP exceeds the expanded recipe size limit.')
      const contents = await readRecipeEntry(entry)
      let root: ObjectValue | undefined
      try { root = object(parseJson(new TextDecoder('utf-8', { fatal: true }).decode(contents), { artifact: path })) }
      catch { /* reported below */ }
      const id = root?.id
      const sourceId = (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
        (typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id)) ? `id:${id}` : path
      let payload: ObjectValue
      try {
        if (!root) throw new ManualConversion('This .recipe.json entry is invalid JSON or has duplicate keys.')
        payload = recipe(root, accountTimezone)
        try { assertNoCredentials(payload) }
        catch { throw new ManualConversion('Remove credential values and rebind connections before importing this recipe.') }
      } catch (error) {
        if (!(error instanceof ManualConversion)) throw error
        payload = { manual: error.message }
        if (name(root?.name)) {
          try {
            assertNoCredentials(root.name)
            payload.name = root.name
          } catch { /* report the source identity without its name */ }
        }
      }
      records.push({ kind: 'workato-recipe', sourceId, payload })
    }
  } finally { await zip.close() }
  if (!recipes) return manual('Choose a Workato export containing at least one .recipe.json file.')
  return records
}

async function readRecipeEntry(entry: FileEntry): Promise<Uint8Array> {
  const contents = new Uint8Array(entry.uncompressedSize)
  let offset = 0
  await entry.getData(new WritableStream<Uint8Array>({
    write(chunk) {
      if (offset + chunk.byteLength > contents.byteLength) return manual('The Workato ZIP has an invalid recipe size.')
      contents.set(chunk, offset)
      offset += chunk.byteLength
    },
  }), { checkSignature: true, checkOverlappingEntry: true })
  if (offset !== contents.byteLength) return manual('The Workato ZIP has an invalid recipe size.')
  return contents
}

export function workatoRefusal(error: unknown) {
  return error instanceof ManualConversion ? error.message : 'Choose a valid Workato Recipe lifecycle management ZIP.'
}

export function workatoSource(env: ImportTargetEnv, ownerId: string): ImportDoorSource {
  return {
    parse(value) {
      const row = object(value), payload = object(row?.payload)
      if (!row || !only(row, ['kind', 'sourceId', 'payload']) ||
        (row.kind !== 'workato-recipe' && row.kind !== 'workato-asset') ||
        !plainText(row.sourceId, 300) || !payload)
        throw new Error('Invalid Workato package projection')
      if (Array.isArray(payload.actions)) {
        for (const raw of payload.actions) {
          const action = object(raw)
          if (action?.kind === 'post' && typeof action.body === 'string') validateJsonBody(action.body)
        }
      }
      return { kind: row.kind, sourceId: row.sourceId, payload }
    },
    mapping: { version: 'crank-workato-rlcm-v1', map(record): MappingResult {
      const value = object(record.payload)!
      const label = name(value.name) ? value.name : undefined
      const report = (reason: string) => ({ effects: [], unmapped: [{ reason, ...(label ? { field: label } : {}) }] })
      if (value.manual !== undefined || record.kind !== 'workato-recipe')
        return report(plainText(value.manual, 180) ? value.manual : 'Recreate this Workato asset separately.')
      if (!name(value.name) || !plainText(value.timezone, 80) || typeof value.at !== 'string' || !minute.test(value.at) ||
        !Number.isInteger(value.concurrency) || !Array.isArray(value.actions) || !value.actions.length ||
        value.actions.length > MAX_ACTIONS)
        return report('Review the Workato recipe settings manually.')
      try {
        const steps = value.actions.map((raw, index): Json => {
          const action = object(raw), id = `workato_${index + 1}`
          if (action?.kind === 'variables') {
            const defaults = object(action.defaults)
            if (!defaults || !literal(defaults)) return manual('Review the variable defaults manually.')
            return { id, type: 'map', name: 'Declare variables',
              input: Object.fromEntries(Object.entries(defaults).map(([key, item]) => [key, { $literal: item }])) }
          }
          if (action?.kind === 'post' && (typeof action.body === 'string' || (object(action.body) && literal(action.body)))) {
            let url: string
            try { url = checkEgress(validateImportTargetUrl(env, action.url)).href }
            catch { return manual(`Step ${index + 1}: Use a public HTTP destination on the installation’s declared receiver origin.`) }
            // Older plans normalized the body into an object. New ZIPs preserve
            // the JSON text so precise numbers and whitespace survive dispatch.
            const encoding: ObjectValue = typeof action.body === 'string'
              ? { body_kind: 'raw', content_type: 'application/json' }
              : { body_kind: 'json' }
            return { id, type: 'http', name: name(action.label) ? action.label : 'Send JSON request', ...encoding,
              input: { method: 'POST', url: { $literal: url }, body: { $literal: action.body } } }
          }
          return manual('Convert the unsupported action manually.')
        })
        const graph: Json = {
          trigger: { type: 'schedule', at: value.at, timezone: value.timezone, missed: 'skip' },
          settings: { max_concurrency: value.concurrency }, steps,
        }
        validateGraph(graph)
        return {
          effects: [{ targetKind: 'workflow', targetId: `import-${sha256(canonicalJson(['workato', record.sourceId]))}`,
            value: { name: value.name, ...(typeof value.description === 'string' && value.description ? { description: value.description } : {}),
              created_by: ownerId, status: 'draft', graph } }],
          unmapped: [{ field: value.name, reason: `Supported daily schedule at ${value.at} (${value.timezone}${value.inherited ? ', Workato account timezone supplied by owner' : ''}); ${steps.length} native steps.` }],
        }
      } catch (error) {
        return report(error instanceof ManualConversion ? error.message : 'Review the schedule or native step configuration manually.')
      }
    } },
  }
}

import { StepError } from '../engine/errors'
import { isObject } from '../engine/values'
import { requireValue } from '../model'

type Choice = { label: string; options: { value: string; label: string }[] }

export function manualInputChoices(trigger: Record<string, unknown>) {
  return trigger.type === 'manual' ? Object.entries((trigger.input_choices ?? {}) as Record<string, Choice>) : []
}

const label = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 80

export function validateManualChoices(value: unknown) {
  if (value === undefined) return
  const fail = (message: string): never => { throw new StepError('validation', `Trigger: ${message}`) }
  if (!isObject(value) || Object.keys(value).length > 12) return fail('input_choices must be an object with at most 12 fields')
  for (const [name, field] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name) || Object.hasOwn(Object.prototype, name)) fail(`input_choices has an invalid field name: ${name}`)
    if (!isObject(field) || !label(field.label) || !Array.isArray(field.options) || field.options.length < 1 || field.options.length > 30) {
      return fail(`input_choices.${name} needs a label and 1 to 30 options`)
    }
    const values = new Set<string>()
    for (const option of field.options) {
      if (!isObject(option) || typeof option.value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,59}$/.test(option.value) || !label(option.label) || values.has(option.value)) {
        return fail(`input_choices.${name} options need unique value slugs and labels`)
      }
      values.add(option.value)
    }
  }
}

export function requireManualChoices(trigger: Record<string, unknown>, input: unknown) {
  const fields = manualInputChoices(trigger)
  if (!fields.length) return
  requireValue(isObject(input), 'Run input must be a JSON object', 422)
  for (const [name, field] of fields) {
    requireValue(Object.hasOwn(input, name) && field.options.some(option => option.value === input[name]),
      `${field.label} (${name}) must be one of: ${field.options.map(option => option.value).join(', ')}`, 422)
  }
}

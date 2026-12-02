import { isObject } from '../engine/values'
import { requireValue } from '../model'

export const RUN_CHOICE_PREFIX = 'run_choice_'

type Choice = { label: string; options: { value: string; label: string }[] }

export function manualInputChoices(trigger: Record<string, unknown>) {
  return trigger.type === 'manual' ? Object.entries((trigger.input_choices ?? {}) as Record<string, Choice>) : []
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

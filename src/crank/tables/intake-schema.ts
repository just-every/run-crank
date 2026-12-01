import { StepError } from '../engine/errors'
import { isObject } from '../engine/values'
import { intakeFieldError } from './intake-definition.mjs'

export interface IntakeField { name: string; label: string; type: 'text' | 'number' | 'boolean'; required: boolean }

export function intakeFields(value: unknown): IntakeField[] {
  const error = intakeFieldError(value)
  if (error) throw new StepError('validation', error)
  return (value as IntakeField[]).map(({ name, label, type, required }) => ({ name, label: label.trim(), type, required }))
}

export function intakeValues(fields: IntakeField[], values: unknown) {
  if (!isObject(values) || Object.keys(values).some(name => !fields.some(field => field.name === name))) {
    throw new StepError('validation', 'Supply only the fields declared by this form')
  }
  return Object.fromEntries(fields.map(field => {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : null
    const valid = value === null ? !field.required : field.type === 'text' ?
      typeof value === 'string' && value.length <= 1000 && (!field.required || !!value.trim()) :
      field.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === 'boolean'
    if (!valid) throw new StepError('validation', `${field.label} requires ${field.type === 'text' ? 'text of up to 1000 characters' : field.type === 'number' ? 'a finite number' : 'a yes or no value'}`)
    return [field.name, value]
  }))
}

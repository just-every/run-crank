import { StepError } from '../engine/errors'
import { isObject } from '../engine/values'

export const INTAKE_TYPES = ['text', 'number', 'boolean'] as const
export interface IntakeField { name: string; label: string; type: typeof INTAKE_TYPES[number]; required: boolean }

export function intakeFields(value: unknown): IntakeField[] {
  const invalid = (message: string): never => { throw new StepError('validation', message) }
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return invalid('Add 1 to 20 intake fields')
  const names = new Set<string>()
  return value.map(field => {
    if (!isObject(field) || typeof field.name !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(field.name) || ['constructor', 'prototype'].includes(field.name) || names.has(field.name)) {
      return invalid('Use unique field names with up to 40 lowercase letters, digits or underscores, starting with a letter')
    }
    if (typeof field.label !== 'string' || !field.label.trim() || field.label.length > 80 || /[\u0000-\u001f\u007f]/.test(field.label) ||
      !INTAKE_TYPES.includes(field.type as IntakeField['type']) || typeof field.required !== 'boolean') {
      return invalid(`Field ${field.name} needs a label, a supported type and an explicit required setting`)
    }
    names.add(field.name)
    return { name: field.name, label: field.label.trim(), type: field.type as IntakeField['type'], required: field.required }
  })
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

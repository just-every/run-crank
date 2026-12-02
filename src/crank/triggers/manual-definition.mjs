const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validLabel = value => typeof value === 'string' && value.trim() && value.length <= 80

export function manualChoicesError(trigger) {
  const value = trigger?.input_choices
  if (value === undefined) return
  if (trigger.type !== 'manual') return 'input_choices requires a manual trigger'
  if (!isObject(value) || Object.keys(value).length > 12) return 'input_choices must be an object with at most 12 fields'
  for (const [name, field] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(name) || Object.hasOwn(Object.prototype, name)) return `input_choices has an invalid field name: ${name}`
    if (!isObject(field) || !validLabel(field.label) || !Array.isArray(field.options) || field.options.length < 1 || field.options.length > 30) {
      return `input_choices.${name} needs a label and 1 to 30 options`
    }
    const values = new Set()
    for (const option of field.options) {
      if (!isObject(option) || typeof option.value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,59}$/.test(option.value) || !validLabel(option.label) || values.has(option.value)) {
        return `input_choices.${name} options need unique value slugs and nonblank labels`
      }
      values.add(option.value)
    }
  }
}

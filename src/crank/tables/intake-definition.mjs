export function intakeFieldError(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return 'Add 1 to 20 intake fields';
  const names = new Set();
  for (const field of value) {
    if (!field || typeof field !== 'object' || Array.isArray(field) || typeof field.name !== 'string' ||
        !/^[a-z][a-z0-9_]{0,39}$/.test(field.name) || ['constructor', 'prototype'].includes(field.name) || names.has(field.name)) {
      return 'Use unique field names with up to 40 lowercase letters, digits or underscores, starting with a letter';
    }
    if (typeof field.label !== 'string' || !field.label.trim() || field.label.length > 80 || /[\u0000-\u001f\u007f]/.test(field.label) ||
        !['text', 'number', 'boolean'].includes(field.type) || typeof field.required !== 'boolean') {
      return `Field ${field.name} needs a label, a supported type and an explicit required setting`;
    }
    names.add(field.name);
  }
  return null;
}

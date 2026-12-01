// Literal distribution pins shared by workflow authoring and the task protocol.
const namePattern = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const versionPattern = /^(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:(?:a|b|rc)[0-9]+)?(?:\.post[0-9]+)?(?:\.dev[0-9]+)?(?:\+[a-z0-9]+(?:\.[a-z0-9]+)*)?$/;

export function pythonDependencyPins(dependencies, language) {
  const pins = new Map();
  if (dependencies === undefined) return pins;
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    throw new Error('dependencies must be an object mapping Python distribution names to exact versions.');
  }
  const entries = Object.entries(dependencies);
  if (entries.length && language !== 'python') throw new Error('Dependency pins are supported only for Python.');
  if (entries.length > 16) throw new Error('Declare at most 16 Python dependency pins.');
  for (const [name, version] of entries) {
    if (name.length > 100 || !namePattern.test(name)) throw new Error('Invalid Python distribution name.');
    if (typeof version !== 'string' || version.length > 64 || !versionPattern.test(version)) {
      throw new Error('Python dependencies require literal exact versions (for example 1.2.3).');
    }
    const normalized = name.toLowerCase().replace(/[-_.]+/g, '-');
    if (pins.has(normalized)) throw new Error('Declare each Python distribution only once.');
    pins.set(normalized, version);
  }
  return pins;
}

import { StepError } from '../errors'
import { text, type Args } from './args'

/** Validate mapped JSON before dispatch, keeping Make's rendered text byte for byte. */
export function makeJsonText(args: Args): string {
  const value = text(args)
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch {
    throw new StepError('mapping', 'The mapped Make HTTP body is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object') throw new StepError('mapping', 'The mapped Make HTTP body must be a JSON object or array')
  return value
}

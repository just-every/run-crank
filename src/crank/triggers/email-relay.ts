import { timingSafeEqual } from 'node:crypto'
import { json, type CrankEnv } from '../model'
import { emailAddress, emailAuthenticationMethods, receiveEmail, type RelayAuthentication } from './email'

const relayToken = /^[0-9a-f]{64}$/
const encoder = new TextEncoder()

export function relayCredential(env: CrankEnv) {
  const secret = env.CRANK_INBOUND_RELAY_TOKEN
  return env.RER_DEMO !== '1' && secret && relayToken.test(secret) ? secret : undefined
}

export async function receiveRelayEmail(request: Request, env: CrankEnv, defer?: (work: Promise<unknown>) => void): Promise<Response> {
  const secret = relayCredential(env)
  if (!secret) return json({ error: 'Not found' }, 404)
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
  const authorization = request.headers.get('authorization')
  const presented = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
  if (!relayToken.test(presented) || !timingSafeEqual(encoder.encode(secret), encoder.encode(presented))) {
    return json({ error: 'Relay authentication required' }, 401)
  }
  if (request.headers.get('content-type') !== 'message/rfc822') return json({ error: 'Use message/rfc822' }, 415)
  const from = request.headers.get('x-crank-email-from')
  const to = request.headers.get('x-crank-email-to')
  if (!from || !to || !emailAddress(from) || !emailAddress(to) || !request.body) {
    return json({ error: 'Envelope sender, recipient and raw email are required' }, 400)
  }
  const envelopeAligned = request.headers.get('x-crank-email-envelope-aligned')
  if (envelopeAligned !== 'yes' && envelopeAligned !== 'no') return json({ error: 'Invalid relay envelope alignment' }, 400)
  const results = {} as RelayAuthentication['results']
  for (const method of emailAuthenticationMethods) {
    const result = request.headers.get('x-crank-email-' + method)
    if (result !== 'pass' && result !== 'fail' && result !== 'temporary') return json({ error: 'Invalid relay authentication results' }, 400)
    results[method] = result
  }
  try {
    const rejection = await receiveEmail({ from, to, raw: request.body }, env, defer, { results, envelopeAligned: envelopeAligned === 'yes' })
    return rejection ? json({ rejection }, 422) : new Response(null, { status: 202 })
  } catch {
    return json({ error: 'Email admission temporarily unavailable' }, 503)
  }
}

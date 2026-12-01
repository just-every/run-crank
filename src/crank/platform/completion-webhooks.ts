import { validateDestination } from '@runeditrun/rer/internal/modules/integrations/core/destination.ts'
import { createWebhookProtocol } from '@runeditrun/rer/internal/modules/integrations/core/webhook.ts'
import type { WireRequest } from '@runeditrun/rer/internal/modules/integrations/core/types.ts'
import { authorize, guardedBatch, requireOwner, requireWriteOrigin } from '../access'
import { open, randomToken, seal } from '../connections/vault'
import { boundedFetch, checkEgress } from '../engine/egress'
import { body, CrankError, id, json, now, requireValue, stmt, text, type Actor, type CrankEnv } from '../model'
import { auditStatementWhen } from '../ops/audit'
import { RESTORED_OWNER } from '../restore-policy.mjs'
import { getWorkflow } from '../workflows/store'

type Subscription = {
  id: string; workflow_id: string; endpoint: string | null; secret_version: number
  created_at: string; rotated_at: string | null; revoked_at: string | null
}
type Delivery = {
  subscription_id: string; event_seq: number; attempt_count: number
}
type AttemptResult = 'delivered' | 'rejected' | 'retryable' | 'unconfirmed' | 'configuration_error'

const EVENT = 'run.completed'
const RETRY_DELAYS = [60_000, 300_000, 900_000, 3_600_000]
const PAGE_SIZE = 50
const SUBSCRIPTION_FIELDS = "id,workflow_id,NULLIF(endpoint,'') AS endpoint,secret_version,created_at,rotated_at,revoked_at"
const eventId = (sequence: number) => `run-status-${sequence}`
const binding = (subscription: string) => `crank-completion-subscription:${subscription}`
const timestamp = (time: number) => new Date(time).toISOString()

function receiver(value: unknown) {
  const raw = text(value, 'endpoint', 2048)
  requireValue(!/[?#]/.test(raw), 'Receiver URLs cannot have a query or fragment')
  try { return checkEgress(validateDestination(raw).href).href }
  catch { throw new CrankError(422, 'Use a public HTTPS receiver without credentials or a nonstandard port') }
}

async function subscriptions(env: CrankEnv, workflow: string, after: string | null) {
  const { results } = await stmt(env, `SELECT ${SUBSCRIPTION_FIELDS} FROM crank_completion_subscriptions
    WHERE workflow_id=? AND id>? ORDER BY id LIMIT ?`, workflow, after ?? '', PAGE_SIZE + 1).all<Subscription>()
  return { subscriptions: results.slice(0, PAGE_SIZE), next: results.length > PAGE_SIZE ? results[PAGE_SIZE - 1].id : null }
}

async function subscriptionFor(env: CrankEnv, workflow: string, subscription: string) {
  const row = await stmt(env, `SELECT ${SUBSCRIPTION_FIELDS} FROM crank_completion_subscriptions WHERE workflow_id=? AND id=?`, workflow, subscription).first<Subscription>()
  requireValue(row, 'Subscription not found', 404)
  return row
}

async function createSubscription(env: CrankEnv, actor: Actor, workflow: string, input: Record<string, unknown>) {
  requireValue(input.approved === true, 'Approve sending completion metadata to this exact receiver')
  const endpoint = receiver(input.endpoint), subscription = id(), at = now()
  const secret = randomToken(), encrypted = await seal(env, binding(subscription), secret)
  const [inserted] = await guardedBatch(env, actor, 'owner', [
    stmt(env, `INSERT INTO crank_completion_subscriptions(id,workflow_id,endpoint,secret_iv,secret_ciphertext,created_at)
      SELECT ?,id,?,?,?,? FROM crank_workflows WHERE id=? AND owner_id!=?
      AND NOT EXISTS(SELECT 1 FROM crank_completion_subscriptions WHERE workflow_id=? AND endpoint=? AND revoked_at IS NULL)`,
      subscription, endpoint, encrypted.iv, encrypted.ciphertext, at, workflow, RESTORED_OWNER, workflow, endpoint),
    auditStatementWhen(env, 'changes()=1', [], actor.id, 'completion_webhook.create', 'completion_webhook', subscription, { workflow_id: workflow }),
  ])
  requireValue(inserted.meta.changes === 1, 'This receiver is already subscribed or the workflow is awaiting adoption', 409)
  return { ...await subscriptionFor(env, workflow, subscription), signing_secret: secret }
}

async function rotateSubscription(env: CrankEnv, actor: Actor, row: Subscription) {
  const secret = randomToken(), encrypted = await seal(env, binding(row.id), secret), at = now()
  const [updated] = await guardedBatch(env, actor, 'owner', [
    stmt(env, `UPDATE crank_completion_subscriptions SET secret_iv=?,secret_ciphertext=?,secret_version=secret_version+1,rotated_at=?
      WHERE id=? AND endpoint!='' AND revoked_at IS NULL AND secret_version=?`, encrypted.iv, encrypted.ciphertext, at, row.id, row.secret_version),
    auditStatementWhen(env, 'changes()=1', [], actor.id, 'completion_webhook.rotate', 'completion_webhook', row.id, { workflow_id: row.workflow_id }),
  ])
  requireValue(updated.meta.changes === 1, 'Subscription was revoked or rotated by another request', 409)
  return { ...row, secret_version: row.secret_version + 1, rotated_at: at, signing_secret: secret }
}

async function revokeSubscription(env: CrankEnv, actor: Actor, row: Subscription) {
  await guardedBatch(env, actor, 'owner', [
    stmt(env, "UPDATE crank_completion_subscriptions SET revoked_at=?,secret_iv=NULL,secret_ciphertext=NULL WHERE id=? AND endpoint!='' AND revoked_at IS NULL", now(), row.id),
    auditStatementWhen(env, 'changes()=1', [], actor.id, 'completion_webhook.revoke', 'completion_webhook', row.id, { workflow_id: row.workflow_id }),
    stmt(env, "UPDATE crank_completion_deliveries SET state='cancelled',due_at=NULL WHERE subscription_id=? AND state='queued'", row.id),
  ])
  return subscriptionFor(env, row.workflow_id, row.id)
}

async function attemptsFor(env: CrankEnv, subscription: string, before: string | null) {
  const cursor = before === null ? Number.MAX_SAFE_INTEGER : Number(before)
  requireValue(Number.isSafeInteger(cursor) && cursor > 0, 'before must be a positive attempt cursor')
  const { results } = await stmt(env, `SELECT a.seq,a.event_seq,a.number,a.secret_version,a.started_at,a.finished_at,a.outcome,a.http_status,
      d.run_id,d.outcome AS run_status,d.state AS delivery_state,d.due_at AS next_attempt_at
    FROM crank_completion_attempts a JOIN crank_completion_deliveries d USING(subscription_id,event_seq)
    WHERE a.subscription_id=? AND a.seq<? ORDER BY a.seq DESC LIMIT ?`, subscription, cursor, PAGE_SIZE + 1)
    .all<{ seq: number; event_seq: number; run_id: string; run_status: string; number: number; secret_version: number; started_at: string; finished_at: string | null; outcome: string; http_status: number | null; delivery_state: string; next_attempt_at: string | null }>()
  return {
    attempts: results.slice(0, PAGE_SIZE).map(({ seq, event_seq, ...row }) => ({ event_id: eventId(event_seq), ...row })),
    next: results.length > PAGE_SIZE ? String(results[PAGE_SIZE - 1].seq) : null,
  }
}

export async function completionWebhookApi(request: Request, env: CrankEnv, url: URL): Promise<Response | null> {
  const match = /^\/api\/crank\/v1\/workflows\/([^/]+)\/completion-webhooks(?:\/([^/]+)(?:\/(attempts|rotate|revoke))?)?$/.exec(url.pathname)
  if (!match) return null
  try {
    const actor = await authorize(request, env)
    requireOwner(actor)
    if (request.method === 'POST') requireWriteOrigin(request, env, actor)
    const workflow = text(decodeURIComponent(match[1]), 'workflow ID')
    await getWorkflow(env, workflow)
    if (!match[2]) {
      if (request.method === 'GET') return json(await subscriptions(env, workflow, url.searchParams.get('after')))
      if (request.method === 'POST') return json(await createSubscription(env, actor, workflow, await body(request)), 201)
    } else {
      const row = await subscriptionFor(env, workflow, text(decodeURIComponent(match[2]), 'subscription ID'))
      if (request.method === 'GET' && !match[3]) return json(row)
      if (request.method === 'GET' && match[3] === 'attempts') return json(await attemptsFor(env, row.id, url.searchParams.get('before')))
      if (request.method === 'POST' && (match[3] === 'rotate' || match[3] === 'revoke')) {
        requireValue(row.endpoint, 'Archived subscriptions are read-only. Create a new subscription to approve a receiver.', 409)
      }
      if (request.method === 'POST' && match[3] === 'rotate') return json(await rotateSubscription(env, actor, row))
      if (request.method === 'POST' && match[3] === 'revoke') return json(await revokeSubscription(env, actor, row))
    }
    return json({ error: 'Method not allowed' }, 405)
  } catch (error) {
    if (error instanceof CrankError) return json({ error: error.message }, error.status)
    if (error instanceof URIError) return json({ error: 'Invalid path encoding' }, 400)
    throw error
  }
}

async function finish(env: CrankEnv, row: Delivery, lease: string, result: AttemptResult, status: number | null, time: number) {
  const delay = result === 'retryable' || result === 'unconfirmed' ? RETRY_DELAYS[row.attempt_count - 1] : undefined
  const due = delay === undefined ? null : timestamp(time + delay)
  const active = "EXISTS(SELECT 1 FROM crank_completion_subscriptions s WHERE s.id=subscription_id AND s.endpoint!='' AND s.revoked_at IS NULL)"
  await env.DB.batch([
    stmt(env, `UPDATE crank_completion_attempts SET finished_at=?,outcome=?,http_status=? WHERE subscription_id=? AND event_seq=? AND number=?
      AND EXISTS(SELECT 1 FROM crank_completion_deliveries WHERE subscription_id=? AND event_seq=? AND lease_id=?)`,
      timestamp(time), result, status, row.subscription_id, row.event_seq, row.attempt_count, row.subscription_id, row.event_seq, lease),
    stmt(env, `UPDATE crank_completion_deliveries SET state=CASE WHEN ?='delivered' THEN 'delivered'
      WHEN NOT ${active} THEN 'cancelled' WHEN ? IS NOT NULL THEN 'queued' ELSE 'failed' END,
      due_at=CASE WHEN ${active} THEN ? END,lease_id=NULL,lease_until=NULL WHERE subscription_id=? AND event_seq=? AND lease_id=?`,
      result, due, due, row.subscription_id, row.event_seq, lease),
  ])
}

type Candidate = Delivery & {
  run_id: string; outcome: string; occurred_at: string; workflow_id: string; endpoint: string
  secret_version: number; secret_iv: string; secret_ciphertext: string
}

async function dispatch(env: CrankEnv, row: Candidate, time: number) {
  let wire: WireRequest | undefined
  try {
    const endpoint = receiver(row.endpoint)
    const protocol = createWebhookProtocol({
      resolveDestination: async () => endpoint,
      signingKey: async () => new TextEncoder().encode(await open<string>(env, binding(row.subscription_id), row.secret_iv, row.secret_ciphertext)),
    })
    const event = eventId(row.event_seq)
    wire = await protocol.prepare({
      id: event, tenant: row.workflow_id, destinationId: row.subscription_id, event: EVENT, protocol: 'webhook',
      body: JSON.stringify({ event_id: event, type: EVENT, occurred_at: row.occurred_at, workflow_id: row.workflow_id, run_id: row.run_id, status: row.outcome }),
    }, Date.now())
  } catch { /* Record a safe preflight result without contacting the receiver. */ }

  const lease = id(), startedAt = Date.now()
  const [claim] = await env.DB.batch([
    stmt(env, `UPDATE crank_completion_deliveries SET state='sending',due_at=NULL,lease_id=?,lease_until=?,attempt_count=attempt_count+1
      WHERE subscription_id=? AND event_seq=? AND state='queued' AND due_at<=? AND attempt_count=?
      AND EXISTS(SELECT 1 FROM crank_completion_subscriptions WHERE id=? AND endpoint!='' AND revoked_at IS NULL AND secret_version=?)`,
      lease, timestamp(startedAt + 60_000), row.subscription_id, row.event_seq, timestamp(time), row.attempt_count, row.subscription_id, row.secret_version),
    stmt(env, `INSERT INTO crank_completion_attempts(subscription_id,event_seq,number,secret_version,started_at)
      SELECT subscription_id,event_seq,attempt_count,?,? FROM crank_completion_deliveries WHERE subscription_id=? AND event_seq=? AND lease_id=?`,
      row.secret_version, timestamp(startedAt), row.subscription_id, row.event_seq, lease),
  ])
  if (!claim.meta.changes) return

  let outcome: AttemptResult = 'configuration_error', status: number | null = null
  if (wire) {
    try {
      const response = await boundedFetch(wire.url, { method: 'POST', headers: wire.headers, body: wire.body, timeoutMs: 8_000, maxBytes: 8_192 })
      status = response.status
      outcome = status >= 200 && status < 300 ? 'delivered' : status === 408 || status === 429 || status >= 500 ? 'retryable' : 'rejected'
    } catch { outcome = 'unconfirmed' }
  }
  await finish(env, { ...row, attempt_count: row.attempt_count + 1 }, lease, outcome, status, Math.max(time, Date.now()))
}

export async function flushCompletionWebhooks(env: CrankEnv, time: number) {
  const at = timestamp(time)
  const expired = await stmt(env, `SELECT subscription_id,event_seq,attempt_count,lease_id FROM crank_completion_deliveries
    WHERE state='sending' AND lease_until<=? ORDER BY lease_until LIMIT 20`, now()).all<Delivery & { lease_id: string }>()
  for (const row of expired.results) await finish(env, row, row.lease_id, 'unconfirmed', null, Math.max(time, Date.now()))
  const due = await stmt(env, `SELECT d.*,s.workflow_id,s.endpoint,s.secret_version,s.secret_iv,s.secret_ciphertext
    FROM crank_completion_deliveries d JOIN crank_completion_subscriptions s ON s.id=d.subscription_id
    WHERE d.state='queued' AND d.due_at<=? AND s.endpoint!='' AND s.revoked_at IS NULL ORDER BY d.due_at,d.event_seq,d.subscription_id LIMIT 10`, at).all<Candidate>()
  await Promise.all(due.results.map(row => dispatch(env, row, time)))
}

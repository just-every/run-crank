import { action, chip, esc, hidden, timestamp } from './document'

interface Subscription {
  id: string; workflow_id: string; endpoint: string | null; secret_version: number; revoked_at: string | null
}
interface Attempt {
  event_id: string; run_id: string; run_status: string; number: number; secret_version: number; started_at: string
  outcome: string; http_status: number | null; delivery_state: string; next_attempt_at: string | null
}
const workflowPath = (id: string) => `/app/workflows/${encodeURIComponent(id)}/completion-webhooks`
const apiPath = (id: string) => `/api/crank/v1/workflows/${encodeURIComponent(id)}/completion-webhooks`
const receiverLabel = (subscription: Subscription) => subscription.endpoint === null
  ? 'Receiver omitted from archive ' + chip('archived')
  : `<code>${esc(subscription.endpoint)}</code> ${chip(subscription.revoked_at ? 'revoked' : 'active')}`

export function completionSubscriptions(workflow: string, page: { subscriptions: Subscription[]; next: string | null }, awaitingAdoption: boolean) {
  const back = workflowPath(workflow), api = apiPath(workflow)
  const rows = page.subscriptions.map(subscription => {
    const path = `${api}/${encodeURIComponent(subscription.id)}`
    return `<li><p>${receiverLabel(subscription)}</p>
      <p><a href="${esc(back + '/' + encodeURIComponent(subscription.id))}">Delivery attempts</a></p>
      ${subscription.endpoint === null || subscription.revoked_at ? '' : action(path + '/rotate', 'Rotate signing secret', { return_to: back }, 'secondary') + action(path + '/revoke', 'Revoke subscription', { return_to: back }, 'danger')}</li>`
  }).join('')
  const setup = awaitingAdoption ? '<p>Review and adopt this restored workflow before subscribing a receiver.</p>' : `<form method="post" action="/app/action">
    ${hidden('path', api)}${hidden('return_to', back)}
    <label>Receiver URL<input name="endpoint" type="url" placeholder="https://receiver.example/events" required maxlength="2048"></label>
    <label><input type="checkbox" name="approved" value="true" required> Approve sending this workflow's terminal status, run and workflow IDs, and event time to this receiver.</label>
    <button class="btn btn-primary">Subscribe receiver</button>
  </form>`
  return `<section class="panel"><h2>Subscribe a receiver</h2><p>Crank signs notifications for future production outcomes. The receiver should verify the signature and deduplicate retries by event ID.</p>${setup}</section>
    <section class="panel"><h2>Subscriptions</h2>${rows ? `<ul>${rows}</ul>` : '<p>No completion webhooks configured.</p>'}
    ${page.next ? `<a href="${esc(back + '?after=' + encodeURIComponent(page.next))}">More subscriptions</a>` : ''}</section>`
}

export function completionAttempts(workflow: string, subscription: Subscription, page: { attempts: Attempt[]; next: string | null }) {
  const back = workflowPath(workflow), current = back + '/' + encodeURIComponent(subscription.id)
  const archived = subscription.endpoint === null
  const rows = page.attempts.map(attempt => `<tr><td><code>${esc(attempt.event_id)}</code><br><a href="/app/workflow-runs/${esc(encodeURIComponent(attempt.run_id))}">Run details</a></td>
    <td>${chip(attempt.run_status)}</td><td>${attempt.number} · Key ${attempt.secret_version}</td><td>${timestamp(attempt.started_at)}</td>
    <td>${chip(attempt.outcome)}${attempt.http_status === null ? '' : ` HTTP ${attempt.http_status}`}</td>
    <td>${chip(attempt.delivery_state)}${!archived && attempt.next_attempt_at ? `<br>Retry after ${timestamp(attempt.next_attempt_at)}` : ''}</td></tr>`).join('')
  return `<section class="panel"><h2>Delivery attempts</h2><p>${receiverLabel(subscription)}</p>
    ${archived ? '<p>Delivery states reflect the time of export. Archived deliveries cannot resume.</p>' : ''}
    ${rows ? `<div class="table-scroll"><table><thead><tr><th scope="col">Event</th><th scope="col">Run status</th><th scope="col">Attempt</th><th scope="col">Started</th><th scope="col">Result</th><th scope="col">Delivery</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>No deliveries have been attempted.</p>'}
    ${page.next ? `<p><a href="${esc(current + '?before=' + encodeURIComponent(page.next))}">Older attempts</a></p>` : ''}
    <p><a href="${esc(back)}">Back to completion webhooks</a></p></section>`
}

export function completionSigningSecret(subscription: Subscription & { signing_secret: string }) {
  const back = workflowPath(subscription.workflow_id)
  return `<section class="panel"><h2>Save the signing secret</h2>
    <p>This secret is shown once. Configure it on the receiver for key version ${subscription.secret_version}. New attempts use this key immediately.</p>
    <label>Signing secret<input readonly autocomplete="off" value="${esc(subscription.signing_secret)}"></label>
    <p><a href="${esc(back)}">Back to completion webhooks</a></p></section>`
}

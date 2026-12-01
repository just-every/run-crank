import { OUTAGE_HTTP_STATUSES } from '../connectors/retry-policy'
import { RETRY_CHECKPOINT, RETRY_WAIT_CHECKPOINT } from '../connectors/retry-wait'
import { now, stmt, type CrankEnv } from '../model'

const HISTORY = `SELECT o.subject_id AS id, json_extract(o.detail_json,'$.origin') AS origin,
  o.at AS started_at, c.at AS cleared_at
  FROM crank_audit o LEFT JOIN crank_audit c ON c.id='retry-outage-cleared:'||o.subject_id
  WHERE o.action='retry_outage.opened'`

const ATTEMPTS = `FROM crank_wf_runs r JOIN crank_wf_attempts a ON a.run_id=r.id
  JOIN crank_wf_steps s ON s.run_id=a.run_id AND s.path=a.path
  WHERE r.mode='production' AND a.http_status IN (${OUTAGE_HTTP_STATUSES.join(',')})`
const WAITING = "r.status IN ('waiting','awaiting_approval')"
const RETRYING = "r.status IN ('queued','running')"
const RESTORE_FENCED = "r.status='paused' AND json_extract(r.error_json,'$.category')='restore_fence'"
const PENDING = `(${WAITING} AND ${RETRY_WAIT_CHECKPOINT}) OR (${RETRYING} AND ${RETRY_CHECKPOINT})`
const EARLIER_FAILURE = `EXISTS(SELECT 1 FROM crank_wf_attempts earlier
  WHERE earlier.run_id=a.run_id AND earlier.path=a.path AND earlier.request_key=a.request_key
  AND earlier.budget_started_at=a.budget_started_at
  AND earlier.retry_number<a.retry_number AND earlier.http_status IN (${OUTAGE_HTTP_STATUSES.join(',')}))`

// A running mutating step overwrites its retry marker before dispatch. Keep its
// parked attempt until that step settles. An imported retry checkpoint remains
// historical until the owner chooses resume or cancel.
const BACKLOG = `SELECT h.id, r.id AS run_id, ${WAITING} AS waiting, (${RESTORE_FENCED}) AS restore_fenced FROM active h
  JOIN crank_wf_attempts a ON a.destination_origin=h.origin
  JOIN crank_wf_runs r ON r.id=a.run_id JOIN crank_wf_steps s ON s.run_id=a.run_id AND s.path=a.path
  WHERE r.mode='production' AND a.http_status IN (${OUTAGE_HTTP_STATUSES.join(',')})
  AND (${PENDING}
    OR (${RETRYING} AND s.status='running' AND a.retry_parked_at>=h.started_at)
    OR (${RESTORE_FENCED} AND ${RETRY_CHECKPOINT}))`
const ACTIVE = `SELECT * FROM (${HISTORY}) WHERE cleared_at IS NULL`

export function clearRetryOutages(env: CrankEnv, at = now()) {
  return stmt(env, `WITH active AS (${ACTIVE}), backlog AS (${BACKLOG})
    INSERT INTO crank_audit(id,at,actor_id,action,subject_kind,subject_id,detail_json)
    SELECT 'retry-outage-cleared:'||h.id,?,'system:recovery','retry_outage.cleared','retry_outage',h.id,'{}'
    FROM active h WHERE NOT EXISTS(SELECT 1 FROM backlog b WHERE b.id=h.id)
    ON CONFLICT(id) DO NOTHING`, at)
}

/** Append-only incident history uses the same company database and recovery
 * journal as Operations. The batch serializes opening and clearing with the
 * run settlement, so concurrent runs cannot create duplicate alerts. */
export function retryOutageStatements(env: CrankEnv) {
  return [
    clearRetryOutages(env),
    stmt(env, `WITH active AS (${ACTIVE}), candidates AS (
        SELECT a.destination_origin AS origin, MIN(a.retry_parked_at) AS started_at
        ${ATTEMPTS} AND (${PENDING})
        GROUP BY a.destination_origin HAVING COUNT(*)>=2 OR MAX(${EARLIER_FAILURE})=1
      ), new_outages AS MATERIALIZED (
        SELECT lower(hex(randomblob(16))) AS id, origin, started_at FROM candidates
        WHERE NOT EXISTS(SELECT 1 FROM active h WHERE h.origin=candidates.origin)
      )
      INSERT INTO crank_audit(id,at,actor_id,action,subject_kind,subject_id,detail_json)
      SELECT id,started_at,'system:recovery','retry_outage.opened','retry_outage',id,json_object('origin',origin)
      FROM new_outages`),
  ]
}

interface RetryOutage {
  id: string
  origin: string
  started_at: string
}

export async function retryOutageReport(env: CrankEnv) {
  const [, , active, recent] = await env.DB.batch([
    ...retryOutageStatements(env),
    stmt(env, `WITH active AS (${ACTIVE}), backlog AS (${BACKLOG})
      SELECT h.id,h.origin,h.started_at,
        COUNT(DISTINCT CASE WHEN b.waiting THEN b.run_id END) AS waiting_runs,
        COUNT(DISTINCT CASE WHEN NOT b.waiting THEN b.run_id END) AS retrying_runs
      FROM active h JOIN backlog b ON b.id=h.id WHERE NOT b.restore_fenced
      GROUP BY h.id ORDER BY h.started_at,h.id`),
    stmt(env, `SELECT * FROM (${HISTORY}) WHERE cleared_at IS NOT NULL ORDER BY cleared_at DESC,id LIMIT 30`),
  ])
  return {
    active: active.results as (RetryOutage & { waiting_runs: number; retrying_runs: number })[],
    recent: recent.results as (RetryOutage & { cleared_at: string })[],
  }
}

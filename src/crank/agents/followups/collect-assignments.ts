import { authority, guardedBatch, requireOwner } from '../../access'
import { id, now, requireValue, stmt, text, type Actor, type CrankEnv } from '../../model'
import { auditStatementWhen } from '../../ops/audit'

const source = `FROM crank_waits w JOIN crank_wf_runs r ON r.id=w.run_id
  JOIN crank_workflows f ON f.id=r.workflow_id
  JOIN crank_wf_steps s ON s.run_id=w.run_id AND s.path=w.path`
const assignable = `w.kind='approval' AND s.type='collect' AND r.mode='production' AND r.grant_id IS NULL
  AND f.owner_id!='restore:awaiting-adoption'`
const pending = `w.resolved_at IS NULL AND r.status='awaiting_approval' AND f.status='published'
  AND (w.expires_at IS NULL OR w.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
export const currentCollectAssignmentMembers = `JOIN oa_operators person ON person.id=a.assignee_id AND person.version=a.assignee_version AND person.status='active'
  JOIN oa_operators owner ON owner.id=a.owner_id AND owner.version=a.owner_version AND owner.status='active' AND owner.role='owner'`
const assigned = `${source} JOIN crank_collect_assignments a ON a.wait_id=w.id ${currentCollectAssignmentMembers}`
export const collectInboxLink = (assignmentId: string) => `/app/inbox/data-requests/${encodeURIComponent(assignmentId)}`

function personFence(actor: Actor) {
  requireValue(!actor.tokenId && !actor.grantId && ['native','dev','oidc','password'].includes(actor.kind), 'A workspace person session is required', 403)
  return authority(actor, 'read')
}

export async function assignCollectRequest(env: CrankEnv, actor: Actor, input: Record<string, unknown>) {
  requireOwner(actor)
  const runId = text(input.run_id, 'run_id'), path = text(input.path, 'path', 1000)
  const assignee = input.assignee_id === '' || input.assignee_id === null ? null : text(input.assignee_id, 'assignee_id')
  const wait = await stmt(env, `SELECT w.id ${source} WHERE ${assignable} AND ${pending} AND w.run_id=? AND w.path=?`, runId, path).first<{ id: string }>()
  requireValue(wait, 'Choose a waiting data request on a published production run', 409)
  const stillWaiting = `EXISTS(SELECT 1 ${source} WHERE w.id=? AND ${assignable} AND ${pending})`
  if (assignee === null) {
    await guardedBatch(env, actor, 'owner', [
      stmt(env, `DELETE FROM crank_collect_assignments WHERE wait_id=? AND ${stillWaiting}`, wait.id, wait.id),
      auditStatementWhen(env, 'changes()=1', [], actor.id, 'collect.unassign', 'run', runId, { path }),
    ])
    return { assigned: false }
  }
  const person = await stmt(env, "SELECT version FROM oa_operators WHERE id=? AND status='active' AND role!='owner'", assignee).first<{ version: number }>()
  requireValue(person, 'Choose an active workspace member', 422)
  const assignmentId = id(), at = now()
  const [result] = await guardedBatch(env, actor, 'owner', [
    stmt(env, `INSERT INTO crank_collect_assignments(id,wait_id,assignee_id,assignee_version,owner_id,owner_version,assigned_at)
      SELECT ?,?,?,?,?,?,? WHERE ${stillWaiting} AND EXISTS(SELECT 1 FROM oa_operators WHERE id=? AND status='active' AND version=?)
      ON CONFLICT(wait_id) DO UPDATE SET id=excluded.id,assignee_id=excluded.assignee_id,assignee_version=excluded.assignee_version,
        owner_id=excluded.owner_id,owner_version=excluded.owner_version,assigned_at=excluded.assigned_at`,
      assignmentId, wait.id, assignee, person.version, actor.id, actor.version, at, wait.id, assignee, person.version),
    auditStatementWhen(env, 'changes()=1', [], actor.id, 'collect.assign', 'run', runId, { path, assignee_id: assignee }),
  ])
  requireValue(result.meta.changes === 1, 'The request or membership changed. Review the current request.', 409)
  return { assigned: true, id: assignmentId }
}

export async function collectInboxItems(env: CrankEnv, actor: Actor) {
  const session = personFence(actor)
  const { results } = await stmt(env, `SELECT a.id,a.assigned_at AS at ${assigned}
    WHERE a.assignee_id=? AND ${assignable} AND ${pending} AND (${session.sql})
    ORDER BY a.assigned_at DESC,a.id LIMIT 200`, actor.id, ...session.args).all<{ id: string; at: string }>()
  return results.map(row => ({ ...row, kind: 'data_request', status: 'waiting', link: collectInboxLink(row.id) }))
}

export async function getCollectAssignment(env: CrankEnv, actor: Actor, assignmentId: string) {
  const session = personFence(actor)
  const assignment = await stmt(env, `SELECT w.run_id,w.path,w.reason,w.expires_at,w.proposal_digest,w.proposal_json,r.workflow_id,
    r.version_id,(${pending}) AS pending,w.resolved_at,w.decided_by ${assigned}
    WHERE a.id=? AND a.assignee_id=? AND ${assignable} AND (${session.sql})`, assignmentId, actor.id, ...session.args)
    .first<{ run_id: string; path: string; reason: string | null; expires_at: string | null; proposal_digest: string; proposal_json: string;
      workflow_id: string; version_id: string; pending: number; resolved_at: string | null; decided_by: string | null }>()
  requireValue(assignment, 'Assigned data request not found', 404)
  return assignment
}

export function collectAssignmentFence(actor: Actor, assignmentId: string, runId: string, path: string, state: 'pending' | 'resolved' = 'pending') {
  return {
    sql: `EXISTS(SELECT 1 ${assigned} WHERE a.id=? AND a.assignee_id=? AND w.run_id=? AND w.path=? AND ${assignable}
      AND ${state === 'pending' ? pending : 'w.resolved_at IS NOT NULL'})`,
    args: [assignmentId, actor.id, runId, path],
  }
}

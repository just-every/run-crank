import type { AgentEvent, EventActor, Principal } from '../../modules/agent-door/types'
import { retire } from '../../modules/agent-door/retired-refs'
import { id, stmt, type Actor, type CrankEnv } from '../model'
import { grantsAction, teamAccess } from '../team/policy'
import { currentScopes } from './scope-grants'

const workflows = '/api/crank/workflows/'
const runs = '/api/crank/workflow-runs/'
const workflowEventUri = (env: CrankEnv, workflowId: string) => env.AUTH_ORIGIN + workflows + workflowId

type WorkflowChange =
  | { type: 'workflow.published'; workflow_id: string; version_id: string; version_number: number }
  | { type: 'workflow.draft.saved'; workflow_id: string }
type RunCompletion = { type: 'run.completed'; workflow_id: string; version_id: string; run_id: string; status: string }

/** Place immediately after the native write in the same D1 batch. A lost
 * settlement claim cannot emit, and a rolled-back write leaves no event. */
export async function nativeEventStatement(env: CrankEnv, change: WorkflowChange, actor: EventActor, at: string) {
  const uri = workflowEventUri(env, change.workflow_id)
  const event: AgentEvent = { ...change, id: id(), uri, actor, at }
  const stored = await retire(env.DB, event)
  return stmt(env, `INSERT INTO agent_door_events(id,uri,event) SELECT ?,?,${stored.sql} WHERE changes()=1`, event.id, uri, stored.value)
}

export async function draftEventStatements(env: CrankEnv, actor: Actor, workflowId: string, at: string) {
  const attribution = env.CRANK_AGENT_ATTRIBUTION
  if (!actor.agentDoor || !attribution || attribution.for.id !== actor.id || attribution.agent.id !== actor.agentDoor.agentId) return []
  const { agent, for: sponsor, label } = attribution
  return [await nativeEventStatement(env, { type: 'workflow.draft.saved', workflow_id: workflowId },
    { kind: 'agent', agent, for: sponsor, label }, at)]
}

/** Resolve the creator in the settlement transaction so erasure during a run
 * cannot reintroduce an earlier identity from the executor's snapshot. */
export function runCompletionEventStatement(env: CrankEnv, change: RunCompletion, at: string) {
  const uri = env.AUTH_ORIGIN + runs + change.run_id
  const event = { ...change, id: id(), uri, at }
  return stmt(env, `INSERT INTO agent_door_events(id,uri,event)
    SELECT ?,?,json_set(?,'$.actor',json(CASE
      WHEN p.id IS NOT NULL THEN json_object('kind','person','person',json_object('id',p.id,'name',p.display_name))
      WHEN r.created_by LIKE 'erased-operator-%' THEN json_object('kind','person','person',json_object('id',r.created_by,'name','Removed person'))
      ELSE '{"kind":"business"}' END))
    FROM crank_wf_runs r LEFT JOIN oa_operators p ON p.id=r.created_by
    WHERE r.id=? AND changes()=1`, event.id, uri, JSON.stringify(event), change.run_id)
}

type EventRecord = { kind: 'workflow' | 'run'; id: string; workflow_id: string; grant_id: string | null }

/** Read current native authority once per page, then check only the referenced
 * records. The shared feed applies its own rules to policy and approval events. */
export async function nativeEventVisibility(env: CrankEnv, events: readonly AgentEvent[], principal: Principal) {
  const candidates = events.flatMap(event => {
    const run = event.type === 'run.completed'
    if (!run && event.type !== 'workflow.published' && event.type !== 'workflow.draft.saved') return []
    const prefix = env.AUTH_ORIGIN + (run ? runs : workflows)
    return [{ event, run, recordId: event.uri.startsWith(prefix) ? event.uri.slice(prefix.length) : '' }]
  })
  const visible = new Map(candidates.map(({ event }) => [event.id, false]))
  if (!candidates.length) return visible

  const scopes = await currentScopes(env, principal)
  if (!scopes.includes('events:read')) return visible
  const person = await stmt(env, "SELECT id,role,version,display_name AS name FROM oa_operators WHERE id=? AND status='active'", principal.person.id)
    .first<Pick<Actor, 'id' | 'role' | 'version' | 'name'>>()
  if (!person) return visible
  const team = await teamAccess(env, { ...person, kind: 'company', local: env.AUTH_LOCAL === 'true' })
  const ids = (run: boolean) => JSON.stringify(candidates.filter(candidate => candidate.run === run).map(candidate => candidate.recordId))

  const { results } = await stmt(env, `SELECT 'workflow' AS kind,id,id AS workflow_id,NULL AS grant_id
    FROM crank_workflows WHERE id IN (SELECT value FROM json_each(?))
    UNION ALL
    SELECT 'run',r.id,r.workflow_id,r.grant_id FROM crank_wf_runs r
    JOIN crank_workflow_versions v ON v.id=r.version_id WHERE r.id IN (SELECT value FROM json_each(?))`,
    scopes.includes('workflows:read') ? ids(false) : '[]', scopes.includes('runs:read') ? ids(true) : '[]').all<EventRecord>()
  const allowed = new Set(results.filter(record => !team || team.grants.some(grant =>
    grantsAction(grant, 'read') && grant.workflow_ids.includes(record.workflow_id) &&
    (!grant.review_grant_id || record.kind === 'run' && grant.review_grant_id === record.grant_id)
  )).map(({ kind, id }) => kind + ':' + id))
  for (const { event, run, recordId } of candidates) visible.set(event.id, allowed.has((run ? 'run:' : 'workflow:') + recordId))
  return visible
}

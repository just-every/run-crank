import type { AgentEvent, EventActor, ResourceDefinition } from '../../modules/agent-door/types'
import { retire } from '../../modules/agent-door/retired-refs'
import { id, stmt, type Actor, type CrankEnv, type Role } from '../model'
import { admitTeamRequest, teamAccess, workflowScope } from '../team/policy'
import { currentScopes } from './scope-grants'

const workflows = '/api/crank/workflows/'
const runs = '/api/crank/workflow-runs/'
export const workflowEventUri = (env: CrankEnv, workflowId: string) => env.AUTH_ORIGIN + workflows + workflowId

export const eventTypes = ['workflow.published', 'run.completed', 'workflow.draft.saved'] as const

type NativeChange =
  | { type: 'workflow.published'; workflow_id: string; version_id: string; version_number: number }
  | { type: 'run.completed'; workflow_id: string; version_id: string; run_id: string; status: string }

/** Place immediately after the native write in the same D1 batch. A lost
 * settlement claim cannot emit, and a rolled-back write leaves no event. */
export async function nativeEventStatement(env: CrankEnv, change: NativeChange, actor: EventActor, at: string) {
  const uri = change.type === 'workflow.published' ? workflowEventUri(env, change.workflow_id) : env.AUTH_ORIGIN + runs + change.run_id
  const event: AgentEvent = { ...change, id: id(), uri, actor, at }
  const stored = await retire(env.DB, event)
  return stmt(env, `INSERT INTO agent_door_events(id,uri,event) SELECT ?,?,${stored.sql} WHERE changes()=1`, event.id, uri, stored.value)
}

export async function runEventActor(env: CrankEnv, personId: string): Promise<EventActor> {
  const person = await stmt(env, 'SELECT id, display_name AS name FROM oa_operators WHERE id=?', personId).first<{ id: string; name: string }>()
  return person ? { kind: 'person', person } : { kind: 'business' }
}

/** The shared feed uses these readers to check visibility. Crank leaves the
 * MCP resources capability disabled, so this does not expose resource reads. */
export function eventResources(env: CrankEnv): ResourceDefinition[] {
  return [
    { name: 'Workflow', path: workflows, scope: 'workflows:read', table: 'crank_workflows', workflow: 'id' },
    { name: 'Workflow run', path: runs, scope: 'runs:read', table: 'crank_wf_runs', workflow: 'workflow_id' },
  ].map(({ name, path, scope, table, workflow }) => ({
    name, uriTemplate: env.AUTH_ORIGIN + path + '{id}', scope, classes: ['standard'], classify: () => [{ class: 'standard', facts: { measure: 1 } }],
    async read(uri, principal) {
      const scopes = await currentScopes(env, principal)
      if (!scopes.includes('events:read') || !scopes.includes(scope)) return null
      const person = await stmt(env, "SELECT role,version,display_name AS name FROM oa_operators WHERE id=? AND status='active'", principal.person.id)
        .first<{ role: Role; version: number; name: string }>()
      if (!person) return null
      const actor: Actor = { ...person, id: principal.person.id, kind: 'company', local: env.AUTH_LOCAL === 'true' }
      actor.team = await teamAccess(env, actor)
      await admitTeamRequest(new Request(uri), env, actor)
      const record = await stmt(env, `SELECT ${workflow} AS workflow_id FROM ${table} WHERE id=?`, decodeURIComponent(new URL(uri).pathname.slice(path.length)))
        .first<{ workflow_id: string }>()
      if (!record) return null
      workflowScope(actor, record.workflow_id)
      return { json: true }
    },
  }))
}

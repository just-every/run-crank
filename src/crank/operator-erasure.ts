import { operatorPolicyRefs } from '../modules/agent-door/index.ts'
import { rosterRetirementStatements } from '../modules/business-settings/index.ts'
import { guardedBatch } from './access'
import type { PortabilityFence } from '@runeditrun/rer/internal/modules/erasure/index.mjs'
import { requireValue, stmt, type Actor, type CrankEnv } from './model'
import { auditStatement } from './ops/audit'
import { reviewerErasureStatements } from './agent-door/erasure'
import { openText, sealJson, targetFor } from './ops/payload-seal'

/** Every Crank column that records which person acted or created something. */
const ATTRIBUTION: [table: string, column: string][] = [
  ['crank_recurring_skills','created_by'], ['crank_recurring_skill_versions','created_by'], ['crank_recurring_objective_versions','created_by'], ['crank_recurring_tasks','owner_id'],
  ['crank_state_tables','owner_id'], ['crank_state_tables','created_by'],
  ['crank_subflow_versions','created_by'], ['crank_workflow_samples','created_by'],
  ['crank_notice_deliveries','owner_id'], ['crank_notice_routes','owner_id'],
  ['crank_agent_followups','created_by'], ['crank_agent_followup_recipients','recipient_id'], ['crank_agent_followup_contacts','recipient_id'], ['crank_agent_followup_people','changed_by'],
  ['crank_drift_proposals','created_by'], ['crank_skills', 'created_by'], ['crank_team_access', 'changed_by'],
  ['crank_usage_workflow_estimates', 'quoted_by'], ['crank_usage_version_estimates', 'quoted_by'], ['crank_usage_budgets', 'updated_by'], ['crank_usage_allowances', 'created_by'],
  ['crank_audit', 'actor_id'], ['crank_approvals', 'actor_id'], ['crank_waits', 'decided_by'], ['crank_hold_items', 'decided_by'],
  ['crank_flows', 'created_by'], ['crank_runs', 'created_by'], ['crank_workflows', 'owner_id'], ['crank_workflows', 'created_by'],
  ['crank_workflow_versions', 'published_by'], ['crank_workflow_drafts', 'created_by'], ['crank_wf_runs', 'created_by'], ['crank_wf_step_revisions', 'created_by'],
  ['crank_custom_versions','created_by'], ['crank_gateways','owner_id'], ['crank_gateway_grants','created_by'],
  ['crank_tokens', 'created_by'], ['crank_hooks', 'created_by'], ['crank_connections', 'created_by'], ['crank_oauth_apps', 'updated_by'],
  ['crank_oauth_states', 'actor_id'], ['crank_obligations', 'verified_by'], ['crank_ops_events', 'actor_id'], ['crank_historical_batches', 'created_by'],
  ['crank_hold_cost_estimates', 'quoted_by'], ['crank_import_approvals', 'approved_by'], ['crank_settings', 'updated_by'],
]

/** DATA-002 operator erasure: a deactivated non-owner's id becomes one stable
 * random label everywhere Crank attributes work, their sessions are revoked, and
 * their email address and display name are removed. Chronology and actions stay. */
export async function eraseOperator(env: CrankEnv, actor: Actor, operatorId: string, portability: PortabilityFence) {
  const person = await stmt(env, 'SELECT id,email,role,status,version FROM oa_operators WHERE id=?', operatorId).first<{ id: string; email: string; role: string; status: string; version: number }>()
  requireValue(person, 'Person not found.', 404)
  requireValue(person.role !== 'owner' && person.status === 'inactive', 'Deactivate this person (never the owner) before erasing them.', 409)
  requireValue(!person.email.endsWith('@removed.invalid'), 'This person has already been erased.', 409)
  const label = `erased-operator-${crypto.randomUUID()}`, guard = `erase-operator:${person.id}:${label}`, at = Date.now()
  const refs = await operatorPolicyRefs(env.DB, person.id)
  const retireRoster = await rosterRetirementStatements(env.DB, refs, { erasure_id: label }) as D1PreparedStatement[]
  const collectAnswers = await collectAttributionStatements(env, person.id, label, guard)
  await guardedBatch(env, actor, 'owner', [
    stmt(env, `INSERT INTO crank_authority_guards(id,ok) SELECT ?,EXISTS(SELECT 1 FROM oa_operators WHERE id=? AND email=? AND role!='owner' AND status='inactive' AND version=?)`, guard, person.id, person.email, person.version),
    stmt(env, 'UPDATE crank_agent_scope_grants SET active=0,sponsor=?,updated_by=? WHERE sponsor=?', label, label, person.id),
    stmt(env, 'UPDATE crank_agent_scope_grants SET updated_by=? WHERE updated_by=?', label, person.id),
    stmt(env,'DELETE FROM crank_sample_listeners WHERE created_by=?',person.id),
    stmt(env,'DELETE FROM crank_intake_members WHERE operator_id=?',person.id),
    stmt(env,'DELETE FROM crank_mcp_clients WHERE owner_id=?',person.id),
    stmt(env,'DELETE FROM crank_service_accounts WHERE owner_id=?',person.id),
    ...retireRoster,
    ...collectAnswers,
    ...ATTRIBUTION.map(([table, column]) => stmt(env, `UPDATE ${table} SET ${column}=? WHERE ${column}=?`, label, person.id)),
    // Reviewer snapshots are separate from the sponsoring audit actor. Redact only
    // this person's identity, retaining the agent, sponsor and action chronology.
    stmt(env, `UPDATE crank_audit SET detail_json=json_set(detail_json,'$.agent_door.approvers',json((
      SELECT json_group_array(json(CASE WHEN json_extract(j.value,'$.id')=?1
        THEN json_set(j.value,'$.id',?2,'$.name','Removed person') ELSE j.value END))
      FROM json_each(detail_json,'$.agent_door.approvers') j
    ))) WHERE EXISTS(SELECT 1 FROM json_each(detail_json,'$.agent_door.approvers') j WHERE json_extract(j.value,'$.id')=?1)`, person.id, label),
    ...await reviewerErasureStatements(env, person.id, label, guard),
    stmt(env, "UPDATE crank_audit SET detail_json='{}' WHERE action IN ('followup.create','followup.contact') AND EXISTS(SELECT 1 FROM json_tree(detail_json) j WHERE j.type='text' AND j.value=?)",person.id),
    stmt(env, "UPDATE crank_audit SET detail_json=json_set(detail_json,'$.assignee_id',?) WHERE action='collect.assign' AND json_extract(detail_json,'$.assignee_id')=?", label, person.id),
    stmt(env, 'DELETE FROM crank_agent_followup_people WHERE person_id=?',person.id),
    stmt(env, 'DELETE FROM crank_agent_followup_authorizations WHERE recipient_id=? OR owner_id=?',person.id,person.id),
    stmt(env, 'DELETE FROM crank_collect_assignments WHERE assignee_id=?',person.id),
    stmt(env, 'DELETE FROM crank_team_access WHERE operator_id=?', person.id),
    stmt(env, 'DELETE FROM crank_workflow_idempotency WHERE actor_id=?', person.id),
    stmt(env, 'DELETE FROM crank_task_idempotency WHERE actor_id=?', person.id),
    stmt(env, "UPDATE crank_audit SET subject_id=? WHERE subject_kind='operator' AND subject_id=?", label, person.id),
    stmt(env, 'UPDATE oa_auth_audit SET actor_id=CASE WHEN actor_id=?1 THEN ?2 ELSE actor_id END,value=CASE WHEN value IN (?1,?3) THEN ?2 ELSE value END WHERE actor_id=?1 OR value IN (?1,?3)', person.id, label, person.email),
    stmt(env, 'UPDATE oa_sessions SET revoked_at=? WHERE operator_id=? AND revoked_at IS NULL', at, person.id),
    stmt(env, 'DELETE FROM oa_external_identities WHERE operator_id=?', person.id),
    stmt(env, "UPDATE oa_operators SET email=?,display_name='Removed person' WHERE id=?", `${label}@removed.invalid`, person.id),
    ...await portability.redactionStatements!(),
    ...await portability.invalidateTransfersStatements(),
    stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', guard),
    auditStatement(env, actor.id, 'operator.erase', 'operator', label),
  ])
  return { label, operator: label }
}

/** The durable resolution and collect output also attribute the answer. Preserve
 * submitted values and rewrite only the author, including in sealed records. */
async function collectAttributionStatements(env: CrankEnv, person: string, label: string, guard: string) {
  const { results } = await stmt(env, `SELECT w.id,w.run_id,w.path,r.workflow_id,r.status,s.status AS step_status,w.resolution_json,s.output_json
    FROM crank_waits w JOIN crank_wf_steps s ON s.run_id=w.run_id AND s.path=w.path
    JOIN crank_wf_runs r ON r.id=w.run_id WHERE w.decided_by=? AND s.type='collect'`, person)
    .all<{ id: string; run_id: string; path: string; workflow_id: string; status: string; step_status: string; resolution_json: string | null; output_json: string | null }>()
  const statements: D1PreparedStatement[] = []
  for (const row of results) {
    const resolution = JSON.parse((await openText(env, row.workflow_id, row.resolution_json)) ?? 'null')
    if (resolution?.reviewer !== person) continue
    requireValue(!resolution.approved || row.step_status === 'succeeded' || ['cancelled','failed','rejected'].includes(row.status),
      'Let the collected answer finish resuming its step or cancel the run before erasing the answering member.', 409)
    const target = await targetFor(env, row.workflow_id)
    const key = `${guard}:collect:${row.id}`
    statements.push(
      stmt(env, 'INSERT INTO crank_authority_guards(id,ok) SELECT ?,EXISTS(SELECT 1 FROM crank_waits WHERE id=? AND resolution_json IS ?)', key, row.id, row.resolution_json),
      stmt(env, 'UPDATE crank_waits SET resolution_json=? WHERE id=?', await sealJson(target, { ...resolution, reviewer: label }), row.id),
    )
    const output = JSON.parse((await openText(env, row.workflow_id, row.output_json)) ?? 'null')
    if (output?.answered_by === person) statements.push(
      stmt(env, 'UPDATE crank_authority_guards SET ok=EXISTS(SELECT 1 FROM crank_wf_steps WHERE run_id=? AND path=? AND output_json IS ?) WHERE id=?', row.run_id, row.path, row.output_json, key),
      stmt(env, 'UPDATE crank_wf_steps SET output_json=? WHERE run_id=? AND path=?', await sealJson(target, { ...output, answered_by: label }), row.run_id, row.path),
    )
    statements.push(stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', key))
  }
  return statements
}

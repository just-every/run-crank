import { StepError } from '../engine/errors'
import { validateGraph, type Graph } from '../engine/graph'
import { isObject, lookup } from '../engine/values'
import { canonical, digest, id, now, stmt, type CrankEnv } from '../model'
import { auditStatementWhen } from '../ops/audit'
import { driftFields, isDriftChangelog, valueType } from './drift-step'

export const DRIFT_AGENT = 'system:drift'
export const supportsMappingRepair = (graph: Graph) => !graph.steps.some(step => ['loop', 'paths', 'subflow'].includes(step.type))

/** The executor calls this after checkpointing the authorized mapper input. */
export async function draftDriftFromChangelog(env: CrankEnv, runId: string, lease: string, source: Graph, path: string, before: string, input: Record<string, unknown>) {
  if (!isDriftChangelog(input.changelog) || !supportsMappingRepair(source)) return
  const changes = input.changelog.filter(change => change.from === before), rename = changes[0]
  if (!rename || rename.to === before || changes.some(change => change.to !== rename.to || change.type !== rename.type)) return
  const graph = structuredClone(source), step = graph.steps.find(step => step.id === path && step.type === 'drift.map')
  if (!step) return
  const mapped = Object.entries(driftFields(step)).filter(([, field]) => field.source === before)
  if (mapped.length !== 1 || mapped[0][1].type !== rename.type) return
  const replacement = lookup(input.record, rename.to), schema = input.provider_schema
  if (!replacement.found || valueType(replacement.value) !== rename.type || (isObject(schema) && schema[rename.to] !== rename.type)) return
  const [field, mapping] = mapped[0]
  mapping.source = rename.to
  try { validateGraph(graph) } catch (error) {
    if (error instanceof StepError) return
    throw error
  }
  const proposalId = id(), graphDigest = await digest(canonical(graph))

  // The transaction deduplicates across held runs and retries of this published mapping.
  await env.DB.batch([
    stmt(env, `INSERT INTO crank_drift_proposals(id,incident_id,workflow_id,version_id,step_id,field,source_before,source_after,kind,graph_digest,created_by,created_at)
      SELECT ?,i.id,i.workflow_id,i.version_id,i.path,?,i.field,?,'mapping',?,?,?
      FROM crank_drift_incidents i JOIN crank_workflows w ON w.id=i.workflow_id
      JOIN crank_wf_runs r ON r.id=i.run_id
      JOIN crank_wf_steps s ON s.run_id=r.id AND s.path=i.path
      WHERE i.run_id=? AND i.path=? AND i.kind='schema' AND i.field=? AND i.state='open'
      AND w.status='published' AND w.published_version_id=i.version_id AND r.version_id=i.version_id
      AND r.mode='production' AND r.lease_id=? AND r.payload_expired_at IS NULL AND s.input_json IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM crank_drift_proposals p WHERE p.workflow_id=i.workflow_id AND p.version_id=i.version_id
        AND p.step_id=i.path AND p.source_before=i.field AND p.kind='mapping' AND p.status!='inactive')`,
    proposalId, field, rename.to, graphDigest, DRIFT_AGENT, now(), runId, path, before, lease),
    auditStatementWhen(env, 'EXISTS(SELECT 1 FROM crank_drift_proposals WHERE id=?)', [proposalId], DRIFT_AGENT,
      'drift.propose', 'run', runId, { proposal_id: proposalId, kind: 'mapping', changed_field: field, source: 'changelog' }),
  ])
}

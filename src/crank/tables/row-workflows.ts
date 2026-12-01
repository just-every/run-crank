import { guardedBatch } from '../access'
import { executeRun } from '../engine/executor'
import { canonical, digest, now, requireValue, stmt, type Actor, type CrankEnv } from '../model'
import { auditStatementWhen } from '../ops/audit'
import { flushUsageNotices, isBudgetExceeded } from '../ops/usage'
import { createRun, type WorkflowRow } from '../triggers/admission'
import { presentState, stateGuard, stateKey, stateRecord, stateTable } from './state'

const versionJoin = 'LEFT JOIN crank_workflow_versions v ON v.id=w.published_version_id AND v.workflow_id=w.id'
// Native operational tables belong to Production.
const runnable = "w.status='published' AND w.environment='production' AND w.data_class='none' AND v.mode='production' AND v.retired_at IS NULL AND v.published_by=w.owner_id"
const workflowError = 'Choose an unclassified Production workflow published by the table owner'

export async function rowWorkflowChoices(env: CrankEnv, actor: Actor, tableId: string) {
  const table = await stateTable(env, tableId)
  const { results } = await stmt(env, `SELECT w.id,w.name,CASE WHEN ${runnable} THEN 1 ELSE 0 END AS runnable
    FROM crank_workflows w ${versionJoin} WHERE w.owner_id=? AND (w.id=? OR (${runnable})) ORDER BY w.name,w.id`,
  actor.id, table.row_workflow_id).all<{ id: string; name: string; runnable: number }>()
  return results
}

export async function configureRowWorkflow(env: CrankEnv, actor: Actor, tableId: string, input: Record<string, unknown>) {
  const workflowId = input.workflow_id
  requireValue(workflowId === null || typeof workflowId === 'string' && workflowId.length > 0 && workflowId.length <= 200, 'Select a workflow or clear the selection', 422)
  const table = await stateGuard(env, tableId, actor)
  const [changed] = await guardedBatch(env, actor, 'owner', [
    stmt(env, `UPDATE crank_state_tables SET row_workflow_id=? WHERE id=? AND ${table.sql}
      AND (? IS NULL OR EXISTS(SELECT 1 FROM crank_workflows w ${versionJoin} WHERE w.id=? AND w.owner_id=? AND ${runnable}))`,
    workflowId, tableId, ...table.args, workflowId, workflowId, actor.id),
    auditStatementWhen(env, 'changes()=1', [], actor.id, 'table.row_workflow', 'table', tableId, { workflow_id: workflowId }),
  ])
  requireValue(changed.meta.changes === 1, workflowError + ' and keep the table active', 409)
  return stateTable(env, tableId)
}

export async function runFromRow(env: CrankEnv, actor: Actor, tableId: string, key: string, input: Record<string, unknown>) {
  const clickId = input.click_id, workflowId = input.workflow_id
  requireValue(typeof clickId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clickId), 'Use a fresh UUID click_id and retain it for retries', 422)
  const table = await stateGuard(env, tableId, actor)
  const { row_workflow_id: configured } = await stateTable(env, tableId)
  requireValue(configured && workflowId === configured, 'The table workflow changed. Reload the table and try again.', 409)
  const workflow = await stmt(env, `SELECT w.* FROM crank_workflows w ${versionJoin}
    WHERE w.id=? AND w.owner_id=? AND ${runnable}`, configured, actor.id).first<WorkflowRow>()
  requireValue(workflow, workflowError, 409)
  const row = await stateRecord(env, tableId, stateKey(key))
  requireValue(row, 'Record not found', 404)
  const source = 'table_row:' + await digest(canonical([tableId, row.id, clickId.toLowerCase()]))
  const erased = await digest(source)
  const guard = {
    sql: `${table.sql}
      AND EXISTS(SELECT 1 FROM crank_state_tables t JOIN crank_state_records r ON r.table_id=t.id
        JOIN crank_workflows w ON w.id=t.row_workflow_id ${versionJoin}
        WHERE t.id=? AND r.id=? AND r.revision=? AND w.id=? AND w.owner_id=? AND ${runnable})
      AND NOT EXISTS(SELECT 1 FROM crank_erased_webhook_events WHERE workflow_id=? AND event_digest=?)`,
    args: [...table.args, tableId, row.id, row.revision, workflow.id, actor.id, workflow.id, erased],
  }
  const event = { key: source, payload: { input: presentState(row) } }
  try {
    const run = await createRun(env, workflow, 'table_row', event, actor.id, now(), actor, guard)
    await flushUsageNotices(env)
    if (run.status === 'queued') await executeRun(env, run.id)
    return { id: run.id }
  } catch (error) {
    if (isBudgetExceeded(error) || /crank_usage_estimate_required/.test(String(error))) {
      requireValue(false, 'The workflow budget must allow the run before starting it from a table row', 409)
    }
    throw error
  }
}

import { mappingTables } from '../tables/mapping'
import { previewSample, previewStepSamples } from './samples'
import { collectAnswers, collectFields } from '../engine/steps/collect'
import { collectAssignmentFence, currentCollectAssignmentMembers, getCollectAssignment } from '../agents/followups/collect-assignments'
import { resolveDecisionDeadlines } from '../ops/collect-deadlines'
import { guardedBatch } from '../access'
import { cancelExecutorTasks } from '../executors/scheduler'
import { workflowScope, versionConnectionScope, mayReadPayload, payloadWorkflowIds } from '../team/policy'
import { grantFence } from '../grants/authority'
import { assertReviewer } from '../grants/reviews'
import { isBudgetExceeded, flushUsageNotices } from '../ops/usage'
import { hold } from '../triggers/admission'
import { authority, requireOwner } from '../access'
import { evaluate, type Groups } from '../engine/conditions'
import { evaluatePaths } from '../engine/path-conditions'
import { requireZone, startOfDay } from '../engine/dates'
import { StepError } from '../engine/errors'
import { executeRun } from '../engine/executor'
import { interruptedWrites } from '../engine/interruption'
import { branchesOf, type Graph } from '../engine/graph'
import { resolve, type Scope } from '../engine/mapping'
import { resolveWait } from '../engine/records'
import { checkCaps } from '../engine/steps/flow'
import { comparePayments, PAYMENT_RECONCILIATION } from '../engine/steps/reconcile-payments'
import { runTransform } from '../engine/transforms'
import type { RunRow, Step } from '../engine/types'
import { isObject } from '../engine/values'
import { canonical, CrankError, digest, now, requireValue, stmt, type Actor, type CrankEnv } from '../model'
import { auditStatement, auditStatementWhen } from '../ops/audit'
import { clearRetryOutages } from '../ops/retry-outages'
import { openRow, openText, plain } from '../ops/payload-seal'
import { workspaceSettings } from '../ops/settings'
import { createRun } from '../triggers/admission'
import { requireManualChoices } from '../triggers/manual'
import { getWorkflow } from './store'
import { intendedJsonWrite } from '../connectors/http-step'
import { pendingRestore } from './restore'

/** DATA-003: free text search reads only plaintext payloads. */
export const TEXT_SEARCH = 'Text search does not reach encrypted payloads of customer, financial or health workflows; find those runs by business key, or by a declared identifier on the Data screen.'
/** Payload access requires a complete read grant for this workflow with an operational role. */
export const canReadPayload = (actor: Actor, workflowId?: string) => actor.team ? payloadWorkflowIds(actor).some(id => !workflowId || id === workflowId) : mayReadPayload(actor, workflowId ?? '')
const BUSINESS_COMPLETE = `status='succeeded' AND EXISTS(SELECT 1 FROM crank_obligations o WHERE o.run_id=crank_wf_runs.id) AND NOT EXISTS(SELECT 1 FROM crank_obligations o WHERE o.run_id=crank_wf_runs.id AND o.verified_at IS NULL) AND NOT EXISTS(SELECT 1 FROM crank_wf_steps s WHERE s.run_id=crank_wf_runs.id AND (s.status='uncertain' OR COALESCE(json_extract(s.error_json,'$.category'),'')='uncertain'))`
function presentRun(run: RunRow & { business_complete?: number }, payload: boolean) {
  const base = { id: run.id, mode: run.mode ?? 'production', workflow_id: run.workflow_id, version_id: run.version_id, trigger_kind: run.trigger_kind, business_outcome: run.business_complete ? 'owner_verified' : 'unverified', status: run.business_complete ? 'business_complete' : run.status === 'failed' && run.error_json && JSON.parse(run.error_json).category === 'uncertain' ? 'uncertain' : run.status, business_key: payload ? run.business_key : null,
    source_id: payload ? run.source_id : null, source_time: run.source_time, payload_expired_at: (run as { payload_expired_at?: string | null }).payload_expired_at ?? null, received_at: run.received_at, started_at: run.started_at, finished_at: run.finished_at,
    latency_ms: run.started_at ? Date.parse(run.started_at) - Date.parse(run.received_at) : null, error: run.error_json ? (payload ? JSON.parse(run.error_json) : { category: JSON.parse(run.error_json).category, message: 'Details restricted for your role' }) : null }
  return payload ? { ...base, trigger: JSON.parse(run.trigger_json), response: run.response_json ? JSON.parse(run.response_json) : null } : { ...base, payload: 'restricted' }
}

/** EXEC-005: search by workflow, status, business key or text, date range and error category; page with `before`. */
export async function searchRuns(env: CrankEnv, actor: Actor, params: URLSearchParams) {
  const requested = Number(params.get('limit') ?? 50)
  requireValue(Number.isInteger(requested) && requested > 0, 'limit must be a positive whole number', 422)
  const limit = Math.min(requested, 100)
  for (const key of ['from', 'to']) if (params.get(key)) requireValue(Number.isFinite(Date.parse(params.get(key)!)), `${key} must be an ISO date`, 422)
  const q = params.get('q'), before = params.get('before')
  const rows = await stmt(env, `SELECT *, CASE WHEN (${BUSINESS_COMPLETE}) THEN 1 ELSE 0 END AS business_complete FROM crank_wf_runs WHERE (?12 IS NULL OR workflow_id IN (SELECT value FROM json_each(?12))) AND (?11 IS NULL OR workflow_id IN (SELECT value FROM json_each(?11))) AND (?1 IS NULL OR workflow_id=?1) AND (?2 IS NULL OR (?2='business_complete' AND (${BUSINESS_COMPLETE})) OR (?2='uncertain' AND json_extract(error_json,'$.category')='uncertain') OR (status=?2 AND (?2!='succeeded' OR NOT (${BUSINESS_COMPLETE})) AND (?2!='failed' OR COALESCE(json_extract(error_json,'$.category'),'')!='uncertain'))) AND (?3 IS NULL OR business_key=?3)
    AND (?4 IS NULL OR received_at>=?4) AND (?5 IS NULL OR received_at<=?5) AND (?6 IS NULL OR json_extract(error_json,'$.category')=?6)
    AND (?7 IS NULL OR (${plain('trigger_json')} AND trigger_json LIKE ?8) OR source_id LIKE ?8 OR business_key LIKE ?8 OR (${plain('error_json')} AND error_json LIKE ?8)) AND (?9 IS NULL OR received_at||'|'||id < ?9)
    ORDER BY received_at DESC,id DESC LIMIT ?10`,
  params.get('workflow'), params.get('status'), params.get('business_key'), params.get('from'), params.get('to')?.length === 10 ? params.get('to') + 'T23:59:59.999Z' : params.get('to'), params.get('error'), q, `%${q}%`, before, limit + 1, actor.team ? JSON.stringify(actor.team.workflow_ids) : null, actor.team && (q !== null || params.has('business_key')) ? JSON.stringify(payloadWorkflowIds(actor)) : null).all<RunRow & {business_complete: number}>()
  const page = rows.results.slice(0, limit), last = page.at(-1)
  return { runs: await Promise.all(page.map(async run => {
    const payload = mayReadPayload(actor, run.workflow_id)
    return presentRun(payload ? await openRow(env, run.workflow_id, run, ['trigger_json', 'response_json', 'error_json'], 'display') : run, payload)
  })), next: rows.results.length > limit && last ? `${last.received_at}|${last.id}` : null,
    ...(q && (!actor.team || payloadWorkflowIds(actor).length) ? { text_search: TEXT_SEARCH } : {}) }
}
export async function runDetail(env: CrankEnv, actor: Actor, runId: string) {
  const run = await stmt(env, `SELECT *, CASE WHEN (${BUSINESS_COMPLETE}) THEN 1 ELSE 0 END AS business_complete FROM crank_wf_runs WHERE id=?`, runId).first<RunRow & {business_complete: number}>()
  requireValue(run, 'Run not found', 404)
  workflowScope(actor, run.workflow_id)
  const payload = mayReadPayload(actor, run.workflow_id)
  const [steps, waits, version, attempts, revisions] = await Promise.all([
    stmt(env, 'SELECT * FROM crank_wf_steps WHERE run_id=? ORDER BY started_at,path', runId).all<Record<string, string | null>>(),
    stmt(env, `SELECT w.path,w.kind,w.due_at,w.expires_at,w.proposal_json,w.proposal_digest,w.reason,w.created_at,w.resolved_at,w.resolution_json,w.decided_by,
      CASE WHEN ? AND w.resolved_at IS NULL THEN
        (SELECT a.assignee_id FROM crank_collect_assignments a ${currentCollectAssignmentMembers} WHERE a.wait_id=w.id)
      END AS assignee_id FROM crank_waits w
      WHERE w.run_id=? ORDER BY w.created_at`, actor.role === 'owner' ? 1 : 0, runId).all<Record<string, string | null>>(),
    stmt(env, 'SELECT number,mode,published_by,published_at,declared_json,graph_json,retry_policy_json FROM crank_workflow_versions WHERE id=?', run.version_id).first<{ number: number; mode: string; published_by: string; published_at: string; declared_json: string; graph_json: string; retry_policy_json: string }>(),
    stmt(env, 'SELECT * FROM crank_wf_attempts WHERE run_id=? ORDER BY path,number', runId).all<any>(),
    stmt(env, 'SELECT * FROM crank_wf_step_revisions WHERE run_id=? ORDER BY path,revision', runId).all<any>(),
  ])
  const graph: Graph | null = version ? JSON.parse(version.graph_json) : null
  const reviewable = new Set<string>()
  for (const wait of waits.results) if (wait.kind === 'approval' && !wait.resolved_at) {
    if (wait.due_at && wait.due_at <= now()) continue
    try { await assertReviewer(env,actor,runId,wait.path!); reviewable.add(wait.path!) }
    catch (error) { if (!(error instanceof CrankError) && !(error instanceof StepError)) throw error }
  }
  const parse = (value: string | null) => value === null ? null : JSON.parse(value)
  const opened = <T extends Record<string, any>>(rows: T[], columns: (keyof T)[]) => payload ? Promise.all(rows.map(row => openRow(env, run.workflow_id, row, columns, 'display'))) : Promise.resolve(rows)
  const [openSteps, openRevisions, openWaits, openRun] = await Promise.all([opened(steps.results, ['input_json', 'output_json', 'trace_json', 'error_json']), opened(revisions.results, ['input_json', 'prior_input_json', 'prior_error_json']),
    Promise.all(waits.results.map(row => openRow(env, run.workflow_id, row, ['proposal_json', 'resolution_json'], 'display'))), payload ? openRow(env, run.workflow_id, run, ['trigger_json', 'response_json', 'error_json'], 'display') : run])
  return {
    ...presentRun(openRun, payload),
    grant_id: run.grant_id ?? null,
    gateway_tasks: payload ? (await stmt(env,'SELECT id,path,ordinal,status,created_at,dispatched_at,completed_at,expires_at FROM crank_gateway_tasks WHERE run_id=? ORDER BY path,ordinal',runId).all()).results : [],
    executor_tasks: (await stmt(env,'SELECT id,path,status,next_poll_at,active FROM crank_executor_tasks WHERE run_id=?',runId).all()).results,
    escalations: (await stmt(env,'SELECT path,escalated_at,recipient_ids_json FROM crank_grant_escalations WHERE run_id=?',runId).all()).results,
    children: (await stmt(env,'SELECT id,path,subflow_version_id,status,created_at,started_at,finished_at FROM crank_subflow_calls WHERE run_id=? ORDER BY created_at,id',runId).all()).results,
    repair_of: run.repair_of ?? null, repair_paths: payload && run.repair_paths_json ? JSON.parse(run.repair_paths_json) : null,
    repairs: (await stmt(env, 'SELECT id,status FROM crank_wf_runs WHERE repair_of=? ORDER BY received_at,id', runId).all<{ id: string; status: string }>()).results,
    version: version ? { number: version.number, published_by: version.published_by, published_at: version.published_at, authority: run.grant_id ? 'owner-issued standing grant' : version.mode === 'test' ? JSON.parse(version.declared_json).test_team_revision ? 'member-authorized draft test' : 'owner-authorized draft test' : 'published workflow', retry_policy: JSON.parse(version.retry_policy_json), declared: payload ? JSON.parse(version.declared_json) : undefined } : null,
    steps: openSteps.map(s => ({ path: s.path, step_id: s.step_id, type: s.type, status: s.status, started_at: s.started_at, finished_at: s.finished_at, operation_key: s.operation_key,
      ...(payload ? { input: parse(s.input_json), output: parse(s.output_json), trace: parse(s.trace_json) } : {}), error: s.error_json ? (payload ? parse(s.error_json) : { category: parse(s.error_json).category, message: 'Details restricted for your role' }) : null })),
    // EXEC-004: each replay keeps the replaced attempt beside the input the next attempt used.
    revisions: openRevisions.map(r => ({ path: r.path, revision: r.revision, corrected: !!r.corrected, created_by: r.created_by, created_at: r.created_at, prior_operation_key: r.prior_operation_key, operation_key: r.operation_key,
      ...(payload ? { prior_input: parse(r.prior_input_json), prior_error: parse(r.prior_error_json), input: parse(r.input_json) } : {}) })),
    attempts: attempts.results.map(a => ({ id: a.id, path: a.path, number: a.number, method: a.method, started_at: a.started_at, finished_at: a.finished_at, http_status: a.http_status, error_category: a.error_category, retry_number: a.retry_number, budget_started_at: a.budget_started_at, slice_started_at: a.slice_started_at, retry_at: a.retry_at, retry_reason: a.retry_reason, retry_parked_at: a.retry_parked_at, retry_released_at: a.retry_released_at, retry_resumed_at: a.retry_resumed_at, ...(payload ? { destination_origin: a.destination_origin, response_identity: a.response_identity } : {}) })),
    waits: openWaits.map(w => {
      const step = graph ? stepAt(graph, w.path!) : null, question = step?.type === 'collect'
      const canReview = reviewable.has(w.path!), canSeeProposal = payload || canReview
      const resolution = parse(w.resolution_json), approvalDeadline = w.kind === 'approval' && step?.type === 'approval' ? w.due_at : null
      return { ...w, editable: canSeeProposal ? question ? Object.keys(collectFields(step)) : step?.type === 'approval' && Array.isArray(step.editable) ? step.editable : [] : [],
        question, can_review: canReview, reason: canSeeProposal ? w.reason : null, proposal: canSeeProposal ? parse(w.proposal_json) : 'restricted',
        approval_deadline: approvalDeadline, timeout_branch: approvalDeadline ? step?.timeout_branch ?? null : null,
        resolution: payload || !resolution ? resolution : { approved: resolution.approved, cancelled: resolution.cancelled, timed_out: resolution.timed_out },
        proposal_json: undefined, resolution_json: undefined }
    }),
  }
}

/** Runs received since the start of today in the workflow's timezone, with failed and waiting counts. */
export async function runsToday(env: CrankEnv, workflowId: string) {
  const graph = JSON.parse((await getWorkflow(env, workflowId)).draft_json) as Graph
  const zone = requireZone(graph.settings?.timezone ?? (await workspaceSettings(env)).timezone), since = new Date(startOfDay(Date.now(), zone)).toISOString()
  const row = await stmt(env, `SELECT COUNT(*) AS runs, SUM(status='failed' AND COALESCE(json_extract(error_json,'$.category'),'')!='uncertain') AS failed, SUM(status='awaiting_approval') AS awaiting_approval FROM crank_wf_runs WHERE workflow_id=? AND mode='production' AND received_at>=?`, workflowId, since).first<{ runs: number; failed: number | null; awaiting_approval: number | null }>()
  return { since, timezone: zone, runs: row?.runs ?? 0, failed: row?.failed ?? 0, awaiting_approval: row?.awaiting_approval ?? 0 }
}

export function stepAt(graph: Graph, path: string): Step | null {
  const parts = path.split('/')
  let steps = graph.steps
  for (let i = 0; i < parts.length; i++) {
    const step = steps.find(s => s.id === parts[i])
    if (!step) return null
    if (i === parts.length - 1) return step
    if (step.type === 'loop') {
      if (parts[i+1] !== 'items' || !/^(0|[1-9][0-9]*)$/.test(parts[i+2] ?? '') || !Array.isArray(step.steps)) return null
      steps = step.steps as Step[]; i += 2; continue
    }
    const branch = branchesOf(step).find(b => b.id === parts[i + 1])
    if (!branch) return null
    steps = branch.steps; i++
  }
  return null
}

/** An approval decision covers exactly the proposal its digest names. Reviewers may edit
 * only the step's editable fields; edits are re-validated against its caps. */
export async function decideApproval(env: CrankEnv, actor: Actor, runId: string, decision: 'approve' | 'reject', input: Record<string, unknown>) {
  const path = String(input.path ?? '')
  await assertReviewer(env, actor, runId, path, decision==='reject')
  const result = await resolveDecision(env, actor, runId, path, decision, input)
  return { ...await runDetail(env, actor, runId), ...result }
}

export async function collectRequestDetail(env: CrankEnv, actor: Actor, assignmentId: string) {
  const request = await getCollectAssignment(env, actor, assignmentId)
  if (!request.pending) return { status: request.decided_by === actor.id ? 'answered' : 'closed' }
  const version = await stmt(env, 'SELECT graph_json FROM crank_workflow_versions WHERE id=?', request.version_id).first<{ graph_json: string }>()
  const step = version && stepAt(JSON.parse(version.graph_json), request.path)
  requireValue(step?.type === 'collect', 'Assigned data request not found', 404)
  return { status: 'waiting', reason: request.reason, expires_at: request.expires_at, proposal_digest: request.proposal_digest,
    proposal: JSON.parse((await openText(env, request.workflow_id, request.proposal_json))!), fields: collectFields(step) }
}

export async function answerCollectRequest(env: CrankEnv, actor: Actor, assignmentId: string, input: Record<string, unknown>) {
  const request = await getCollectAssignment(env, actor, assignmentId)
  const result = await resolveDecision(env, actor, request.run_id, request.path, 'approve', { digest: input.digest, edits: input.edits }, assignmentId)
  return { status: result.answer_ignored ? 'closed' : 'answered', ...result }
}

async function resolveDecision(env: CrankEnv, actor: Actor, runId: string, path: string, decision: 'approve' | 'reject', input: Record<string, unknown>, assignmentId?: string): Promise<{ answer_ignored?: true }> {
  await resolveDecisionDeadlines(env, Date.now(), runId, path)
  const wait = await stmt(env, "SELECT w.*,(SELECT type FROM crank_wf_steps s WHERE s.run_id=w.run_id AND s.path=w.path) AS step_type FROM crank_waits w WHERE run_id=? AND path=? AND kind='approval'", runId, path).first<{ proposal_json: string; proposal_digest: string; resolved_at: string | null; due_at: string | null; step_type: string }>()
  requireValue(wait, 'No approval is waiting at that step', 404)
  const ignoredAnswer = async () => {
    if (assignmentId) {
      const fence = collectAssignmentFence(actor, assignmentId, runId, path, 'resolved')
      const [audit] = await guardedBatch(env, actor, 'read', [
        auditStatementWhen(env, fence.sql, fence.args, actor.id, 'collect.answer_ignored', 'run', runId, { path }),
      ])
      requireValue(audit.meta.changes > 0, 'Assigned data request not found', 404)
    } else {
      requireOwner(actor)
      await guardedBatch(env, actor, 'owner', [auditStatement(env, actor.id, 'collect.answer_ignored', 'run', runId, { path })])
    }
    return { answer_ignored: true as const }
  }
  if (wait.resolved_at && wait.step_type === 'collect') return ignoredAnswer()
  requireValue(wait.step_type !== 'approval' || !wait.due_at || wait.due_at > now(), 'The approval deadline passed', 409)
  requireValue(!wait.resolved_at, 'This approval was already decided', 409)
  requireValue(input.digest === wait.proposal_digest, 'The proposal changed; review it again', 409)
  const run = await stmt(env, 'SELECT version_id,workflow_id,grant_id FROM crank_wf_runs WHERE id=?', runId).first<{ version_id: string; workflow_id: string; grant_id: string | null }>()
  const graph = JSON.parse((await stmt(env, 'SELECT graph_json FROM crank_workflow_versions WHERE id=?', run!.version_id).first<{ graph_json: string }>())!.graph_json) as Graph
  const step = stepAt(graph, path)
  requireValue(step, 'That step is not in this run’s version', 404)
  if (assignmentId) requireValue(step.type === 'collect', 'Assigned data request not found', 404)
  else if (step.type === 'collect') requireOwner(actor)
  if (input.defer === true) requireValue(await stmt(env,'SELECT 1 FROM crank_wf_runs WHERE id=? AND grant_id IS NOT NULL',runId).first(),'Deferred review applies only to granted tasks',422)
  const original = JSON.parse((await openText(env, run!.workflow_id, wait.proposal_json))!) as Record<string, unknown>, reason = typeof input.reason === 'string' ? input.reason.slice(0, 1000) : null
  let resolution: Record<string, unknown>
  if (decision === 'approve') {
    const edits = isObject(input.edits) ? input.edits : {}, editable: string[] = step.type === 'collect' ? Object.keys(collectFields(step)) : step.type === 'approval' && Array.isArray(step.editable) ? step.editable as string[] : []
    for (const field of Object.keys(edits)) requireValue(editable.includes(field), `${field} is not editable`, 422)
    const proposal = step.type === 'collect' ? (() => { try { return collectAnswers(step, { ...original, ...edits }) } catch (error) { if (error instanceof StepError) throw new CrankError(422, error.message); throw error } })() : { ...original, ...edits }
    if (step.type === 'approval') {
      try { checkCaps(step, proposal) } catch (error) { if (error instanceof StepError) throw new CrankError(422, error.message); throw error }
    }
    const edited = canonical(proposal) !== canonical(original)
    resolution = { approved: true, proposal, original, edited, reviewer: actor.id, reason, decided_at: now() }
  } else resolution = { approved: false, original, reviewer: actor.id, reason: reason ?? 'rejected', decided_at: now() }
  const sessionFence=authority(actor,run!.grant_id || actor.team ? 'read':'owner')
  const executionFence=run!.grant_id ? grantFence(env,run!.grant_id,run!.workflow_id,run!.version_id) : {sql:'1',args:[]}
  const selfFence = decision==='approve' && step.type !== 'collect' ? {sql:'EXISTS(SELECT 1 FROM crank_wf_runs WHERE id=? AND created_by!=?)',args:[runId,actor.id]} : {sql:'1',args:[]}
  const fences = [sessionFence, executionFence, selfFence]
  if (assignmentId) fences.push(collectAssignmentFence(actor, assignmentId, runId, path))
  const guard = { sql: fences.map(fence => `(${fence.sql})`).join(' AND '), args: fences.flatMap(fence => fence.args) }
  const resolved = await resolveWait(env, runId, path, resolution, actor.id, { digest: wait.proposal_digest, beforeApprovalDeadline: step.type === 'approval', guard,
    audit: auditStatementWhen(env,"changes()=1",[],actor.id,step.type === 'collect' ? 'collect.answer' : decision==='approve'?'run.approve':'run.reject','run',runId,{path,edited:resolution.edited??false,reason},run!.version_id)
  })
  if (!resolved && step.type === 'collect' && await stmt(env, 'SELECT 1 FROM crank_waits WHERE run_id=? AND path=? AND resolved_at IS NOT NULL', runId, path).first()) {
    return ignoredAnswer()
  }
  requireValue(resolved, 'The proposal or reviewer authority changed; read the current decision again',409)
  if (input.defer === true) {
    requireValue(run && await stmt(env,'SELECT 1 FROM crank_wf_runs WHERE id=? AND grant_id IS NOT NULL',runId).first(),'Deferred review applies only to granted tasks',422)
    return {}
  }
  await executeRun(env, runId)
  return {}
}

/** A paused run (for example after a connection was revoked) resumes from its checkpoint. */
export async function resumeRun(env: CrankEnv, actor: Actor, runId: string) {
  requireOwner(actor)
  const result = await stmt(env, "UPDATE crank_wf_runs SET status='queued',error_json=NULL WHERE id=? AND status='paused' AND COALESCE(json_extract(error_json,'$.category'),'')!='restore_fence'", runId).run()
  requireValue(result.meta.changes > 0, 'Only a paused run can be resumed', 409)
  await auditStatement(env, actor.id, 'run.resume', 'run', runId).run()
  await executeRun(env, runId)
  return runDetail(env, actor, runId)
}
export async function cancelRun(env: CrankEnv, actor: Actor, runId: string) {
  requireOwner(actor)
  const at = now()
  const result = await env.DB.batch([
    stmt(env, "UPDATE crank_wf_runs SET status='cancelled',finished_at=?,lease_id=NULL,lease_expires_at=NULL WHERE id=? AND status IN ('queued','running','waiting','awaiting_approval','paused') RETURNING id", at, runId),
    interruptedWrites(env, "SELECT id FROM crank_wf_runs WHERE id=? AND status='cancelled' AND finished_at=?", [runId, at],
      'Cancellation stopped further dispatch; this already-started write may have completed and needs destination reconciliation', at),
    stmt(env, "UPDATE crank_wf_steps SET status='stopped',finished_at=? WHERE run_id=? AND type='code' AND status IN ('running','waiting') AND EXISTS(SELECT 1 FROM crank_wf_runs WHERE id=? AND status='cancelled')",at,runId,runId),
    stmt(env, `UPDATE crank_waits SET resolved_at=?,resolution_json='{"cancelled":true}',decided_by=? WHERE run_id=? AND resolved_at IS NULL AND EXISTS(SELECT 1 FROM crank_wf_runs WHERE id=? AND status='cancelled' AND finished_at=?)`, at, actor.id, runId, runId, at),
    stmt(env, 'DELETE FROM crank_queue_items WHERE run_id=? AND released_at IS NULL AND EXISTS(SELECT 1 FROM crank_wf_runs WHERE id=? AND status=\'cancelled\')', runId, runId),
    stmt(env,"UPDATE crank_subflow_calls SET status='cancelled',lease_id=NULL,lease_expires_at=NULL,finished_at=? WHERE run_id=? AND status IN ('queued','running','paused','interrupted') AND EXISTS(SELECT 1 FROM crank_wf_runs WHERE id=? AND status='cancelled')",at,runId,runId),
    auditStatement(env, actor.id, 'run.cancel', 'run', runId),
    clearRetryOutages(env, at),
  ])
  requireValue(result[0].results.length > 0, 'This run cannot be cancelled now', 409)
  await cancelExecutorTasks(env,runId)
  return runDetail(env, actor, runId)
}

/** On-demand run of the published version. */
export async function startRun(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>) {
  requireValue(!actor.tokenId && actor.kind !== 'review' && (actor.team ? ['admin','operator'].includes(actor.team.role) : ['owner', 'admin'].includes(actor.role)), 'Starting a run requires an administrator session; preparation credentials cannot execute workflows', 403)
  workflowScope(actor, workflowId)
  const workflow = await getWorkflow(env, workflowId)
  requireValue(workflow.status === 'published' && workflow.published_version_id, 'Publish (and resume) the workflow before starting a run', 409)
  requireValue(input.version_id === undefined || input.version_id === workflow.published_version_id, 'The published workflow changed. Reopen Run now and review the current version.', 409)
  await versionConnectionScope(env, actor, workflow.published_version_id)
  const version = await stmt(env, 'SELECT graph_json FROM crank_workflow_versions WHERE id=?', workflow.published_version_id).first<{ graph_json: string }>()
  requireValue(version, 'Version not found', 404)
  const { trigger } = JSON.parse(version.graph_json) as Graph
  requireValue(trigger.type !== 'intake_form', 'Submit the published intake form to start this workflow', 409)
  requireManualChoices(trigger, input.input)
  const event = { key: 'manual:' + crypto.randomUUID(), payload: { input: input.input ?? {} }, businessKey: typeof input.business_key === 'string' ? input.business_key.slice(0, 200) : null }
  try {
    const run = await createRun(env, workflow, 'manual', event, actor.id, now(), actor)
    await flushUsageNotices(env)
    await executeRun(env, run.id)
    return runDetail(env, actor, run.id)
  } catch (error) {
    if (!isBudgetExceeded(error) && !/crank_usage_estimate_required/.test(String(error))) throw error
    return { held: true, hold_id: await hold(env, workflow, 'manual', [event], 'USD budget exhausted', true), workflow_id: workflowId }
  }
}

type PreviewSource = { label: string; source: string; tested: boolean; id?: string }
type PreviewSample = { payload: unknown; source: PreviewSource }
type StepSamples = Awaited<ReturnType<typeof previewStepSamples>>

async function evaluateDraft(env: CrankEnv, actor: Actor, workflowId: string, graph: Graph, zone: string,
  selected: PreviewSample, saved: StepSamples, options: {stopBefore?: string; editedStep?: {graph: Graph; path: string}} = {}, captureWrite = false) {
  const scope: Scope = { trigger: selected.payload, steps: {}, run: { id: 'preview', workflow_id: workflowId } }
  if (captureWrite) Object.defineProperty(scope, 'run', { get() { throw new StepError('mapping', 'Live run fields are unavailable during replay') } })
  const results: Record<string, unknown>[] = [], time = Date.now()
  let reached = false
  let write: ReturnType<typeof intendedJsonWrite> | undefined
  const sources: PreviewSource[] = [selected.source]
  const record = (result: Record<string, unknown>) => results.push({ ...result, source: sources.at(-1), sources: [...sources] })
  type PreviewOutcome = 'completed' | 'stopped' | 'blocked' | 'failed'
  const walk = async (steps: Step[], prefix: string): Promise<PreviewOutcome> => {
    for (const step of steps) {
      const path = prefix + step.id
      if (path === options.stopBefore) { reached = true; return 'blocked' }
      try {
        const sample = saved.get(path)
        if (sample && path !== options.editedStep?.path && !['approval','collect','delay','wait_for_callback','join','loop','subflow','filter','paths',PAYMENT_RECONCILIATION].includes(step.type)) {
          scope.steps[step.id] = sample.payload
          sources.push(sample.source)
          record({ path, type: step.type, output: sample.payload, outcome: 'saved sample; step not run' })
          continue
        }
        if (!captureWrite) scope.tables = await mappingTables(env, step, { actor, workflowId })
        if (step.type === 'paths') {
          const { matched, trace, error } = evaluatePaths(step, scope, zone, time)
          record({ path, type: 'paths', output: { matched }, matched, evaluations: trace.map(result => ({ branch: result.branch, ...result.trace })), trace, ...(error ? { error: error.toJSON() } : {}), outcome: error ? 'type mismatch' : matched.length ? 'routed' : 'stopped by filter' })
          if (error) return 'failed'
          if (!matched.length) return 'stopped'
          scope.steps[step.id] = { matched }
          const outcomes: PreviewOutcome[] = []
          for (const branch of branchesOf(step).filter(b => matched.includes(b.id))) {
            const outcome = await walk(branch.steps, `${path}/${branch.id}/`)
            if (outcome === 'blocked' || outcome === 'failed') return outcome
            outcomes.push(outcome)
          }
          if (outcomes.every(outcome => outcome === 'stopped')) return 'stopped'
          continue
        }
        if (step.type === 'filter') {
          if (captureWrite) resolve(step.input ?? {}, scope)
          const evaluation = evaluate(step.when as Groups, scope, zone, time)
          record({ path, type: 'filter', pass: evaluation.pass, outcome: evaluation.mismatch ? 'type mismatch' : evaluation.pass ? 'passed' : 'stopped by filter', trace: evaluation })
          if (!evaluation.pass) return evaluation.mismatch ? 'failed' : 'stopped'
          scope.steps[step.id] = { passed: true }
          continue
        }
        if (step.type === PAYMENT_RECONCILIATION) {
          const resolved = resolve(step.input ?? {}, scope, 0, true)
          const output = comparePayments(step.id, resolved)
          scope.steps[step.id] = output
          record({ path, type: step.type, output })
          continue
        }
        if (step.type === 'transform' || step.type === 'map') {
          const mapped = resolve(step.input ?? {}, scope)
          const resolved = (captureWrite ? mapped ?? {} : mapped) as Record<string, unknown>
          const output = step.type === 'map' ? resolved : runTransform(String(step.fn), resolved)
          scope.steps[step.id] = output
          record({ path, type: step.type, output })
          if (path === options.editedStep?.path) return 'blocked'
          continue
        }
        if (captureWrite && step.type === 'http') {
          write = intendedJsonWrite(step, (resolve(step.input ?? {}, scope) ?? {}) as Record<string, unknown>)
          return 'completed'
        }
        record({ path, type: step.type, outcome: 'not run in preview', note: `${step.type} would act on an app or wait; test it from a run` })
        return 'blocked'
      } catch (error) {
        record({ path, type: step.type, outcome: 'validation failure', error: error instanceof StepError ? error.toJSON() : { message: 'Preview failed' } })
        return 'failed'
      }
    }
    return 'completed'
  }
  await walk(graph.steps, '')
  return { scope, reached, write, results, sources }
}

/** Pure previews carry retained source provenance. An app step can supply a saved
 * output, but preview never calls the app or starts a run. */
export async function evaluatePreview(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>, options: {stopBefore?: string; editedStep?: {graph: Graph; path: string}} = {}) {
  const graph = options.editedStep?.graph ?? JSON.parse((await getWorkflow(env, workflowId)).draft_json) as Graph
  const zone = requireZone(graph.settings?.timezone ?? (await workspaceSettings(env)).timezone)
  const selected = await previewSample(env, actor, workflowId, input)
  const saved = await previewStepSamples(env, actor, workflowId)
  const { scope, reached, results, sources } = await evaluateDraft(env, actor, workflowId, graph, zone, selected, saved, options)
  return { scope, reached, result: { sample_source: sources.map(source => source.label).join(' + '), source: selected.source, sources, digest: await digest(canonical([selected.payload, ...[...saved].map(([path, sample]) => [path, sample.payload])])), steps: results } }
}

export async function previewWorkflow(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>) {
  return (await evaluatePreview(env, actor, workflowId, input)).result
}

type ReplayDifference = { field: string; source?: unknown; draft?: unknown }
type ReplayEvent = { event_id: string } & (
  { status: 'matched' } | { status: 'mismatched'; differences: ReplayDifference[] } |
  { status: 'unpaired'; reason: string })

export const REPLAY_EVENT_LIMIT = 100
export const DEFAULT_REPLAY_MATCHES = 20

export function isReplayMatchTarget(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= REPLAY_EVENT_LIMIT
}

export function replayDraftProblem(graph: Graph) {
  const write = graph.steps.at(-1), earlier = graph.steps.slice(0, -1)
  if (write?.type !== 'http' || (write.body_kind ?? 'json') !== 'json' || write.pagination !== undefined ||
      !earlier.every(step => ['map', 'transform', 'filter'].includes(step.type))) {
    return 'Replay supports mappings, transforms or filters followed by one JSON HTTP write'
  }
  if (graph.steps.length > Number(graph.settings?.max_steps ?? 10000)) return 'The draft reaches its per-run step limit before the HTTP write'
  if (earlier.some(step => step.on_error === 'continue')) return 'Replay requires earlier steps to stop on errors'
}

function compareWrite(source: unknown, draft: unknown, field: string, differences: ReplayDifference[]) {
  if (source === draft) return
  if (Array.isArray(source) && Array.isArray(draft)) {
    for (let i = 0; i < Math.max(source.length, draft.length); i++) compareWrite(source[i], draft[i], `${field}/${i}`, differences)
  } else if (isObject(source) && isObject(draft)) {
    for (const key of [...new Set([...Object.keys(source), ...Object.keys(draft)])].sort()) {
      const pointer = key.replaceAll('~', '~0').replaceAll('/', '~1')
      compareWrite(Object.hasOwn(source, key) ? source[key] : undefined, Object.hasOwn(draft, key) ? draft[key] : undefined, `${field}/${pointer}`, differences)
    }
  } else differences.push({ field, source, draft })
}

function replayEntries(value: unknown, label: string) {
  requireValue(Array.isArray(value) && value.length <= REPLAY_EVENT_LIMIT, `Supply up to ${REPLAY_EVENT_LIMIT} ${label}`, 422)
  const entries = new Map<string, Record<string, unknown>>()
  for (const entry of value) {
    requireValue(isObject(entry) && typeof entry.event_id === 'string' && entry.event_id.trim() !== '' && entry.event_id.length <= 200,
      `Each of the ${label} needs a nonempty event_id of up to 200 characters`, 422)
    requireValue(!entries.has(entry.event_id), `Duplicate event_id in ${label}`, 422)
    entries.set(entry.event_id, entry)
  }
  return entries
}

/** Compare a single reviewed draft with supplied captures. This creates no runs,
 * stores no capture data and grants no activation or execution authority. */
export async function sideBySideReplay(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>) {
  requireOwner(actor)
  workflowScope(actor, workflowId)
  const workflow = await getWorkflow(env, workflowId), graph = JSON.parse(workflow.draft_json) as Graph
  requireValue(workflow.status === 'draft' && !pendingRestore(workflow), 'Choose an inactive draft for replay', 409)
  const draftDigest = await digest(canonical(graph))
  requireValue(input.draft_digest === draftDigest, 'The draft needs review. Open its current version before replaying', 409)
  const problem = replayDraftProblem(graph)
  if (problem) throw new CrankError(422, problem)

  const cutoverMatches = input.required_consecutive_matches === undefined ? DEFAULT_REPLAY_MATCHES : input.required_consecutive_matches
  requireValue(isReplayMatchTarget(cutoverMatches), `Required consecutive matches must be a whole number from 1 to ${REPLAY_EVENT_LIMIT}`, 422)
  const events = replayEntries(input.events, 'trigger events'), captures = replayEntries(input.source_results, 'source results')
  requireValue(events.size + captures.size > 0, 'Supply at least one event or source result', 422)
  for (const event of events.values()) {
    requireValue(isObject(event.trigger), 'Each trigger must be a JSON object', 422)
    canonical(event.trigger)
  }
  for (const { write } of captures.values()) {
    requireValue(isObject(write) && typeof write.method === 'string' && typeof write.url === 'string' && Object.hasOwn(write, 'body'),
      'Each source result needs a write with method, URL and JSON body', 422)
    canonical(write.body)
  }

  const zone = requireZone(graph.settings?.timezone ?? (await workspaceSettings(env)).timezone)
  const report: ReplayEvent[] = [], counts = { matched: 0, mismatched: 0, unpaired: 0 }
  const encoder = new TextEncoder()
  let reportBytes = 0
  const record = (event: ReplayEvent) => {
    reportBytes += encoder.encode(JSON.stringify(event)).byteLength
    requireValue(reportBytes <= 512 * 1024, 'The replay report is too large. Compare a smaller batch', 413)
    report.push(event)
    counts[event.status] += 1
  }
  for (const [event_id, event] of events) {
    const source = captures.get(event_id)?.write as ReturnType<typeof intendedJsonWrite> | undefined
    if (!source) { record({ event_id, status: 'unpaired', reason: 'No captured source result' }); continue }
    const selected = { payload: event.trigger, source: { source: 'capture', label: 'captured trigger event', tested: false } }
    const { write, results } = await evaluateDraft(env, actor, workflowId, graph, zone, selected, new Map(), undefined, true)
    if (!write) {
      const last = results.at(-1)
      const note = isObject(last?.error) ? last.error.message : last?.outcome
      record({ event_id, status: 'unpaired', reason: `Draft produced no comparable write${note ? ` (${note})` : ''}` })
      continue
    }
    const differences: ReplayDifference[] = []
    compareWrite({ method: source.method, url: source.url, body: source.body }, write, '', differences)
    record(differences.length ? { event_id, status: 'mismatched', differences } : { event_id, status: 'matched' })
  }
  const consecutiveMatches = report.length - 1 - report.findLastIndex(event => event.status !== 'matched')
  for (const event_id of captures.keys()) if (!events.has(event_id)) record({ event_id, status: 'unpaired', reason: 'No captured trigger event' })
  const cutoverEligible = consecutiveMatches >= cutoverMatches && counts.mismatched === 0 && counts.unpaired === 0
  const current = await getWorkflow(env, workflowId)
  requireValue(current.draft_json === workflow.draft_json && current.status === workflow.status && !pendingRestore(current), 'The draft changed during replay. Review it again', 409)
  return { workflow_id: workflowId, workflow_name: workflow.name, draft_digest: draftDigest, counts, consecutive_matches: consecutiveMatches,
    required_consecutive_matches: cutoverMatches, cutover_eligible: cutoverEligible, events: report }
}

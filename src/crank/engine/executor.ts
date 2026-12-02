import { mappingTables } from '../tables/mapping'
import { runCompletionEventStatement } from '../agent-door/events'
import { text as transformText } from './transforms/args'
import { assertDriftWriteAllowed, recordDriftFailure } from '../agents/drift-step'
import { draftDriftFromChangelog } from '../agents/drift-draft'
import { assertAuthoringStep } from './authoring-authority'
import { settleRecurringRun } from '../agents/recurring-authority'
import { SubflowWait } from '../workflows/subflow-calls'
import { allowedOperation, customVersion } from '../custom/store'
import { SearchKeyWait } from './search'
import { GatewayWait } from '../custom/gateway-tasks'
import { ExecutorWait } from '../executors/step'
import { grantProposal } from '../grants/policy'
import { approvalSpec } from '../grants/reviews'
import { admitStep } from './step-limit'
import { recordStepUsage, flushUsageNotices } from '../ops/usage'
import { sealText, targetFor } from '../ops/payload-seal'
import { mac } from '../connections/vault'
import { credential } from '../connections/store'
import { RetryWait } from '../connectors/retry-wait'
import { canonical, digest, id, now, stmt, type CrankEnv } from '../model'
import { afterSettle } from '../ops/failures'
import { retryOutageStatements } from '../ops/retry-outages'
import { workspaceSettings } from '../ops/settings'
import { evaluatePaths } from './path-conditions'
import { assertDispatchAuthority } from './authority'
import { cappedProposal } from './caps'
import { claimQueuedRun } from './queue'
import { requireZone } from './dates'
import { StepError } from './errors'
import { validateInput } from './input-schema'
import { liveTestProposal } from './test-authority'
import { branchesOf, type Graph } from './graph'
import { executeLoop } from './loop'
import { requireFields, resolve, type Scope } from './mapping'
import { getWfRun, insertWait, loadRecords, loadReplays, loadWaits, refreshApproval, saveRecord, type Replay, type StepRecord } from './records'
import { STEP_TYPES } from './steps'
import type { ExecutionOutcome as Outcome, RunRow, Step, StepContext, StepResult, WaitRow } from './types'
import { isObject } from './values'

const LEASE_MS = 5 * 60000

const childPayloadBytes = (value: unknown) => value === undefined ? 0 : new TextEncoder().encode(JSON.stringify(value)).byteLength
/** Omit oversized diagnostics rather than duplicating the input once per rule. */
function boundedChildDiagnostic(value: unknown, kind: 'trace' | 'error') {
  const bytes = childPayloadBytes(value)
  if (bytes <= 65536) return value
  return {
    ...(kind === 'error' ? {category:isObject(value) ? String(value.category ?? 'validation').slice(0,80) : 'validation',message:'Subflow: oversized error details omitted'} : {}),
    truncated:true, original_bytes:bytes,
  }
}

export async function resumeToken(env: CrankEnv, runId: string, path: string) {
  const encoded = btoa(path).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${runId}~${encoded}~${await mac(env, 'resume', runId + '\u0000' + path)}`
}

class Execution {
  records!: Map<string, StepRecord>
  waits!: Map<string, WaitRow>
  replays!: Map<string, Replay>
  scope!: Scope
  beforeStep?: () => Promise<void>
  boundedChild = false
  zone = 'America/New_York'
  constructor(readonly env: CrankEnv, public run: RunRow, readonly lease: string, readonly graph: Graph, readonly time: number, readonly retryPolicy: Record<string, unknown>) {}

  async prepare() {
    if (this.run.mode !== 'test' && !await stmt(this.env, 'SELECT 1 FROM crank_usage_reservations WHERE run_id=?', this.run.id).first()) throw new StepError('authority', 'Cost estimate required for this pre-metering run. Its work is retained; cancel it and prepare a freshly quoted run before dispatch.')
    const [records, waits, replays, settings] = await Promise.all([loadRecords(this.env, this.run.id), loadWaits(this.env, this.run.id), loadReplays(this.env, this.run.id), workspaceSettings(this.env)])
    this.records = records; this.waits = waits; this.replays = replays
    this.zone = requireZone(this.graph.settings?.timezone ?? settings.timezone)
    this.scope = { trigger: JSON.parse(this.run.trigger_json), steps: {}, run: { id: this.run.id, workflow_id: this.run.workflow_id, version_id: this.run.version_id, received_at: this.run.received_at, resume_urls: {} } }
    await this.callbacks(this.graph.steps, '')
  }

  private async callbacks(steps: Step[], prefix: string) {
    const resumeUrls = { ...(this.scope.run.resume_urls as Record<string, string>) }
    const paths: Record<string, string> = {}
    const collect = (steps: Step[], prefix: string) => steps.forEach(step => {
      if (step.type === 'wait_for_callback') paths[step.id] = prefix + step.id
      if (step.type === 'paths') for (const branch of branchesOf(step)) collect(branch.steps, `${prefix}${step.id}/${branch.id}/`)
    })
    collect(steps, prefix)
    for (const [stepId, path] of Object.entries(paths)) resumeUrls[stepId] = new URL('/hooks/resume/' + await resumeToken(this.env, this.run.id, path), this.env.AUTH_ORIGIN).href
    this.scope.run.resume_urls = resumeUrls
  }

  async fork(steps: Step[], prefix: string, item: unknown, index: number) {
    const child = new Execution(this.env, this.run, this.lease, this.graph, this.time, this.retryPolicy)
    child.beforeStep = this.beforeStep; child.boundedChild = this.boundedChild
    child.records = this.records; child.waits = this.waits; child.replays = this.replays; child.zone = this.zone
    child.scope = { ...this.scope, item, item_index: index, steps: { ...this.scope.steps }, run: { ...this.scope.run } }
    await child.callbacks(steps, prefix)
    return child
  }

  async save(step: Step, path: string, status: StepRecord['status'], extra: { input?: unknown; output?: unknown; trace?: unknown; error?: unknown }) {
    if (this.boundedChild) {
      if ([extra.input,extra.output].some(value => childPayloadBytes(value) > 65536)) throw new StepError('validation','Subflow: intermediate value exceeds 64 KiB')
      extra = {...extra,trace:boundedChildDiagnostic(extra.trace,'trace'),error:boundedChildDiagnostic(extra.error,'error')}
    }
    const previous = this.records.get(path)
    const record = { run_id: this.run.id, path, step_id: step.id, type: step.type, status, started_at: previous?.started_at ?? new Date(this.time).toISOString(), finished_at: ['running', 'waiting'].includes(status) ? null : now(), operation_key: previous?.operation_key ?? this.replays.get(path)?.operation_key ?? `${this.run.id}:${path}` }
    await saveRecord(this.env, this.run, this.lease, { ...record, ...extra })
    const encode = (value: unknown) => value === undefined ? null : JSON.stringify(value)
    this.records.set(path, { ...record, input_json: extra.input === undefined ? previous?.input_json ?? null : encode(extra.input), output_json: encode(extra.output), trace_json: encode(extra.trace), error_json: encode(extra.error) })
  }

  async walk(steps: Step[], prefix: string): Promise<Outcome> {
    let previous: Step | undefined
    for (const step of steps) {
      await this.beforeStep?.()
      // Renew before another action; a stale executor must not begin new effects.
      const leaseTime = Date.now()
      const held = await stmt(this.env, "UPDATE crank_wf_runs SET lease_expires_at=? WHERE id=? AND lease_id=? AND status='running' AND lease_expires_at>? RETURNING id", new Date(leaseTime + LEASE_MS).toISOString(), this.run.id, this.lease, new Date(leaseTime).toISOString()).first<{ id: string }>()
      if (!held) throw new StepError('uncertain', 'The execution lease changed; no further action was started', { uncertain: true })
      await assertDispatchAuthority(this.env, this.run.id)
      const path = prefix + step.id
      await admitStep(this.env, this.run.id, path, Number(this.graph.settings?.max_steps ?? 10000))
      await recordStepUsage(this.env, this.run.id, path, step.type)
      const timeout = previous?.type === 'approval' && typeof previous.timeout_branch === 'string'
        ? { branch: previous.timeout_branch, expired: (this.scope.steps[previous.id] as { timed_out?: boolean } | null)?.timed_out === true }
        : undefined
      const outcome = step.type === 'paths' ? await this.paths(step, path, timeout) : step.type === 'loop' ? await executeLoop(step, path, this) : await this.step(step, path)
      if (outcome.kind !== 'completed') return outcome
      previous = step
    }
    return { kind: 'completed' }
  }

  private async step(step: Step, path: string): Promise<Outcome> {
    const type = STEP_TYPES[step.type], record = this.records.get(path)
    if (!type) return { kind: 'failed', error: new StepError('validation', `Step ${step.id}: unknown type ${step.type}`).toJSON() }
    // HTTP's registry entry supports writes, but a statically declared read is
    // safe to repeat after interruption. Never reclassify a retained write.
    const method = isObject(step.input) ? String(step.input.method ?? 'GET').toUpperCase() : 'GET'
    const priorMethod = record?.input_json ? String(JSON.parse(record.input_json).method ?? 'GET').toUpperCase() : method
    let mutating = type.mutating && !(step.type === 'http' && ['GET', 'HEAD'].includes(method) && ['GET', 'HEAD'].includes(priorMethod))
    const output = (r: StepRecord) => r.output_json ? JSON.parse(r.output_json) : null
    if (record?.status === 'succeeded' || record?.status === 'skipped' || (record?.status === 'failed' && step.on_error === 'continue')) { this.scope.steps[step.id] = output(record); return { kind: 'completed' } }
    if (record?.status === 'stopped') { const value = output(record); return value?.rejected ? { kind: 'rejected', reason: value.reason } : { kind: 'stopped', reason: value?.reason ?? 'filter' } }
    if (record?.status === 'failed' || record?.status === 'uncertain') return { kind: 'failed', error: record.error_json ? JSON.parse(record.error_json) : { category: 'uncertain' } }
    const wait = this.waits.get(path)
    if (record?.status === 'waiting' && wait && !wait.resolved_at) return { kind: 'waiting', approval: wait.kind === 'approval' }
    // Recover waits written before their step checkpoint by older executors.
    const orphanedApproval = !record && step.type === 'approval' && wait?.kind === 'approval'
    if (orphanedApproval && !wait.resolved_at) {
      await this.save(step, path, 'waiting', { input: JSON.parse(wait.proposal_json ?? '{}') })
      return { kind: 'waiting', approval: true }
    }
    let input: Record<string, unknown> = {}
    const ctx: StepContext = {
      wait, env: this.env, run: this.run, scope: this.scope, path, operationKey: record?.operation_key ?? this.replays.get(path)?.operation_key ?? `${this.run.id}:${path}`, now: this.time, zone: this.zone, input, requests: { next: 0 }, retryPolicy: { ...this.retryPolicy, ...(isObject(step.retry_policy) ? step.retry_policy : {}), write_base_delay_ms: isObject(step.retry_policy) ? step.retry_policy.base_delay_ms ?? this.retryPolicy.write_base_delay_ms : this.retryPolicy.write_base_delay_ms },
      executeSubflow: async (steps, input, result, check) => {
        const child = new Execution(this.env,this.run,this.lease,{...this.graph,steps},this.time,this.retryPolicy)
        child.records=this.records; child.waits=this.waits; child.replays=this.replays; child.zone=this.zone
        child.beforeStep=check; child.boundedChild=true
        child.scope={trigger:{input},steps:{},run:{...this.scope.run}}
        let outcome=await child.walk(steps,path+'/child/')
        if (outcome.kind === 'failed') outcome={...outcome,error:boundedChildDiagnostic(outcome.error,'error')}
        return {outcome,...(outcome.kind==='completed'?{output:resolve(result,child.scope)}:{})}
      },
      respond: async response => { await stmt(this.env, 'UPDATE crank_wf_runs SET response_json=? WHERE id=? AND lease_id=?', await sealText(await targetFor(this.env, this.run.workflow_id), JSON.stringify(response)), this.run.id, this.lease).run() },
    }
    try {
      const replay = record ? undefined : this.replays.get(path)
      this.scope.tables = await mappingTables(this.env, step, { run: this.run })
      const retainedInput = record?.input_json ?? (orphanedApproval ? wait.proposal_json : replay?.input_json)
      input = retainedInput ? JSON.parse(retainedInput) : (resolve(step.input ?? {}, this.scope, 0, !!type.inputSchema) ?? {}) as Record<string, unknown>
      if (this.boundedChild) {
        if (new TextEncoder().encode(JSON.stringify(input)).byteLength > 65536) throw new StepError('validation','Subflow: mapped input exceeds 64 KiB')
        if (step.type === 'transform' && step.fn === 'text.replace') {
          if (input.pattern === true) throw new StepError('validation','Subflow: only literal replacement is supported')
          const parts=transformText(input).split(transformText(input,'find')), encoder=new TextEncoder()
          const size=parts.reduce((n,part)=>n+encoder.encode(part).byteLength,0)+Math.max(0,parts.length-1)*encoder.encode(transformText(input,'replace')).byteLength
          if (size > 65536) throw new StepError('validation','Subflow: replacement output exceeds 64 KiB')
        }
      }
      ctx.input = input
      await assertAuthoringStep(this.env, this.run.id, step, input)
      ctx.beforeRequest = () => assertAuthoringStep(this.env, this.run.id, step, input)
      if(step.type==='custom.request') {
        const operation=allowedOperation(await customVersion(this.env,String(step.connector_id),Number(step.connector_version)),String(step.operation),this.run.mode==='test')
        mutating=!['GET','HEAD'].includes(operation.method)
      }
      if(step.type==='table.lookup') mutating=step.create_if_not_found!==undefined
      if (record?.status === 'running' && mutating && !type.reconciles) {
        await this.save(step, path, 'uncertain', { error: { category: 'uncertain', message: 'Interrupted during a remote write; check the destination before replaying' } })
        return { kind: 'failed', error: { category: 'uncertain', message: 'Interrupted during a remote write' } }
      }
      let result: StepResult
      if ((record?.status === 'waiting' || orphanedApproval) && wait?.resolved_at && type.resume) {
        result = await type.resume(step, { ...ctx, wait })
      } else {
        if (type.inputSchema) validateInput(type.inputSchema, input, step.id)
        if (type.required) requireFields(input, type.required, step.id)
        const boundary = await this.cap(step, path, input, wait, mutating)
        if (boundary) return boundary
        if (typeof step.connection_id === 'string') await credential(this.env, step.connection_id)
        if (mutating) await assertDriftWriteAllowed(this.env, this.run.id)
        if (mutating) await this.save(step, path, 'running', { input })
        result = await type.execute(step, ctx)
      }
      return await this.settle(step, path, input, result)
    } catch (error) {
      if (error instanceof SubflowWait) {
        await this.save(step,path,'waiting',{input,trace:{child_id:error.callId}})
        return {kind:'waiting',approval:false}
      }
      if (error instanceof SearchKeyWait) {
        await this.save(step,path,'waiting',{input,trace:{search_key:error.key}})
        return {kind:'waiting',approval:false}
      }
      if (error instanceof GatewayWait) {
        await this.save(step,path,'waiting',{input,trace:{gateway_task_id:error.taskId}})
        return {kind:'waiting',approval:false}
      }
      if (error instanceof ExecutorWait) {
        await this.save(step,path,'waiting',{input,trace:{executor_task_id:error.taskId}})
        return {kind:'waiting',approval:false}
      }
      if (error instanceof RetryWait) {
        await this.save(step, path, 'waiting', { input, trace: { retry_attempt_id: error.attemptId, retry_at: error.dueAt } })
        return { kind: 'waiting', approval: false }
      }
      if (this.run.mode !== 'test' && this.graph.steps.some(s=>s.type==='drift.map') && await recordDriftFailure(this.env,this.run.id,path,error)) {
        await this.save(step,path,'waiting',{input,error:error instanceof StepError ? error.toJSON() : undefined})
        return {kind:'paused',reason:'Provider permission changed; inspect the retained drift incident before continuing',authority:true}
      }
      if (error instanceof StepError && (error.category === 'connection' || error.category === 'authority')) {
        await this.save(step, path, 'waiting', { input, trace:error.detail.trace })
        const fields = error.detail.fields
        if (this.run.mode === 'production' && step.type === 'drift.map' && error.detail.drift
          && Array.isArray(fields) && fields.length === 1 && typeof fields[0] === 'string') {
          await draftDriftFromChangelog(this.env, this.run.id, this.lease, this.graph, path, fields[0], input)
        }
        return { kind: 'paused', reason: error.message, connectionId: String(error.detail.connection_id ?? ''), authority: error.category === 'authority' }
      }
      const originalFailure = error instanceof StepError ? error.toJSON() : { category: 'provider', message: `Step ${step.id} failed unexpectedly` }
      const failure = (this.boundedChild ? boundedChildDiagnostic(originalFailure,'error') : originalFailure) as typeof originalFailure
      if (step.on_error === 'continue' && failure.category !== 'uncertain' && !(failure as any).uncertain) {
        const value = { ok: false, error: { category: failure.category, message: failure.message }, ...(error instanceof StepError ? error.detail : {}) }
        await this.save(step, path, 'failed', { input, output: value, error: failure, trace:(originalFailure as any).trace })
        this.scope.steps[step.id] = value
        return { kind: 'completed' }
      }
      await this.save(step, path, (failure as any).uncertain ? 'uncertain' : 'failed', { input, error: failure, trace: (originalFailure as any).trace })
      return { kind: 'failed', error: { ...failure, step: step.id } }
    }
  }

  private async settle(step: Step, path: string, input: Record<string, unknown>, result: StepResult): Promise<Outcome> {
    switch (result.status) {
      case 'succeeded':
        await this.save(step, path, 'succeeded', { input, output: result.output, trace: result.trace })
        this.scope.steps[step.id] = result.output
        return { kind: 'completed' }
      case 'waiting': {
        let wait = result.wait
        if (wait.kind === 'approval') {
          const review = await approvalSpec(this.env, this.run, wait.proposal, wait.reason ?? 'approval step', wait.expiresAt)
          // A workflow deadline is independent of a standing grant's escalation time.
          wait = { ...review, dueAt: wait.dueAt }
        }
        // Save the checkpoint before exposing an explicit approval to reviewers.
        if (step.type === 'approval') await this.save(step, path, 'waiting', { input })
        await insertWait(this.env, this.run, path, wait)
        if (step.type !== 'approval') await this.save(step, path, 'waiting', { input })
        return { kind: 'waiting', approval: wait.kind === 'approval' }
      }
      case 'stopped':
        await this.save(step, path, 'stopped', { input, output: { reason: result.reason, ...(isObject(result.output) ? result.output : {}) }, trace: result.trace })
        return { kind: 'stopped', reason: result.reason }
      case 'rejected':
        await this.save(step, path, 'stopped', { input, output: { rejected: true, reason: result.reason } })
        return { kind: 'rejected', reason: result.reason }
      case 'paused':
        await this.save(step, path, 'waiting', { input, output: result.output, trace: result.trace })
        return { kind: 'paused', reason: result.reason, connectionId: result.connectionId }
    }
  }

  /** TEAM-002/004: approval covers one exact effect; grants remain live limits. */
  private async cap(step: Step, path: string, input: Record<string, unknown>, wait: WaitRow | undefined, mutating: boolean): Promise<Outcome | null> {
    if (wait?.kind === 'approval') {
      if (!wait.resolved_at) return {kind:'waiting',approval:true}
      const decision = JSON.parse(wait.resolution_json ?? '{}')
      if (!decision.approved) {
        await this.save(step,path,'stopped',{input,output:{rejected:true,reason:decision.reason ?? 'rejected'}})
        return {kind:'rejected',reason:decision.reason ?? 'rejected'}
      }
      const reviewed = JSON.parse(wait.proposal_json ?? '{}')
      if (canonical(reviewed.input) !== canonical(input) || wait.proposal_digest !== await digest(canonical(reviewed)))
        throw new StepError('authority','The proposed effect changed; a fresh review is required')
      if (step.type === 'email.send') {
        const capped = cappedProposal(step, input, this.scope, (await workspaceSettings(this.env)).caps)
        const liveTest = await liveTestProposal(this.env, this.run, step, input)
        const changedCap = capped && reviewed.recipient_cap !== capped.proposal.recipient_cap
        const changedRelay = liveTest && (!reviewed.account || canonical(reviewed.account) !== canonical(liveTest.proposal.account))
        if (changedCap || changedRelay) {
          const proposal = { ...reviewed, ...capped?.proposal, ...liveTest?.proposal }
          const reason = [capped?.reason, liveTest?.reason].filter(Boolean).join('; ')
          await refreshApproval(this.env, this.run, wait, proposal, reason)
          await this.save(step, path, 'waiting', { input })
          return { kind: 'waiting', approval: true }
        }
      }
      await grantProposal(this.env,this.run,step,path,input,true)
      return null
    }
    const grant = await grantProposal(this.env,this.run,step,path,input)
    const capped = mutating ? cappedProposal(step,input,this.scope,(await workspaceSettings(this.env)).caps) : null
    const liveTest = mutating ? await liveTestProposal(this.env,this.run,step,input) : null
    if (!grant && !capped && !liveTest) return null
    const proposal = {...grant?.proposal,...capped?.proposal,...liveTest?.proposal,step:step.id,type:step.type,input}
    const reason = [grant?.reason,capped?.reason,liveTest?.reason].filter(Boolean).join('; ')
    await insertWait(this.env,this.run,path,await approvalSpec(this.env,this.run,proposal,reason))
    await this.save(step,path,'waiting',{input})
    return {kind:'waiting',approval:true}
  }

  /** WORK-013 path groups: exclusive or parallel, with fallback or always-run branches. */
  private async paths(step: Step, path: string, timeout?: { branch: string; expired: boolean }): Promise<Outcome> {
    const branches = branchesOf(step), record = this.records.get(path)
    let chosen: string[]
    if (record?.status === 'succeeded') chosen = JSON.parse(record.output_json!).matched
    else if (record?.status === 'stopped') return { kind: 'stopped', reason: 'filter' }
    else {
      if (!timeout?.expired)
        this.scope.tables = await mappingTables(this.env, branches.filter(b => b.kind === 'rule' && b.id !== timeout?.branch).map(b => b.when), { run: this.run })
      const { matched, trace: results, error } = evaluatePaths(step, this.scope, this.zone, this.time, timeout)
      if (error) {
        await this.save(step, path, 'failed', { error: error.toJSON(), trace: results })
        return { kind: 'failed', error: { ...error.toJSON(), step: step.id } }
      }
      chosen = matched
      if (!chosen.length) {
        await this.save(step, path, 'stopped', { output: { reason: 'filter', matched: [] }, trace: results })
        return { kind: 'stopped', reason: 'filter' }
      }
      await this.save(step, path, 'succeeded', { output: { mode: step.mode, matched: chosen }, trace: results })
    }
    this.scope.steps[step.id] = { matched: chosen }
    const outcomes: Outcome[] = []
    for (const branch of branches.filter(b => chosen.includes(b.id))) {
      const outcome = await this.walk(branch.steps, `${path}/${branch.id}/`)
      if (outcome.kind !== 'completed' && outcome.kind !== 'stopped') return outcome
      outcomes.push(outcome)
    }
    if (timeout?.expired) return { kind: 'timeout_completed' }
    return outcomes.every(o => o.kind === 'stopped') ? outcomes[0] : { kind: 'completed' }
  }
}

const STATUS: Record<Outcome['kind'], string> = { completed: 'succeeded', timeout_completed: 'succeeded', stopped: 'stopped_by_filter', waiting: 'waiting', paused: 'paused', failed: 'failed', rejected: 'rejected' }

/** Claims a queued run, walks its version's graph from the checkpoints and settles it. */
export async function executeRun(env: CrankEnv, runId: string, time = Date.now()): Promise<RunRow | null> {
  const lease = id()
  if (!await claimQueuedRun(env, runId, lease, time, LEASE_MS)) return getWfRun(env, runId)
  const run = (await getWfRun(env, runId))!
  const version = await stmt(env, 'SELECT graph_json,retry_policy_json FROM crank_workflow_versions WHERE id=?', run.version_id).first<{ graph_json: string; retry_policy_json: string }>()
  const execution = new Execution(env, run, lease, JSON.parse(version!.graph_json), time, JSON.parse(version!.retry_policy_json))
  let outcome: Outcome
  try {
    await execution.prepare()
    outcome = await execution.walk(execution.graph.steps, '')
  } catch (error) {
    outcome = error instanceof StepError && (error.category === 'authority' || error.category === 'connection')
      ? {kind: 'paused', reason: error.message, authority: error.category === 'authority', connectionId: String(error.detail.connection_id ?? '')}
      : { kind: 'failed', error: error instanceof StepError ? error.toJSON() : { category: 'provider', message: 'The run failed unexpectedly' } }
  }
  let status = STATUS[outcome.kind]
  if (outcome.kind === 'stopped' && outcome.reason === 'search') status = 'stopped_by_search'
  if (outcome.kind === 'waiting' && outcome.approval) status = 'awaiting_approval'
  const terminal = !['waiting', 'awaiting_approval', 'paused'].includes(status)
  const error = outcome.kind === 'failed' ? outcome.error : outcome.kind === 'paused' ? { category: outcome.authority ? 'authority' : 'connection', message: outcome.reason, connection_id: outcome.connectionId, reconnect: !outcome.authority } : outcome.kind === 'rejected' ? { category: 'rejected', message: outcome.reason } : null
  // A callback/approval can resolve while another item is still running. Queue
  // only waits whose child checkpoint remains waiting, so old completed waits
  // cannot spin an otherwise parked run.
  const finishedAt = terminal ? now() : null
  const settle = stmt(env, `UPDATE crank_wf_runs SET status=CASE WHEN ? IN ('waiting','awaiting_approval') AND EXISTS(
    SELECT 1 FROM crank_waits w JOIN crank_wf_steps s ON s.run_id=w.run_id AND s.path=w.path
    WHERE w.run_id=crank_wf_runs.id AND w.resolved_at IS NOT NULL AND s.status='waiting' AND json_extract(s.trace_json,'$.retry_attempt_id') IS NULL AND json_extract(s.trace_json,'$.gateway_task_id') IS NULL
  ) THEN 'queued' ELSE ? END,finished_at=?,error_json=?,lease_id=NULL,lease_expires_at=NULL WHERE id=? AND lease_id=?`, status, status, finishedAt, error ? await sealText(await targetFor(env, run.workflow_id), JSON.stringify(error)) : null, runId, lease)
  const effects = []
  if (finishedAt) effects.push(runCompletionEventStatement(env, {
    type: 'run.completed', workflow_id: run.workflow_id, version_id: run.version_id, run_id: run.id, status,
  }, finishedAt))
  if (run.mode === 'production') effects.push(...retryOutageStatements(env))
  if (effects.length) await env.DB.batch([settle, ...effects])
  else await settle.run()
  const settled = (await getWfRun(env, runId))!
  // Page payloads are continuation state, not a second permanent copy of run data.
  await stmt(env,`UPDATE crank_gateway_tasks SET input_json='{}',output_json=NULL WHERE run_id=? AND (EXISTS(SELECT 1 FROM crank_wf_steps s WHERE s.run_id=crank_gateway_tasks.run_id AND s.path=crank_gateway_tasks.path AND s.status='succeeded') OR ?=1)`,runId,terminal && !(outcome.kind==='failed' && isObject(outcome.error) && outcome.error.category==='uncertain')?1:0).run()
  await afterSettle(env, settled)
  await settleRecurringRun(env,runId,settled.status)
  await flushUsageNotices(env)
  return settled
}

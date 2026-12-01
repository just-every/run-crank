import { sampleWarnings } from './samples'
import { authoringPublication } from '../agents/authoring-promotion'
import { authoringRecord, authoringState } from '../agents/authoring-record'
import { scopedGraph } from '../agents/authoring-schema'
import { subflowPublication } from './subflows'
import { environmentName } from '../custom/gateways'
import { customBindings } from '../custom/bindings'
import { checkCustomPublication } from '../custom/store'
import { customGatewayIds, validateConnectionScopes } from '../custom/use-scope'
import { checkCustomTriggerPublication } from '../custom/triggers'
import { isTableSource, tableSourceGuard } from '../triggers/table-source'
import { workflowScope, connectionScope } from '../team/policy'
import { publishUsageStatements, readWorkflowEstimate } from '../ops/usage'
import { guardedBatch, requireOwner, requirePrepare, requirePublish } from '../access'
import { getConnection } from '../connections/store'
import { StepError } from '../engine/errors'
import { validateGraph, type Graph } from '../engine/graph'
import { isObject } from '../engine/values'
import { CrankError, digest, canonical, id, now, requireValue, stmt, text, type Actor, type CrankEnv } from '../model'
import { auditStatement, auditStatementWhen, preparationAttribution } from '../ops/audit'
import { attestedGuard, requireAttested } from '../ops/sensitive-data'
import type { WorkflowRow } from '../triggers/admission'
import { listHooks } from '../triggers/webhook'
import { nextBoundary } from '../triggers/poll'
import { nextOccurrence } from '../triggers/schedule'
import { pollRate } from '../triggers/definition'
import { claimCommand, freezeCommand, commandCondition, commandReceipt, committedReceipt, receiptMetadata, workflowCommand, type WorkflowCommand, type WorkflowReceipt } from './idempotency'
import { workflowView } from '../agent-door/native-recovery'
import { snapshotBindings } from './snapshot'
import { adoptionStatements, pendingRestore, restoreReview } from './restore'
import { RETRY_POLICY } from '../connectors/retry-policy'
import { sampleSchema } from './sample-schema'
import { prepareStarterRecipe } from './starter-recipes'

export interface VersionRow { id: string; workflow_id: string; number: number; graph_json: string; graph_digest: string; declared_json: string; published_by: string; published_at: string; retired_at: string | null; retry_policy_json: string }

function checked(graph: unknown) {
  try { return validateGraph(graph) } catch (error) {
    if (error instanceof StepError) throw new CrankError(422, error.message)
    throw error
  }
}
const folder = (value: unknown) => value === undefined || value === '' ? '' : text(value, 'folder', 100)
const description = (value: unknown) => value === undefined ? '' : (requireValue(typeof value === 'string' && value.length <= 2000, 'description is at most 2000 characters'), value as string)

export async function getWorkflow(env: CrankEnv, workflowId: string): Promise<WorkflowRow> {
  const row = await stmt(env, 'SELECT * FROM crank_workflows WHERE id=?', workflowId).first<WorkflowRow>()
  requireValue(row, 'Workflow not found', 404)
  return row
}
export async function presentWorkflow(env: CrankEnv, row: WorkflowRow) {
  const versions = await stmt(env, "SELECT id,number,graph_digest,declared_json,published_by,published_at,retired_at FROM crank_workflow_versions WHERE workflow_id=? AND mode='production' ORDER BY number DESC", row.id).all<Omit<VersionRow, 'graph_json' | 'workflow_id'>>()
  const owner = await stmt(env, 'SELECT display_name FROM oa_operators WHERE id=?', row.owner_id).first<{ display_name: string }>()
  const preparations = (await stmt(env, "SELECT id,at,action,detail_json FROM crank_audit WHERE subject_kind='workflow' AND subject_id=? AND action IN('workflow.create','workflow.duplicate','workflow.draft') ORDER BY at DESC,rowid DESC LIMIT 100", row.id)
    .all<{ id: string; at: string; action: string; detail_json: string }>()).results
    .map(({ detail_json, ...record }) => ({ ...record, prepared_by: preparationAttribution(JSON.parse(detail_json)) }))
  const preparedBy = preparations[0]?.prepared_by ?? null
  return {
    prepared_by: preparedBy,
    preparations,
    id: row.id, environment:(row as WorkflowRow & {environment:string}).environment, name: row.name, description: row.description, folder: row.folder, data_class: (row as { data_class?: string }).data_class ?? 'none', owner: { id: row.owner_id, name: owner?.display_name ?? null }, status: row.status,
    enabled: row.status === 'published', draft: JSON.parse(row.draft_json), poll_rate: pollRate(JSON.parse(row.draft_json).trigger), draft_updated_at: row.draft_updated_at, draft_digest: await digest(canonical(JSON.parse(row.draft_json))), published_version_id: row.published_version_id,
    created_by: row.created_by, created_at: row.created_at,
    versions: versions.results.map(v => ({ id: v.id, number: v.number, graph_digest: v.graph_digest, authority: JSON.parse(v.declared_json), published_by: v.published_by, published_at: v.published_at, retired_at: v.retired_at })),
    // WORK-008: every saved draft edit, newest first, with its author, time and changed fields.
    drafts: (await stmt(env, "SELECT actor_id,at,version_id,detail_json FROM crank_audit WHERE subject_kind='workflow' AND subject_id=? AND action='workflow.draft' ORDER BY at DESC,id LIMIT 100", row.id).all<{ actor_id: string; at: string; version_id: string | null; detail_json: string }>())
      .results.map(d => ({ author: d.actor_id, at: d.at, base_version_id: d.version_id, ...JSON.parse(d.detail_json) })),
    draft_versions: (await stmt(env, 'SELECT id,base_version_id,graph_digest,created_by AS author,created_at AS at FROM crank_workflow_drafts WHERE workflow_id=? ORDER BY created_at DESC,id DESC LIMIT 100', row.id).all()).results,
    hooks: await listHooks(env, row.id),
    restore: await restoreReview(env, row),
    estimate: await readWorkflowEstimate(env, row.id),
  }
}
/** One published version's frozen graph, for comparing versions and restoring one into the draft. */
export async function versionGraph(env: CrankEnv, workflowId: string, number: number) {
  const row = await stmt(env, 'SELECT id,number,graph_json,graph_digest,published_by,published_at,retired_at FROM crank_workflow_versions WHERE workflow_id=? AND number=?', workflowId, number).first<VersionRow>()
  requireValue(row, 'Version not found', 404)
  const estimate = await stmt(env, 'SELECT cost_json FROM crank_usage_version_estimates WHERE version_id=?', row.id).first<{cost_json: string}>()
  return { estimate: estimate ? JSON.parse(estimate.cost_json) : null, number: row.number, graph: JSON.parse(row.graph_json), graph_digest: row.graph_digest, published_by: row.published_by, published_at: row.published_at, retired_at: row.retired_at }
}
export async function listWorkflows(env: CrankEnv, params: URLSearchParams, actor?: Actor) {
  const q = params.get('q'), folderName = params.get('folder')
  const rows = await stmt(env, `SELECT * FROM crank_workflows WHERE (? IS NULL OR id IN (SELECT value FROM json_each(?))) AND (? IS NULL OR name LIKE ? OR description LIKE ?) AND (? IS NULL OR folder=?) ORDER BY folder,name,id LIMIT 500`,
    actor?.team ? JSON.stringify(actor.team.workflow_ids) : null, actor?.team ? JSON.stringify(actor.team.workflow_ids) : null, q, `%${q}%`, `%${q}%`, folderName, folderName).all<WorkflowRow>()
  return rows.results.map(row => ({ id: row.id, name: row.name, environment:(row as WorkflowRow & {environment:string}).environment, folder: row.folder, description: row.description, status: row.status, owner_id: row.owner_id, published_version_id: row.published_version_id, trigger: JSON.parse(row.draft_json).trigger?.type ?? null }))
}

/** Drafts are validated on save; they authorize nothing until an owner publishes them. */
export async function createWorkflow(env: CrankEnv, actor: Actor, input: Record<string, unknown>, idempotencyKey?: string | null) {
  requirePrepare(actor)
  const command = await workflowCommand(env, actor, idempotencyKey, 'create', '', input)
  return createWorkflowDraft(env, actor, input, command)
}

async function createWorkflowDraft(env: CrankEnv, actor: Actor, input: Record<string, unknown>, command: WorkflowCommand | null) {
  if (command?.existing) return savedWorkflow(env, command.existing.workflow_id, command.existing, true)
  const recipe = input.starter_recipe === undefined ? undefined : await prepareStarterRecipe(input.starter_recipe)
  const { graph } = checked(recipe?.graph ?? input.graph)
  const workflowId = id(), draftId = id(), at = now(), condition = commandCondition(command)
  if(actor.team)requireValue((input.environment??'production')==='production','This creation grant is limited to production',403)
  const environment = environmentName(input.environment ?? 'production')
  const metadata = recipe
    ? { environment, name: recipe.name, description: recipe.description, folder: '', settings: {} }
    : { environment, name: text(input.name, 'name'), description: description(input.description), folder: folder(input.folder), settings: isObject(input.settings) ? input.settings : {} }
  const results = await guardedBatch(env, actor, 'prepare', [
    ...(command ? [claimCommand(env, actor, command, workflowId, draftId)] : []),
    stmt(env, `INSERT INTO crank_workflows(id,name,description,folder,owner_id,draft_json,draft_updated_at,status,settings_json,created_by,created_at,environment) SELECT ?,?,?,?,?,?,?,'draft',?,?,?,? WHERE ${condition.sql}`,
      workflowId, metadata.name, metadata.description, metadata.folder, actor.id, JSON.stringify(graph), at, JSON.stringify(metadata.settings), actor.id, at, metadata.environment, ...condition.args),
    await savedDraft(env, actor, workflowId, draftId, null, graph, metadata, at, command),
    // A new workflow has no data class or key. This is the bundled synthetic trigger input.
    ...(recipe ? [stmt(env, `INSERT INTO crank_workflow_samples(id,workflow_id,step_path,source,source_id,payload_json,selected,created_by,created_at,schema_digest)
      SELECT ?,?,'trigger','manual',?,?,1,?,?,? WHERE ${condition.sql}`,
      id(), workflowId, recipe.sampleSource, canonical(recipe.sample), actor.id, at, await sampleSchema(env, graph, 'trigger'), ...condition.args)] : []),
    auditStatementWhen(env, condition.sql, condition.args, actor.id, 'workflow.create', 'workflow', workflowId, {
      ...(actor.team ? { team_revision: actor.team.revision } : {}),
      ...(recipe ? { recipe_release: recipe.sampleSource, recipe_digest: recipe.recipeDigest } : {}),
    }),
    ...freezeCommand(env, command, command?.recovery ? await workflowView({
      id: workflowId, ...metadata, owner: { id: actor.id }, draft: graph, draft_updated_at: at,
      status: 'draft', published_version_id: null, data_class: 'none',
    }) : null),
    ...(command ? [commandReceipt(env, command)] : []),
  ])
  const receipt = committedReceipt(results, command)
  return savedWorkflow(env, receipt?.workflow_id ?? workflowId, receipt, receipt ? receipt.attempt_id !== command!.attempt : false)
}
export async function updateDraft(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>, idempotencyKey?: string | null, expectedDraftJson?: string, extraAudit?:{action:string;detail:Record<string,unknown>;guards?:D1PreparedStatement[]}) {
  requirePrepare(actor)
  workflowScope(actor, workflowId)
  const command = await workflowCommand(env, actor, idempotencyKey, 'draft', workflowId, input)
  if (command?.existing) return savedWorkflow(env, workflowId, command.existing, true)
  const current = await getWorkflow(env, workflowId)
  if (input.draft_digest !== undefined) {
    requireValue(typeof input.draft_digest === 'string' && /^[a-f0-9]{64}$/.test(input.draft_digest), 'Supply the current draft digest')
    requireValue(await digest(canonical(JSON.parse(current.draft_json))) === input.draft_digest, 'The draft changed; reload it before saving', 409)
    expectedDraftJson = expectedDraftJson ?? current.draft_json
  }
  requireValue(expectedDraftJson===undefined || current.draft_json===expectedDraftJson, 'The draft changed; load its current resources again',409)
  const draftGuard=expectedDraftJson===undefined?null:id()
  const graph = input.graph === undefined ? JSON.parse(current.draft_json) : checked(input.graph).graph
  checked(graph)
  const authored = await authoringRecord(env, workflowId)
  if (authored || JSON.parse(current.settings_json).authoring) {
    requireOwner(actor)
    const state = await authoringState(env, workflowId)
    scopedGraph(graph, state.record.scope)
    if (isObject(input.settings)) input.settings = { ...input.settings, authoring: JSON.parse(current.settings_json).authoring ?? { created_by: current.created_by } }
  }
  const draftId = id(), at = now(), condition = commandCondition(command)
  const metadata = { name: input.name === undefined ? current.name : text(input.name, 'name'), description: input.description === undefined ? current.description : description(input.description),
    folder: input.folder === undefined ? current.folder : folder(input.folder), settings: isObject(input.settings) ? input.settings : JSON.parse(current.settings_json) }
  const changed = [['name', current.name], ['description', current.description], ['folder', current.folder], ['graph', null], ['settings', null]]
    .filter(([field, before]) => field === 'graph' ? canonical(graph) !== canonical(JSON.parse(current.draft_json)) : field === 'settings' ? isObject(input.settings) : input[field as string] !== undefined && input[field as string] !== before)
    .map(([field]) => field)
  let results:D1Result[]
  try { results = await guardedBatch(env, actor, 'prepare', [
    ...(draftGuard ? [stmt(env,'INSERT INTO crank_authority_guards(id,ok) SELECT ?,CASE WHEN EXISTS(SELECT 1 FROM crank_workflows WHERE id=? AND draft_json=?) THEN 1 ELSE 0 END',draftGuard,workflowId,expectedDraftJson)] : []),
    ...(extraAudit?.guards ?? []),
    ...(command ? [claimCommand(env, actor, command, workflowId, draftId)] : []),
    stmt(env, `UPDATE crank_workflows SET name=?,description=?,folder=?,draft_json=?,draft_updated_at=?,settings_json=? WHERE id=? AND ${condition.sql}`,
      metadata.name, metadata.description, metadata.folder, JSON.stringify(graph), at, JSON.stringify(metadata.settings), workflowId, ...condition.args),
    await savedDraft(env, actor, workflowId, draftId, current.published_version_id, graph, metadata, at, command),
    auditStatementWhen(env, condition.sql, condition.args, actor.id, 'workflow.draft', 'workflow', workflowId, { draft_digest: await digest(JSON.stringify(graph)), changed }, current.published_version_id),
    ...(extraAudit?[auditStatementWhen(env,condition.sql,condition.args,actor.id,extraAudit.action,'workflow',workflowId,extraAudit.detail)]:[]),
    ...(draftGuard ? [stmt(env,'DELETE FROM crank_authority_guards WHERE id=?',draftGuard)] : []),
    ...freezeCommand(env, command, command?.recovery ? await workflowView({
      ...current, ...metadata, owner: { id: current.owner_id }, draft: graph, draft_updated_at: at,
    }) : null),
    ...(command ? [commandReceipt(env, command)] : []),
  ]) } catch(error) {
    if(expectedDraftJson!==undefined && (await getWorkflow(env,workflowId)).draft_json!==expectedDraftJson)throw new CrankError(409,'The draft changed; load its current resources again')
    throw error
  }
  const receipt = committedReceipt(results, command)
  return savedWorkflow(env, workflowId, receipt, receipt ? receipt.attempt_id !== command!.attempt : false)
}

async function savedDraft(env: CrankEnv, actor: Actor, workflowId: string, draftId: string, base: string | null, graph: unknown, metadata: Record<string, unknown>, at: string, command: WorkflowCommand | null) {
  const graphJson = canonical(graph), condition = commandCondition(command)
  return stmt(env, `INSERT INTO crank_workflow_drafts(id,workflow_id,base_version_id,graph_json,graph_digest,metadata_json,created_by,created_at)
    SELECT ?,?,?,?,?,?,?,? WHERE ${condition.sql}`, draftId, workflowId, base, graphJson, await digest(graphJson), canonical(metadata), actor.id, at, ...condition.args)
}

async function savedWorkflow(env: CrankEnv, workflowId: string, receipt: WorkflowReceipt | null, replayed: boolean) {
  const current = await getWorkflow(env, workflowId)
  return { ...await presentWorkflow(env, current), warnings: checked(JSON.parse(current.draft_json)).warnings,
    ...(receipt ? { idempotency: receiptMetadata(receipt, replayed) } : {}) }
}
export async function duplicateWorkflow(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown> = {}, key?: string | null) {
  requirePrepare(actor)
  workflowScope(actor, workflowId)
  const command = await workflowCommand(env, actor, key, 'duplicate', workflowId, input)
  // Resolve the original destination before reading the source's current draft.
  // A retry must not copy a later source revision or overwrite destination edits.
  if (command?.existing) return savedWorkflow(env, command.existing.workflow_id, command.existing, true)
  const current = await getWorkflow(env, workflowId)
  return createWorkflowDraft(env, actor, { name: `${current.name} (copy)`.slice(0, 200), description: current.description, folder: current.folder, graph: JSON.parse(current.draft_json), settings: JSON.parse(current.settings_json) }, command)
}

/** Retrying publication reads the original version without changing current state. */
async function publicationReceipt(env: CrankEnv, receipt: WorkflowReceipt, replayed: boolean) {
  const version = await stmt(env, 'SELECT id,number,declared_json,graph_json FROM crank_workflow_versions WHERE id=? AND workflow_id=?', receipt.version_id, receipt.workflow_id).first<{ id: string; number: number; declared_json: string; graph_json: string }>()
  requireValue(version, 'The original publication history is unavailable; this key cannot publish again', 409)
  const { graph, warnings } = checked(JSON.parse(version.graph_json))
  if (graph.trigger.type === 'webhook' && !(await listHooks(env, receipt.workflow_id)).some(hook => hook.active)) warnings.push('Create a webhook URL for this workflow (POST /api/crank/workflows/:id/hooks) and give it to the sender')
  return { workflow: await presentWorkflow(env, await getWorkflow(env, receipt.workflow_id)),
    version: { id: version.id, number: version.number, authority: JSON.parse(version.declared_json) }, warnings,
    idempotency: { replayed, workflow_id: receipt.workflow_id, version_id: receipt.version_id } }
}

/** Both entry points retain native authority and use separate operation namespaces. */
export async function rollbackWorkflow(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>, key?: string | null) {
  return publicationCommand(env, actor, workflowId, input, key, 'rollback')
}
export async function publishWorkflow(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown> = {}, key?: string | null) {
  return publicationCommand(env, actor, workflowId, input, key, 'publish')
}
async function publicationCommand(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>, key: string | null | undefined, operation: 'publish' | 'rollback') {
  requirePublish(actor)
  workflowScope(actor, workflowId)
  const command = await workflowCommand(env, actor, key, operation, workflowId, input)
  if (command?.existing) return publicationReceipt(env, command.existing, true)
  let rollback: { graph: unknown; rollback_of: number; estimateVersionId: string; retryPolicy: Record<string, unknown> } | undefined
  if (operation === 'rollback') {
    requireValue(Number.isInteger(input.version), 'Choose the version number to roll back to')
    const source = await stmt(env, "SELECT id,number,graph_json,retry_policy_json FROM crank_workflow_versions WHERE workflow_id=? AND number=? AND mode='production'", workflowId, input.version).first<{ id: string; number: number; graph_json: string; retry_policy_json: string }>()
    requireValue(source, 'Version not found', 404)
    const current = await getWorkflow(env, workflowId)
    const live = current.published_version_id ? await stmt(env, 'SELECT number FROM crank_workflow_versions WHERE id=?', current.published_version_id).first<{ number: number }>() : null
    requireValue(live?.number !== source.number, `Version ${source.number} is already the published version`, 409)
    rollback = { graph: JSON.parse(source.graph_json), rollback_of: source.number, estimateVersionId: source.id, retryPolicy: JSON.parse(source.retry_policy_json) }
  }
  try {
    return await publishVersion(env, actor, workflowId, operation === 'rollback' ? {} : input, rollback, command)
  } catch (error) {
    // A losing claim aborts the entire transaction before any activation, wait,
    // schedule, usage, adoption or audit write. Read back only this known race.
    if (!command || !/UNIQUE constraint failed: crank_workflow_idempotency\./.test(String(error))) throw error
    const retry = await workflowCommand(env, actor, key, operation, workflowId, input)
    requireValue(retry?.existing, 'Publication could not be confirmed', 503)
    return publicationReceipt(env, retry.existing, true)
  }
}

/** TEAM-004: publish an immutable graph and all of its authority atomically. */
async function publishVersion(env: CrankEnv, actor: Actor, workflowId: string, input: Record<string, unknown>, rollback: { graph: unknown; rollback_of: number; estimateVersionId: string; retryPolicy: Record<string, unknown> } | undefined, command: WorkflowCommand | null) {
  const current = await getWorkflow(env, workflowId)
  requireValue(!actor.team || !pendingRestore(current), 'Only the native owner may adopt a restored workflow', 403)
  await requireAttested(env, workflowId)
  const { graph, declared, warnings } = checked(rollback ? rollback.graph : JSON.parse(current.draft_json))
  warnings.push(...await sampleWarnings(env, actor, workflowId, graph))
  const subflows = await subflowPublication(env, actor, graph)
  await checkCustomPublication(env,graph,actor)
  await checkCustomTriggerPublication(env,graph)
  if (isTableSource(graph.trigger) || graph.trigger.type === 'email') requireOwner(actor)
  const tableGuard = isTableSource(graph.trigger) ? await tableSourceGuard(env, graph.trigger, { workflowId, ...(pendingRestore(current) ? { adoptingOwnerId: actor.id } : {}) }) : null
  const gateways = customGatewayIds(graph)
  await validateConnectionScopes(env, gateways.map(gatewayId => 'gateway:' + gatewayId), (current as WorkflowRow & {environment:string}).environment)
  for (const connectionId of declared.connections) {
    connectionScope(actor, connectionId)
    const connection = await getConnection(env, connectionId).catch(() => null)
    requireValue(connection, `Connection ${connectionId} does not exist`, 422)
    requireValue(connection.status === 'active', `Connection "${connection.label}" is ${connection.status}; reconnect it before publishing`, 422)
  }
  const previous = await stmt(env, 'SELECT MAX(number) AS n FROM crank_workflow_versions WHERE workflow_id=?', workflowId).first<{ n: number | null }>()
  const versionId = id(), at = now(), number = (previous?.n ?? 0) + 1, graphJson = canonical(graph)
  const authoring = await authoringPublication(env, actor, workflowId, graph, input, versionId)
  const authority = { ...(authoring.length ? { authoring: true } : {}), subflows, custom_bindings: await customBindings(env,graph), gateways, publisher: actor.id, publisher_version: actor.version, publisher_team_revision: actor.team?.revision ?? null, published_at: at, workflow_settings: JSON.parse(current.settings_json), steps: declared.steps, connections: declared.connections, bindings: await snapshotBindings(env, declared.connections), trigger: graph.trigger.type, ...(rollback ? { rollback_of: rollback.rollback_of } : {}) }
  const adoption = await adoptionStatements(env, actor, current, input)
  const guard = `attested:${versionId}`
  const statements = [
    ...authoring,
    ...(command ? [claimCommand(env, actor, command, workflowId, null, versionId)] : []),
    ...(subflows.length ? [stmt(env, `INSERT INTO crank_authority_guards(id,ok) SELECT ?,CASE WHEN NOT EXISTS(SELECT 1 FROM json_each(?) r LEFT JOIN crank_subflow_versions s
      ON s.subflow_id=json_extract(r.value,'$.subflow_id') AND s.version=json_extract(r.value,'$.version') WHERE s.id IS NULL OR s.active!=1 OR s.definition_digest!=json_extract(r.value,'$.definition_digest')) THEN 1 ELSE 0 END`, 'subflow:'+versionId, JSON.stringify(subflows)), stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', 'subflow:'+versionId)] : []),
    attestedGuard(env, guard, workflowId), stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', guard),
    stmt(env, `UPDATE crank_wf_runs SET continuation_authority=continuation_authority|2 WHERE workflow_id=? AND version_id=?
      AND status IN ('waiting','awaiting_approval') AND COALESCE(json_extract((SELECT graph_json FROM crank_workflow_versions WHERE id=version_id),'$.settings.waiting_runs'),'continue')='continue'`, workflowId, current.published_version_id),
    stmt(env, 'UPDATE crank_workflow_versions SET retired_at=? WHERE workflow_id=? AND retired_at IS NULL', at, workflowId),
    stmt(env, 'INSERT INTO crank_workflow_versions(id,workflow_id,number,graph_json,graph_digest,declared_json,published_by,published_at,retry_policy_json) VALUES(?,?,?,?,?,?,?,?,?)', versionId, workflowId, number, graphJson, await digest(graphJson), JSON.stringify(authority), actor.id, at, canonical(rollback?.retryPolicy ?? RETRY_POLICY)),
    stmt(env, "UPDATE crank_workflows SET status='published',published_version_id=? WHERE id=?", versionId, workflowId),
    stmt(env, 'DELETE FROM crank_polls WHERE workflow_id=?', workflowId),
    stmt(env, 'DELETE FROM crank_schedules WHERE workflow_id=?', workflowId),
    auditStatement(env, actor.id, 'workflow.publish', 'workflow', workflowId, authority, versionId),
  ]
  statements.push(...await publishUsageStatements(env, workflowId, versionId, graphJson, rollback?.estimateVersionId))
  statements.push(...await triggerSetup(env, workflowId, versionId, graph))
  statements.push(...adoption)
  if (tableGuard) statements.push(stmt(env, `INSERT INTO crank_authority_guards(id,ok) SELECT ?,CASE WHEN ${tableGuard.sql} THEN 1 ELSE 0 END`, 'table-publish:'+versionId, ...tableGuard.params), stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', 'table-publish:'+versionId))
  if (!pendingRestore(current) && current.published_version_id && await waitingPolicy(env, current.published_version_id) === 'cancel_on_new_version') statements.push(...await cancellations(env, actor, workflowId, current.published_version_id, 'A new version was published'))
  await guardedBatch(env, actor, 'publish', statements)
  const hooks = await listHooks(env, workflowId)
  if (graph.trigger.type === 'webhook' && !hooks.some(hook => hook.active)) warnings.push('Create a webhook URL for this workflow (POST /api/crank/workflows/:id/hooks) and give it to the sender')
  return { workflow: await presentWorkflow(env, await getWorkflow(env, workflowId)), version: { id: versionId, number, authority }, warnings,
    ...(command ? { idempotency: { replayed: false, workflow_id: workflowId, version_id: versionId } } : {}) }
}
async function triggerSetup(env: CrankEnv, workflowId: string, versionId: string, graph: Graph) {
  const trigger = graph.trigger as Record<string, any>, time = Date.now()
  if (trigger.type === 'feed' || trigger.type === 'url_poll' || trigger.type === 'app_poll') {
    const seen = await stmt(env, 'SELECT 1 FROM crank_seen_items WHERE workflow_id=? LIMIT 1', workflowId).first()
    const interval = trigger.interval_minutes ?? 15
    // The first poll runs on the next pass; later polls sit on interval boundaries.
    return [stmt(env, 'INSERT INTO crank_polls(workflow_id,version_id,interval_minutes,next_due_at,seeded) VALUES(?,?,?,?,?)', workflowId, versionId, interval, new Date(Math.min(time, nextBoundary(time, interval))).toISOString(), trigger.type === 'app_poll' ? 0 : seen ? 1 : 0)]
  }
  if (trigger.type === 'schedule') {
    const next = nextOccurrence(trigger, time)
    return [stmt(env, 'INSERT INTO crank_schedules(workflow_id,version_id,next_due_at) VALUES(?,?,?)', workflowId, versionId, next ? new Date(next.at).toISOString() : '9999-12-31T00:00:00.000Z')]
  }
  return []
}

/** WORK-004 cancellation policy, set per version in `settings.waiting_runs`: waiting runs
 * `continue` (default), or are cancelled when the workflow is paused (`cancel_on_pause`)
 * or when a new version is published (`cancel_on_new_version`). */
async function cancellations(env: CrankEnv, actor: Actor, workflowId: string, versionId: string | null, reason: string, includeQueued = false) {
  const at = now(), runs = await stmt(env, "SELECT id,version_id FROM crank_wf_runs WHERE workflow_id=? AND (? IS NULL OR version_id=?) AND (status IN ('waiting','awaiting_approval','paused') OR (?=1 AND status='queued'))", workflowId, versionId, versionId, includeQueued ? 1 : 0).all<{ id: string; version_id: string }>()
  return runs.results.flatMap(run => [
    stmt(env, "UPDATE crank_wf_runs SET status='cancelled',finished_at=?,error_json=? WHERE id=? AND (status IN ('waiting','awaiting_approval','paused') OR (?=1 AND status='queued'))", at, JSON.stringify({ category: 'cancelled', message: reason }), run.id, includeQueued ? 1 : 0),
    stmt(env, `UPDATE crank_waits SET resolved_at=?,resolution_json='{"cancelled":true}',decided_by=? WHERE run_id=? AND resolved_at IS NULL`, at, actor.id, run.id),
    stmt(env, 'DELETE FROM crank_queue_items WHERE run_id=? AND released_at IS NULL', run.id),
    auditStatement(env, actor.id, 'run.cancel', 'run', run.id, { reason }, run.version_id),
  ])
}
async function waitingPolicy(env: CrankEnv, versionId: string | null) {
  if (!versionId) return 'continue'
  const row = await stmt(env, 'SELECT graph_json FROM crank_workflow_versions WHERE id=?', versionId).first<{ graph_json: string }>()
  return row ? String(JSON.parse(row.graph_json).settings?.waiting_runs ?? 'continue') : 'continue'
}

/** Pausing stops dispatch; new trigger events are held as a reviewable batch. */
export async function setWorkflowState(env: CrankEnv, actor: Actor, workflowId: string, state: 'paused' | 'published') {
  requirePublish(actor)
  workflowScope(actor, workflowId)
  const current = await getWorkflow(env, workflowId)
  requireValue(!pendingRestore(current), 'Review the restore and publish before resuming this workflow', 409)
  requireValue(current.published_version_id, 'Publish the workflow first', 409)
  if (state === 'published') await requireAttested(env, workflowId)
  const guard = `attested:resume:${workflowId}:${id()}`
  const cancelVersions = state === 'paused' ? (await stmt(env, `SELECT id FROM crank_workflow_versions WHERE workflow_id=? AND json_extract(graph_json,'$.settings.waiting_runs')='cancel_on_pause'`, workflowId).all<{id: string}>()).results : []
  const cancelStatements = (await Promise.all(cancelVersions.map(version => cancellations(env, actor, workflowId, version.id, 'The workflow was paused')))).flat()
  await guardedBatch(env, actor, 'publish', [
    ...(state === 'paused' ? [
      stmt(env, 'UPDATE crank_wf_runs SET continuation_authority=continuation_authority&~1 WHERE workflow_id=?', workflowId),
      stmt(env, `UPDATE crank_wf_runs SET continuation_authority=continuation_authority|1 WHERE workflow_id=? AND status IN ('waiting','awaiting_approval')
        AND COALESCE(json_extract((SELECT graph_json FROM crank_workflow_versions WHERE id=version_id),'$.settings.waiting_runs'),'continue') IN ('continue','cancel_on_new_version')`, workflowId),
    ] : []),
    ...(state === 'published' ? [attestedGuard(env, guard, workflowId), stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', guard)] : []),
    stmt(env, 'UPDATE crank_workflows SET status=? WHERE id=?', state, workflowId),
    auditStatement(env, actor.id, state === 'paused' ? 'workflow.pause' : 'workflow.resume', 'workflow', workflowId, {}, current.published_version_id),
    ...cancelStatements,
  ])
  return presentWorkflow(env, await getWorkflow(env, workflowId))
}

/** Unpublishing ends all authority, including previously recorded wait exceptions. */
export async function unpublishWorkflow(env: CrankEnv, actor: Actor, workflowId: string) {
  requirePublish(actor)
  workflowScope(actor, workflowId)
  const current = await getWorkflow(env, workflowId), at = now()
  requireValue(current.published_version_id, 'This workflow is not published', 409)
  await guardedBatch(env, actor, 'publish', [
    stmt(env, 'UPDATE crank_workflow_versions SET retired_at=COALESCE(retired_at,?) WHERE workflow_id=?', at, workflowId),
    stmt(env, 'UPDATE crank_wf_runs SET continuation_authority=0 WHERE workflow_id=?', workflowId),
    stmt(env, "UPDATE crank_workflows SET status='draft',published_version_id=NULL WHERE id=?", workflowId),
    stmt(env, 'DELETE FROM crank_polls WHERE workflow_id=?', workflowId),
    stmt(env, 'DELETE FROM crank_schedules WHERE workflow_id=?', workflowId),
    ...await cancellations(env, actor, workflowId, null, 'The workflow was unpublished', true),
    auditStatement(env, actor.id, 'workflow.unpublish', 'workflow', workflowId, {}, current.published_version_id),
  ])
  return presentWorkflow(env, await getWorkflow(env, workflowId))
}

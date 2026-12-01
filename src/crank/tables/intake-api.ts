import { authority, guardedBatch, requireOwner } from '../access'
import { portability } from '../data'
import { executeRun } from '../engine/executor'
import { body, CrankError, digest, id, json, now, requireValue, stmt, text, type Actor, type CrankEnv } from '../model'
import { auditStatement, auditStatementWhen } from '../ops/audit'
import { openText } from '../ops/payload-seal'
import { flushUsageNotices, isBudgetExceeded } from '../ops/usage'
import { createRun, type WorkflowRow } from '../triggers/admission'
import { eraseWorkflowRun } from '../workflow-erasure'
import { intakeFields, intakeValues } from './intake-schema'

const ROOT = '/api/crank/intake-forms'
interface IntakeForm {
  id: string; name: string; workflow_id: string; version_id: string; owner_id: string
  owner_version: number; active: number; created_at: string; graph_json: string; ready: number
}
const ready = `w.status='published' AND w.published_version_id=f.version_id AND w.owner_id=f.owner_id AND w.data_class='none'
  AND o.role='owner' AND o.status='active' AND o.version=f.owner_version AND f.active=1`
const forms = `SELECT f.*,v.graph_json,CASE WHEN ${ready} THEN 1 ELSE 0 END AS ready
  FROM crank_intake_forms f JOIN crank_workflows w ON w.id=f.workflow_id
  JOIN crank_workflow_versions v ON v.id=f.version_id LEFT JOIN oa_operators o ON o.id=f.owner_id`
const formView = (form: IntakeForm) => ({
  id: form.id, name: form.name, workflow_id: form.workflow_id, version_id: form.version_id,
  active: !!form.ready, fields: intakeFields(JSON.parse(form.graph_json).trigger.fields),
})

async function readForm(env: CrankEnv, formId: string) {
  const form = await stmt(env, forms + ' WHERE f.id=?', formId).first<IntakeForm>()
  requireValue(form, 'Intake form not found', 404)
  return form
}

async function receivingForm(env: CrankEnv, actor: Actor, formId: string) {
  requireValue(actor.sessionId && ['native', 'dev', 'oidc'].includes(actor.kind), 'Sign in with a workspace member session', 403)
  const session = authority(actor, 'read')
  const form = await stmt(env, forms + ` WHERE f.id=? AND (${session.sql})
    AND EXISTS(SELECT 1 FROM crank_intake_members WHERE form_id=f.id AND operator_id=?)`,
    formId, ...session.args, actor.id).first<IntakeForm>()
  requireValue(form, 'This intake form is outside your access', 403)
  requireValue(form.ready, 'This intake form is inactive', 409)
  return form
}

async function publishForm(env: CrankEnv, actor: Actor, input: Record<string, unknown>, existing?: IntakeForm) {
  requireValue(input.confirm === 'PUBLISH_NON_SENSITIVE', 'Confirm that this form will collect only non-sensitive data')
  const formId = existing?.id ?? id()
  const workflowId = existing?.workflow_id ?? text(input.workflow_id, 'Workflow', 100)
  const versionId = text(input.version_id, 'Reviewed workflow version', 100)
  const name = existing?.name ?? text(input.name, 'Form name', 100)
  const members = input.member_ids
  requireValue(Array.isArray(members) && members.length >= 1 && members.length <= 50 &&
    members.every(member => typeof member === 'string' && member.length <= 100) &&
    new Set(members).size === members.length, 'Choose 1 to 50 distinct workspace members')
  const memberList = JSON.stringify(members)
  const current = `FROM crank_workflows w JOIN crank_workflow_versions v ON v.id=w.published_version_id
    WHERE w.id=? AND v.id=? AND w.owner_id=? AND w.status='published' AND w.data_class='none'
    AND v.mode='production' AND json_extract(v.graph_json,'$.trigger.type')='intake_form'`
  const eligible = [workflowId, versionId, actor.id]
  requireValue(await stmt(env, 'SELECT 1 ' + current, ...eligible).first(),
    'Review the current published, unclassified intake workflow version before publishing the form', 409)
  const allMembers = `NOT EXISTS(SELECT 1 FROM json_each(?) m WHERE NOT EXISTS(
    SELECT 1 FROM oa_operators o WHERE o.id=m.value AND o.status='active'))`
  requireValue(await stmt(env, `SELECT 1 WHERE ${allMembers}`, memberList).first(), 'Choose active workspace members')
  const guard = 'intake-publish:' + id()
  await guardedBatch(env, actor, 'owner', [
    stmt(env, `INSERT INTO crank_authority_guards(id,ok)
      SELECT ?,CASE WHEN EXISTS(SELECT 1 ${current}) AND (${allMembers}) THEN 1 ELSE 0 END`, guard, ...eligible, memberList),
    stmt(env, `INSERT INTO crank_intake_forms(id,name,workflow_id,version_id,owner_id,owner_version,active,created_at)
      VALUES(?,?,?,?,?,?,1,?) ON CONFLICT(id) DO UPDATE SET version_id=excluded.version_id,owner_id=excluded.owner_id,
      owner_version=excluded.owner_version,active=1`, formId, name, workflowId, versionId, actor.id, actor.version, now()),
    stmt(env, 'DELETE FROM crank_intake_members WHERE form_id=?', formId),
    stmt(env, 'INSERT INTO crank_intake_members(form_id,operator_id) SELECT ?,value FROM json_each(?)', formId, memberList),
    auditStatement(env, actor.id, 'intake.publish', 'intake-form', formId, { workflow_id: workflowId, version_id: versionId, member_count: members.length }),
    stmt(env, 'DELETE FROM crank_authority_guards WHERE id=?', guard),
  ])
  return formView(await readForm(env, formId))
}

async function submit(env: CrankEnv, actor: Actor, form: IntakeForm, input: Record<string, unknown>) {
  const businessKey = text(input.business_key, 'Business key', 120)
  const values = intakeValues(intakeFields(JSON.parse(form.graph_json).trigger.fields), input.fields)
  const keyDigest = await digest(form.id + '\0' + businessKey)
  const key = 'intake:' + keyDigest
  const erasedDigest = await digest(key)
  const workflow = await stmt(env, 'SELECT * FROM crank_workflows WHERE id=?', form.workflow_id).first<WorkflowRow>()
  requireValue(workflow?.published_version_id === form.version_id, 'This intake form is inactive', 409)
  const session = authority(actor, 'read')
  let run
  try {
    // D1 serializes admission with the receipt. An interrupted response can retry the key safely.
    run = await createRun(env, workflow, 'intake_form', {
      key, businessKey, payload: { input: values },
      admission: {
        sql: `(${session.sql}) AND EXISTS(SELECT 1 FROM crank_intake_forms f JOIN crank_workflows w ON w.id=f.workflow_id
          JOIN oa_operators o ON o.id=f.owner_id JOIN crank_intake_members m ON m.form_id=f.id AND m.operator_id=?
          WHERE f.id=? AND f.version_id=? AND ${ready})
          AND NOT EXISTS(SELECT 1 FROM crank_intake_submissions WHERE form_id=? AND key_digest=?)
          AND NOT EXISTS(SELECT 1 FROM crank_erased_webhook_events WHERE workflow_id=? AND event_digest=?)`,
        args: [...session.args, actor.id, form.id, form.version_id, form.id, keyDigest, workflow.id, erasedDigest],
      },
      onRetain: (guard, params) => [stmt(env, `INSERT INTO crank_intake_submissions(run_id,form_id,key_digest)
        SELECT ?,?,? WHERE ${guard}`, ...params, form.id, keyDigest, ...params),
      auditStatementWhen(env, guard, params, actor.id, 'intake.submit', 'intake-form', form.id)],
    }, actor.id)
  } catch (error) {
    if (isBudgetExceeded(error) || /crank_usage_estimate_required/.test(String(error))) {
      throw new CrankError(409, 'Workflow budget or cost review prevents this submission. Ask the owner to review it.')
    }
    if (!(error instanceof CrankError) || error.status !== 409) throw error
    const current = await receivingForm(env, actor, form.id)
    requireValue(current.version_id === form.version_id, 'The intake form changed. Reload it before submitting.', 409)
    const existing = await stmt(env, 'SELECT 1 FROM crank_intake_submissions WHERE form_id=? AND key_digest=?', form.id, keyDigest).first()
    requireValue(existing, 'This business key is no longer accepted', 409)
    return json({ accepted: true, duplicate: true })
  }
  await flushUsageNotices(env)
  await executeRun(env, run.id)
  return json({ accepted: true, duplicate: false }, 201)
}

export async function intakeFormApi(request: Request, env: CrankEnv, actor: Actor) {
  const path = new URL(request.url).pathname
  const match = /^\/api\/crank\/intake-forms\/([a-z0-9-]+)(?:\/(submit|pause|publish|records)(?:\/([a-z0-9-]+)(\/erase)?)?)?$/.exec(path)
  const [, formId, action, runId, erase] = match ?? []
  const read = request.method === 'GET'
  requireValue(read || request.method === 'POST', 'Method not allowed', 405)

  if (formId && action === 'submit' && !runId) {
    const form = await receivingForm(env, actor, formId)
    if (read) return json({ id: form.id, name: form.name, version_id: form.version_id, fields: formView(form).fields })
    const input = await body(request, 128 * 1024)
    requireValue(input.version_id === form.version_id, 'The intake form changed. Reload it before submitting.', 409)
    return submit(env, actor, form, input)
  }

  requireOwner(actor)
  if (path === ROOT) {
    if (!read) return json(await publishForm(env, actor, await body(request)), 201)
    const [published, workflows, people] = await Promise.all([
      stmt(env, forms + ' ORDER BY f.created_at DESC,f.id').all<IntakeForm>(),
      stmt(env, `SELECT w.id,w.name,v.id AS version_id,v.number AS version
        FROM crank_workflows w JOIN crank_workflow_versions v ON v.id=w.published_version_id
        WHERE w.owner_id=? AND w.status='published' AND w.data_class='none'
        AND json_extract(v.graph_json,'$.trigger.type')='intake_form' ORDER BY w.name,w.id`, actor.id).all(),
      stmt(env, "SELECT id,display_name AS name FROM oa_operators WHERE status='active' ORDER BY display_name,id").all(),
    ])
    return json({ forms: published.results.map(formView), workflows: workflows.results, people: people.results })
  }
  requireValue(formId, 'Intake form door not found', 404)
  const form = await readForm(env, formId)
  if (!read && action === 'publish' && !runId) return json(await publishForm(env, actor, await body(request), form))
  if (!read && action === 'pause' && !runId) {
    await guardedBatch(env, actor, 'owner', [
      stmt(env, 'UPDATE crank_intake_forms SET active=0 WHERE id=?', formId),
      stmt(env, 'DELETE FROM crank_intake_members WHERE form_id=?', formId),
      auditStatement(env, actor.id, 'intake.pause', 'intake-form', formId),
    ])
    return json(formView(await readForm(env, formId)))
  }

  if (read && !action) {
    const members = await stmt(env, 'SELECT operator_id FROM crank_intake_members WHERE form_id=? ORDER BY operator_id', formId).all<{operator_id:string}>()
    return json({ ...formView(form), receiving_enabled: !!form.active, member_ids: members.results.map(row => row.operator_id) })
  }
  if (action === 'records') {
    const records = `FROM crank_intake_submissions s JOIN crank_wf_runs r ON r.id=s.run_id WHERE s.form_id=?`
    if (read && !runId) {
      const params = new URL(request.url).searchParams
      const filter = params.get('business_key')?.trim(), before = params.get('before')
      const keyDigest = filter ? await digest(formId + '\0' + text(filter, 'Business key', 120)) : null
      const rows = await stmt(env, `SELECT r.id,r.business_key,r.received_at,r.status ${records}
        ${keyDigest ? 'AND s.key_digest=?' : ''}
        ${before ? 'AND (r.received_at,r.id)<(SELECT received_at,id FROM crank_wf_runs WHERE id=?)' : ''}
        ORDER BY r.received_at DESC,r.id DESC LIMIT 51`, formId, ...(keyDigest ? [keyDigest] : []), ...(before ? [before] : [])).all<{ id: string }>()
      return json({ records: rows.results.slice(0, 50), next: rows.results.length > 50 ? rows.results[49].id : null })
    }
    if (runId && (read ? !erase : !!erase)) {
      const record = await stmt(env, `SELECT r.id,r.business_key,r.received_at,r.status,r.trigger_json,r.payload_expired_at ${records} AND r.id=?`, formId, runId)
        .first<{ id: string; business_key: string; received_at: string; status: string; trigger_json: string; payload_expired_at: string | null }>()
      requireValue(record, 'Intake submission not found', 404)
      if (!read) {
        requireValue((await body(request)).confirm === 'ERASE', 'Confirm ERASE')
        return json(await eraseWorkflowRun(env, actor, await portability(env), record.id))
      }
      const { trigger_json, ...details } = record
      return json({ ...details, payload: record.payload_expired_at ? null : JSON.parse((await openText(env, form.workflow_id, trigger_json, 'display')) ?? 'null') })
    }
  }
  return json({ error: 'Intake form door not found' }, 404)
}

import { getConnection } from '../connections/store'
import { stmt, type CrankEnv } from '../model'
import { workflowMail } from '../../mail.server.mjs'
import { StepError } from './errors'
import type { RunRow, Step } from './types'

/** Live tests against production accounts stop at the exact mapped effect.
 * Test-marked accounts are an owner's declaration, never provider verification. */
export async function liveTestProposal(env: CrankEnv, run: RunRow, step: Step, input: Record<string, unknown>) {
  if (run.mode !== 'test') return null
  if (step.type === 'email.send') {
    const production = await stmt(env, `SELECT 1 FROM crank_workflows w, crank_workflow_versions v
      WHERE w.id=? AND v.id=? AND w.environment='production'
      AND COALESCE(json_extract(v.declared_json,'$.test_environment'),'production')='production'`, run.workflow_id, run.version_id).first()
    if (!production) throw new StepError('config', 'Send Email has no sandbox relay; test it in a production workflow with live approval')
    const relay = workflowMail(env)
    if (!relay) throw new StepError('config', 'Configure CRANK_SMTP_URL and CRANK_SMTP_FROM before testing Send Email')
    return {
      proposal: { test: true, step: step.id, type: step.type, account: { label: 'Installation SMTP relay', origin: relay.origin, sender: relay.sender }, input, sample: JSON.parse(run.trigger_json) },
      reason: `Confirm live test: Send Email from ${relay.sender} through ${relay.origin}. This can create a real effect.`,
    }
  }
  const connection = typeof step.connection_id === 'string' ? await getConnection(env, step.connection_id) : null
  if (connection?.purpose === 'test') return null
  const gateway=typeof step.gateway_id==='string'?await stmt(env,'SELECT label,environment FROM crank_gateways WHERE id=?',step.gateway_id).first<{label:string;environment:string}>():null
  return {
    proposal: { test: true, step: step.id, type: step.type, account: connection ? { id: connection.id, label: connection.label, name: connection.account_name } : gateway?{label:gateway.label,environment:gateway.environment,gateway_id:step.gateway_id}:{ label: 'Direct HTTP destination', url: input.url }, input, sample: JSON.parse(run.trigger_json) },
    reason: `Confirm live test: ${step.type} on ${connection?.account_name || connection?.label || gateway?.label || String(input.url ?? 'the production destination')}. This can create a real effect.`,
  }
}

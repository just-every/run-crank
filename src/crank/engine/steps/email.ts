import { workflowMail } from '../../../mail.server.mjs'
import { smtpMailboxPattern } from '../../../smtp.server.mjs'
import { assertDriftWriteAllowed } from '../../agents/drift-step'
import { acquireRequest } from '../../connectors/rate-limit'
import { digest, now, stmt } from '../../model'
import { assertReportedBudget } from '../../ops/usage-transport'
import { workspaceSettings } from '../../ops/settings'
import { assertDispatchAuthority } from '../authority'
import { cappedProposal } from '../caps'
import { StepError } from '../errors'
import type { StepType } from '../types'
import { isObject } from '../values'

const TIMEOUT_MS = 15_000
const fields = ['recipients', 'subject', 'text']

export const sendEmail: StepType = {
  mutating: true,
  inputSchema: {
    type: 'object', required: true, properties: {
      recipients: { type: 'array', required: true, minItems: 1, maxItems: 100, items: { type: 'string', pattern: smtpMailboxPattern } },
      subject: { type: 'string', required: true, maxLength: 200, pattern: /^(?![\s\S]*[\x00-\x1f\x7f\u2028\u2029])(?=.*\S)/ },
      text: { type: 'string', required: true, nonempty: true, maxLength: 65536, pattern: /^(?![\s\S]*\x00)/ },
    },
  },
  validate(step) {
    if (!isObject(step.input) || Object.keys(step.input).some(field => !fields.includes(field)))
      throw new StepError('validation', `Step ${step.id}: Send Email maps recipients, subject and text`)
    if (step.gateway_id !== undefined)
      throw new StepError('validation', `Step ${step.id}: Send Email uses the installation SMTP relay`)
  },
  async execute(step, ctx) {
    const { recipients, subject, text } = ctx.input as { recipients: string[]; subject: string; text: string }
    const relay = workflowMail(ctx.env)
    if (!relay) throw new StepError('config', 'Configure CRANK_SMTP_URL and CRANK_SMTP_FROM before running Send Email')
    const { env, run } = ctx
    const deadline = Date.now() + TIMEOUT_MS
    const authorize = async () => {
      await assertDispatchAuthority(env, run.id)
      await assertDriftWriteAllowed(env, run.id)
      await assertReportedBudget(env, run.id)
      await ctx.beforeRequest?.()
      const cap = cappedProposal(step, ctx.input, ctx.scope, (await workspaceSettings(env)).caps)
      const reviewed = ctx.wait?.resolved_at ? JSON.parse(ctx.wait.proposal_json ?? '{}') : {}
      if (cap && reviewed.recipient_cap !== cap.proposal.recipient_cap)
        throw new StepError('authority', 'The recipient cap changed before dispatch. Resume the run to review the send under the current cap.')
      const held = await stmt(env, `SELECT 1 FROM crank_wf_runs r JOIN crank_workflows w ON w.id=r.workflow_id
        JOIN crank_workflow_versions v ON v.id=r.version_id
        WHERE r.id=? AND r.status='running' AND r.lease_id=? AND r.lease_expires_at>?
        AND w.environment='production' AND COALESCE(json_extract(v.declared_json,'$.test_environment'),'production')='production'`,
        run.id, run.lease_id, now()).first()
      if (!held) throw new StepError('authority', 'Send Email requires a current production run or an approved live production test')
    }
    const messageId = `<${await digest(ctx.operationKey)}@${relay.domain}>`
    const release = await acquireRequest(ctx, undefined, relay.origin, deadline, TIMEOUT_MS)
    try {
      await authorize()
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new StepError('rate_limit', 'The SMTP request time budget ended before dispatch')
      const result = await relay.send({ recipients, subject, text, messageId }, remaining, authorize)
      if (result.status === 'accepted') {
        return { status: 'succeeded', output: { status: 'accepted', smtp_code: result.code, message_id: messageId, recipient_count: recipients.length } }
      }
      if (result.status === 'uncertain') throw new StepError('uncertain', 'The SMTP relay did not confirm the send. Check the destination before replaying.', { uncertain: true, message_id: messageId })
      if (result.status === 'rejected') throw new StepError('provider', 'The SMTP relay refused the message', { smtp_code: result.code })
      throw new StepError('network', 'Could not complete the SMTP transaction before sending the message')
    } finally {
      // The admission expires on its own if bookkeeping cannot be completed.
      // A cleanup failure must not discard a known SMTP outcome.
      await release().catch(() => {})
    }
  },
}

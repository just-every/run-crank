import type { FirstRunContent } from '@runeditrun/rer/modules/first-run'
import type { Bindings } from '../auth.server'
import manifest from '../first-run.json'
import { validateGraph } from './engine/graph'
import { canonical, digest, id, now, stmt } from './model'
import { auditStatementWhen } from './ops/audit'

interface CompanyContent extends FirstRunContent {
  about?: string
  email?: string
  phone?: string
  address?: string
  website?: string
  timeZone?: string
  locale?: string
  offers?: { name: string }[]
}

export const companyContent = (manifest as typeof manifest & { content?: CompanyContent }).content

// Setup starts the Worker to claim the owner. Wait for that claim before applying
// the draft so it has a real owner and the first-run marker can be recorded.
export const firstOwner = `SELECT o.id FROM oa_bootstrap b JOIN oa_operators o ON b.claim_id=o.id
  WHERE b.singleton=1 AND o.role='owner' AND o.status='active'`

export async function applyFirstRun(env: Bindings, given: FirstRunContent) {
  const content = given as CompanyContent
  const service = content.offers?.[0]?.name
  const name = service ? `${service} inquiry triage` : 'Customer inquiry triage'
  const description = 'Turn an inquiry into a follow-up record. Try a sample with reference, summary and reply_to.'
  const serviceInput = '{{trigger.input.service}}'
  const { graph } = validateGraph({
    trigger: { type: 'manual', name: 'Start with an inquiry' },
    steps: [{
      id: 'follow_up', type: 'map', name: 'Prepare follow-up record',
      input: {
        service: service ? { $fn: 'text.default', args: { value: serviceInput, default: { $literal: service } } } : serviceInput,
        reference: '{{trigger.input.reference}}',
        summary: '{{trigger.input.summary}}',
        reply_to: '{{trigger.input.reply_to}}',
      },
    }],
    settings: { timezone: content.timeZone },
  })
  const workflow = id(), at = now(), author = 'installer'
  const metadata = { name, description, folder: '', environment: 'production', settings: {} }
  const graphJson = canonical(graph)
  const inserted = 'EXISTS(SELECT 1 FROM crank_workflows WHERE id=?)'
  await env.DB.batch([
    stmt(env, `INSERT INTO crank_workflows(id,name,description,owner_id,draft_json,draft_updated_at,created_by,created_at)
      SELECT ?,?,?,owner.id,?,?,?,? FROM (${firstOwner}) owner
      WHERE NOT EXISTS(SELECT 1 FROM oa_first_run)
        AND NOT EXISTS(SELECT 1 FROM crank_workflows)
        AND NOT EXISTS(SELECT 1 FROM crank_flows)
        AND NOT EXISTS(SELECT 1 FROM crank_audit WHERE actor_id=? AND action='workflow.create')`,
    workflow, name, description, graphJson, at, author, at, author),
    stmt(env, `INSERT INTO crank_workflow_drafts(id,workflow_id,graph_json,graph_digest,metadata_json,created_by,created_at)
      SELECT ?,?,?,?,?,?,? WHERE ${inserted}`, id(), workflow, graphJson, await digest(graphJson), canonical(metadata), author, at, workflow),
    auditStatementWhen(env, inserted, [workflow], author, 'workflow.create', 'workflow', workflow, { source: 'first-run' }),
  ])
}

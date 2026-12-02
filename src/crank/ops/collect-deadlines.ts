import { assertDispatchAuthority } from '../engine/authority'
import { resolveWait } from '../engine/records'
import { stmt, type CrankEnv } from '../model'
import { auditStatementWhen } from './audit'

/** Resolve hard workflow deadlines. Standing-grant escalation uses its own clock. */
export async function resolveDecisionDeadlines(env: CrankEnv, time: number, runId?: string, path?: string) {
  const at = new Date(time).toISOString()
  const deadline = "CASE s.type WHEN 'approval' THEN w.due_at WHEN 'collect' THEN w.expires_at END"
  const active = `((s.type='collect' AND r.status='awaiting_approval' AND f.status='published')
    OR (s.type='approval' AND r.status IN ('waiting','awaiting_approval','queued','running') AND (
      (r.mode='test' AND f.status!='paused') OR
      (r.mode!='test' AND (f.status='published' OR (f.status='paused' AND (r.continuation_authority & 1)!=0))
        AND (r.version_id=f.published_version_id OR (r.continuation_authority & 2)!=0))
    )))`
  const candidates = `FROM crank_waits w JOIN crank_wf_steps s ON s.run_id=w.run_id AND s.path=w.path
    JOIN crank_wf_runs r ON r.id=w.run_id JOIN crank_workflows f ON f.id=r.workflow_id
    WHERE w.kind='approval' AND s.status='waiting' AND ${active} AND (${deadline})<=?`
  const due = await stmt(env, `SELECT w.run_id,w.path,s.type ${candidates} AND w.resolved_at IS NULL
    AND (? IS NULL OR w.run_id=?) AND (? IS NULL OR w.path=?) ORDER BY ${deadline},w.run_id,w.path LIMIT 100`,
  at, runId ?? null, runId ?? null, path ?? null, path ?? null).all<{run_id: string; path: string; type: 'approval' | 'collect'}>()
  for (const row of due.results) {
    try { await assertDispatchAuthority(env, row.run_id) } catch { continue }
    await resolveWait(env, row.run_id, row.path, { timed_out: true }, null, { at,
      guard: { sql: `EXISTS(SELECT 1 ${candidates} AND w.run_id=? AND w.path=? AND s.type=?)`, args: [at, row.run_id, row.path, row.type] },
      audit: auditStatementWhen(env, 'changes()=1', [], `system:${row.type}-deadline`, `${row.type}.timeout`, 'run', row.run_id, { path: row.path }),
    })
  }
}

import { action, esc, timestamp } from './document'
import type { retryOutageReport } from '../ops/retry-outages'
function transferView(job: any) {
  const path = '/api/crank/data/transfers/' + encodeURIComponent(job.id)
  const resume = job.kind === 'export' && job.phase === 'building' ? action(path+'/advance','Resume export',{maxParts:'10',return_to:'/app/operations'}) : ''
  const download = job.kind === 'export' && job.phase === 'complete' ? `<div class="actions"><a class="btn btn-secondary" href="${path}/download">Download archive</a></div>` : ''
  const abort = ['building','staging','applying'].includes(job.phase) ? action(path+'/abort','Abort retained transfer',{return_to:'/app/operations'},'danger') : ''
  return `<li>${esc(job.kind)} · <code>${esc(job.id)}</code> · ${esc(job.phase)} · ${job.retained_parts} parts retained${resume}${download}${abort}</li>`
}
function retryOutageView(outages: Awaited<ReturnType<typeof retryOutageReport>>) {
  const count = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'run' : 'runs'}`
  return `<h3>Provider retry outages</h3>${outages.active.length ? `<ul class="list">${outages.active.map(outage =>
    `<li class="history-item"><strong>${esc(outage.origin)}</strong> · ${count(outage.waiting_runs)} waiting${outage.retrying_runs ? ` · ${count(outage.retrying_runs)} retrying` : ''} · since ${timestamp(outage.started_at)}</li>`
  ).join('')}</ul>` : '<p>No active retry outages.</p>'}
  ${outages.recent.length ? `<h3>Recent retry recoveries</h3><ul>${outages.recent.map(outage =>
    `<li><strong>${esc(outage.origin)}</strong> · Retry backlog cleared ${timestamp(outage.cleared_at)}</li>`
  ).join('')}</ul>` : ''}`
}
export function recoveryView(report: any) {
  return `<section class="panel"><h2>Service recovery</h2>${retryOutageView(report.retry_outages)}<p>Executor: ${esc(report.executor.status)} · last completed pass ${report.executor.last_completed_at ? timestamp(report.executor.last_completed_at) : 'none observed'}. ${esc(report.executor.basis)}</p><p>Storage allocated: ${report.storage.allocated_bytes === null ? 'unavailable' : report.storage.allocated_bytes.toLocaleString()} bytes. ${esc(report.storage.capacity_basis)}</p><p>Last archive generated: ${report.backup.last_generated_at ? timestamp(report.backup.last_generated_at) : 'none observed'}. ${esc(report.backup.basis)}</p><ul>${report.operations.map((job:any) => `<li>${esc(job.kind)} · ${esc(job.status)} · ${timestamp(job.started_at)}</li>`).join('')}</ul><h3>Observed trigger failures</h3><ul>${report.provider_outages.map((poll:any) => `<li><a href="/app/workflows/${esc(poll.workflow_id)}">${esc(poll.name)}</a> · ${esc(poll.last_cause)} · ${esc(poll.last_error)} · observed ${timestamp(poll.last_started_at)} · next poll ${timestamp(poll.next_due_at)}</li>`).join('')}</ul><p>Only observed failures are listed; an active connection does not establish provider availability.</p><h3>Archive transfers · latest 30</h3><ul>${report.transfers.map(transferView).join('')}</ul><p>Unfinished archive transfers retain their parts. Resume export builds the next 10 parts; repeat until complete, then download. You can also abort a retained transfer before starting fresh. Completion describes archive generation or installation, never a verified external backup.</p><p>Interrupted operations retain their committed state. Review run history and destination effects before retrying; an interrupted operation never proves completion.</p></section>`
}

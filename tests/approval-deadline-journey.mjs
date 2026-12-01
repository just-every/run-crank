import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import { fakeEdge, jsonResponse, publish, startRun, stepOf } from './kit.mjs';

export async function approvalDeadlineJourney() {
  const fake = fakeEdge();
  fake.routes.set('reviews.example', () => jsonResponse({ recorded: true }));
  const started = '2026-07-02T16:30:00.000Z';
  const deadline = '2026-07-06T16:30:00.000Z';
  const customDeadline = '2026-07-07T16:30:00.000Z';
  const h = await harness('http://127.0.0.1:9', { edge: fake.edge, clock: started });
  const time = iso => Date.parse(iso);
  const review = { id: 'review', type: 'approval', input: { order: 'PO-42' }, on_reject: 'continue' };
  const effect = (id, path) => ({ id, type: 'http', input: { method: 'POST', url: `https://reviews.example/${path}`, body: { run: '{{run.id}}' } } });
  const route = { id: 'route', type: 'paths', mode: 'parallel', branches: [
    { id: 'approved', name: 'Approved', when: [[{ field: 'steps.review.approved', op: 'boolean.is_true' }]], steps: [effect('original', 'original')] },
    { id: 'expired', name: 'Escalate missed review', when: [[{ field: 'run.id', op: 'exists' }]], steps: [effect('escalate', 'escalation')] },
  ] };
  const graph = (...steps) => ({ trigger: { type: 'manual' }, settings: { timezone: 'America/Chicago' }, steps });
  const workflowRun = run => `workflow-runs/${run.id}`;
  const decide = (run, status = 200) => h.post(`${workflowRun(run)}/approve`, { path: 'review', digest: run.waits[0].proposal_digest }, h.owner, status);
  const effects = () => fake.to('reviews.example').map(({ url, body }) => ({ path: url.pathname, ...JSON.parse(body) }));
  const page = async path => {
    const response = await h.send(path, undefined, h.owner);
    assert.equal(response.status, 200);
    return response.text;
  };
  try {
    const setup = await h.mf.dispatchFetch(h.origin + '/setup', { method: 'POST', redirect: 'manual',
      headers: { origin: h.origin, cookie: h.owner, 'content-type': 'application/x-www-form-urlencoded' }, body: 'confirm=yes' });
    assert.equal(setup.status, 303);
    const timeout = { amount: 1, unit: 'business_days' };
    for (const invalid of [
      { ...review, timeout: { amount: 0, unit: 'business_days' } },
      { ...review, timeout, calendar: { weekend: [0, 1, 2, 3, 4, 5, 6] } },
      { ...review, timeout, timeout_branch: 'missing' },
    ]) {
      await h.post('workflows', { name: 'Invalid approval deadline', graph: graph(invalid, route) }, h.owner, 422);
    }

    const workflow = await h.post('workflows', { name: 'Purchase review', graph: graph(review, route) }, h.owner, 201);
    const editor = `/app/workflows/${workflow.id}`;
    assert.match(await page(editor + '?step=review'), /Follow Escalate missed review/);
    const saved = await h.mf.dispatchFetch(h.origin + editor + '/edit', { method: 'POST', redirect: 'manual',
      headers: { origin: h.origin, cookie: h.owner, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ operation: 'approval-deadline', step: 'review', draft_digest: workflow.draft_digest,
        business_days: '1', business_calendar: 'us_federal', timeout_branch: 'expired' }).toString() });
    assert.equal(saved.status, 303);
    const afterSave = await h.get(`workflows/${workflow.id}`);
    assert.deepEqual(afterSave.draft.steps[0].timeout, timeout);
    assert.equal(afterSave.draft.steps[0].timeout_branch, 'expired');
    await h.post(`workflows/${workflow.id}/publish`, {}, h.owner, 201);
    const stop = await publish(h, 'Stop overdue review', graph(
      { ...review, timeout, calendar: { federal: true, holidays: ['2026-07-06'] } },
      effect('original', 'stopped-original'),
    ));

    const onTime = await startRun(h, workflow, {});
    const approved = await decide(onTime);
    assert.equal(approved.status, 'succeeded');
    assert.deepEqual(stepOf(approved, 'route').output.matched, ['approved'], 'the timeout branch is reserved even when its rule matches');

    const pending = await startRun(h, workflow, {});
    const stopped = await startRun(h, stop, {});
    assert.equal(pending.waits[0].approval_deadline, deadline);
    assert.equal(stopped.waits[0].approval_deadline, customDeadline);
    const approvals = await page('/app/approvals');
    assert.match(approvals, /Approval deadline/);
    assert.match(approvals, /the workflow follows its timeout path/);
    assert.match(approvals, /the run stops/);
    assert.match(await page('/app/' + workflowRun(pending)), new RegExp(`datetime="${deadline}"`));

    for (const before of ['2026-07-03T16:30:00.000Z', '2026-07-04T16:30:00.000Z', '2026-07-05T16:30:00.000Z']) {
      await h.tick(time(before));
      assert.equal((await h.get(workflowRun(pending))).status, 'awaiting_approval');
    }
    await h.restart({ clock: deadline });
    assert.match(await page('/app/' + workflowRun(pending)), /The approval deadline passed/);
    const late = await decide(pending, 409);
    assert.match(late.error, /approval deadline passed/i);
    await h.tick(time(deadline));
    const expired = await h.get(workflowRun(pending));
    assert.equal(expired.status, 'succeeded');
    assert.deepEqual(expired.waits[0].resolution, { timed_out: true });
    assert.equal(expired.waits[0].decided_by, null);
    assert.deepEqual(stepOf(expired, 'route').output.matched, ['expired']);
    assert.equal(stepOf(expired, 'original'), undefined);
    assert.equal((await h.get(workflowRun(stopped))).status, 'awaiting_approval', 'the company holiday keeps this run waiting');
    assert.match(await page('/app/' + workflowRun(pending)), /Timed out/);

    await h.restart({ clock: customDeadline });
    await h.tick(time(customDeadline));
    const halted = await h.get(workflowRun(stopped));
    assert.equal(halted.status, 'rejected');
    assert.deepEqual(halted.waits[0].resolution, { timed_out: true });
    assert.equal(stepOf(halted, 'original'), undefined);
    await decide(pending, 409);
    await decide(stopped, 409);
    await h.tick(time(customDeadline) + 60000);
    for (const run of [pending, stopped]) {
      const audit = await h.get(`audit?kind=run&id=${run.id}`);
      assert.equal(audit.filter(event => event.action === 'approval.timeout').length, 1);
      assert.equal(audit.filter(event => event.action === 'run.approve').length, 0);
    }
    assert.deepEqual(effects(), [{ path: '/original', run: onTime.id }, { path: '/escalation', run: pending.id }]);
  } finally {
    await h.close();
  }
}

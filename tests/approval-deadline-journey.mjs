import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import { fakeEdge, jsonResponse, publish, startRun, stepOf } from './kit.mjs';
import { archive, inventory } from './restore-journey.mjs';

export async function approvalDeadlineJourney() {
  const fake = fakeEdge();
  fake.routes.set('reviews.example', () => jsonResponse({ recorded: true }));
  // Keep the worker clock ahead of SQLite's real clock for on-time decisions.
  let year = new Date().getUTCFullYear() + 1;
  while (new Date(Date.UTC(year, 6, 2)).getUTCDay() !== 4) year++;
  const july = day => `${year}-07-0${day}T16:30:00.000Z`;
  const started = july(2), deadline = july(6), customDeadline = july(7);
  const h = await harness('http://127.0.0.1:9', { edge: fake.edge, clock: started });
  const time = iso => Date.parse(iso);
  const review = { id: 'review', type: 'approval', input: { order: 'PO-42' }, on_reject: 'continue' };
  const effect = (id, path) => ({ id, type: 'http', input: { method: 'POST', url: `https://reviews.example/${path}`, body: { run: '{{run.id}}' } } });
  const route = { id: 'route', type: 'paths', mode: 'parallel', branches: [
    { id: 'approved', name: 'Approved', when: [[{ field: 'steps.review.approved', op: 'boolean.is_true' }]], steps: [effect('original', 'original')] },
    { id: 'expired', name: 'Escalate missed review', when: [[{ field: 'run.id', op: 'exists' }]], steps: [effect('escalate', 'escalation'),
      { id: 'pause', type: 'delay', mode: 'for', input: { amount: 1, unit: 'minutes' } }] },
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
      { ...review, timeout, calendar: { holidays: [`${year}-02-30`] } },
      { ...review, timeout, timeout_branch: 'missing' },
    ]) {
      await h.post('workflows', { name: 'Invalid approval deadline', graph: graph(invalid, route) }, h.owner, 422);
    }

    const workflow = await h.post('workflows', { name: 'Purchase review', graph: graph(review, route, effect('shared', 'shared-original')) }, h.owner, 201);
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
      { ...review, timeout, calendar: { federal: true, holidays: [deadline.slice(0, 10)] } },
      effect('original', 'stopped-original'),
    ));
    const loop = await publish(h, 'Review each order', graph({
      id: 'orders', type: 'loop', input: { items: [1, 2] }, max_items: 2, concurrency: 1,
      order: 'input', empty: 'allow', item_errors: 'stop', result: null,
      steps: [{ ...review, timeout, timeout_branch: 'expired' }, { ...route, branches: route.branches.map(branch => ({
        ...branch, steps: branch.id === 'expired' ? [{ id: 'loop_timeout', type: 'map', input: { expired: true } }] : [],
      })) }, effect('item_action', 'item-original')],
    }, effect('after_loop', 'loop-original')));

    const onTime = await startRun(h, workflow, {});
    const approved = await decide(onTime);
    assert.equal(approved.status, 'succeeded');
    assert.deepEqual(stepOf(approved, 'route').output.matched, ['approved'], 'the timeout branch is reserved even when its rule matches');

    const pending = await startRun(h, workflow, {});
    const stopped = await startRun(h, stop, {});
    const looping = await startRun(h, loop, {});
    assert.equal(pending.waits[0].approval_deadline, deadline);
    assert.equal(stopped.waits[0].approval_deadline, customDeadline);
    const approvals = await page('/app/approvals');
    assert.match(approvals, /Approval deadline/);
    assert.match(approvals, /the workflow follows its timeout path/);
    assert.match(approvals, /the run stops/);
    assert.match(await page('/app/' + workflowRun(pending)), new RegExp(`datetime="${deadline}"`));

    for (const before of [july(3), july(4), july(5)]) {
      await h.tick(time(before));
      assert.equal((await h.get(workflowRun(pending))).status, 'awaiting_approval');
    }
    await h.restart({ clock: deadline });
    assert.match(await page('/app/' + workflowRun(pending)), /The approval deadline passed/);
    const late = await decide(pending, 409);
    assert.match(late.error, /approval deadline passed/i);
    await h.tick(time(deadline));
    const expired = await h.get(workflowRun(pending));
    assert.equal(expired.status, 'waiting', 'the timeout branch has checkpointed its first action and is waiting');
    assert.deepEqual(expired.waits[0].resolution, { timed_out: true });
    assert.equal(expired.waits[0].decided_by, null);
    assert.deepEqual(stepOf(expired, 'route').output.matched, ['expired']);
    assert.equal(stepOf(expired, 'original'), undefined);
    assert.equal((await h.get(workflowRun(stopped))).status, 'awaiting_approval', 'the company holiday keeps this run waiting');
    assert.match(await page('/app/' + workflowRun(pending)), /Timed out/);

    const receiving = await harness('http://127.0.0.1:9', { edge: fake.edge, clock: customDeadline });
    try {
      await receiving.post(`${workflowRun(stopped)}/approve`, { path: 'review', digest: stopped.waits[0].proposal_digest }, receiving.owner, 404);
      const exported = await archive(h);
      await receiving.post('data/restore', { archive: exported, confirm: 'RESTORE' });
      await receiving.restart({ clock: customDeadline });
      await receiving.tick(time(customDeadline));
      const restored = await receiving.get(workflowRun(stopped));
      assert.equal(restored.status, 'paused');
      assert.equal(restored.waits[0].approval_deadline, customDeadline);
      assert.equal(restored.waits[0].resolution, null);
      assert.deepEqual((await receiving.get(workflowRun(pending))).waits[0].resolution, { timed_out: true });
      assert.deepEqual((await receiving.get(`workflows/${stop.id}`)).draft.steps[0].calendar, { federal: true, holidays: [deadline.slice(0, 10)] });
      assert.equal((await receiving.get(`workflows/${workflow.id}`)).draft.steps[0].timeout_branch, 'expired');
      const waitRows = text => inventory(text).filter(entry => JSON.parse(entry).table === 'crank_waits');
      assert.deepEqual(waitRows(await archive(receiving)), waitRows(exported));
      assert.equal(effects().length, 3, 'inactive restore and Cron did not dispatch or resume a run');
    } finally {
      await receiving.close();
    }

    await h.restart({ clock: customDeadline });
    await h.tick(time(customDeadline));
    const completed = await h.get(workflowRun(pending));
    assert.equal(completed.status, 'succeeded');
    assert.equal(stepOf(completed, 'shared'), undefined, 'a timeout never reaches the original shared continuation');
    const loopCompleted = await h.get(workflowRun(looping));
    assert.equal(loopCompleted.status, 'succeeded');
    assert.deepEqual(stepOf(loopCompleted, 'loop_timeout').output, { expired: true });
    assert.equal(stepOf(loopCompleted, 'item_action'), undefined);
    assert.equal(stepOf(loopCompleted, 'after_loop'), undefined);
    assert.equal(loopCompleted.waits.length, 1, 'the loop does not start the next item');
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
    assert.deepEqual(effects(), [{ path: '/original', run: onTime.id }, { path: '/shared-original', run: onTime.id }, { path: '/escalation', run: pending.id }]);
  } finally {
    await h.close();
  }
}

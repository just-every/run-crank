import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import { archive } from './restore-journey.mjs';
import { fakeEdge, jsonResponse, publish, startRun, stepOf } from './kit.mjs';

async function person(h, name) {
  const email = `synthetic-crank-${name}@example.test`;
  assert.equal((await h.send('/auth/invite', { email, displayName: name, role: 'member' }, h.owner)).status, 202);
  const message = h.mail.findLast(m => m.to.includes(email));
  const link = message.html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&');
  const signed = await h.send('/auth/confirm', { token: new URL(link, h.origin).searchParams.get('token') });
  assert.equal(signed.status, 303);
  return { cookie: signed.cookie, id: (await h.get('state', signed.cookie)).actor.id };
}
const rows = text => text.trim().split('\n').map(JSON.parse).flatMap(part => part.items ?? []).filter(item => item.kind === 'row');
export async function collectJourney() {
  const fake = fakeEdge(), effects = [];
  fake.routes.set('purchasing.example', async ({ body }) => { effects.push(JSON.parse(body)); return jsonResponse({ id: 'synthetic-crank-po', ...effects.at(-1) }); });
  const h = await harness('http://127.0.0.1:9', { edge: fake.edge }); let restored;
  try {
    const setup=await h.mf.dispatchFetch(h.origin+'/setup',{method:'POST',redirect:'manual',headers:{origin:h.origin,cookie:h.owner,'content-type':'application/x-www-form-urlencoded'},body:'confirm=yes'});assert.equal(setup.status,303);
    const fields = { po: { type: 'text', required: true }, amount: { type: 'usd', required: true }, quantity: { type: 'number' }, due_date: { type: 'date' }, department: { type: 'choice', choices: ['sales', 'operations'] }, confirmed: { type: 'checkbox' } };
    const question = { id: 'ask', type: 'collect', fields, timeout: { amount: 30, unit: 'business_days' }, calendar: 'us_federal', on_timeout: 'continue', instructions: 'Supply the PO number and USD amount' };
    for (const invalid of [{ ...question, timeout: { amount: 1e12, unit: 'business_days' } }, { ...question, calendar: { weekend: [0,1,2,3,4,5,6] } }]) {
      await h.post('workflows', { name: 'Impossible question deadline', graph: { trigger: { type: 'manual' }, steps: [invalid] } }, h.owner, 422);
    }
    const w = await publish(h, 'Purchasing facts', { trigger: { type: 'manual' }, steps: [question, { id: 'record', type: 'http', input: { method: 'POST', url: 'https://purchasing.example/orders', body: { po: '{{steps.ask.answers.po}}', amount: '{{steps.ask.answers.amount}}' } } }] });
    await h.post('data/classes', { workflow_id: w.id, data_class: 'customer', identifier_fields: ['po'] });
    const employee = await person(h, 'sales'), manager = await person(h, 'manager');
    for (const p of [employee, manager]) await h.post('team/' + p.id, { role: 'viewer', workflow_ids: [], connection_ids: [] });
    const reviewer = await person(h, 'reviewer');
    await h.post('team/' + reviewer.id, { role: 'approver', workflow_ids: [w.id], connection_ids: [] });
    const r = await startRun(h, w, {});
    assert.equal(r.status, 'awaiting_approval'); assert.equal(effects.length, 0);
    assert.equal(r.waits[0].question, true); assert.deepEqual(r.waits[0].editable.sort(), Object.keys(fields).sort());
    const fri = new Date(); fri.setUTCHours(18, 0, 0, 0); fri.setUTCDate(fri.getUTCDate() + ((5 - fri.getUTCDay() + 7) % 7 || 7));
    const monday = fri.getTime() + (3 * 24 - 9) * 3600000, tuesday = monday + 86400000;
    const calendar = id => h.post('followups/people/' + id, { timezone: 'UTC', weekdays: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' });
    await calendar(employee.id); await calendar(manager.id);
    const follow = await h.post('followups', { run_id: r.id, path: 'ask', recipient_ids: [employee.id], due_at: fri.toISOString(), escalate_at: new Date(tuesday).toISOString(), escalation_ids: [manager.id] }, h.owner, 201);
    await h.tick(fri.getTime()); await h.tick(fri.getTime() + 86400000);
    assert.deepEqual(await h.get('inbox', employee.cookie), []);
    await h.restart(); await h.tick(monday);
    assert.equal((await h.get('inbox', employee.cookie)).length, 1);
    await h.tick(tuesday); assert.equal((await h.get('inbox', manager.cookie)).length, 1);
    await h.get('workflow-runs/' + r.id, employee.cookie, 403, {});
    const answer = edits => ({ path: 'ask', digest: r.waits[0].proposal_digest, edits });
    const valid = { po: ' PO-1042 ', amount: '95.5', quantity: 2, due_date: '2026-12-15', department: 'sales', confirmed: true };
    await h.post(`workflow-runs/${r.id}/approve`, answer(valid), employee.cookie, 403);
    const scoped = await h.get(`workflow-runs/${r.id}`, reviewer.cookie);
    assert.equal(scoped.waits[0].can_review, false); assert.equal(scoped.waits[0].proposal, 'restricted');
    await h.post(`workflow-runs/${r.id}/approve`, answer(valid), reviewer.cookie, 403);
    for (const invalid of [{ ...valid, amount: '95.555' }, { ...valid, po: '' }, { ...valid, quantity: '2' }, { ...valid, due_date: '2026-02-30' }, { ...valid, department: 'unknown' }, { ...valid, confirmed: 'yes' }, { ...valid, hidden: 'extra' }]) await h.post(`workflow-runs/${r.id}/approve`, answer(invalid), h.owner, 422);
    assert.equal(effects.length, 0);
    const done = await h.post(`workflow-runs/${r.id}/approve`, answer(valid));
    assert.equal(done.status, 'succeeded');
    const collected = stepOf(done, 'ask').output;
    assert.deepEqual(collected.answers, { ...valid, po: 'PO-1042', amount: '95.50' });
    assert.equal(collected.answered_by, (await h.get('state')).actor.id); assert.ok(collected.answered_at);
    assert.deepEqual(effects, [{ po: 'PO-1042', amount: '95.50' }]);
    const answeredPage=await h.send('/app/workflow-runs/'+r.id,undefined,h.owner);
    assert.equal(answeredPage.status,200);assert.match(answeredPage.text, /Answered/);assert.match(answeredPage.text, /PO-1042/);assert.match(answeredPage.text, /95.50/);
    const subject = await h.post('data/subject', { subject: 'PO-1042' });
    assert.ok(subject.workflow_runs.some(item => item.id === r.id), 'collected identifiers join the existing blind index before continuation');
    const again = await h.post(`workflow-runs/${r.id}/approve`, answer({ ...valid, po: 'late change' }));
    assert.equal(again.answer_ignored, true); assert.equal(effects.length, 1);
    assert.ok((await h.get(`audit?kind=run&id=${r.id}`)).some(event => event.action === 'collect.answer_ignored'));
    await h.restart(); await h.tick(tuesday + 86400000);
    assert.equal((await h.get('followups')).followups.find(item => item.id === follow.id).status, 'completed');
    assert.equal(effects.length, 1, 'answer, duplicate and later Cron have exactly one business continuation');
    // Timeout is a distinct non-answer output routed by the published graph.
    const timeout = await publish(h, 'Unanswered purchasing request', { trigger: { type: 'manual' }, steps: [
      { ...question, timeout: { amount: 1, unit: 'minutes' } },
      { id: 'route', type: 'paths', mode: 'exclusive', branches: [{ id: 'timeout', when: [[{ field: 'steps.ask.timed_out', op: 'boolean.is_true' }]], steps: [{ id: 'missed', type: 'map', input: { outcome: 'manager follow-up needed' } }] }] },
    ] });
    const waiting = await startRun(h, timeout, {});
    await h.restart(); await h.tick(Date.parse(waiting.waits[0].expires_at) + 1);
    const expired = await h.get('workflow-runs/' + waiting.id);
    assert.equal(expired.status, 'succeeded'); assert.equal(stepOf(expired, 'ask').output.timed_out, true);
    assert.deepEqual(stepOf(expired, 'route').output.matched, ['timeout']);
    const timedPage=await h.send('/app/workflow-runs/'+waiting.id,undefined,h.owner);assert.equal(timedPage.status,200);assert.match(timedPage.text,/Timed out/);
    const late = await h.post(`workflow-runs/${waiting.id}/approve`, { path: 'ask', digest: waiting.waits[0].proposal_digest, edits: valid });
    assert.equal(late.answer_ignored, true); assert.equal(effects.length, 1);
    // A newly pending collected question and completed sealed answer are portable,
    // without follow-up authorization or any receiving/continuation authority.
    const pending = await startRun(h, w, {}), inert = await startRun(h, timeout, {}), exported = await archive(h);
    assert.ok(!exported.includes('PO-1042'), 'collected customer data is sealed in the existing data-class inventory');
    restored = await harness('http://127.0.0.1:9', { edge: fake.edge });
    await restored.post('data/restore', { archive: exported, confirm: 'RESTORE' });
    const all = rows(exported).filter(item => ['crank_waits', 'crank_wf_steps'].includes(item.table));
    const received = rows(await archive(restored)).filter(item => ['crank_waits', 'crank_wf_steps'].includes(item.table));
    assert.deepEqual(received.map(JSON.stringify).sort(), all.map(JSON.stringify).sort());
    await restored.post(`workflow-runs/${inert.id}/approve`, { path: 'ask', digest: inert.waits[0].proposal_digest, edits: valid }, restored.owner, 409);
    await restored.post(`workflow-runs/${pending.id}/approve`, { path: 'ask', digest: pending.waits[0].proposal_digest, edits: valid }, restored.owner, 409);
    await restored.restart(); await restored.tick(tuesday + 366 * 86400000); assert.equal(effects.length, 1);
    await h.post(`workflow-runs/${pending.id}/cancel`); await h.post(`workflows/${w.id}/pause`);
    await h.post('data/erase', { workflow_run_id: r.id, confirm: 'ERASE' });
    await h.get(`workflow-runs/${r.id}`, h.owner, 404);
    assert.ok(rows(await archive(h)).every(item => !['crank_waits', 'crank_wf_steps'].includes(item.table) || item.row.run_id !== r.id));
  } finally { await restored?.close(); await h.close(); }
}

export async function assignedCollectJourney() {
  const edge = fakeEdge();
  edge.routes.set('assigned-purchasing.example', () => jsonResponse({ recorded: true }));
  const h = await harness('http://127.0.0.1:9', { edge: edge.edge }); let restored;
  try {
    const form = (path, body, cookie) => h.mf.dispatchFetch(h.origin + path, {
      method: 'POST', redirect: 'manual', headers: { origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
    assert.equal((await form('/setup', { confirm: 'yes' }, h.owner)).status, 303);
    const member = await person(h, 'assigned-sales'), other = await person(h, 'unrelated-sales');
    const w = await publish(h, 'Assigned purchasing request', { trigger: { type: 'manual' }, steps: [
      { id: 'ask', type: 'collect', instructions: 'Supply the PO for the quarterly order', fields: {
        po: { type: 'text', required: true }, amount: { type: 'usd', required: true }, quantity: { type: 'number' },
        department: { type: 'choice', choices: ['sales', 'operations'] }, due_date: { type: 'date' }, confirmed: { type: 'checkbox' },
      } },
      { id: 'record', type: 'http', input: { method: 'POST', url: 'https://assigned-purchasing.example/orders', body: '{{steps.ask.answers}}' } },
    ] });
    await h.post('data/classes', { workflow_id: w.id, data_class: 'customer', identifier_fields: ['po'] });
    const run = await startRun(h, w, { private_trigger: 'never shown in the inbox' });
    const runPage = '/app/workflow-runs/' + run.id, inboxPath = 'inbox/data-requests/';
    const assignment = { run_id: run.id, path: 'ask', assignee_id: member.id };
    const ownerPage = await h.send(runPage, undefined, h.owner);
    assert.equal(ownerPage.status, 200);
    assert.match(ownerPage.text, /Assign data request to/);
    assert.match(ownerPage.text, /assigned-sales/);
    await h.post('followups/collect-assignment', assignment, other.cookie, 403);
    const assigned = await form('/app/action', { path: '/api/crank/followups/collect-assignment', run_id: run.id,
      step_path: 'ask', assignee_id: member.id, return_to: runPage }, h.owner);
    assert.equal(assigned.status, 303, await assigned.text());
    const [original] = await h.get('inbox', member.cookie);
    assert.equal(original.kind, 'data_request');
    assert.equal((await h.get('workflow-runs/' + run.id)).waits[0].assignee_id, member.id);
    assert.deepEqual(await h.get('inbox', other.cookie), []);
    assert.deepEqual(await h.get('inbox'), []);
    await h.get(inboxPath + original.id, other.cookie, 404);
    await h.post(inboxPath + original.id, {}, other.cookie, 404);
    await h.get('workflow-runs/' + run.id, member.cookie, 403);
    await h.post('workflow-runs/' + run.id + '/approve', { path: 'ask' }, member.cookie, 403);

    await h.send('/auth/operator/status', { operatorId: member.id, status: 'inactive' }, h.owner);
    await h.get('inbox', member.cookie, 401);
    await h.post(inboxPath + original.id, {}, member.cookie, 401);
    await h.post('followups/collect-assignment', assignment, h.owner, 422);
    await h.send('/auth/operator/status', { operatorId: member.id, status: 'active' }, h.owner);
    await h.send('/auth/magic-link', { email: 'synthetic-crank-assigned-sales@example.test', returnTo: '/app/inbox' });
    const signIn = h.mail.at(-1).html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&');
    const session = await h.send('/auth/confirm', { token: new URL(signIn, h.origin).searchParams.get('token') });
    assert.equal(session.status, 303);
    const cookie = session.cookie;
    await h.get(inboxPath + original.id, cookie, 404);
    assert.deepEqual(await h.get('inbox', cookie), []);
    assert.equal((await h.get('workflow-runs/' + run.id)).waits[0].assignee_id, null);
    assert.doesNotMatch((await h.send(runPage, undefined, h.owner)).text, /selected>assigned-sales/);

    const reassigned = await h.post('followups/collect-assignment', assignment);
    const answerPath = inboxPath + reassigned.id;
    await h.post('followups/collect-assignment', { ...assignment, assignee_id: null });
    await h.get(answerPath, cookie, 404);
    const live = await h.post('followups/collect-assignment', assignment);
    const api = inboxPath + live.id, link = '/app/' + api;
    await h.restart();
    assert.match((await h.send('/app/inbox', undefined, cookie)).text, /Answer a data request/);
    const request = await h.get(api, cookie), requestPage = await h.send(link, undefined, cookie);
    assert.deepEqual(Object.keys(request).sort(), ['expires_at', 'fields', 'proposal', 'proposal_digest', 'reason', 'status']);
    assert.equal(requestPage.status, 200);
    assert.match(requestPage.text, /Supply the PO for the quarterly order/);
    assert.match(requestPage.text, /<select name="decision_edit_department"/);
    assert.match(requestPage.text, /type="date"/);
    assert.doesNotMatch(requestPage.text, /never shown in the inbox/);
    const answers = { po: ' PO-2042 ', amount: '79.5', quantity: 3, department: 'sales', due_date: '2026-12-15', confirmed: true };
    await h.post(api, { digest: 'stale', edits: answers }, cookie, 409);
    await h.post(api, { digest: request.proposal_digest, edits: { ...answers, amount: '79.555' } }, cookie, 422);
    assert.equal(edge.requests.length, 0);
    const submission = { path: '/api/crank/' + api, return_to: link, digest: request.proposal_digest };
    for (const [field, value] of Object.entries(answers)) {
      submission['decision_kind_' + field] = typeof value === 'string' ? 'string' : typeof value;
      submission['decision_edit_' + field] = String(value);
    }
    const [submitted, duplicate] = await Promise.all([
      form('/app/action', submission, cookie), form('/app/action', submission, cookie),
    ]);
    assert.equal(submitted.status, 303, await submitted.text());
    assert.equal(duplicate.status, 303, await duplicate.text());
    assert.match((await h.send(link, undefined, cookie)).text, /Your answers were submitted/);
    assert.deepEqual(await h.get('inbox', cookie), []);
    const done = await h.get('workflow-runs/' + run.id);
    const collected = stepOf(done, 'ask').output;
    assert.equal(done.status, 'succeeded');
    assert.equal(collected.answered_by, member.id);
    assert.ok(collected.answered_at);
    assert.deepEqual(collected.answers, { ...answers, po: 'PO-2042', amount: '79.50' });
    assert.deepEqual(edge.requests.map(effect => JSON.parse(effect.body)), [collected.answers]);
    await h.restart(); await h.tick();
    assert.deepEqual(await h.post(api, { digest: request.proposal_digest, edits: answers }, cookie), { status: 'closed', answer_ignored: true });
    assert.equal(edge.requests.length, 1);
    const audit = await h.get('audit?kind=run&id=' + run.id);
    assert.ok(audit.some(event => event.action === 'collect.assign' && event.detail.assignee_id === member.id &&
      event.detail.path === 'ask' && event.actor_id !== member.id));
    assert.equal(audit.filter(event => event.action === 'collect.answer' && event.actor_id === member.id).length, 1);
    assert.equal(audit.filter(event => event.action === 'collect.answer_ignored' && event.actor_id === member.id).length, 2);

    const pending = await startRun(h, w, {});
    const pendingAssignment = await h.post('followups/collect-assignment', { ...assignment, run_id: pending.id });
    const pendingAnswer = { digest: pending.waits[0].proposal_digest, edits: answers };
    const text = await archive(h);
    assert.ok(!text.includes(pendingAssignment.id) && !text.includes('PO-2042'));
    restored = await harness('http://127.0.0.1:9', { edge: edge.edge });
    await restored.post('data/restore', { archive: text, confirm: 'RESTORE' });
    await restored.get(inboxPath + pendingAssignment.id, restored.owner, 404);
    await restored.post(inboxPath + pendingAssignment.id, pendingAnswer, restored.owner, 404);
    await restored.post('workflow-runs/' + pending.id + '/approve', { ...pendingAnswer, path: 'ask' }, restored.owner, 409);
    await restored.restart();
    await restored.tick();
    assert.equal(edge.requests.length, 1);
    const collectRows = value => rows(value).filter(item => ['crank_waits', 'crank_wf_steps'].includes(item.table));
    assert.deepEqual(collectRows(await archive(restored)), collectRows(text));

    const transferred = await h.post('followups/collect-assignment', { ...assignment, run_id: pending.id, assignee_id: other.id });
    await h.post(inboxPath + pendingAssignment.id, pendingAnswer, cookie, 404);
    assert.equal((await h.get(inboxPath + transferred.id, other.cookie)).status, 'waiting');
    await h.post('workflow-runs/' + pending.id + '/cancel');
    assert.deepEqual(await h.get(inboxPath + transferred.id, other.cookie), { status: 'closed' });
    assert.deepEqual(await h.post(inboxPath + transferred.id, pendingAnswer, other.cookie), { status: 'closed', answer_ignored: true });

    const takeover = await startRun(h, w, {});
    const taken = await h.post('followups/collect-assignment', { ...assignment, run_id: takeover.id });
    const ownerAnswer = { path: 'ask', digest: takeover.waits[0].proposal_digest, edits: answers };
    const ownerCompleted = await h.post('workflow-runs/' + takeover.id + '/approve', ownerAnswer);
    assert.equal(ownerCompleted.status, 'succeeded');
    assert.deepEqual(await h.post(inboxPath + taken.id, ownerAnswer, cookie), { status: 'closed', answer_ignored: true });
    assert.equal(edge.requests.length, 2);

    await h.send('/auth/operator/status', { operatorId: member.id, status: 'inactive' }, h.owner);
    const removed = await h.post('data/erase', { operator_id: member.id, confirm: 'ERASE' });
    const redacted = await h.get('workflow-runs/' + run.id);
    assert.equal(redacted.waits[0].resolution.reviewer, removed.label);
    assert.equal(stepOf(redacted, 'ask').output.answered_by, removed.label);
    assert.deepEqual(stepOf(redacted, 'ask').output.answers, collected.answers);
    assert.ok((await h.get('audit?kind=run&id=' + run.id)).some(event =>
      event.action === 'collect.assign' && event.detail.assignee_id === removed.label && event.detail.path === 'ask'));
    assert.ok(!(await archive(h)).includes(member.id));
    await h.post('workflows/' + w.id + '/pause');
    await h.post('data/erase', { workflow_run_id: pending.id, confirm: 'ERASE' });
    await h.get(inboxPath + transferred.id, other.cookie, 404);
    await h.post('data/erase', { workflow_run_id: run.id, confirm: 'ERASE' });
    await h.get('workflow-runs/' + run.id, h.owner, 404);
  } finally { await restored?.close(); await h.close(); }
}

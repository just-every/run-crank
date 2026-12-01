import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { harness } from './harness.mjs';
import { fakeEdge, jsonResponse, publish, runs, settled, stepOf } from './kit.mjs';
import { archive, rewritten } from './restore-journey.mjs';

async function invite(h, name) {
  const invitation = await h.send('/auth/invite', { email: name.toLowerCase().replaceAll(' ', '-') + '@example.test', displayName: name, role: 'member' }, h.owner);
  assert.equal(invitation.status, 202, invitation.text);
  const url = h.mail.at(-1).html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&');
  const signed = await h.send('/auth/confirm', { token: new URL(url, h.origin).searchParams.get('token') });
  assert.equal(signed.status, 303);
  const people = await h.send('/auth/operators', undefined, h.owner);
  return { id: people.value.find(person => person.displayName === name).id, cookie: signed.cookie };
}

async function postPage(h, path, fields, cookie = h.owner) {
  return h.mf.dispatchFetch(h.origin + path, {
    method: 'POST', redirect: 'manual', headers: { origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

export async function intakeFormsJourney() {
  const h = await harness('http://127.0.0.1:9');
  let restored;
  try {
    assert.equal((await postPage(h, '/setup', { confirm: 'yes' })).status, 303);
    const member = await invite(h, 'Intake member'), outsider = await invite(h, 'Unlisted member');
    const fields = [
      { name: 'request', label: 'Request summary', type: 'text', required: true },
      { name: 'quantity', label: 'Quantity', type: 'number', required: true },
      { name: 'urgent', label: 'Urgent', type: 'boolean', required: false },
    ];
    const graph = { trigger: { type: 'intake_form', fields }, steps: [
      { id: 'mapped', type: 'map', input: { item: '{{trigger.input.request}}', count: { $ref: 'trigger.input.quantity' }, expedite: '{{trigger.input.urgent}}' } },
    ] };
    const draft = await h.post('workflows', { name: 'Prepare intake fields', graph: { trigger: { type: 'manual' }, steps: [] } }, h.owner, 201);
    const editPath = '/app/workflows/' + draft.id + '/edit', workflowPath = '/app/workflows/' + draft.id + '?step=trigger';
    const triggerPage = await h.send(workflowPath, undefined, h.owner);
    assert.equal(triggerPage.status, 200, triggerPage.text);
    assert.match(triggerPage.text, /Use an intake form/);
    const edited = await postPage(h, editPath, { draft_digest: draft.draft_digest, operation: 'intake-field', key: '', field_name: 'request', label: 'Request summary', type: 'text', required: 'true' });
    assert.equal(edited.status, 303, await edited.text());
    const addedStep = await postPage(h, editPath, { draft_digest: (await h.get('workflows/' + draft.id)).draft_digest, operation: 'add', type: 'map', after: 'start' });
    assert.equal(addedStep.status, 303, await addedStep.text());
    assert.match((await h.send(addedStep.headers.get('location'), undefined, h.owner)).text, /value="trigger.input.request"/);

    await h.post('workflows', { name: 'Refuse duplicate fields', graph: { ...graph, trigger: { ...graph.trigger, fields: [fields[0], fields[0]] } } }, h.owner, 422);
    const workflow = await publish(h, 'Route the inventory request', graph);
    const { published_version_id: version } = await h.get('workflows/' + workflow.id);
    await h.post('workflows/' + workflow.id + '/run', { input: { request: 'Manual bypass' } }, h.owner, 409);
    const publication = { name: 'Inventory intake', workflow_id: workflow.id, version_id: version, member_ids: [member.id], confirm: 'PUBLISH_NON_SENSITIVE' };
    await h.post('intake-forms', publication, member.cookie, 403);
    await h.post('intake-forms', { ...publication, version_id: crypto.randomUUID() }, h.owner, 409);
    await h.post('intake-forms', { ...publication, member_ids: [crypto.randomUUID()] }, h.owner, 400);
    const publishPage = await postPage(h, '/app/intake-forms', {
      name: publication.name, workflow: workflow.id + '/' + version, ['member_' + member.id]: 'true', confirm: publication.confirm,
    });
    assert.equal(publishPage.status, 303, await publishPage.text());
    const detailPath = publishPage.headers.get('location'), formId = detailPath.split('/').at(-1);
    const formPath = 'intake-forms/' + formId, submitPath = formPath + '/submit';
    const ownerPage = await h.send(detailPath, undefined, h.owner);
    assert.equal(ownerPage.status, 200, ownerPage.text);
    assert.match(ownerPage.text, /Share with the selected members/);
    assert.match(ownerPage.text, /trigger\.input\.quantity/);
    const page = '/app/' + submitPath;
    assert.equal((await h.send(page)).status, 303);
    assert.equal((await h.send(page, undefined, outsider.cookie)).status, 403);
    const visible = await h.send(page, undefined, member.cookie);
    assert.equal(visible.status, 200, visible.text);
    assert.match(visible.text, /name="field_quantity"[^>]+type="number"/);
    assert.match(visible.text, /<select name="field_urgent">/);

    const values = { request: 'Refill workshop stock', quantity: 0, urgent: false };
    const submission = { version_id: version, business_key: 'Warehouse-241', fields: values };
    await h.get(submitPath, '', 401);
    await h.get(submitPath, outsider.cookie, 403);
    await h.post(submitPath, submission, '', 401);
    await h.post(submitPath, submission, outsider.cookie, 403);
    await h.post(submitPath, submission, member.cookie, 403, { origin: 'https://unrelated.example' });
    await h.post(submitPath, { ...submission, version_id: crypto.randomUUID() }, member.cookie, 409);
    await h.post(submitPath, { ...submission, business_key: ' ' }, member.cookie, 400);
    for (const invalid of [{ quantity: 1 }, { ...values, quantity: '0' }, { ...values, extra: true }]) {
      await h.post(submitPath, { ...submission, fields: invalid }, member.cookie, 422);
    }
    assert.equal((await postPage(h, page, { version_id: version, business_key: submission.business_key,
      field_request: values.request, field_quantity: '0', field_extra: 'Unknown' }, member.cookie)).status, 422);
    assert.deepEqual(await runs(h, workflow), []);
    assert.deepEqual((await h.get(formPath + '/records')).records, []);

    const admissions = await Promise.all([submission, submission].map(input => h.send('/api/crank/' + submitPath, input, member.cookie)));
    assert.deepEqual(admissions.map(response => response.status).sort(), [200, 201], admissions.map(response => response.text).join('\n'));
    assert.equal(admissions.filter(response => response.value.duplicate).length, 1);
    const [run] = await runs(h, workflow);
    const completed = await settled(h, run.id);
    assert.equal(completed.status, 'succeeded');
    assert.equal(run.business_key, submission.business_key);
    assert.deepEqual(stepOf(completed, 'mapped').output, { item: values.request, count: 0, expedite: false });
    const recordPath = formPath + '/records/' + run.id;
    const record = await h.get(recordPath);
    assert.deepEqual(record.payload, { input: values });
    const recordSearch = formPath + '/records?business_key=';
    assert.equal((await h.get(recordSearch + '%20Warehouse-241%20')).records[0].id, run.id);
    assert.deepEqual((await h.get(recordSearch + 'warehouse-241')).records, []);
    await h.get(recordPath, member.cookie, 403);
    await h.get(formPath + '/records', outsider.cookie, 403);
    await h.restart();
    const repeat = await postPage(h, page, { version_id: version, business_key: submission.business_key, field_request: 'Different values', field_quantity: '17', field_urgent: 'true' }, member.cookie);
    assert.match(await repeat.text(), /Already submitted/);
    assert.deepEqual(await h.get(recordPath), record);
    assert.equal((await runs(h, workflow)).length, 1);

    const exported = await archive(h);
    const intakeInventory = input => input.trim().split('\n').map(JSON.parse).flatMap(part => part.items ?? [])
      .filter(item => item.kind === 'row' && item.table.startsWith('crank_intake_'));
    assert.deepEqual(intakeInventory(exported).map(row => row.table).sort(), ['crank_intake_forms', 'crank_intake_submissions']);
    restored = await harness('http://127.0.0.1:9');
    const invalid = await rewritten(exported, (table, row) => { if (table === 'crank_intake_submissions') row.key_digest = '0'.repeat(64); });
    await restored.post('data/restore', { archive: invalid, confirm: 'RESTORE' }, restored.owner, 400);
    const invalidFields = await rewritten(exported, (table, row) => {
      if (table !== 'crank_workflow_versions' || row.id !== version) return;
      const graph = JSON.parse(row.graph_json);
      graph.trigger.fields = [];
      row.graph_json = JSON.stringify(graph);
      row.graph_digest = createHash('sha256').update(row.graph_json).digest('hex');
    });
    await restored.post('data/restore', { archive: invalidFields, confirm: 'RESTORE' }, restored.owner, 400);
    await restored.post('data/restore', { archive: exported, confirm: 'RESTORE' });
    const restoredForm = await restored.get(formPath);
    assert.equal(restoredForm.active, false);
    assert.deepEqual(restoredForm.member_ids, []);
    assert.deepEqual(restoredForm.fields, fields);
    assert.deepEqual(await restored.get(recordPath), record);
    assert.deepEqual(intakeInventory(await archive(restored)), intakeInventory(exported));
    await restored.get(submitPath, restored.owner, 403);
    await restored.post(submitPath, submission, restored.owner, 403);
    await restored.tick();
    assert.deepEqual(await restored.get(recordPath), record);
    await restored.post(recordPath + '/erase', { confirm: 'ERASE' });
    await restored.get(recordPath, restored.owner, 404);
    await restored.get('workflow-runs/' + run.id, restored.owner, 404);
    const erased = await archive(restored);
    assert.equal(intakeInventory(erased).some(item => item.table === 'crank_intake_submissions'), false);
    assert.equal(erased.includes(values.request), false);

    const receivingMember = await invite(restored, 'Receiving member');
    const { restore: review } = await restored.get('workflows/' + workflow.id);
    await restored.post('workflows/' + workflow.id + '/publish', { restore_snapshot: review.snapshot, restore_decisions: {} }, restored.owner, 201);
    const { published_version_id: newVersion } = await restored.get('workflows/' + workflow.id);
    await restored.get(submitPath, receivingMember.cookie, 403);
    await restored.post(formPath + '/publish', { ...publication, version_id: version, member_ids: [receivingMember.id] }, restored.owner, 409);
    await restored.post(formPath + '/publish', { ...publication, version_id: newVersion, member_ids: [receivingMember.id] });
    await restored.post(submitPath, { ...submission, version_id: newVersion }, receivingMember.cookie, 409);
    assert.deepEqual(await runs(restored, workflow), [], 'Reopening the form cannot recreate an erased key');
    const received = await postPage(restored, page, { version_id: newVersion, business_key: 'Warehouse-242',
      field_request: 'Count bolts', field_quantity: '2.5', field_urgent: '' }, receivingMember.cookie);
    assert.equal(received.status, 200);
    assert.match(await received.text(), /Submission received/);
    const [newRun] = await runs(restored, workflow);
    assert.deepEqual(stepOf(await settled(restored, newRun.id), 'mapped').output, { item: 'Count bolts', count: 2.5, expedite: null });
    await restored.post(formPath + '/pause');
    await restored.post(submitPath, { ...submission, version_id: newVersion, business_key: 'Warehouse-243' }, receivingMember.cookie, 403);
  } finally {
    await restored?.close();
    await h.close();
  }
}

export async function intakeRestoreContinuation() {
  const source = await harness('http://127.0.0.1:9');
  let restored;
  try {
    const member = await invite(source, 'Workshop member');
    const workflow = await publish(source, 'Delayed stock request', {
      trigger: { type: 'intake_form', fields: [{ name: 'quantity', label: 'Quantity', type: 'number', required: true }] },
      steps: [
        { id: 'delay', type: 'delay', mode: 'for', input: { amount: 1, unit: 'minutes' } },
        { id: 'mapped', type: 'map', input: { count: '{{trigger.input.quantity}}' } },
      ],
    });
    const { published_version_id: version } = await source.get('workflows/' + workflow.id);
    const form = await source.post('intake-forms', {
      name: 'Stock request', workflow_id: workflow.id, version_id: version,
      member_ids: [member.id], confirm: 'PUBLISH_NON_SENSITIVE',
    }, source.owner, 201);
    const path = 'intake-forms/' + form.id;
    for (const business_key of ['Resume this request', 'Cancel this request']) {
      await source.post(path + '/submit', { version_id: version, business_key, fields: { quantity: 3 } }, member.cookie, 201);
    }
    const sourceRuns = await runs(source, workflow);
    const resume = sourceRuns.find(run => run.business_key.startsWith('Resume'));
    const cancel = sourceRuns.find(run => run.business_key.startsWith('Cancel'));
    assert.equal((await source.get('workflow-runs/' + resume.id)).status, 'waiting');
    restored = await harness('http://127.0.0.1:9');
    await restored.post('data/restore', { archive: await archive(source), confirm: 'RESTORE' });
    const later = Date.now() + 120_000;
    await restored.tick(later);
    assert.equal((await restored.get('workflow-runs/' + resume.id)).status, 'paused');
    const { restore: review } = await restored.get('workflows/' + workflow.id);
    await restored.post('workflows/' + workflow.id + '/publish', {
      restore_snapshot: review.snapshot, restore_decisions: { [resume.id]: 'resume', [cancel.id]: 'cancel' },
    }, restored.owner, 201);
    await restored.restart();
    await restored.tick(later);
    const completed = await settled(restored, resume.id);
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.version_id, version);
    assert.deepEqual(stepOf(completed, 'mapped').output, { count: 3 });
    assert.equal((await restored.get('workflow-runs/' + cancel.id)).status, 'cancelled');
    assert.equal((await restored.get(path)).active, false);
    await restored.get(path + '/submit', restored.owner, 403);
    assert.equal((await runs(restored, workflow)).length, 2);
  } finally {
    await restored?.close();
    await source.close();
  }
}

export async function intakeSubjectErasure() {
  const fake = fakeEdge();
  fake.routes.set('inventory.example', ({ body }) => JSON.parse(body).quantity > 0
    ? jsonResponse({ id: 'saved' }, 201) : jsonResponse({ error: 'Quantity must be positive' }, 422));
  const h = await harness('http://127.0.0.1:9', { edge: fake.edge });
  try {
    const member = await invite(h, 'Inventory member');
    const workflow = await publish(h, 'Intake item repair', {
      trigger: { type: 'intake_form', fields: [{ name: 'quantity', label: 'Quantity', type: 'number', required: true }] },
      steps: [{ id: 'items', type: 'loop', max_items: 1, concurrency: 1, order: 'input', empty: 'error', item_errors: 'continue',
        input: { items: ['{{trigger.input.quantity}}'] }, result: '{{steps.save.body.id}}',
        steps: [{ id: 'save', type: 'http', input: { method: 'POST', url: 'https://inventory.example/items', body: { quantity: '{{item}}' } } }],
      }],
    });
    const { published_version_id: version } = await h.get('workflows/' + workflow.id);
    const form = await h.post('intake-forms', {
      name: 'Inventory repair', workflow_id: workflow.id, version_id: version,
      member_ids: [member.id], confirm: 'PUBLISH_NON_SENSITIVE',
    }, h.owner, 201);
    const path = 'intake-forms/' + form.id, business_key = 'Inventory-301';
    const submission = { version_id: version, business_key, fields: { quantity: 0 } };
    await h.post(path + '/submit', submission, member.cookie, 201);
    const [run] = await runs(h, workflow);
    assert.equal((await settled(h, run.id)).status, 'succeeded');
    const replayPath = 'workflow-runs/' + run.id + '/replay', repairPreview = await h.get(replayPath);
    assert.equal(repairPreview.mode, 'linked_repair');
    const [step] = repairPreview.eligible;
    const repair = await h.post(replayPath, { paths: [step.path], digest: repairPreview.digest,
      corrections: { [step.path]: { ...step.input, body: { quantity: 1 } } } });
    assert.equal(repair.status, 'succeeded');
    await h.post('workflows/' + workflow.id + '/pause');
    await h.post(path + '/records/' + run.id + '/erase', { confirm: 'ERASE' }, h.owner, 409);

    const history = await h.post('data/retention/preview', { history_days: 1, at: new Date(Date.now() + 172_800_000).toISOString() });
    assert.equal(history.history.kept.find(row => row.id === run.id)?.reason, 'retained intake repair');
    assert.ok(history.history.runs.some(row => row.id === repair.id));

    const preview = await h.post('data/subject', { subject: business_key });
    assert.equal(preview.blocked, false);
    assert.deepEqual(preview.workflow_runs.map(row => row.id), [repair.id, run.id]);
    const receipt = await h.post('data/erase', { subject: business_key, digest: preview.digest, confirm: 'ERASE' });
    assert.equal(receipt.workflow_runs, 2);
    await h.get(path + '/records/' + run.id, h.owner, 404);
    assert.deepEqual(await runs(h, workflow), []);
    await h.post('workflows/' + workflow.id + '/resume');
    await h.post(path + '/submit', submission, member.cookie, 409);
  } finally {
    await h.close();
  }
}

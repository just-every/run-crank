import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import { archive, inventory } from './restore-journey.mjs';
import { driftCost, driftFixture } from './drift-fixture.mjs';
import { driftRepairJourney } from './drift-journey.mjs';
import { connection, fakeEdge, fakeSecret, jsonResponse, publish, startRun } from './kit.mjs';

test('Changelog-drafted drift repair tests twenty retained cases, refuses scopes and stale approval, preserves effects and resumes held runs once', driftRepairJourney);

const rename = { from: 'amount', to: 'amount_total', type: 'number' };

async function runChangelog(t, changes) {
  const fake = fakeEdge(), host = 'drift-mapping.example';
  fake.routes.set(host, ({ method }) => method === 'GET'
    ? jsonResponse({ amount_total: 20, amount_due: 8, note: 'customer detail', schema: { amount_total: 'number', amount_due: 'number', note: 'string' }, changes })
    : jsonResponse({ recorded: true }));
  const h = await harness('http://127.0.0.1:9', { edge: fake.edge });
  t.after(() => h.close());
  const account = await connection(h, { app: 'http', label: 'Company ledger', auth_kind: 'bearer', purpose: 'production',
    environment: 'production', domains: [host], secret: { token: fakeSecret('fixture-ledger') } });
  const workflow = await publish(h, 'Ledger amount', { trigger: { type: 'manual' }, steps: [
    { id: 'ledger', type: 'http', connection_id: account.id, input: { method: 'GET', url: `https://${host}/record` } },
    { id: 'mapping', type: 'drift.map', input: { record: '{{steps.ledger.body}}', provider_schema: '{{steps.ledger.body.schema}}', changelog: '{{steps.ledger.body.changes}}' },
      fields: { amount: { source: 'amount', type: 'number' } } },
    { id: 'write', type: 'http', connection_id: account.id, input: { method: 'POST', url: `https://${host}/record`, body: { amount: '{{steps.mapping.amount}}' } } },
  ] });
  const form = (path, fields) => h.mf.dispatchFetch(h.origin + path, {
    method: 'POST', redirect: 'manual', headers: { host: new URL(h.origin).host, origin: h.origin, cookie: h.owner,
      'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
  });
  assert.equal((await form('/setup', { confirm: 'yes' })).status, 303);
  const path = '/app/workflows/' + workflow.id + '/drift';
  return { h, workflow, form, path, list: () => h.get('drift?workflow_id=' + workflow.id),
    productionWrites: () => fake.to(host).filter(request => request.method === 'POST').length };
}

async function checkRepeatedChangelog(t) {
  const { h, workflow, path, list, productionWrites } = await runChangelog(t, [rename, rename]);
  for (let run = 0; run < 2; run++) assert.equal((await startRun(h, workflow, {})).status, 'paused');
  const { incidents, proposals } = await list();
  assert.equal(incidents.length, 2);
  assert.equal(proposals.length, 1);
  const [draft] = proposals;
  assert.equal(draft.drafted_from_changelog, true);
  const screen = await h.send(path, undefined, h.owner);
  assert.equal(screen.status, 200);
  assert.match(screen.text, /amount → amount_total \(number\)/);
  assert.match(screen.text, /Drafted from provider changelog/);
  assert.ok(screen.text.includes(`href="/app/drift/${draft.id}"`));
  const review = await h.send('/app/drift/' + draft.id, undefined, h.owner);
  assert.equal(review.status, 200);
  assert.match(review.text, /affected run's provider changelog/);
  assert.doesNotMatch(review.text, /customer detail|Approve mapping and resume/);
  assert.equal(productionWrites(), 0);
}

test('Provider drift links one draft for repeated changelog evidence and requires owner choice for conflicts', async t => {
  await checkRepeatedChangelog(t);
  const { h, workflow, form, path, list, productionWrites } = await runChangelog(t, [rename, { ...rename, to: 'amount_due' }]);
  const run = await startRun(h, workflow, {});
  assert.equal(run.status, 'paused');
  const { incidents: [incident], proposals } = await list();
  assert.deepEqual(proposals, []);
  const screen = await h.send(path, undefined, h.owner);
  assert.equal(screen.status, 200);
  assert.match(screen.text, /The changelog gives conflicting replacements/);
  assert.match(screen.text, /amount → amount_total \(number\)/);
  assert.match(screen.text, /amount → amount_due \(number\)/);
  assert.doesNotMatch(screen.text, /customer detail/);
  await h.post('drift', { incident_id: incident.id }, h.owner, 422);
  await h.post('drift', { incident_id: incident.id, source_after: 'note' }, h.owner, 422);
  const response = await form('/app/action', { path: '/api/crank/drift', return_to: path, incident_id: incident.id, source_after: 'amount_total' });
  assert.equal(response.status, 303);
  const [choice] = (await list()).proposals;
  assert.equal(response.headers.get('location'), '/app/drift/' + choice.id);
  assert.equal(choice.source_after, 'amount_total');
  assert.equal(choice.drafted_from_changelog, false);
  assert.equal((await h.get('workflow-runs/' + run.id)).status, 'paused');
  assert.equal(productionWrites(), 0);
});

test('Drift repairs restore inactive and erased retained evidence cannot authorize deployment', async () => {
  const { h, fake, proposal, bindings, workflow } = await driftFixture();
  try {
    const tested = await h.post(`drift/${proposal.proposal.id}/test`, { digest: proposal.digest, bindings });
    const backup = await archive(h), restored = await harness('http://127.0.0.1:9', { edge: fake.edge });
    try {
      await restored.post('data/restore', { archive: backup, confirm: 'RESTORE' });
      const original = inventory(backup), imported = inventory(await archive(restored));
      const added = imported.filter(row => !original.includes(row));
      assert.deepEqual(added.map(row => [JSON.parse(row).table, JSON.parse(row).row.action]), [['crank_audit', 'data.restore']]);
      assert.deepEqual(imported.filter(row => row !== added[0]), original, 'All drift reconciliation records survive inactive restoration');
      const inactive = await restored.get('drift/' + proposal.proposal.id);
      assert.equal(inactive.proposal.status, 'inactive');
      assert.equal(inactive.incident.state, 'inactive');
      assert.equal(inactive.cases.length, 20);
      await restored.post(`drift/${proposal.proposal.id}/approve`, { digest: inactive.digest, business_meaning_confirmed: true, cost: driftCost }, restored.owner, 409);
    } finally { await restored.close(); }
    let erasedSource;
    for (const sample of tested.cases) if ((await h.get('workflow-runs/' + sample.source_run_id)).status === 'succeeded') { erasedSource = sample.source_run_id; break; }
    assert.ok(erasedSource);
    await h.post(`workflows/${workflow.id}/pause`);
    await h.post('data/erase', { workflow_run_id: erasedSource, confirm: 'ERASE' });
    await h.post(`workflows/${workflow.id}/resume`);
    const erased = await h.get('drift/' + proposal.proposal.id);
    await h.post(`drift/${proposal.proposal.id}/approve`, { digest: erased.digest, business_meaning_confirmed: true, cost: driftCost }, h.owner, 409);
    assert.equal((await h.get('workflows/' + workflow.id)).published_version_id, proposal.proposal.version_id);
  } finally { await h.close(); }
});

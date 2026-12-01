import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { harness } from './harness.mjs';
import { door } from './kit.mjs';

const name = 'harbour-fulfilment.blueprint.json';
const target = 'https://ops-receiver.example';
const fixture = await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ask = (h, action, body, cookie = h.owner) => door(h, action, body, cookie, { 'X-Import-Source': 'make' });
const requestBody = (planId, reviewedFingerprint) => ({ planId, reviewedFingerprint });

async function form(h, path, fields, cookie = h.owner) {
  const request = new Request(h.origin + path, {
    method: 'POST', body: fields,
    headers: { host: new URL(h.origin).host, origin: h.origin, cookie },
  });
  const response = await h.mf.dispatchFetch(request.url, {
    method: 'POST', redirect: 'manual', headers: request.headers, body: await request.arrayBuffer(),
  });
  return { status: response.status, text: await response.text() };
}

async function preview(h, text = fixture) {
  const file = new FormData();
  file.set('blueprint', new File([text], name, { type: 'application/json' }));
  return form(h, '/app/import/make/preview', file);
}

function review(html) {
  const field = key => html.match(new RegExp(`name="${key}" value="([^"]+)"`))?.[1];
  assert.equal(field('importSource'), 'make');
  assert.ok(field('planId'));
  return { importSource: 'make', planId: field('planId'), reviewedFingerprint: field('reviewedFingerprint') };
}

test('MIG-003 Make blueprint review, draft import, repeat upload, refusals and company isolation', async t => {
  let outbound = 0;
  const h = await harness(target, { edge: () => { outbound++; return Response.json({}); } });
  t.after(() => h.close());
  assert.equal((await form(h, '/setup', new URLSearchParams({ confirm: 'yes' }))).status, 303);
  const screen = await h.send('/app/import', undefined, h.owner);
  assert.match(screen.text, /Move from Make/);
  assert.match(screen.text, /name="blueprint"/);
  assert.match(screen.text, /Move from n8n/);

  const planned = await preview(h);
  assert.equal(planned.status, 200, planned.text);
  assert.match(planned.text, /1 workflows in the upload: 1 new/);
  assert.match(planned.text, /11 JSON POST requests/);
  assert.deepEqual(await h.get('workflows'), []);
  const action = review(planned.text);
  const applied = await form(h, '/app/import/apply', new URLSearchParams(action));
  assert.equal(applied.status, 200, applied.text);
  assert.match(applied.text, /1 native drafts verified/);
  const [workflow] = await h.get('workflows');
  const detail = await h.get(`workflows/${workflow.id}`);
  assert.equal(detail.name, 'Harbour & Fils, "Expédition"');
  assert.equal(detail.status, 'draft');
  assert.deepEqual(detail.versions, []);
  assert.deepEqual(detail.hooks, []);
  assert.deepEqual(detail.draft.trigger, { type: 'webhook', name: 'Custom webhook', methods: ['POST'] });
  const { steps } = detail.draft;
  const blueprint = JSON.parse(fixture);
  assert.equal(steps.length, 11);
  for (const [index, step] of steps.entries()) {
    const source = blueprint.flow[index + 1];
    assert.equal(step.id, `make_${source.id}`);
    assert.equal(step.type, 'http');
    assert.equal(step.body_kind, 'json');
    assert.equal(step.input.method, 'POST');
    assert.deepEqual(step.input.url, { $literal: source.mapper.url });
    assert.deepEqual(step.input.body, index === 0 ? { $ref: 'trigger.body' } : { $literal: JSON.parse(source.mapper.jsonStringBodyContent) });
  }
  assert.deepEqual(steps[1].input, steps[10].input, 'identical requests in distinct Make modules remain distinct steps');
  assert.equal(steps[2].input.body.$literal.shipBy, '2026-12-05T16:30:00.000Z');
  assert.equal(steps[1].input.body.$literal.note, '');
  assert.equal(steps[1].input.body.$literal.name, 'Frida, "Fritzi" Núñez');
  const reconciled = await ask(h, 'reconcile', { planId: action.planId });
  assert.equal(reconciled.value.ok, true);
  assert.equal(reconciled.value.bundleSha256, hash(fixture));

  for (const input of [fixture, JSON.stringify(blueprint)]) {
    const again = await preview(h, input);
    assert.equal(again.status, 200, again.text);
    assert.match(again.text, /0 new, 0 replaced, 1 unchanged/);
    const repeated = await form(h, '/app/import/apply', new URLSearchParams(review(again.text)));
    assert.equal(repeated.status, 200, repeated.text);
    assert.deepEqual((await h.get('workflows')).map(row => row.id), [workflow.id]);
  }
  assert.equal(outbound, 0, 'import does not execute the migrated workflow');
  const history = await h.get('imports');
  assert.ok(history.every(row => row.namespace === 'make' && row.state === 'completed'));
  for (const entry of history) {
    const undone = await form(h, '/app/import/undo', new URLSearchParams({ planId: entry.planId, importSource: 'make' }));
    assert.equal(undone.status, 303, undone.text);
  }
  assert.deepEqual(await h.get('workflows'), []);
  await checkManualConversions(h);
  await checkCompanyIsolation(h, t);
});

async function checkManualConversions(h) {
  const cases = [
    [flow => { flow[4].id = flow[3].id; }, /Module 5 needs a unique positive Make module ID/],
    [flow => { flow[4].filter = { name: 'Orders over $100', conditions: [] }; }, /Module 5 has settings that need manual conversion/],
    [flow => { flow[4].module = 'builtin:BasicRouter'; }, /Module 5 must be HTTP/],
    [flow => { flow[4].mapper.jsonStringBodyContent = '{"name":"{{upper(1.name)}}"}'; }, /Module 5 uses a Make expression/],
    [flow => { flow[4].mapper.url = 'https://other-receiver.example/'; }, /Module 5 needs a literal destination URL/],
  ];
  for (const [alter, message] of cases) {
    const source = JSON.parse(fixture);
    alter(source.flow);
    const planned = await preview(h, JSON.stringify(source));
    assert.equal(planned.status, 200, planned.text);
    assert.match(planned.text, message);
    assert.doesNotMatch(planned.text, /Approve this plan/);
    const cancelled = await form(h, '/app/import/undo', new URLSearchParams(review(planned.text)));
    assert.equal(cancelled.status, 303, cancelled.text);
  }
  const credential = JSON.parse(fixture);
  credential.flow[2].mapper.jsonStringBodyContent = '{"apiKey":"synthetic-credential-fixture"}';
  const refused = await preview(h, JSON.stringify(credential));
  assert.equal(refused.status, 422, refused.text);
  assert.match(refused.text, /source_credential/);
  assert.doesNotMatch(refused.text, /synthetic-credential-fixture/);
  assert.deepEqual(await h.get('workflows'), []);
}

async function checkCompanyIsolation(a, t) {
  const b = await harness(target, { bindings: { OWNER_EMAIL: 'owner@second-company.example' } });
  t.after(() => b.close());
  const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(fixture), name: '' }));
  const digest = hash(bytes);
  const upload = { name, bundleSha256: digest, totalBytes: bytes.length, totalChunks: 1, index: 0, chunkSha256: digest, base64: bytes.toString('base64') };
  assert.equal((await ask(a, 'uploads', upload, b.owner)).status, 401);
  assert.equal((await ask(a, 'uploads', upload, '')).status, 401);
  const uploaded = await ask(a, 'uploads', upload);
  assert.equal(uploaded.status, 200, uploaded.text);
  const pointer = { uploadId: uploaded.value.uploadId };
  assert.equal((await ask(b, 'plan', pointer)).status, 404);
  const planned = await ask(a, 'plan', pointer);
  assert.equal(planned.status, 200, planned.text);
  const { planId, fingerprint } = planned.value;
  assert.equal((await ask(b, 'apply', requestBody(planId, fingerprint))).status, 404);
  assert.equal((await door(a, 'apply', requestBody(planId, fingerprint))).status, 404, 'Make plans cannot be applied in the n8n namespace');
  assert.equal((await ask(a, 'apply', requestBody(planId, fingerprint))).value.job?.state, 'completed');
  assert.equal((await a.get('workflows'))[0].name, 'Imported Make scenario');
  assert.deepEqual(await b.get('workflows'), []);
  assert.deepEqual(await b.get('imports'), []);
  assert.equal((await ask(b, 'status', { planId })).status, 404);
}

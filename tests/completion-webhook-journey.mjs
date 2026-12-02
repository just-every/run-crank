import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harness } from './harness.mjs';
import { publish, settled, startRun } from './kit.mjs';
import { archive, inventory } from './restore-journey.mjs';

const endpoint = 'https://completion-receiver.example/events';

async function localReceiver() {
  const folder = await mkdtemp(join(tmpdir(), 'crank-completion-receiver-'));
  const certPath = join(folder, 'cert.pem'), keyPath = join(folder, 'key.pem');
  let server;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=completion-receiver.example', '-addext', 'subjectAltName=DNS:completion-receiver.example',
      '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
    const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
    const received = [], keys = [];
    server = createServer({ cert, key }, async (incoming, response) => {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8'), headers = incoming.headers;
      const signed = JSON.stringify(['integrations.webhook.v1', headers['webhook-tenant'], headers['webhook-destination'],
        headers['webhook-event'], headers['webhook-id'], headers['webhook-timestamp'], raw]);
      const signature = Buffer.from(headers['webhook-signature'] ?? '');
      const matchingKeys = keys.flatMap((key, index) => {
        const expected = Buffer.from('v1=' + createHmac('sha256', key).update(signed).digest('hex'));
        return signature.length === expected.length && timingSafeEqual(signature, expected) ? [index + 1] : [];
      });
      received.push({ raw, headers, matchingKeys, path: incoming.url, method: incoming.method });
      response.writeHead(matchingKeys.length !== 1 ? 401 : received.length === 1 ? 503 : 204).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    // The harness maps the approved public name to the local TLS socket. Node
    // still verifies the certificate and the original receiver hostname.
    const edge = async outgoing => {
      assert.equal(outgoing.url, endpoint);
      const bytes = Buffer.from(await outgoing.arrayBuffer());
      return new Promise((resolve, reject) => {
        const send = request({
          hostname: '127.0.0.1', port: server.address().port, path: new URL(outgoing.url).pathname,
          servername: new URL(outgoing.url).hostname, ca: cert, method: outgoing.method,
          headers: { ...Object.fromEntries(outgoing.headers), 'content-length': bytes.length },
        }, response => {
          response.resume();
          response.on('end', () => resolve(new Response(null, { status: response.statusCode })));
          response.on('error', reject);
        });
        send.on('error', reject);
        send.setTimeout(4_000, () => send.destroy(new Error('Local receiver timeout')));
        send.end(bytes);
      });
    };
    return { edge, received, keys, close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
  } catch (error) {
    server?.close();
    throw error;
  } finally { await rm(folder, { recursive: true, force: true }); }
}

export async function completionWebhookJourney() {
  const receiver = await localReceiver();
  let h, restored;
  try {
    h = await harness('http://127.0.0.1:9', { edge: receiver.edge });
    const setup = await h.mf.dispatchFetch(h.origin + '/setup', { method: 'POST', redirect: 'manual',
      headers: { origin: h.origin, cookie: h.owner, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ confirm: 'yes' }).toString() });
    assert.equal(setup.headers.get('location'), '/app');
    const graph = { trigger: { type: 'manual' }, steps: [
      { id: 'check', type: 'filter', when: [[{ field: 'trigger.input.amount', op: 'number.gt', value: 0 }]] },
      { id: 'summarize', type: 'map', input: { private: '{{trigger.input.private}}' } },
    ] };
    const workflow = await publish(h, 'Completion subscriptions', graph);
    const other = await publish(h, 'Unsubscribed workflow', graph);
    const base = `v1/workflows/${workflow.id}/completion-webhooks`;
    const ui = `/app/workflows/${workflow.id}/completion-webhooks`;
    const webhookPost = async (path, input, expected = 200, headers) => {
      const response = await h.send('/api/crank/' + path, input, h.owner, headers);
      assert.equal(response.status, expected, path);
      return response.value;
    };
    const submit = (path, fields = {}) => h.mf.dispatchFetch(h.origin + '/app/action', {
      method: 'POST', redirect: 'manual',
      headers: { origin: h.origin, cookie: h.owner, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ path: '/api/crank/' + path, return_to: ui, ...fields }),
    });
    const readSigningSecret = async response => {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const secret = (await response.text()).match(/<label>Signing secret<input[^>]+value="([A-Za-z0-9_-]{32,})"/)?.[1];
      assert.ok(secret, 'The successful editor action shows a one-time signing secret');
      return secret;
    };
    const list = await h.send('/api/crank/' + base);
    assert.equal(list.status, 401);
    assert.equal(list.value.code, 'unauthenticated');
    assert.equal(list.headers.get('Crank-API-Version'), '1');
    const token = await h.post('tokens', { label: 'Preparation only', scope: 'agent' }, h.owner, 201);
    await h.get(base, '', 403, { authorization: 'Bearer ' + token.token });
    await webhookPost(base, { endpoint, approved: true }, 403, { origin: 'https://foreign.example' });
    await webhookPost(base, { endpoint }, 400);
    for (const invalid of ['http://completion-receiver.example/events', 'https://127.0.0.1/events', endpoint + '?value=1']) {
      await webhookPost(base, { endpoint: invalid, approved: true }, invalid.includes('?') ? 400 : 422);
    }

    const input = { amount: 0, private: 'buyer run input is excluded' };
    const before = await startRun(h, workflow, input);
    assert.equal((await settled(h, before.id)).status, 'stopped_by_filter');
    const editor = await h.send(`/app/workflows/${workflow.id}`, undefined, h.owner);
    assert.equal(editor.status, 200);
    assert.ok(editor.text.includes(`href="${ui}"`));
    const page = await h.send(ui, undefined, h.owner);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Subscribe receiver'));

    const subscription = await webhookPost(base, { endpoint, approved: true }, 201);
    assert.equal(subscription.secret_version, 1);
    assert.ok(typeof subscription.signing_secret === 'string' && subscription.signing_secret.length >= 32);
    receiver.keys.push(subscription.signing_secret);
    await webhookPost(base, { endpoint, approved: true }, 409);
    const target = `${base}/${subscription.id}`;
    assert.equal((await h.get(target)).signing_secret, undefined);
    await h.get(`v1/workflows/${other.id}/completion-webhooks/${subscription.id}/attempts`, h.owner, 404);
    const disclosure = (await h.get('data/flows')).flows.find(flow => flow.id === 'completion-webhook:' + subscription.id);
    assert.deepEqual(disclosure.recipients, [new URL(endpoint).origin]);
    assert.match(disclosure.region, /not verified/);

    const preview = await h.post(`workflows/${workflow.id}/test`, { input, bindings: {} }, h.owner, 201);
    assert.equal(preview.mode, 'test');
    const unrelated = await startRun(h, other, input);
    assert.equal((await settled(h, unrelated.id)).status, 'stopped_by_filter');
    await h.tick(Date.now() + 1_000);
    assert.equal(receiver.received.length, 0, 'Past runs, draft tests and other workflows never send');
    const run = await startRun(h, workflow, input);
    assert.equal((await settled(h, run.id)).status, 'stopped_by_filter');
    const firstTick = Date.now() + 1_000;
    await h.tick(firstTick);

    const first = (await h.get(target + '/attempts')).attempts[0];
    assert.deepEqual([first.number, first.http_status, first.outcome, first.delivery_state], [1, 503, 'retryable', 'queued']);
    assert.ok(Date.parse(first.next_attempt_at) >= firstTick + 60_000);
    assert.equal(receiver.received.length, 1);
    assert.deepEqual(receiver.received[0].matchingKeys, [1]);
    assert.equal(receiver.received[0].path, '/events');
    assert.equal(receiver.received[0].method, 'POST');
    assert.equal(receiver.received[0].headers['webhook-tenant'], workflow.id);
    assert.equal(receiver.received[0].headers['webhook-destination'], subscription.id);
    assert.equal(receiver.received[0].headers['webhook-event'], 'run.completed');
    assert.equal(receiver.received[0].headers['webhook-id'], first.event_id);
    const payload = JSON.parse(receiver.received[0].raw);
    assert.ok(Number.isFinite(Date.parse(payload.occurred_at)));
    assert.deepEqual(payload, { event_id: first.event_id, type: 'run.completed', occurred_at: payload.occurred_at,
      workflow_id: workflow.id, run_id: run.id, status: 'stopped_by_filter' });

    const rotatedSecret = await readSigningSecret(await submit(target + '/rotate'));
    assert.equal((await h.get(target)).secret_version, 2);
    assert.ok(rotatedSecret !== subscription.signing_secret);
    receiver.keys.push(rotatedSecret);
    const extraEndpoint = 'https://completion-receiver.example/another-path';
    const extraSecret = await readSigningSecret(await submit(base, { endpoint: extraEndpoint, approved: 'true' }));
    const extra = (await h.get(base)).subscriptions.find(row => row.endpoint === extraEndpoint);
    assert.ok(extra);
    const exported = await archive(h);
    assert.ok([...receiver.keys, extraSecret].every(key => !exported.includes(key)));
    assert.ok(!exported.includes(endpoint) && !exported.includes(extraEndpoint));
    const completionRows = text => inventory(text).filter(row => row.startsWith('{"table":"crank_completion_'));
    assert.equal(completionRows(exported).length, 4, 'Archive includes two subscriptions, one delivery and one attempt');
    for (const { table, row } of completionRows(exported).map(record => JSON.parse(record))) {
      if (table === 'crank_completion_subscriptions') {
        assert.ok(row.endpoint === '' && row.secret_iv === null && row.secret_ciphertext === null);
      }
    }
    const revokedExtra = await submit(`${base}/${extra.id}/revoke`);
    assert.equal(revokedExtra.status, 303);
    assert.equal(revokedExtra.headers.get('location'), ui);
    restored = await harness('http://127.0.0.1:9', { edge: receiver.edge });
    await restored.post('data/restore', { archive: exported, confirm: 'RESTORE' });
    const restoredSubscriptions = (await restored.get(base)).subscriptions;
    assert.deepEqual(restoredSubscriptions.map(row => row.id).sort(), [subscription.id, extra.id].sort());
    assert.ok(restoredSubscriptions.every(row => row.endpoint === null && row.signing_secret === undefined));
    assert.deepEqual((await restored.get(target + '/attempts')).attempts, [first]);
    await restored.post(target + '/rotate', {}, restored.owner, 409);
    await restored.post(target + '/revoke', {}, restored.owner, 409);
    await restored.restart();
    await restored.tick(Date.parse(first.next_attempt_at) + 1_000);
    assert.equal(receiver.received.length, 1, 'Restore carries no delivery authority');
    assert.deepEqual(completionRows(await archive(restored)), completionRows(exported));
    const review = (await restored.get(`workflows/${workflow.id}`)).restore;
    await restored.post(`workflows/${workflow.id}/publish`, { restore_snapshot: review.snapshot, restore_decisions: {} }, restored.owner, 201);
    const adoptedRun = await startRun(restored, workflow, input);
    assert.equal((await settled(restored, adoptedRun.id)).status, 'stopped_by_filter');
    await restored.tick(Date.now() + 1_000);
    assert.equal(receiver.received.length, 1, 'Adopting the workflow does not renew webhook consent');
    assert.deepEqual(completionRows(await archive(restored)), completionRows(exported));

    await h.restart();
    await h.tick(Date.parse(first.next_attempt_at) - 1);
    assert.equal(receiver.received.length, 1, 'Backoff survives a restart');
    await h.tick(Date.parse(first.next_attempt_at) + 1_000);
    const attempts = (await h.get(target + '/attempts')).attempts;
    assert.equal(receiver.received.length, 2);
    assert.deepEqual(receiver.received[1].matchingKeys, [2]);
    assert.equal(receiver.received[1].raw, receiver.received[0].raw);
    assert.equal(receiver.received[1].headers['webhook-id'], first.event_id);
    assert.deepEqual(attempts.map(a => [a.event_id, a.number, a.secret_version, a.http_status, a.outcome]), [
      [first.event_id, 2, 2, 204, 'delivered'], [first.event_id, 1, 1, 503, 'retryable'],
    ]);
    const history = await h.send(`${ui}/${subscription.id}`, undefined, h.owner);
    assert.equal(history.status, 200);
    assert.ok(history.text.includes(first.event_id) && history.text.includes('HTTP 503') && history.text.includes('HTTP 204'));
    assert.ok(receiver.keys.every(key => !history.text.includes(key)));

    const pending = await startRun(h, workflow, { amount: 1 });
    assert.equal((await settled(h, pending.id)).status, 'succeeded');
    await webhookPost(target + '/revoke', {});
    await h.tick(Date.parse(first.next_attempt_at) + 600_000);
    assert.equal(receiver.received.length, 2, 'Revoking cancels pending sends');
    assert.ok((await h.get(target)).revoked_at);
    const audit = await h.get(`audit?kind=completion_webhook&id=${subscription.id}`);
    assert.deepEqual(audit.map(row => row.action), ['completion_webhook.create', 'completion_webhook.rotate', 'completion_webhook.revoke']);

    await h.post(`workflows/${workflow.id}/pause`);
    await h.post('data/erase', { workflow_run_id: run.id, confirm: 'ERASE' });
    assert.deepEqual((await h.get(target + '/attempts')).attempts, []);

    const approved = await restored.post(base, { endpoint, approved: true }, restored.owner, 201);
    assert.notEqual(approved.id, subscription.id);
    receiver.keys.push(approved.signing_secret);
    const receivedRun = await startRun(restored, workflow, input);
    assert.equal((await settled(restored, receivedRun.id)).status, 'stopped_by_filter');
    await restored.tick(Date.now() + 1_000);
    assert.equal(receiver.received.length, 3);
    assert.deepEqual(receiver.received[2].matchingKeys, [3]);
    assert.equal(JSON.parse(receiver.received[2].raw).run_id, receivedRun.id);
    assert.equal(receiver.received[2].headers['webhook-destination'], approved.id);
  } finally {
    await Promise.all([restored?.close(), h?.close(), receiver.close()]);
  }
}

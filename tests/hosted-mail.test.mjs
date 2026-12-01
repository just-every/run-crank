import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {test} from 'node:test';
import {harness} from './harness.mjs';
import {publish, startRun, stepOf} from './kit.mjs';
import {smtpInbox} from './smtp-inbox.mjs';

test('Hosted sign-in routes through the configured provider or uses a one-time owner link with mail off', async () => {
  for (const provider of ['rer', 'resend', 'sendgrid', 'cloudflare']) {
    const deliveries = [];
    const relay = 'https://mail.example.test/installations/crank';
    const endpoints = {rer: relay, sendgrid: 'https://api.sendgrid.com/v3/mail/send', cloudflare: `https://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/email/sending/send`};
    const h = await harness('https://receiver.example.test', {
      bindings: {MAIL_PROVIDER: provider, MAIL_API_KEY: 'synthetic-crank-1', MAIL_RELAY_URL: relay, MAIL_ACCOUNT_ID: 'a'.repeat(32)},
      edge: async request => {
        assert.equal(request.url, endpoints[provider]);
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.get('authorization'), 'Bearer synthetic-crank-1');
        deliveries.push(await request.json());
        return new Response(JSON.stringify(provider === 'cloudflare' ? {success: true, errors: [], result: {message_id: 'synthetic-crank-2', delivered: [], queued: ['owner@example.test'], permanent_bounces: []}} : {messageId: '<synthetic-crank-2@mail.example.test>'}), {status: provider === 'cloudflare' ? 200 : 202, headers: {'content-type': 'application/json'}});
      },
    });
    try {
      const sent = await h.send('/auth/magic-link', {email: 'owner@example.test'});
      assert.equal(sent.status, 202, `${provider}: ${sent.text}`);
      const body = provider === 'resend' ? h.mail.at(-1) : deliveries.at(-1);
      assert.ok(body, `${provider} received the sign-in message`);
      if (provider === 'rer') {
        assert.equal(body.to, 'owner@example.test');
        assert.equal(body.from, undefined);
        assert.equal(body.installationId, undefined);
      }
      const html = provider === 'sendgrid' ? body.content.find(part => part.type === 'text/html').value : body.html;
      const link = new URL(html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&'));
      assert.equal(link.origin, h.origin);
      const confirmed = await h.send('/auth/confirm', {token: link.searchParams.get('token')});
      assert.equal(confirmed.status, 303, confirmed.text);
      const session = await h.send('/auth/session', undefined, confirmed.cookie);
      assert.equal(session.status, 200);
      assert.equal(session.value.operator.email, 'owner@example.test');
    } finally { await h.close(); }
  }
  let requested = false;
  const h = await harness('https://receiver.example.test', {
    bindings: {MAIL_PROVIDER: 'rer', MAIL_API_KEY: 'synthetic-crank-1'},
    edge: async () => { requested = true; throw Error('Unconfigured relay must not send'); },
  });
  try {
    const sent = await h.send('/auth/magic-link', {email: 'owner@example.test'});
    assert.equal(sent.status, 503);
    assert.equal(requested, false);
    assert.equal(h.mail.length, 0);
  } finally { await h.close(); }
  await mailOffJourney();
});

async function mailOffJourney() {
  const outbound = [];
  const h = await harness('https://receiver.example.test', {
    bindings: {MAIL_PROVIDER: 'none', MAIL_FROM: '', MAIL_API_KEY: ''},
    edge: async request => { outbound.push(new URL(request.url).hostname); return Response.error(); },
  });
  try {
    assert.equal((await h.send('/health')).status, 200);
    const signIn = await h.send('/signin');
    assert.equal(signIn.status, 200);
    assert.doesNotMatch(signIn.text, /action="\/auth\/magic-link"/);
    const refused = await h.send('/auth/magic-link', {email: 'owner@example.test'});
    assert.equal(refused.status, 503);
    assert.equal(refused.value.error, 'mail_unavailable');

    // Stand in for the Cloudflare D1 write made by `rer signin`.
    const token = randomBytes(32).toString('base64url');
    const digest = createHash('sha256').update('owner-signin\0' + token).digest('hex');
    const now = Date.now();
    await h.db.prepare(`INSERT INTO oa_owner_signins(id,token_hash,operator_id,operator_version,created_at,expires_at)
      SELECT ?,?,id,version,?,? FROM oa_operators WHERE role='owner' AND status='active'`).bind(randomUUID(), digest, now, now + 60000).run();
    assert.equal((await h.send('/auth/owner-signin?token=' + token)).status, 200);
    const confirmed = await h.send('/auth/owner-signin', {token});
    assert.equal(confirmed.status, 303);
    assert.equal((await h.send('/auth/session', undefined, confirmed.cookie)).value.operator.email, 'owner@example.test');
    assert.equal((await h.send('/auth/owner-signin', {token})).status, 400);

    const workflow = await publish(h, 'Harbor Workshop invoice approval', {trigger: {type: 'manual'},
      steps: [{id: 'review', type: 'approval', input: {invoice: 'INV-1042', amount: '95.00'}}]});
    const run = await h.post(`workflows/${workflow.id}/run`, {input: {}}, confirmed.cookie, 201);
    assert.equal(run.status, 'awaiting_approval');
    const deliveries = () => h.get(`notices/deliveries?run_id=${run.id}`, confirmed.cookie);
    const [notice] = await deliveries();
    assert.deepEqual({channel: notice.channel, state: notice.state, failure: notice.failure},
      {channel: 'email', state: 'suppressed', failure: 'mail_off'});
    await h.tick(Date.now() + 120000);
    assert.deepEqual(await deliveries(), [notice]);
    assert.deepEqual(outbound, []);
    assert.deepEqual(h.mail, []);
  } finally { await h.close(); }
}

test('EXEC-007: published Send Email survives restart and only sends the exact approved recipient list', async t => {
  const inbox = await smtpInbox();
  t.after(() => inbox.close());
  const h = await harness('https://receiver.example.test', { bindings: inbox.bindings });
  t.after(() => h.close());
  const form = async (path, fields) => h.mf.dispatchFetch(h.origin + path, {
    method: 'POST', redirect: 'manual',
    headers: { origin: h.origin, cookie: h.owner, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  assert.equal((await form('/setup', { confirm: 'yes' })).status, 303);
  const created = await form('/app/workflows/create', { name: 'Harbor Workshop receipt' });
  assert.equal(created.status, 303);
  const editor = created.headers.get('location').split('?')[0];
  const workflow = await h.get('workflows/' + editor.split('/').at(-1));
  const page = () => h.send(editor, undefined, h.owner);
  assert.match((await page()).text, /<option value="email.send">Send Email<\/option>/);
  const added = await form(editor + '/edit', { draft_digest: workflow.draft_digest, operation: 'add', type: 'email.send', after: 'start' });
  assert.equal(added.status, 303);
  const detail = await h.get('workflows/' + workflow.id), [send] = detail.draft.steps;
  assert.match((await h.send(added.headers.get('location'), undefined, h.owner)).text, /Plain-text body/);
  const saved = await form(editor + '/edit', {
    draft_digest: detail.draft_digest, operation: 'save-step', step: send.id, name: 'Send receipt',
    recipients: '{{trigger.input.to}}', subject: 'Receipt for {{trigger.input.reference}}',
    text: 'Hi,\n.\nYour receipt for {{trigger.input.reference}} is ready.', max_recipients: '2',
  });
  assert.equal(saved.status, 303);
  assert.deepEqual((await h.get('workflows/' + workflow.id)).draft.steps[0].cap, { max_recipients: 2 });
  await h.post(`workflows/${workflow.id}/publish`, {}, h.owner, 201);
  await h.post('settings', { caps: [{ category: 'mail', max_recipients: 1 }] });
  const reference = 'Harbor Workshop — café and delivery receipt №1042';
  const run = to => startRun(h, workflow, { to, reference });
  const alone = ['first@example.test'], inclusive = await run(alone);
  assert.equal(inclusive.status, 'succeeded', JSON.stringify(inclusive.error));
  const accepted = stepOf(inclusive, send.id).output;
  assert.deepEqual(accepted, { status: 'accepted', smtp_code: 250, message_id: inbox.messages[0].headers['message-id'], recipient_count: 1 });
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].from, inbox.from);
  assert.equal(inbox.messages[0].subject, 'Receipt for ' + reference);
  assert.equal(inbox.messages[0].text, 'Hi,\r\n.\r\nYour receipt for ' + reference + ' is ready.');
  assert.match(inbox.messages[0].headers['content-type'], /^text\/plain/);
  assert.deepEqual(inbox.messages[0].recipients, alone);
  await h.restart();
  await h.tick(Date.now() + 60_000);
  assert.equal(inbox.messages.length, 1);
  assert.deepEqual(stepOf(await h.get('workflow-runs/' + inclusive.id), send.id).output, accepted);
  const history = await h.send('/app/workflow-runs/' + inclusive.id, undefined, h.owner);
  assert.equal(history.status, 200);
  assert.match(history.text, /SMTP relay accepted/);

  const recipients = ['first@example.test', 'first@example.test'];
  const held = await run(recipients);
  assert.equal(held.status, 'awaiting_approval');
  const [wait] = held.waits;
  assert.deepEqual(wait.proposal.input.recipients, recipients);
  assert.equal(wait.proposal.recipient_count, 2, 'duplicates count toward the cap');
  assert.equal(wait.proposal.recipient_cap, 1, 'the workspace cap is stricter');
  await h.restart();
  await h.tick(Date.now() + 60_000);
  const pendingPage = await h.send('/app/workflow-runs/' + held.id, undefined, h.owner);
  assert.equal(pendingPage.status, 200);
  assert.match(pendingPage.text, /first@example\.test/);
  assert.equal(inbox.attempts, 1, 'no SMTP connection before approval');
  const decision = { path: send.id, digest: wait.proposal_digest };
  const approval = `workflow-runs/${held.id}/approve`;
  await h.post(approval, { ...decision, digest: '0'.repeat(64) }, h.owner, 409);
  await h.post(approval, { ...decision, edits: { recipients: ['changed@example.test'] } }, h.owner, 422);
  assert.equal(inbox.attempts, 1);
  await h.post('settings', { caps: [{ category: 'mail', max_recipients: 0 }] });
  const changed = await h.post(approval, decision);
  assert.equal(changed.status, 'awaiting_approval');
  assert.equal(changed.waits[0].proposal.recipient_cap, 0);
  assert.deepEqual(changed.waits[0].proposal.input.recipients, recipients);
  assert.notEqual(changed.waits[0].proposal_digest, decision.digest);
  assert.equal(inbox.attempts, 1, 'an approval under the old cap cannot dispatch');
  await h.post(approval, decision, h.owner, 409);
  const currentDecision = { ...decision, digest: changed.waits[0].proposal_digest };
  const approved = await h.post(approval, currentDecision);
  assert.equal(approved.status, 'succeeded', JSON.stringify(approved.error));
  assert.deepEqual(inbox.messages.map(message => message.recipients), [alone, recipients]);
  await h.post(approval, currentDecision, h.owner, 409);

  await h.post('settings', { caps: [{ category: 'mail', max_recipients: 5 }] });
  const extra = await run(['first@example.test', 'second@example.test', 'third@example.test']);
  assert.equal(extra.status, 'awaiting_approval');
  assert.equal(extra.waits[0].proposal.recipient_cap, 2, 'the step cap is now stricter');
  const rejected = await h.post(`workflow-runs/${extra.id}/reject`, { path: send.id, digest: extra.waits[0].proposal_digest });
  assert.equal(rejected.status, 'rejected');
  await h.restart();
  await h.tick(Date.now() + 60_000);
  assert.equal(inbox.attempts, 2, 'duplicate approval and rejection send nothing');
  const disclosure = (await h.get('data/flows')).flows.find(flow => flow.kind === 'email.send');
  assert.ok(disclosure.recipients.includes(inbox.bindings.CRANK_SMTP_URL));
  assert.ok(disclosure.fields.includes('plain-text body'));
  assert.doesNotMatch(JSON.stringify(disclosure), /first@example\.test|Harbor Workshop — café/);

  const archive = await h.send('/api/crank/data/export', {}, h.owner);
  assert.equal(archive.status, 200);
  assert.ok(!archive.text.includes(inbox.bindings.CRANK_SMTP_URL));
  const restored = await harness('https://receiving.example.test', { bindings: inbox.bindings });
  t.after(() => restored.close());
  await restored.get('workflow-runs/' + approved.id, restored.owner, 404);
  await restored.post('data/restore', { archive: archive.text, confirm: 'RESTORE' });
  await restored.tick(Date.now() + 60_000);
  const restoredWorkflow = await restored.get('workflows/' + workflow.id);
  const original = await h.get('workflows/' + workflow.id);
  assert.equal(restoredWorkflow.status, 'paused');
  assert.deepEqual(restoredWorkflow.draft, original.draft);
  for (const source of [inclusive, approved, rejected]) {
    const imported = await restored.get('workflow-runs/' + source.id);
    const exported = await h.get('workflow-runs/' + source.id);
    assert.deepEqual(imported.steps, exported.steps, 'the SMTP mapping, operation key and outcome survive restore');
    assert.deepEqual(imported.waits, exported.waits, 'exact approval and rejection records survive restore');
  }
  assert.equal(inbox.attempts, 2, 'restoration retains no dispatch authority even with a receiving relay');
});

test('EXEC-007: a draft live send names the owner relay and requires an independent approval', async t => {
  const inbox = await smtpInbox();
  t.after(() => inbox.close());
  const h = await harness('https://receiver.example.test', { bindings: inbox.bindings });
  t.after(() => h.close());
  const input = { recipients: ['review@example.test'], subject: 'Draft sample', text: 'Testing a receipt.' };
  const step = { id: 'send', type: 'email.send', input };
  const graph = { trigger: { type: 'manual' }, steps: [step] };
  await h.post('workflows', { name: 'Wrong relay', graph: { ...graph, steps: [{ ...step, gateway_id: 'unrelated' }] } }, h.owner, 422);
  const sandbox = await h.post('workflows', { name: 'Sandbox SMTP', environment: 'sandbox', graph }, h.owner, 201);
  const blocked = await h.post(`workflows/${sandbox.id}/test`, {}, h.owner, 201);
  assert.equal(blocked.status, 'failed');
  assert.match(stepOf(blocked, step.id).error.message, /no sandbox relay/);
  assert.equal(inbox.attempts, 0);
  const workflow = await h.post('workflows', { name: 'Draft SMTP', graph }, h.owner, 201);
  const run = await h.post(`workflows/${workflow.id}/test`, {}, h.owner, 201);
  assert.equal(run.status, 'awaiting_approval');
  const [wait] = run.waits;
  assert.deepEqual(wait.proposal.account, { label: 'Installation SMTP relay', origin: inbox.bindings.CRANK_SMTP_URL, sender: inbox.from });
  assert.deepEqual(wait.proposal.input, input);
  assert.equal(inbox.attempts, 0);
  const approval = `workflow-runs/${run.id}/approve`, decision = { path: step.id, digest: wait.proposal_digest };
  await h.post(approval, decision, h.owner, 403);
  const approved = await h.post(approval, decision, await h.independentStarter());
  assert.equal(approved.status, 'succeeded', JSON.stringify(approved.error));
  assert.deepEqual(inbox.messages.map(message => message.recipients), [input.recipients]);
});

test('EXEC-007: invalid input and SMTP refusal send nothing, and lost DATA confirmation stays uncertain', async t => {
  const inbox = await smtpInbox();
  t.after(() => inbox.close());
  const h = await harness('https://receiver.example.test', { bindings: inbox.bindings });
  t.after(() => h.close());
  const workflow = await publish(h, 'SMTP reply handling', { trigger: { type: 'manual' }, steps: [
    { id: 'send', type: 'email.send', input: { recipients: '{{trigger.input.recipients}}', subject: '{{trigger.input.subject}}', text: 'Receipt ready.' } },
  ] });
  const run = (recipients, subject = 'Receipt') => startRun(h, workflow, { recipients, subject });
  for (const result of [
    await run(['bad@example.test\r\nBcc: injected@example.test']),
    await run(['one@example.test'], 'Injected\r\nBcc: someone@example.test'),
    await run('one@example.test,two@example.test'),
  ]) {
    assert.equal(result.status, 'failed');
    assert.equal(stepOf(result, 'send').error.category, 'validation');
  }
  assert.equal(inbox.attempts, 0);
  const refused = await run(['one@example.test', 'refused@example.test']);
  assert.equal(refused.status, 'failed');
  assert.equal(stepOf(refused, 'send').error.smtp_code, 550);
  assert.equal(inbox.messages.length, 0, 'the relay receives no DATA if it refuses part of the list');
  inbox.loseConfirmation();
  const lost = await run(['one@example.test']);
  assert.equal(lost.status, 'uncertain');
  assert.equal(stepOf(lost, 'send').status, 'uncertain');
  assert.equal(stepOf(lost, 'send').error.message_id, inbox.messages[0].headers['message-id']);
  await h.restart();
  await h.tick(Date.now() + 60_000);
  assert.equal(inbox.messages.length, 1, 'an interrupted confirmation cannot cause a blind resend');
  assert.equal(inbox.attempts, 2);
});

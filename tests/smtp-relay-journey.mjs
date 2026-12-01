import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { dkimSign } from 'mailauth';
import { createRelay } from '../gateways/smtp/relay.mjs';
import { harness } from './harness.mjs';
import { emailFixture } from './inbound-email-journey.mjs';
import { deliver, publish, runs, settled, stepOf } from './kit.mjs';

async function smtp(server, sender, recipient, raw) {
  const socket = createConnection(server.server.address().port, '127.0.0.1');
  socket.setTimeout(20000, () => socket.destroy(new Error('SMTP exchange timed out')));
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  const response = async command => {
    if (command) socket.write(command + '\r\n');
    for (;;) {
      const { value, done } = await lines.next();
      assert.equal(done, false, 'SMTP connection closed before replying');
      if (/^\d{3} /.test(value)) return value;
    }
  };
  try {
    assert.match(await response(), /^220 /);
    assert.match(await response('EHLO forwarder.vendor.example.test'), /^250 /);
    assert.match(await response(`MAIL FROM:<${sender}>`), /^250 /);
    const rcpt = await response(`RCPT TO:<${recipient}>`);
    if (!rcpt.startsWith('250 ')) return rcpt;
    assert.match(await response('DATA'), /^354 /);
    return await response(raw.replace(/^\./gm, '..') + '.');
  } finally {
    input.close();
    socket.destroy();
  }
}

export async function smtpRelayJourney() {
  const domain = 'inbound.example.test', senderDomain = 'vendor.example.test';
  const sender = 'purchasing@' + senderDomain;
  const token = randomBytes(32).toString('hex');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let dnsUnavailable = false;
  const resolver = async (name, type) => {
    if (type === 'TXT') {
      if (dnsUnavailable) throw Object.assign(new Error('Fixture DNS unavailable'), { code: 'ETIMEOUT' });
      if (name === senderDomain) return [['v=spf1 ip4:127.0.0.1 -all']];
      if (name === '_dmarc.' + senderDomain) return [['v=DMARC1; p=reject; adkim=s; aspf=s']];
      if (name === 'relay._domainkey.' + senderDomain) {
        return [['v=DKIM1; k=rsa; p=' + publicKey.export({ type: 'spki', format: 'der' }).toString('base64')]];
      }
    }
    throw Object.assign(new Error('Fixture DNS has no record'), { code: 'ENODATA' });
  };
  const h = await harness('http://127.0.0.1:9', { bindings: { CRANK_INBOUND_RELAY_TOKEN: token } });
  let relay, restored;
  try {
    const setup = await h.mf.dispatchFetch(h.origin + '/setup', {
      method: 'POST', redirect: 'manual', body: 'confirm=yes',
      headers: { origin: h.origin, cookie: h.owner, 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(setup.status, 303);
    relay = createRelay({ origin: (await h.mf.ready).origin, token, domain, resolver });
    relay.listen(0, '127.0.0.1');
    await once(relay.server, 'listening');
    const w = await publish(h, 'Orders forwarded through SMTP', {
      trigger: { type: 'email', sender_allowlist: [senderDomain], authentication: ['spf', 'dkim', 'dmarc'] },
      steps: [{ id: 'order', type: 'map', input: {
        original: '{{trigger.forwarded}}', text: '{{trigger.text}}', pdf: '{{trigger.files.attachment_0}}',
        authentication: '{{trigger.authentication}}',
      } }],
    });
    const alias = await h.post(`workflows/${w.id}/email-aliases`, { domain }, h.owner, 201);
    const attachment = Buffer.from('%PDF-1.4\nlocal-relay-PO-4301\n%%EOF');
    const sign = async (id, recipient = alias.address) => {
      const raw = emailFixture(recipient, { id, sender, attachment });
      const signed = await dkimSign(raw, {
        signatureData: [{ signingDomain: senderDomain, selector: 'relay', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) }],
      });
      assert.ok(signed.signatures, 'the forwarded fixture is signed');
      return signed.signatures + raw;
    };
    const forged = emailFixture(alias.address, { sender, attachment, headers: [
      'Authentication-Results: inbound.example.test; spf=pass; dkim=pass; dmarc=pass',
      'Received-SPF: pass',
    ] });
    const relayRequest = (target, raw, recipient, credential) => deliver(target, target.origin + '/hooks/email/relay', {
      method: 'POST', body: raw, headers: {
        ...(credential ? { authorization: 'Bearer ' + credential } : {}),
        'content-type': 'message/rfc822', 'x-crank-email-from': sender,
        'x-crank-email-to': recipient, 'x-crank-email-envelope-aligned': 'yes',
        'x-crank-email-spf': 'pass', 'x-crank-email-dkim': 'pass', 'x-crank-email-dmarc': 'pass',
      },
    });
    assert.equal((await relayRequest(h, forged, alias.address)).status, 401);
    assert.match(await smtp(relay, sender, alias.address, forged), /^550 Required email authentication did not pass/);
    assert.match(await smtp(relay, sender, 'someone@outside.example.test', forged), /^550 Recipient is outside the inbound domain/);
    assert.deepEqual(await runs(h, w), []);

    const dkimOnly = await publish(h, 'Allowlisted forwarders with DKIM', {
      trigger: { type: 'email', sender_allowlist: [senderDomain, 'staff.example.test'], authentication: ['dkim'] },
      steps: [{ id: 'order', type: 'map', input: { text: '{{trigger.text}}' } }],
    });
    const dkimAlias = await h.post(`workflows/${dkimOnly.id}/email-aliases`, { domain }, h.owner, 201);
    const signed = await sign('smtp-dkim', dkimAlias.address);
    assert.match(await smtp(relay, 'staff@staff.example.test', dkimAlias.address, signed), /^550 Allowlisted envelope domain was not authenticated/);
    assert.match(await smtp(relay, 'sender@outside.example.test', dkimAlias.address, signed), /^550 Sender is not allowed/);
    assert.deepEqual(await runs(h, dkimOnly), []);
    assert.match(await smtp(relay, sender, dkimAlias.address, signed), /^250 /);
    assert.equal((await settled(h, (await runs(h, dkimOnly))[0].id)).status, 'succeeded');

    const raw = await sign('smtp-forward');
    dnsUnavailable = true;
    assert.match(await smtp(relay, sender, alias.address, raw), /^451 /);
    assert.deepEqual(await runs(h, w), []);
    dnsUnavailable = false;
    assert.match(await smtp(relay, sender, alias.address, raw), /^250 /);
    const run = await settled(h, (await runs(h, w))[0].id);
    assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
    const output = stepOf(run, 'order').output;
    assert.equal(output.text, 'PO 4301');
    assert.equal(output.original[0].subject, 'Vendor PO');
    assert.equal(output.pdf.name, 'order.pdf');
    assert.equal(output.pdf.sha256, createHash('sha256').update(attachment).digest('hex'));
    assert.deepEqual(output.authentication, { source: 'owner-relay', verified: true, spf: 'pass', dkim: 'pass', dmarc: 'pass' });
    assert.match(await smtp(relay, sender, alias.address, raw), /^250 /);

    const inventory = (await h.get('data/flows')).flows.find(flow => flow.id === 'inbound-email-relay');
    assert.ok(inventory.recipients.includes('Relay host DNS resolver and upstream DNS'));
    assert.equal(JSON.stringify(inventory).includes(token), false);
    const archive = await h.send('/api/crank/data/export', {}, h.owner);
    assert.equal(archive.status, 200);
    assert.equal(archive.text.includes(token), false, 'relay credentials stay on the installation');
    const receivingToken = randomBytes(32).toString('hex');
    restored = await harness('http://127.0.0.1:9', { bindings: { CRANK_INBOUND_RELAY_TOKEN: receivingToken } });
    await restored.post('data/restore', { archive: archive.text, confirm: 'RESTORE' });
    assert.equal((await relayRequest(restored, raw, alias.address, token)).status, 401);
    const inactive = await relayRequest(restored, raw, alias.address, receivingToken);
    assert.equal(inactive.status, 422);
    assert.deepEqual(inactive.value, { rejection: 'Alias revoked or inactive' });
    assert.deepEqual(stepOf(await restored.get('workflow-runs/' + run.id), 'order').output, output);
    const file = await restored.db.prepare('SELECT content_base64 FROM crank_files WHERE id=?').bind(output.pdf.file_id).first();
    assert.deepEqual(Buffer.from(file.content_base64, 'base64'), attachment);
    assert.equal((await runs(restored, w)).length, 1);

    await h.post(`settings/email/${alias.id}/revoke`);
    assert.match(await smtp(relay, sender, alias.address, await sign('smtp-revoked')), /^550 Alias revoked or inactive/);
    assert.equal((await runs(h, w)).length, 1);

    const settings = await h.send('/app/settings/email', undefined, h.owner);
    assert.equal(settings.status, 200);
    for (const text of ['your own SMTP relay', 'admitted', 'duplicate', 'Alias revoked or inactive', 'Email authentication temporarily unavailable']) assert.ok(settings.text.includes(text));
  } finally {
    if (relay) await new Promise(resolve => relay.close(resolve));
    await restored?.close();
    await h.close();
  }
}

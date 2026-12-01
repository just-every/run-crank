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
  let relay;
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
    const sign = async id => {
      const raw = emailFixture(alias.address, { id, sender, attachment });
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
    assert.equal((await deliver(h, h.origin + '/hooks/email/relay', {
      method: 'POST', body: forged, headers: {
        'content-type': 'message/rfc822', 'x-crank-email-from': sender, 'x-crank-email-to': alias.address,
        'x-crank-email-spf': 'pass', 'x-crank-email-dkim': 'pass', 'x-crank-email-dmarc': 'pass',
      },
    })).status, 401);
    assert.match(await smtp(relay, sender, alias.address, forged), /^550 Required email authentication did not pass/);
    assert.match(await smtp(relay, sender, 'someone@outside.example.test', forged), /^550 Recipient is outside the inbound domain/);
    assert.deepEqual(await runs(h, w), []);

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
    await h.post(`settings/email/${alias.id}/revoke`);
    assert.match(await smtp(relay, sender, alias.address, await sign('smtp-revoked')), /^550 Alias revoked or inactive/);
    assert.equal((await runs(h, w)).length, 1);

    const settings = await h.send('/app/settings/email', undefined, h.owner);
    assert.equal(settings.status, 200);
    for (const text of ['your own SMTP relay', 'admitted', 'duplicate', 'Alias revoked or inactive']) assert.ok(settings.text.includes(text));
  } finally {
    if (relay) await new Promise(resolve => relay.close(resolve));
    await h.close();
  }
}

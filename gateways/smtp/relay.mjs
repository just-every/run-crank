import { Resolver } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { authenticate } from 'mailauth';
import { SMTPServer } from 'smtp-server';

const MAX_BYTES = 25 * 1024 * 1024;
const smtpError = (responseCode, message) => Object.assign(new Error(message), { responseCode });
const unavailable = () => smtpError(451, 'Crank email admission temporarily unavailable');
const authResult = result => result === 'pass' ? 'pass' : result === 'temperror' ? 'temporary' : 'fail';

async function deliver(stream, session, { endpoint, token, domain, resolver }) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length <= MAX_BYTES) chunks.push(chunk);
  }
  if (stream.sizeExceeded || length > MAX_BYTES) throw smtpError(552, 'Message exceeds 25 MiB including attachments');
  const raw = Buffer.concat(chunks, length);
  const sender = session.envelope.mailFrom.address;
  const recipient = session.envelope.rcptTo[0].address;
  const evidence = await authenticate(raw, {
    ip: session.remoteAddress, helo: session.hostNameAppearsAs, sender, mta: domain, resolver,
    trustReceived: false, disableArc: true, disableBimi: true, rejectRsaSha1: true, strict: true,
  });
  const signatures = evidence.dkim.results;
  const envelopeDomain = sender.split('@').at(-1).toLowerCase();
  const [author] = evidence.dkim.headerFrom;
  // An allowlist names exact envelope domains. Relaxed author alignment
  // alone cannot authenticate a different envelope or signing domain.
  const envelopeAligned = evidence.dkim.fromFields === 1 && evidence.dkim.headerFrom.length === 1 &&
    author.split('@').at(-1).toLowerCase() === envelopeDomain &&
    signatures.some(result => result.status.result === 'pass' && result.signingDomain.toLowerCase() === envelopeDomain);
  const spf = authResult(evidence.spf?.status.result);
  const dkim = signatures.some(result => result.status.result === 'pass' && result.status.aligned)
    ? 'pass' : authResult(signatures.find(result => result.status.result === 'temperror')?.status.result);
  const dmarc = authResult(evidence.dmarc?.status.result);
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), body: raw,
    headers: {
      authorization: 'Bearer ' + token, 'content-type': 'message/rfc822',
      'x-crank-email-from': sender, 'x-crank-email-to': recipient,
      'x-crank-email-envelope-aligned': envelopeAligned ? 'yes' : 'no',
      'x-crank-email-spf': spf, 'x-crank-email-dkim': dkim,
      'x-crank-email-dmarc': dmarc === 'fail' && [spf, dkim].includes('temporary') ? 'temporary' : dmarc,
    },
  });
  if (response.status === 202) return;
  if (response.status === 422) {
    const { rejection } = await response.json();
    if (typeof rejection === 'string' && /^[ -~]{1,120}$/.test(rejection)) throw smtpError(550, rejection);
  }
  await response.body?.cancel();
  throw unavailable();
}

export function createRelay({ origin, token, domain, tls, resolver }) {
  let target;
  try { target = new URL(origin); } catch { throw new Error('Set CRANK_SMTP_ORIGIN to the Crank installation origin'); }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname);
  if ((target.protocol !== 'https:' && !(local && target.protocol === 'http:')) ||
      target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('CRANK_SMTP_ORIGIN must be an HTTPS origin or local loopback HTTP origin');
  }
  if (!/^[0-9a-f]{64}$/.test(token ?? '')) throw new Error('Set CRANK_INBOUND_RELAY_TOKEN to a private 32-byte hex value');
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain ?? '')) {
    throw new Error('Set CRANK_SMTP_DOMAIN to the lowercase inbound mail domain');
  }
  const dns = new Resolver({ timeout: 1500, tries: 2 });
  const delivery = { endpoint: new URL('/hooks/email/relay', target), token, domain, resolver: resolver ?? dns.resolve.bind(dns) };
  return new SMTPServer({
    name: domain, size: MAX_BYTES, maxClients: 8, maxRecipients: 1, socketTimeout: 60000,
    disableReverseLookup: true, hideSMTPUTF8: true, logger: false,
    disabledCommands: tls ? ['AUTH'] : ['AUTH', 'STARTTLS'],
    ...tls,
    onMailFrom({ address }, _session, done) {
      done(/^[!-~]{1,320}$/.test(address) ? undefined : smtpError(550, 'Use an ASCII envelope sender address'));
    },
    onRcptTo({ address }, _session, done) {
      done(address.toLowerCase().split('@').at(-1) === domain ? undefined : smtpError(550, 'Recipient is outside the inbound domain'));
    },
    onData(stream, session, done) {
      deliver(stream, session, delivery).then(
        () => done(null, 'Message accepted by Crank'),
        error => done(error?.responseCode === 550 || error?.responseCode === 552 ? error : unavailable()),
      );
    },
  });
}

async function start(env) {
  const host = env.CRANK_SMTP_HOST ?? '127.0.0.1', port = env.CRANK_SMTP_PORT ?? '2525';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Set CRANK_SMTP_PORT to a port from 1 to 65535');
  const certPath = env.CRANK_SMTP_TLS_CERT, keyPath = env.CRANK_SMTP_TLS_KEY;
  let tls;
  if (certPath || keyPath) {
    if (!certPath || !keyPath) throw new Error('Set both CRANK_SMTP_TLS_CERT and CRANK_SMTP_TLS_KEY');
    try {
      const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
      tls = { cert, key };
    } catch { throw new Error('Cannot read the SMTP TLS certificate or key'); }
  }
  const server = createRelay({ origin: env.CRANK_SMTP_ORIGIN, token: env.CRANK_INBOUND_RELAY_TOKEN, domain: env.CRANK_SMTP_DOMAIN, tls });
  server.on('error', error => {
    if (server.server.listening) return;
    console.error('Crank SMTP relay could not start', error.code ? '(' + error.code + ')' : '');
    process.exitCode = 1;
  });
  server.listen(Number(port), host, () => console.log('Crank SMTP relay listening on %s:%s', host, port));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await start(process.env).catch(error => {
    console.error(error instanceof TypeError ? 'Invalid Crank SMTP relay configuration' : error.message);
    process.exitCode = 1;
  });
}

import { once } from 'node:events';
import { createServer } from 'node:net';

/** Local SMTP inbox. It retains the envelope and MIME payload only at end of DATA. */
export async function smtpInbox() {
  const messages = [], sockets = new Set();
  let attempts = 0, loseNextConfirmation = false;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    attempts++;
    let pending = '', from, recipients = [], data;
    socket.write('220 localhost SMTP inbox\r\n');
    socket.on('data', chunk => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\r\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data && line === '.') {
          const [header, body] = data.join('\r\n').split('\r\n\r\n');
          const headers = Object.fromEntries(header.replace(/\r\n /g, ' ').split('\r\n').map(row => {
            const split = row.indexOf(': ');
            return [row.slice(0, split).toLowerCase(), row.slice(split + 2)];
          }));
          const subject = [...headers.subject.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
            .map(([, word]) => Buffer.from(word, 'base64').toString('utf8')).join('');
          messages.push({ from, recipients, subject, text: Buffer.from(body, 'base64').toString('utf8'), headers });
          data = undefined;
          if (loseNextConfirmation) { loseNextConfirmation = false; socket.destroy(); return; }
          socket.write('250 2.0.0 stored\r\n');
        } else if (data) data.push(line);
        else if (line.startsWith('EHLO ')) socket.write('250-localhost\r\n250 8BITMIME\r\n');
        else if (line.startsWith('MAIL FROM:<')) {
          from = line.slice(11, -1);
          recipients = [];
          socket.write('250 Sender OK\r\n');
        } else if (line === 'RCPT TO:<refused@example.test>') socket.write('550 Recipient refused\r\n');
        else if (line.startsWith('RCPT TO:<')) {
          recipients.push(line.slice(9, -1));
          socket.write('250 Recipient OK\r\n');
        } else if (line === 'DATA' && recipients.length) {
          data = [];
          socket.write('354 End with dot\r\n');
        } else socket.write('500 Unexpected command\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const from = 'workflows@harbor.example';
  return {
    from, messages, bindings: { CRANK_SMTP_URL: `smtp://127.0.0.1:${server.address().port}`, CRANK_SMTP_FROM: from },
    get attempts() { return attempts; },
    loseConfirmation() { loseNextConfirmation = true; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

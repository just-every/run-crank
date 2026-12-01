import { Buffer } from 'node:buffer'

// Bare ASCII dot-atom mailboxes only. Display names, SMTPUTF8 and quoted local parts
// require separate envelope and MIME handling.
const atom = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
export const smtpMailboxPattern = new RegExp(`^(?=[^@]{1,64}@)(?=.{3,254}$)${atom}(?:\\.${atom})*@(?:${label}\\.)+${label}$(?![\\s\\S])`, 'i')

export function smtpRelayConfig(env) {
  if (!env.CRANK_SMTP_URL || env.RER_DEMO === '1') return null
  try {
    const url = new URL(env.CRANK_SMTP_URL)
    const local = url.protocol === 'smtp:' && env.AUTH_LOCAL === 'true' && url.hostname === '127.0.0.1'
    const port = Number(url.port || (local ? 0 : 465))
    const { CRANK_SMTP_FROM: from, CRANK_SMTP_USERNAME: username, CRANK_SMTP_PASSWORD: password } = env
    if (!(url.protocol === 'smtps:' || local) || !/^[a-z0-9.-]+$/i.test(url.hostname) ||
        !(port > 0 && port <= 65535) || port === 25 || url.username || url.password ||
        !['', '/'].includes(url.pathname) || url.search || url.hash || typeof from !== 'string' || !smtpMailboxPattern.test(from) ||
        Boolean(username) !== Boolean(password) || (username && (local || /[\x00-\x1f\x7f]/.test(username + password) ||
          Buffer.byteLength(username + password) > 360))) return null
    return { origin: `${local ? 'smtp' : 'smtps'}://${url.hostname}:${port}`, hostname: url.hostname, port, from, local, username, password }
  } catch {
    return null
  }
}

function subjectHeader(subject) {
  const words = []
  let bytes = ''
  for (const char of subject) {
    if (Buffer.byteLength(bytes + char) > 42) {
      words.push(`=?UTF-8?B?${Buffer.from(bytes).toString('base64')}?=`)
      bytes = ''
    }
    bytes += char
  }
  words.push(`=?UTF-8?B?${Buffer.from(bytes).toString('base64')}?=`)
  return words.join('\r\n ')
}

function messageData(from, { recipients, subject, text, messageId }) {
  const body = Buffer.from(text.replace(/\r\n|\r|\n/g, '\r\n')).toString('base64').match(/.{1,76}/g).join('\r\n')
  return [
    `From: <${from}>`, `To: ${recipients.map(address => `<${address}>`).join(',\r\n ')}`,
    `Subject: ${subjectHeader(subject)}`, `Date: ${new Date().toUTCString()}`, `Message-ID: ${messageId}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body, '.', '',
  ].join('\r\n')
}

/** One SMTP transaction. A relay reply is evidence of acceptance or refusal.
 * Lost confirmation after DATA is ambiguous and must not be retried automatically. */
export async function sendSmtp(relay, message, timeout, authorize) {
  const { connect } = await import('cloudflare:sockets')
  const payload = messageData(relay.from, message)
  let socket, reader, writer, timer, expired = false, sending = false
  const send = async () => {
    socket = connect({ hostname: relay.hostname, port: relay.port }, { secureTransport: relay.local ? 'off' : 'on' })
    // Workerd reports a connection failure on both promises.
    void socket.closed.catch(() => {})
    await socket.opened
    if (expired) throw new Error('smtp_timeout')
    reader = socket.readable.getReader()
    writer = socket.writable.getWriter()
    const decoder = new TextDecoder(), encoder = new TextEncoder()
    let pending = ''
    async function reply(expected) {
      let code
      for (let lines = 0; lines < 32; lines++) {
        let end
        while ((end = pending.indexOf('\r\n')) < 0) {
          const chunk = await reader.read()
          if (chunk.done || pending.length + chunk.value.length > 16384) throw new Error('smtp_response_interrupted')
          pending += decoder.decode(chunk.value, { stream: true })
        }
        const match = /^(\d{3})([ -]|$)/.exec(pending.slice(0, end))
        pending = pending.slice(end + 2)
        if (!match || (code && code !== Number(match[1]))) throw new Error('smtp_invalid_response')
        code = Number(match[1])
        if (match[2] === '-') continue
        if (expected.includes(code)) return
        if (code >= 400 && code < 600) return { status: 'rejected', code }
        throw new Error('smtp_unexpected_response')
      }
      throw new Error('smtp_response_too_long')
    }
    const write = value => {
      if (expired) throw new Error('smtp_timeout')
      return writer.write(encoder.encode(value))
    }
    async function command(value, expected) {
      await write(value + '\r\n')
      return reply(expected)
    }
    try {
      let refusal = await reply([220])
      if (refusal) return refusal
      refusal = await command(`EHLO ${relay.from.split('@')[1]}`, [250])
      if (refusal) return refusal
      if (relay.username) {
        refusal = await command(`AUTH PLAIN ${Buffer.from(`\0${relay.username}\0${relay.password}`).toString('base64')}`, [235])
        if (refusal) return refusal
      }
      await authorize()
      refusal = await command(`MAIL FROM:<${relay.from}>`, [250])
      if (refusal) return refusal
      for (const address of message.recipients) {
        refusal = await command(`RCPT TO:<${address}>`, [250, 251])
        if (refusal) return refusal
      }
      refusal = await command('DATA', [354])
      if (refusal) return refusal
      await authorize()
      if (expired) throw new Error('smtp_timeout')
      sending = true
      await write(payload)
      return await reply([250]) ?? { status: 'accepted', code: 250 }
    } finally {
      reader.releaseLock()
      writer.releaseLock()
      reader = writer = undefined
    }
  }
  try {
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
      expired = true
      void reader?.cancel().catch(() => {})
      void writer?.abort().catch(() => {})
      reject(new Error('smtp_timeout'))
    }, timeout) })
    return await Promise.race([send(), deadline])
  } catch (error) {
    // Preserve application authority errors raised immediately before DATA.
    if (error && typeof error === 'object' && 'category' in error) throw error
    return { status: sending ? 'uncertain' : 'unavailable', code: null }
  } finally {
    clearTimeout(timer)
    if (socket) void socket.close().catch(() => {})
  }
}

import { createMailSender } from './modules/mail/index.mjs'
import { sendSmtp, smtpRelayConfig } from './smtp.server.mjs'

export function workflowMail(env) {
  const relay = smtpRelayConfig(env)
  if (!relay) return undefined
  return {
    origin: relay.origin,
    sender: relay.from,
    domain: relay.from.split('@')[1],
    send: (message, timeout, authorize) => sendSmtp(relay, message, timeout, authorize),
  }
}

const mailOff = {
  async send() {
    return { status: 'rejected', provider: 'none', providerMessageId: null, code: 'mail_off' }
  },
}

// Construct only on a send: first-owner setup never depends on mail credentials.
export function operatorMail(env) {
  if (env.MAIL_PROVIDER === 'none') return mailOff
  if (env.RER_DEMO === '1' || env.AUTH_LOCAL === 'true' && env.MAIL_PROVIDER === 'development') {
    return createMailSender({ provider: 'development', mode: 'development' })
  }
  if (!env.MAIL_PROVIDER || env.MAIL_PROVIDER === 'development') return undefined

  return {
    async send(message) {
      if (!['rer', 'resend', 'sendgrid', 'cloudflare'].includes(env.MAIL_PROVIDER)) {
        throw new Error('unsupported_mail_provider')
      }
      return createMailSender({
        provider: env.MAIL_PROVIDER,
        mode: 'production',
        apiKey: env.MAIL_API_KEY,
        ...(env.MAIL_PROVIDER === 'rer' ? { relayUrl: env.MAIL_RELAY_URL } : {}),
        ...(env.MAIL_PROVIDER === 'cloudflare' ? { accountId: env.MAIL_ACCOUNT_ID } : {}),
      }).send(message)
    },
  }
}

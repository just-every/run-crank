import type { MailSender } from './modules/operator-auth/index.mjs'
import type { Bindings } from './auth.server'
import type { CrankEnv } from './crank/model'
export function operatorMail(env: Bindings): MailSender | undefined
export function workflowMail(env: CrankEnv): {
  origin: string
  sender: string
  domain: string
  send(message: { recipients: string[]; subject: string; text: string; messageId: string }, timeout: number, authorize: () => Promise<void>): Promise<{
    status: 'accepted' | 'rejected' | 'unavailable' | 'uncertain'
    code: number | null
  }>
} | undefined

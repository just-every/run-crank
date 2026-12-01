import { parseDecimal, round } from '../decimal'
import { StepError } from '../errors'
import type { StepType } from '../types'
import { isObject } from '../values'

export const PAYMENT_RECONCILIATION = 'reconcile.payments'
const MAX_RECORDS = 5_000
const MAX_INPUT_BYTES = 512 * 1024
const USD_AMOUNT = /^-?\d{1,18}(?:\.\d{1,2})?$/

type Candidate = { row: number; amount_cents: string }
type ExceptionStatus = 'missing_invoice' | 'missing_payment' | 'amount_mismatch' | 'ambiguous'
type Exception = { business_key: string; status: ExceptionStatus; payments: Candidate[]; invoices: Candidate[]; difference_cents: string | null }

function indexRecords(stepId: string, side: 'payments' | 'invoices', records: unknown[]) {
  const byKey = new Map<string, Candidate[]>()
  let total = 0n
  for (const [index, record] of records.entries()) {
    const row = index + 1
    const label = `Step ${stepId}: ${side} row ${row}`
    if (!isObject(record)) throw new StepError('validation', `${label} must be an object`)
    const { business_key: key, amount_usd: amount } = record
    if (typeof key !== 'string' || !key.trim() || key.length > 200) {
      throw new StepError('validation', `${label} needs a nonblank business_key of at most 200 characters`)
    }
    const decimal = typeof amount === 'string' && USD_AMOUNT.test(amount) ? parseDecimal(amount) : null
    if (!decimal) throw new StepError('validation', `${label} needs amount_usd as decimal text with up to two fractional digits`)
    const cents = round(decimal, 2).units
    const candidates = byKey.get(key) ?? []
    candidates.push({ row, amount_cents: String(cents) })
    byKey.set(key, candidates)
    total += cents
  }
  return { byKey, total }
}

/** Compare one company's supplied records without a connection or a provider request. */
export function comparePayments(stepId: string, input: unknown) {
  const { payments, invoices } = isObject(input) ? input : {}
  if (!Array.isArray(payments) || !Array.isArray(invoices)) {
    throw new StepError('validation', `Step ${stepId}: payments and invoices must be arrays`)
  }
  if (payments.length + invoices.length > MAX_RECORDS || new TextEncoder().encode(JSON.stringify(input)).length > MAX_INPUT_BYTES) {
    throw new StepError('validation', `Step ${stepId}: reconciliation accepts at most ${MAX_RECORDS} records and 512 KiB of input`)
  }
  const payment = indexRecords(stepId, 'payments', payments)
  const invoice = indexRecords(stepId, 'invoices', invoices)
  const exceptions: Exception[] = []
  let matchedCount = 0, matchedTotal = 0n
  for (const key of new Set([...payment.byKey.keys(), ...invoice.byKey.keys()])) {
    const paid = payment.byKey.get(key) ?? [], billed = invoice.byKey.get(key) ?? []
    let status: ExceptionStatus, difference: string | null = null
    if (paid.length > 1 || billed.length > 1) status = 'ambiguous'
    else if (!paid.length) status = 'missing_payment'
    else if (!billed.length) status = 'missing_invoice'
    else {
      const delta = BigInt(paid[0].amount_cents) - BigInt(billed[0].amount_cents)
      if (delta === 0n) {
        matchedCount++
        matchedTotal += BigInt(paid[0].amount_cents)
        continue
      }
      status = 'amount_mismatch'
      difference = String(delta)
    }
    exceptions.push({ business_key: key, status, payments: paid, invoices: billed, difference_cents: difference })
  }
  return {
    currency: 'USD',
    totals: {
      payments: { count: payments.length, amount_cents: String(payment.total) },
      invoices: { count: invoices.length, amount_cents: String(invoice.total) },
      matched: { count: matchedCount, amount_cents: String(matchedTotal) },
      difference_cents: String(payment.total - invoice.total),
    },
    exceptions,
  }
}

export type PaymentReconciliation = ReturnType<typeof comparePayments>

export const reconcilePayments: StepType = {
  mutating: false,
  // Schema-bound mappings keep each array slot, including unresolved rows.
  inputSchema: {
    type: 'object',
    required: true,
    properties: {
      payments: { type: 'array', required: true },
      invoices: { type: 'array', required: true },
    },
  },
  async execute(step, ctx) {
    return { status: 'succeeded', output: comparePayments(step.id, ctx.input) }
  },
}

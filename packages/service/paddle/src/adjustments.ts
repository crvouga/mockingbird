import type { AdjustmentRecord, AdjustmentTotals, TransactionRecord } from "./entities.js"
import { invalidField, notFound, PaddleError } from "./errors.js"
import type { PaddleState } from "./state.js"

const invalid = (field: string, message: string): never => {
  throw invalidField([{ field, message: `${field}: ${message}` }])
}

/** Tax/fees are deliberately zero, matching the emulator's transaction accounting. */
export const adjustmentTotals = (total: bigint, currency: string): AdjustmentTotals => ({
  subtotal: String(total),
  tax: "0",
  total: String(total),
  fee: "0",
  retained_fee: "0",
  earnings: String(total),
  currency_code: currency,
})

export const transactionAdjustments = (state: PaddleState, transactionId: string) =>
  state.adjustments
    .list({ where: (a) => a.transaction_id === transactionId })
    .map((row) => row.value)

export const approvedTotals = (state: PaddleState, transaction: TransactionRecord) =>
  adjustmentTotals(
    transactionAdjustments(state, transaction.id)
      .filter((a) => a.status === "approved")
      .reduce((total, a) => total + BigInt(a.totals.total), 0n),
    transaction.currency_code,
  )

/** Apply only approved adjustments; pending/refused refunds leave financial totals untouched. */
const applyApproved = (state: PaddleState, transaction: TransactionRecord): void => {
  const adjustments = transactionAdjustments(state, transaction.id).filter(
    (a) => a.status === "approved",
  )
  const total = adjustments.reduce((sum, a) => sum + BigInt(a.totals.total), 0n)
  const credit = adjustments
    .filter((a) => a.action === "credit")
    .reduce((sum, a) => sum + BigInt(a.totals.total), 0n)
  const grand = BigInt(transaction.details.totals.grand_total)
  const paid = transaction.payments
    .filter((p) => p.status === "captured")
    .reduce((sum, p) => sum + BigInt(p.amount), 0n)
  const balance = grand - credit - paid
  const remaining = grand - total
  state.transactions.update(transaction.id, {
    ...transaction,
    details: {
      ...transaction.details,
      totals: {
        ...transaction.details.totals,
        credit: String(credit),
        balance: String(balance > 0n ? balance : 0n),
      },
      adjusted_totals: {
        ...transaction.details.adjusted_totals,
        subtotal: String(remaining),
        total: String(remaining),
        grand_total: String(remaining),
      },
    },
  })
}

/** Deterministic local approval queue: the sandbox's asynchronous review is an admin action. */
export const createAdjustment = (
  state: PaddleState,
  body: Record<string, unknown>,
  at: string,
): AdjustmentRecord => {
  const transaction = state.transactions.get(String(body.transaction_id))
  if (!transaction) throw notFound(String(body.transaction_id))
  const action = body.action
  if (action !== "refund" && action !== "credit")
    invalid("action", "only refund and credit are supported")
  if (action === "refund" && transaction.status !== "completed")
    invalid("transaction_id", "refunds require a completed transaction")
  if (
    action === "credit" &&
    (transaction.collection_mode !== "manual" ||
      !["billed", "past_due"].includes(transaction.status))
  ) {
    invalid("transaction_id", "credits require a billed or past_due manual transaction")
  }
  const previous = transactionAdjustments(state, transaction.id)
  if (previous.some((a) => a.status === "pending_approval"))
    invalid("transaction_id", "a refund is pending approval")
  const remaining = new Map(
    transaction.details.line_items.map((line) => [line.id, BigInt(line.totals.total)]),
  )
  for (const adjustment of previous.filter((a) => a.status === "approved")) {
    for (const item of adjustment.items)
      remaining.set(item.item_id, (remaining.get(item.item_id) ?? 0n) - BigInt(item.totals.total))
  }
  const type = body.type ?? "partial"
  if (type === "full" && body.tax_mode !== undefined)
    invalid("tax_mode", "only valid for partial adjustments")
  if (type === "full" && body.items !== undefined && body.items !== null)
    invalid("items", "only valid for partial adjustments")
  const inputs: unknown[] =
    type === "full"
      ? transaction.details.line_items
          .filter((line) => (remaining.get(line.id) ?? 0n) > 0n)
          .map((line) => ({ item_id: line.id, type: "full" }))
      : Array.isArray(body.items)
        ? body.items
        : []
  if (inputs.length === 0) invalid("items", "at least one adjustable transaction item is required")
  const seen = new Set<string>()
  // Validate the entire request before allocating ids or writing any state.
  const selected = inputs.map((raw, index) => {
    const field = `items[${index}]`
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      invalid(field, "must be an object")
    const item = raw as Record<string, unknown>
    const id = String(item.item_id)
    if (!remaining.has(id)) invalid(`${field}.item_id`, "item does not belong to the transaction")
    if (seen.has(id)) invalid(`${field}.item_id`, "duplicate transaction item")
    seen.add(id)
    const available = remaining.get(id) ?? 0n
    if (item.type !== "full" && item.type !== "partial")
      invalid(`${field}.type`, "must be full or partial")
    if (
      item.type === "partial" &&
      (typeof item.amount !== "string" || !/^[0-9]+$/.test(item.amount))
    )
      invalid(`${field}.amount`, "must be a positive integer in minor units")
    const amount = item.type === "full" ? available : BigInt(item.amount as string)
    if (amount <= 0n || amount > available)
      invalid(`${field}.amount`, "exceeds the remaining adjustable amount or is not positive")
    return { id, type: item.type as "full" | "partial", amount }
  })
  const items = selected.map((item) => ({
    id: state.nextId("adjustment_item"),
    item_id: item.id,
    type: item.type,
    amount: item.type === "partial" ? String(item.amount) : null,
    proration: null,
    totals: { subtotal: String(item.amount), tax: "0", total: String(item.amount) },
  }))
  const totals = adjustmentTotals(
    selected.reduce((sum, item) => sum + item.amount, 0n),
    transaction.currency_code,
  )
  const adjustment: AdjustmentRecord = {
    id: state.nextId("adjustment"),
    action: action as "refund" | "credit",
    type: type as "full" | "partial",
    transaction_id: transaction.id,
    subscription_id: transaction.subscription_id,
    customer_id: transaction.customer_id as string,
    reason: String(body.reason),
    ...(action === "credit" ? { credit_applied_to_balance: false } : {}),
    currency_code: transaction.currency_code,
    status: action === "credit" ? "approved" : "pending_approval",
    items,
    totals,
    payout_totals: null,
    tax_rates_used: [
      { tax_rate: "0", totals: { subtotal: totals.subtotal, tax: "0", total: totals.total } },
    ],
    created_at: at,
    updated_at: at,
  }
  state.adjustments.insert(adjustment.id, adjustment)
  if (adjustment.status === "approved") applyApproved(state, transaction)
  return adjustment
}

export const decideAdjustment = (
  state: PaddleState,
  id: string,
  status: "approved" | "rejected",
  at: string,
): AdjustmentRecord => {
  const current = state.adjustments.get(id)
  if (!current) throw notFound(id)
  if (current.status !== "pending_approval")
    throw new PaddleError(
      400,
      "adjustment_not_pending",
      "Only pending refunds can be approved or rejected",
    )
  const updated = { ...current, status, updated_at: at }
  state.adjustments.update(id, updated)
  const transaction = state.transactions.get(current.transaction_id)
  if (status === "approved" && transaction) applyApproved(state, transaction)
  return updated
}

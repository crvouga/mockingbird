import { emptyCustomer } from "./customers.js"
import { invalidRequest, parameterMissing, resourceMissing } from "./errors.js"
import {
  changedFields,
  customerNow,
  findCustomer,
  type RequestScope,
  requirePrice,
} from "./internal.js"
import { renderSubscription } from "./render.js"
import type { SubscriptionRecord, SubscriptionStatus } from "./state.js"

const STATUSES: readonly SubscriptionStatus[] = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
]
const FIELDS = new Set([
  "account",
  "id",
  "customer",
  "price",
  "lookup_key",
  "quantity",
  "status",
  "current_period_start",
  "current_period_end",
  "cancel_at_period_end",
  "canceled_at",
  "ended_at",
  "trial_start",
  "trial_end",
  "metadata",
  "emit",
])

/** Test-only upsert: validate completely, then seed records without charging or emitting by default. */
export const seedSubscription = (
  scope: RequestScope,
  input: Record<string, unknown>,
): SubscriptionRecord => {
  for (const key of Object.keys(input))
    if (!FIELDS.has(key)) throw invalidRequest(`Unknown seed field: ${key}`, key)
  const text = (key: string, required = false): string | undefined => {
    const value = input[key]
    if (value === undefined && !required) return undefined
    if (typeof value !== "string" || value.length === 0) throw parameterMissing(key)
    return value
  }
  const timestamp = (key: string, required = false): number | null => {
    const value = input[key]
    if ((value === undefined || value === null) && !required) return null
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw invalidRequest(`${key} must be a nonnegative integer timestamp.`, key)
    return value
  }
  const status = text("status", true) as SubscriptionStatus
  if (!STATUSES.includes(status))
    throw invalidRequest(`status must be one of ${STATUSES.join(", ")}`, "status")
  const start = timestamp("current_period_start", true) as number
  const end = timestamp("current_period_end", true) as number
  if (end <= start)
    throw invalidRequest(
      "current_period_end must be after current_period_start.",
      "current_period_end",
    )
  const customerId = text("customer", true) as string
  const explicitId = text("id")
  const priceId = text("price")
  const lookup = text("lookup_key")
  if ((priceId === undefined) === (lookup === undefined))
    throw invalidRequest("Provide exactly one of price or lookup_key.", "price")
  const price =
    priceId !== undefined
      ? requirePrice(scope, priceId)
      : scope.account.prices.list().find((entry) => entry.value.lookup_key === lookup)?.value
  if (!price) throw resourceMissing("price lookup_key", lookup ?? "", "lookup_key")
  if (!price.recurring) throw invalidRequest("A subscription requires a recurring price.", "price")
  const quantity = input.quantity ?? 1
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1)
    throw invalidRequest("quantity must be a positive integer.", "quantity")
  for (const field of ["emit", "cancel_at_period_end"])
    if (input[field] !== undefined && typeof input[field] !== "boolean")
      throw invalidRequest(`${field} must be a boolean.`, field)
  const canceledAt = timestamp("canceled_at")
  const endedAt = timestamp("ended_at")
  const trialStart = timestamp("trial_start")
  const trialEnd = timestamp("trial_end")
  const metadata = input.metadata ?? {}
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    Array.isArray(metadata) ||
    Object.values(metadata).some((value) => typeof value !== "string")
  )
    throw invalidRequest("metadata must contain string values.", "metadata")
  const now = customerNow(scope, customerId)
  const id = explicitId ?? scope.ids.next("sub_", 24)
  const current = scope.account.subscriptions.get(id)
  const before = current ? renderSubscription(current, scope.account) : undefined
  const itemId = current?.item_ids[0] ?? scope.ids.next("si_", 14)
  const subscription: SubscriptionRecord = {
    id,
    customer: customerId,
    currency: price.currency,
    status,
    created: now,
    current_period_start: start,
    current_period_end: end,
    start_date: start,
    billing_cycle_anchor: end,
    item_ids: [itemId],
    discount_ids: [],
    cancel_at_period_end: input.cancel_at_period_end === true,
    cancel_at: input.cancel_at_period_end === true ? end : null,
    canceled_at: canceledAt,
    ended_at: endedAt,
    trial_start: trialStart,
    trial_end: trialEnd,
    metadata: metadata as Record<string, string>,
    collection_method: "charge_automatically",
    days_until_due: null,
    default_payment_method: null,
    latest_invoice: null,
    pause_collection: null,
    schedule: null,
    payment_settings: null,
    description: null,
    cancellation_details: { comment: null, feedback: null, reason: null },
    upcoming_sent_for: null,
    trial_settings: null,
  }
  if (!findCustomer(scope, customerId))
    scope.account.customers.insert(customerId, {
      kind: "live",
      customer: emptyCustomer(customerId, now),
    })
  for (const oldItem of current?.item_ids ?? []) scope.account.subscriptionItems.delete(oldItem)
  scope.account.subscriptionItems.insert(itemId, {
    id: itemId,
    created: now,
    metadata: {},
    price: price.id,
    quantity,
    subscription: id,
    discount_ids: [],
  })
  if (current) scope.account.subscriptions.update(id, subscription)
  else scope.account.subscriptions.insert(id, subscription)
  if (input.emit === true) {
    const after = renderSubscription(subscription, scope.account)
    scope.emit(
      current ? "customer.subscription.updated" : "customer.subscription.created",
      after,
      before ? changedFields(before, after) : undefined,
    )
  }
  return subscription
}

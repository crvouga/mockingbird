import { type APIOptions, bootSqlite, opaqueToken } from "@crvouga/mockingbird-service"
import { clearNamespace } from "@crvouga/mockingbird-sqlite"
import { dayOfMonth, firstBillingDay, withBillingAlignment } from "./billing.js"
import { refundAdjustments, resolvePlanSpec } from "./catalog-spec.js"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import {
  type Account,
  type AuditStamp,
  type BlockingState,
  type CatalogPlan,
  type Invoice,
  type InvoiceItem,
  KillBillState,
  type Payment,
  type PaymentMethod,
  type PluginProperty,
  type Subscription,
  type Tenant,
  type Transaction,
} from "./state.js"

export type { KillBillRuntime, KillBillRuntimeOptions } from "./runtime.js"
export { createRuntime, KILL_BILL_PRESETS } from "./runtime.js"
export type {
  Account,
  Audit,
  Bundle,
  CatalogPlan,
  Invoice,
  InvoiceItem,
  Payment,
  PaymentMethod,
  PluginProperty,
  QueuedBusEvent,
  QueuedNotification,
  Subscription,
  Tenant,
  Transaction,
} from "./state.js"
export { document, operationIds, supportedOperationIds }
export const KILL_BILL_NAMESPACE = "kill-bill"
type Input = Record<string, unknown>
export type KillBillEvent = {
  eventType: string
  objectType: string
  objectId: string
  accountId?: string
  sequence: number
  effectiveDate: string
  /** The notification's metaData: a JSON string, or null for event types that carry none. */
  metaData?: string | null
}
export type KillBillAPIOptions = APIOptions & {
  adminPrefix?: string
  username?: string
  password?: string
  tenantKey?: string
  tenantSecret?: string
  plans?: readonly CatalogPlan[]
  /** Delay before a push notification is delivered (Kill Bill's bus took 2–3 s). Default 2000. */
  notificationDelayMs?: number
  onEvent?: (event: KillBillEvent) => void
  /** Transport for tenant push-notification callbacks; the global fetch by default. */
  fetch?: (request: Request) => Promise<Response>
}
const DEFAULT_TENANT_ID = "tenant-default"
type RequestAudit = AuditStamp & { level: "NONE" | "MINIMAL" | "FULL" }
const TOMCAT_404 =
  '<!doctype html><html lang="en"><head><title>HTTP Status 404 – Not Found</title><style type="text/css">body {font-family:Tahoma,Arial,sans-serif;} h1, h2, h3, b {color:white;background-color:#525D76;} h1 {font-size:22px;} h2 {font-size:16px;} h3 {font-size:14px;} p {font-size:12px;} a {color:black;} .line {height:1px;background-color:#525D76;border:none;}</style></head><body><h1>HTTP Status 404 – Not Found</h1><hr class="line" /><p><b>Type</b> Status Report</p><p><b>Message</b> Not Found</p><p><b>Description</b> The origin server did not find a current representation for the target resource or is not willing to disclose that one exists.</p><hr class="line" /><h3>Apache Tomcat/9.0.98</h3></body></html>'
const NOTIFICATION_KEY = "PUSH_NOTIFICATION_CB"
/**
 * Kill Bill 0.24.16 retries a push notification its callback refused 15 minutes, 30 minutes,
 * 2 hours and 12 hours after each failed attempt (measured with the test clock), then a day.
 */
const NOTIFICATION_RETRY_MS = [15, 30, 120, 720, 1440].map((minutes) => minutes * 60_000)
const PUSH_RETRY = "PUSH_NOTIFICATION_RETRY"
/** How long Kill Bill's bus keeps polling after a delivery before it sleeps again. */
const BUS_REPOLL_MS = 100
/** Kill Bill's default org.killbill.invoice.maxDailyNumberOfItemsSafetyBound. */
const SAFETY_BOUND = 15
// Kill Bill's built-in AUTO_PAY_OFF control tag definition.
const AUTO_PAY_OFF_TAG_ID = "00000000-0000-0000-0000-000000000001"
/** Kill Bill's built-in AUTO_INVOICING_OFF control tag definition: no invoicing while set. */
const AUTO_INVOICING_OFF_TAG_ID = "00000000-0000-0000-0000-000000000002"
/** Kill Bill's built-in WRITTEN_OFF tag definition: a tagged invoice owes nothing. */
const WRITTEN_OFF_TAG_ID = "00000000-0000-0000-0000-000000000004"
/** A version-4-shaped UUID from 32 opaque characters, as Kill Bill's object ids are UUIDs. */
const uuidFrom = (token: string) => {
  const hex = [...token].map((char) => (char.charCodeAt(0) % 16).toString(16)).join("")
  const variant = ((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
/** Kill Bill prints metaData amounts as BigDecimals of scale 2 ("amount":100.00). */
const AMOUNT = "\u0000amount\u0000"
const withAmount = (fields: Record<string, unknown>, amount: number) =>
  JSON.stringify(fields).replace(JSON.stringify(AMOUNT), amount.toFixed(2))
const wholeSeconds = (instant: string) =>
  new Date(Math.floor(Date.parse(instant) / 1000) * 1000).toISOString()
/** Kill Bill's built-in control tag definitions, by id. */
const TAG_DEFINITION_NAMES: Record<string, string> = {
  "00000000-0000-0000-0000-000000000001": "AUTO_PAY_OFF",
  "00000000-0000-0000-0000-000000000002": "AUTO_INVOICING_OFF",
  "00000000-0000-0000-0000-000000000003": "OVERDUE_ENFORCEMENT_OFF",
  "00000000-0000-0000-0000-000000000004": "WRITTEN_OFF",
  "00000000-0000-0000-0000-000000000005": "MANUAL_PAY",
  "00000000-0000-0000-0000-000000000006": "TEST",
  "00000000-0000-0000-0000-000000000007": "PARTNER",
  "00000000-0000-0000-0000-000000000008": "AUTO_INVOICING_DRAFT",
  "00000000-0000-0000-0000-000000000009": "AUTO_INVOICING_REUSE_DRAFT",
}
const tagMeta = (tagDefinitionId: string) => {
  const name = TAG_DEFINITION_NAMES[tagDefinitionId]
  return name === undefined ? null : JSON.stringify({ tagDefinitionName: name })
}
const money = (value: unknown) => Math.round((Number(value) + Number.EPSILON) * 100) / 100
/**
 * Kill Bill's `pluginProperty=key=value` query parameters (repeatable): the key is what precedes the
 * first `=`, the value the rest (null when there is no `=`).
 */
const pluginPropertiesOf = (url: URL): PluginProperty[] =>
  url.searchParams.getAll("pluginProperty").map((raw) => {
    const at = raw.indexOf("=")
    return at < 0
      ? { key: raw, value: null, isUpdatable: false }
      : { key: raw.slice(0, at), value: raw.slice(at + 1), isUpdatable: false }
  })
const object = (value: unknown): Input =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Input) : {}
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)
/** The next period start: calendar months for month-based plans, years for annual ones. */
const addPeriod = (date: string, intervalDays = 30) => {
  const start = new Date(`${date}T00:00:00.000Z`)
  const months =
    intervalDays >= 365
      ? 12 * Math.round(intervalDays / 365)
      : intervalDays % 30 === 0
        ? intervalDays / 30
        : 0
  if (months === 0) return isoDate(start.getTime() + intervalDays * 86_400_000)
  const target = start.getUTCMonth() + months
  const last = new Date(Date.UTC(start.getUTCFullYear(), target + 1, 0)).getUTCDate()
  return isoDate(Date.UTC(start.getUTCFullYear(), target, Math.min(start.getUTCDate(), last)))
}
/** A catalog phase duration after `date` (calendar months and years clamp to month-end). */
const addDuration = (date: string, duration: { unit: string; number: number }) => {
  if (duration.unit === "DAYS" || duration.unit === "WEEKS")
    return isoDate(
      Date.parse(`${date}T00:00:00.000Z`) +
        duration.number * (duration.unit === "WEEKS" ? 7 : 1) * 86_400_000,
    )
  return addPeriod(date, duration.unit === "YEARS" ? 365 * duration.number : 30 * duration.number)
}
const billingPeriod = (intervalDays?: number) => {
  if (intervalDays === undefined) return "MONTHLY"
  if (intervalDays >= 365) return "ANNUAL"
  return (
    Object.entries(billingPeriodDays).find(
      ([name, days]) => days === intervalDays && name !== "THIRTY_DAYS",
    )?.[0] ?? "MONTHLY"
  )
}
/** The plan's catalog billing period: the uploaded name, else the one its interval implies. */
const planPeriod = (plan?: CatalogPlan) => plan?.billingPeriod ?? billingPeriod(plan?.intervalDays)
/** Calendar months in one period of a month-based plan (1, 3, 6, 12…); 0 for day-based plans. */
const periodMonths = (intervalDays = 30) =>
  intervalDays >= 365
    ? 12 * Math.round(intervalDays / 365)
    : intervalDays % 30 === 0
      ? intervalDays / 30
      : 0
// Mock billing advances by intervalDays, so month-based periods use a 30-day month.
const billingPeriodDays: Record<string, number> = {
  DAILY: 1,
  WEEKLY: 7,
  BIWEEKLY: 14,
  THIRTY_DAYS: 30,
  THIRTY_ONE_DAYS: 31,
  SIXTY_DAYS: 60,
  NINETY_DAYS: 90,
  MONTHLY: 30,
  BIMESTRIAL: 60,
  QUARTERLY: 90,
  TRIANNUAL: 120,
  BIANNUAL: 180,
  ANNUAL: 365,
  SESQUIENNIAL: 540,
  BIENNIAL: 730,
  TRIENNIAL: 1095,
}
const recurringPrice = (phase: string): { amount: number; currency?: string } => {
  const blocks = [...phase.matchAll(/<recurringPrice>\s*([\s\S]*?)\s*<\/recurringPrice>/gi)]
  const block = blocks.at(-1)?.[1] ?? ""
  const prices = [...block.matchAll(/<price>\s*([\s\S]*?)\s*<\/price>/gi)].flatMap((match) => {
    const inner = match[1] ?? ""
    const value = /<value>\s*([\d.]+)\s*<\/value>/i.exec(inner)?.[1]
    if (value === undefined) return []
    const currency = /<currency>\s*([A-Za-z]+)\s*<\/currency>/i.exec(inner)?.[1]?.toUpperCase()
    return [{ amount: money(value), ...(currency ? { currency } : {}) }]
  })
  // CatalogPlan stores one price. Prefer USD, then the first price in the final phase.
  return prices.find((price) => price.currency === "USD") ?? prices[0] ?? { amount: 0 }
}
const tagText = (xml: string, name: string) =>
  new RegExp(`<${name}>\\s*([^<]+?)\\s*</${name}>`, "i").exec(xml)?.[1]
/** The catalog's `<products>`: each product's category and the add-ons it makes available. */
const catalogProducts = (xml: string) => {
  const products = new Map<string, { category: string; available: string[] }>()
  const section = /<products>([\s\S]*?)<\/products>/i.exec(xml)?.[1] ?? ""
  for (const match of section.matchAll(/<product\b([^>]*?)(\/\s*>|>([\s\S]*?)<\/product>)/gi)) {
    const name = /\bname=["']([^"']+)["']/.exec(match[1] ?? "")?.[1]
    if (!name) continue
    const body = match[3] ?? ""
    const available = /<available>([\s\S]*?)<\/available>/i.exec(body)?.[1] ?? ""
    products.set(name, {
      category: tagText(body, "category")?.toUpperCase() ?? "BASE",
      available: [...available.matchAll(/<addonProduct>\s*([^<]+?)\s*<\/addonProduct>/gi)].map(
        (row) => row[1] as string,
      ),
    })
  }
  return products
}
/** A TRIAL initial phase: its duration and fixed price (`<fixedPrice/>` or none meaning 0). */
const trialPhase = (body: string): CatalogPlan["trial"] => {
  const initial = /<initialPhases>([\s\S]*?)<\/initialPhases>/i.exec(body)?.[1] ?? ""
  const phase = /<phase\b[^>]*type=["']TRIAL["'][^>]*>([\s\S]*?)<\/phase>/i.exec(initial)?.[1]
  if (phase === undefined) return undefined
  const unit = tagText(phase, "unit")?.toUpperCase()
  const number = Number(tagText(phase, "number"))
  if (unit !== "DAYS" && unit !== "WEEKS" && unit !== "MONTHS" && unit !== "YEARS") return undefined
  if (!Number.isInteger(number) || number <= 0) return undefined
  // A trial with a recurring charge is not modelled (only free or fixed-price trials are).
  const recurring = /<recurring>([\s\S]*?)<\/recurring>/i.exec(phase)?.[1]
  if (recurring !== undefined && recurringPrice(recurring).amount !== 0) return undefined
  const fixed = /<fixed>([\s\S]*?)<\/fixed>/i.exec(phase)?.[1] ?? ""
  return {
    unit,
    number,
    fixedPrice: recurringPrice(fixed.replace(/fixedPrice/g, "recurringPrice")).amount,
  }
}
const catalogPlans = (xml: string): CatalogPlan[] => {
  const plans: CatalogPlan[] = []
  const products = catalogProducts(xml)
  for (const match of xml.matchAll(/<plan\b([^>]*)>/gi)) {
    const attrs = match[1] ?? ""
    const name = /\bname=["']([^"']+)["']/.exec(attrs)?.[1]
    if (!name) continue
    const selfClosing = /\/\s*$/.test(attrs)
    const start = (match.index ?? 0) + match[0].length
    const end = selfClosing ? start : xml.indexOf("</plan>", start)
    const body = selfClosing || end === -1 ? "" : xml.slice(start, end)
    const phase = /<finalPhase\b[^>]*>([\s\S]*?)<\/finalPhase>/i.exec(body)?.[1] ?? body
    const amountAttr = /\bamount=["']([\d.]+)["']/.exec(attrs)?.[1]
    const priced: { amount: number; currency?: string } =
      amountAttr === undefined ? recurringPrice(phase) : { amount: money(amountAttr) }
    const period = /<billingPeriod>\s*([A-Za-z0-9_]+)\s*<\/billingPeriod>/i.exec(phase)?.[1]
    const intervalDays = period ? billingPeriodDays[period.toUpperCase()] : undefined
    const product = /<product>\s*([^<]+?)\s*<\/product>/i.exec(body)?.[1]
    const productRow = product ? products.get(product) : undefined
    const category = productRow?.category
    const trial = trialPhase(body)
    plans.push({
      name,
      ...(product ? { product } : {}),
      amount: priced.amount,
      ...(priced.currency ? { currency: priced.currency } : {}),
      ...(intervalDays !== undefined
        ? { intervalDays, billingPeriod: (period as string).toUpperCase() }
        : {}),
      ...(category === "ADD_ON" || category === "STANDALONE" ? { productCategory: category } : {}),
      ...(productRow && productRow.available.length > 0
        ? { availableAddons: productRow.available }
        : {}),
      ...(trial ? { trial } : {}),
    })
  }
  return plans
}
/** A catalog `<effectiveDate>` as Kill Bill 0.24.16 reads it back: "2024-01-01T00:00:00.000+00:00". */
const catalogDate = (raw: string) => {
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().replace("Z", "+00:00") : raw
}
const JAVA_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const JAVA_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
]
// java.util.Date#toString in GMT, as Kill Bill prints the catalog input date: "Thu Nov 05 22:29:00 GMT 2026".
const javaDate = (ms: number) => {
  const date = new Date(ms)
  const two = (n: number) => String(n).padStart(2, "0")
  return `${JAVA_DAYS[date.getUTCDay()]} ${JAVA_MONTHS[date.getUTCMonth()]} ${two(date.getUTCDate())} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} GMT ${date.getUTCFullYear()}`
}
const FIXED_OFFSET = /^([+-])(\d{2}):(\d{2})$/
// Kill Bill 0.24 DateTimeZone.forID: omitted means UTC; otherwise a fixed offset or an IANA id.
const clockZone = (raw: string | null) => {
  if (raw == null || raw === "UTC") return "UTC"
  if (/^[+-](?:0\d|1\d|2[0-3]):[0-5]\d$/.test(raw)) return raw
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw }).format(0)
    return raw
  } catch {
    return undefined
  }
}
const localDateInZone = (ms: number, timeZone: string) => {
  const offset = FIXED_OFFSET.exec(timeZone)
  if (offset) {
    const sign = offset[1] === "-" ? -1 : 1
    const minutes = sign * (Number(offset[2]) * 60 + Number(offset[3]))
    return new Date(ms + minutes * 60_000).toISOString().slice(0, 10)
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms))
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value
  return `${value("year")}-${value("month")}-${value("day")}`
}
const clockJson = (ms: number, timeZone: string) => ({
  currentUtcTime: new Date(ms).toISOString(),
  timeZone,
  localDate: localDateInZone(ms, timeZone),
})

/** Whether the latest state of any service blocks billing or entitlement on `date`. */
const blockedOn = (states: BlockingState[], date: string, kind: "billing" | "entitlement") => {
  const services = new Map<string, BlockingState>()
  for (const entry of states) {
    const previous = services.get(entry.service)
    if (entry.effectiveDate <= date && (!previous || entry.effectiveDate >= previous.effectiveDate))
      services.set(entry.service, entry)
  }
  return [...services.values()].some((entry) =>
    kind === "billing" ? entry.isBlockBilling : entry.isBlockEntitlement === true,
  )
}
/** Kill Bill 0.24.10 `OverdueWrapper.CLEAR_STATE_NAME`. Not a name from overdue.xml. */
const CLEAR_OVERDUE_STATE = "__KILLBILL__CLEAR__OVERDUE_STATE__"
/** Default `timeSinceEarliestUnpaidInvoiceEqualsOrExceeds` for the single non-clear state. */
const OVERDUE_UNPAID_INVOICE_DAYS = 1

export class KillBillAPI {
  /**
   * The audit columns and requested audit level of the request being handled. Each request runs on
   * its own Object.create(this) view that sets this, so overlapping requests keep their own.
   */
  private requestAudit: RequestAudit | undefined
  readonly state: KillBillState
  private readonly sqlite
  private readonly namespace: string
  private readonly baseNow: () => number
  private readonly username: string
  private readonly password: string
  private readonly tenantKey: string
  private readonly tenantSecret: string
  /**
   * Push notifications are delivered after the request that raised them, in order per account and
   * callback, each `notificationDelayMs` after its event (delays never add up). Every per-request
   * view shares this object, so chains are replaced inside it, never on `this`.
   */
  private readonly outbox: {
    chains: Map<string, Promise<void>>
    queued: Set<string>
    /** Deliveries in progress, and when the last one ended: the bus is polling while either. */
    delivering: number
    lastDeliveryEnd: number
  } = { chains: new Map(), queued: new Set(), delivering: 0, lastDeliveryEnd: 0 }
  constructor(private readonly options: KillBillAPIOptions = {}) {
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? KILL_BILL_NAMESPACE
    this.baseNow = options.now ?? Date.now
    this.username = options.username ?? "admin"
    this.password = options.password ?? "password"
    this.tenantKey = options.tenantKey ?? "bob"
    this.tenantSecret = options.tenantSecret ?? "lazar"
    this.state = new KillBillState(this.sqlite, this.namespace)
    this.seed()
  }
  private seed() {
    if (!this.state.settings.has("settings"))
      this.state.settings.insert("settings", { declineNext: false, pendingNext: false })
    for (const plan of this.options.plans ?? [
      { name: "standard-monthly", amount: 100, currency: "USD", intervalDays: 30 },
    ])
      this.state.plans.insert(plan.name, plan)
    if (!this.tenantByApiKey(this.tenantKey))
      this.state.tenants.insert(DEFAULT_TENANT_ID, {
        tenantId: DEFAULT_TENANT_ID,
        externalKey: this.tenantKey,
        apiKey: this.tenantKey,
        apiSecret: this.tenantSecret,
        callbacks: [],
      })
  }
  /**
   * A Kill Bill object id: a UUID minted from the namespace's id sequence for `kind`, so the same
   * requests mint the same ids (and a different idBase different ones).
   */
  newId(kind: string) {
    return uuidFrom(this.state.ids.next(kind, 32).slice(kind.length))
  }
  async reset() {
    clearNamespace(this.sqlite, this.namespace)
    this.seed()
  }
  now() {
    return this.state.settings.get("settings")?.clockMs ?? this.baseNow()
  }
  private json(body: unknown, status = 200, headers: HeadersInit = {}) {
    return Response.json(body, {
      status,
      headers: { "x-killbill-request-id": this.newId("req-"), ...headers },
    })
  }
  private empty(status = 204, headers: HeadersInit = {}) {
    return new Response(null, { status, headers })
  }
  /** Kill Bill answers some 404s with no entity, so Tomcat 9.0.98 renders its own error page. */
  private tomcatNotFound() {
    return new Response(TOMCAT_404, {
      status: 404,
      headers: { "content-type": "text/html;charset=utf-8" },
    })
  }
  private problem(status: number, code: string, message: string) {
    return this.json(
      { className: "org.killbill.billing.util.api.KillBillException", code, message },
      status,
    )
  }
  /** Kill Bill 0.24.16's 404 for an id it does not hold ("Object id=… type=ACCOUNT doesn't exist!"). */
  private objectDoesNotExist(type: "ACCOUNT" | "SUBSCRIPTION" | "INVOICE" | "BUNDLE", id: string) {
    return this.javaException(
      404,
      "org.killbill.billing.util.callcontext.InternalCallContextFactory$ObjectDoesNotExist",
      null,
      `Object id=${id} type=${type} doesn't exist!`,
    )
  }
  private accountKeyNotFound(externalKey: string) {
    return this.javaException(
      404,
      "org.killbill.billing.account.api.AccountApiException",
      3003,
      `Account does not exist for key ${externalKey}`,
    )
  }
  // Kill Bill 0.24.16 serializes an uncaught Java exception with its class, code and cause.
  private javaException(
    status: number,
    className: string,
    code: number | null,
    message: string,
    cause?: { className: string; message: string },
  ) {
    return this.json(
      {
        className,
        code,
        message,
        causeClassName: cause?.className ?? null,
        causeMessage: cause?.message ?? null,
        stackTrace: [],
      },
      status,
    )
  }
  /**
   * Kill Bill 0.24.16 SubscriptionMetadata: REQUESTED when the change is asked for, EFFECTIVE when
   * it takes effect (issue #739, measured with a callback).
   */
  private subscriptionMeta(subscription: Subscription, actionType: "REQUESTED" | "EFFECTIVE") {
    return JSON.stringify({
      actionType,
      bundleExternalKey:
        this.state.bundles.get(subscription.bundleId)?.externalKey ?? subscription.bundleId,
      subscriptionChangeUndo: false,
    })
  }
  private async notifySubscription(
    eventType: string,
    subscription: Subscription,
    tenantId: string,
    actionType: "REQUESTED" | "EFFECTIVE",
  ) {
    await this.emit(
      eventType,
      "SUBSCRIPTION",
      subscription.subscriptionId,
      subscription.accountId,
      tenantId,
      this.subscriptionMeta(subscription, actionType),
    )
  }
  /** Kill Bill 0.24.16 PaymentMetadata for PAYMENT_* notifications. */
  private paymentMeta(transaction: Transaction) {
    return withAmount(
      {
        paymentTransactionId: transaction.transactionId,
        amount: AMOUNT,
        currency: transaction.currency,
        status: transaction.status,
        transactionType: transaction.transactionType,
        effectiveDate: wholeSeconds(transaction.effectiveDate),
      },
      transaction.amount,
    )
  }
  /** Kill Bill 0.24.16 InvoicePaymentMetadata for INVOICE_PAYMENT_* notifications. */
  private invoicePaymentMeta(payment: Payment, transaction: Transaction) {
    return withAmount(
      {
        paymentId: payment.paymentId,
        paymentAttemptId:
          payment.paymentAttempts.find((row) => row.transactionId === transaction.transactionId)
            ?.paymentAttemptId ?? null,
        invoicePaymentType: "ATTEMPT",
        paymentDate: wholeSeconds(transaction.effectiveDate),
        amount: AMOUNT,
        currency: transaction.currency,
        linkedInvoicePaymentId: null,
        paymentCookieId: transaction.transactionId,
        processedCurrency: transaction.currency,
      },
      transaction.amount,
    )
  }
  private async emit(
    eventType: string,
    objectType: string,
    objectId: string,
    accountId: string | undefined,
    tenantId: string,
    metaData: string | null = null,
  ) {
    this.options.onEvent?.({
      eventType,
      objectType,
      objectId,
      ...(accountId ? { accountId } : {}),
      metaData,
      sequence:
        this.state.audits.list().length +
        this.state.invoices.list().length +
        this.state.payments.list().length +
        1,
      effectiveDate: new Date(this.now()).toISOString(),
    })
    const callbacks = this.state.tenants.get(tenantId)?.callbacks ?? []
    if (callbacks.length === 0) return
    // Kill Bill 0.24.16 posts NotificationJson from its bus after the request has answered (2–3 s
    // later), in order, and GET /test/queues waits for it.
    const body = JSON.stringify({
      eventType,
      accountId: accountId ?? null,
      objectType,
      objectId,
      metaData,
    })
    // Kill Bill's bus polls again as soon as it has delivered, and sleeps when it finds nothing:
    // an event raised during or right after a delivery (a payment the callback made) goes out at
    // once (~70 ms, measured), one raised while it sleeps waits for its next poll (2–3 s).
    const polling =
      this.outbox.delivering > 0 || Date.now() - this.outbox.lastDeliveryEnd < BUS_REPOLL_MS
    for (const url of callbacks) {
      const id = this.state.ids.next("push-", 24)
      this.state.busEvents.insert(id, { id, eventType, delivery: { url, body, attempts: 0 } })
      this.queueDelivery(id, polling ? 0 : (this.options.notificationDelayMs ?? 2000))
    }
  }
  private queueDelivery(id: string, delayMs: number) {
    if (this.outbox.queued.has(id)) return
    const delivery = (this.state.busEvents.get(id) ?? this.state.notifications.get(id))?.delivery
    if (!delivery) return
    this.outbox.queued.add(id)
    const accountId = (JSON.parse(delivery.body) as { accountId?: string | null }).accountId
    const key = `${delivery.url} ${accountId ?? ""}`
    const due = Date.now() + delayMs
    const chain = (this.outbox.chains.get(key) ?? Promise.resolve())
      .then(() => new Promise((resolve) => setTimeout(resolve, Math.max(0, due - Date.now()))))
      .then(async () => {
        this.outbox.delivering += 1
        try {
          await this.deliver(id)
        } finally {
          this.outbox.delivering -= 1
          this.outbox.lastDeliveryEnd = Date.now()
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.outbox.queued.delete(id)
        if (this.outbox.chains.get(key) === chain) this.outbox.chains.delete(key)
      })
    this.outbox.chains.set(key, chain)
  }
  /**
   * One delivery attempt. A 2xx answer ends it; anything else (or no answer) is retried on Kill
   * Bill's schedule, when the clock reaches it (a clock move, or the next request).
   */
  private async deliver(id: string) {
    const queued = this.state.busEvents.get(id) ?? this.state.notifications.get(id)
    const delivery = queued?.delivery
    if (!delivery) return
    let delivered = false
    try {
      const response = await (this.options.fetch ?? fetch)(
        new Request(delivery.url, {
          method: "POST",
          headers: {
            "user-agent": "KillBill/1.0",
            "content-type": "application/json; charset=UTF-8",
          },
          body: delivery.body,
        }),
      )
      delivered = response.ok
      await response.body?.cancel()
    } catch {
      delivered = false
    }
    this.state.busEvents.delete(id)
    this.state.notifications.delete(id)
    const delay = NOTIFICATION_RETRY_MS[delivery.attempts]
    if (delivered || delay === undefined) return
    this.state.notifications.insert(id, {
      id,
      kind: PUSH_RETRY,
      effectiveDate: new Date(this.now() + delay).toISOString(),
      delivery: { ...delivery, attempts: delivery.attempts + 1 },
    })
  }
  /**
   * Retries whose time the clock has reached are delivered now, in order, and so is any first
   * delivery not yet on its way (one restored from a snapshot).
   */
  private retryDueNotifications() {
    for (const { value } of this.state.busEvents.list({
      order: "oldest",
      where: (row) => row.delivery !== undefined,
    }))
      this.queueDelivery(value.id, 0)
    const now = this.now()
    for (const { value } of this.state.notifications.list({
      order: "oldest",
      where: (row) => row.kind === PUSH_RETRY && Date.parse(row.effectiveDate) <= now,
    }))
      this.queueDelivery(value.id, 0)
  }
  private audit(request: Request, objectType: string, objectId: string) {
    const createdBy = request.headers.get("x-killbill-createdby") ?? "mockingbird"
    const id = this.state.ids.next("audit-", 24)
    this.state.audits.insert(id, {
      id,
      objectType,
      objectId,
      createdBy,
      ...(request.headers.get("x-killbill-reason")
        ? { reason: request.headers.get("x-killbill-reason") as string }
        : {}),
      ...(request.headers.get("x-killbill-comment")
        ? { comment: request.headers.get("x-killbill-comment") as string }
        : {}),
      createdAt: new Date(this.now()).toISOString(),
    })
  }
  private basicAuthorized(request: Request) {
    const expected = `Basic ${btoa(`${this.username}:${this.password}`)}`
    return request.headers.get("authorization") === expected
  }
  private tenantByApiKey(apiKey: string) {
    return this.state.tenants
      .list({ where: (tenant) => tenant.apiKey === apiKey })
      .map(({ value }) => value)[0]
  }
  private defaultPaymentMethod(accountId: string) {
    return this.state.methods
      .list({ where: (method) => method.accountId === accountId && method.isDefault })
      .map(({ value }) => value)[0]
  }
  // Kill Bill 0.24 creates or reuses __EXTERNAL_PAYMENT__ and does not call a gateway.
  private externalPaymentMethod(accountId: string) {
    const existing = this.state.methods
      .list({
        where: (method) =>
          method.accountId === accountId && method.pluginName === "__EXTERNAL_PAYMENT__",
      })
      .map(({ value }) => value)[0]
    if (existing) return existing
    const paymentMethodId = this.newId("pm-")
    const method: PaymentMethod = {
      paymentMethodId,
      accountId,
      externalKey: this.newId("pm-key-"),
      pluginName: "__EXTERNAL_PAYMENT__",
      isDefault: false,
    }
    this.state.methods.insert(paymentMethodId, method)
    return method
  }
  private autoPayOff(accountId: string) {
    return this.state.tags.get(`${accountId}\0${AUTO_PAY_OFF_TAG_ID}`) !== undefined
  }
  private autoInvoicingOff(accountId: string) {
    return this.state.tags.get(`${accountId}\0${AUTO_INVOICING_OFF_TAG_ID}`) !== undefined
  }
  private invoicePayment(
    payment: Payment,
    targetInvoiceId: string | null = payment.invoiceId ?? null,
  ) {
    return { ...this.paymentJson(payment), targetInvoiceId }
  }
  /** Kill Bill's internal tenant record id: the tenant's creation order. */
  private tenantRecordId(tenantId: string) {
    const index = this.state.tenants
      .list({ order: "oldest" })
      .findIndex(({ value }) => value.tenantId === tenantId)
    return index + 1
  }
  private authenticatedTenant(request: Request) {
    const apiKey = request.headers.get("x-killbill-apikey")
    const apiSecret = request.headers.get("x-killbill-apisecret")
    if (!apiKey || !apiSecret) return undefined
    const tenant = this.tenantByApiKey(apiKey)
    if (!tenant || tenant.apiSecret !== apiSecret) return undefined
    return tenant
  }
  private account(id: string, tenantId: string) {
    const found = this.state.accounts.get(id)
    return found?.tenantId === tenantId ? found : undefined
  }
  private byExternal(key: string, tenantId: string) {
    return this.state.accounts
      .list({ where: (account) => account.externalKey === key && account.tenantId === tenantId })
      .map(({ value }) => value)[0]
  }
  /** Kill Bill 0.24.16 AccountJson fields a client did not set, as null (or their defaults). */
  private accountDefaults(account: Account) {
    return {
      auditLogs: [],
      address1: null,
      address2: null,
      billCycleDayLocal: 0,
      city: null,
      company: null,
      country: null,
      email: null,
      firstNameLength: null,
      isMigrated: null,
      isPaymentDelegatedToParent: false,
      locale: null,
      notes: null,
      parentAccountId: null,
      paymentMethodId: this.defaultPaymentMethod(account.accountId)?.paymentMethodId ?? null,
      phone: null,
      postalCode: null,
      state: null,
    }
  }
  /** The account credit (CBA): the creditAdj of its committed invoices. */
  private accountCredit(accountId: string) {
    return money(
      this.state.invoices
        .list({ where: (i) => i.accountId === accountId && i.status === "COMMITTED" })
        .reduce((sum, row) => sum + row.value.creditAdj, 0),
    )
  }
  private publicAccount(account: Account) {
    const { tenantId: _tenantId, ...rest } = account
    return {
      ...this.accountDefaults(account),
      ...rest,
      // Kill Bill 0.24.16: open balance minus the credit (25 of credit reads -25 / CBA 25).
      accountBalance: money(
        this.state.invoices
          .list({ where: (i) => i.accountId === account.accountId && i.status === "COMMITTED" })
          .reduce((sum, row) => sum + this.owed(row.value), 0) -
          this.accountCredit(account.accountId),
      ),
      accountCBA: this.accountCredit(account.accountId),
    }
  }

  private paginate(
    request: Request,
    url: URL,
    resource: "accounts" | "invoices",
    tenantId: string,
  ): Response {
    const integer = (name: string, fallback: number) => {
      const raw = url.searchParams.get(name)
      if (raw === null) return fallback
      if (!/^[+-]?\d+$/.test(raw)) return undefined
      const value = Number(raw)
      return Number.isSafeInteger(value) ? value : undefined
    }
    const offset = integer("offset", 0)
    const limit = integer("limit", 100)
    if (offset === undefined || offset < 0 || limit === undefined)
      return this.problem(
        400,
        "INVALID_PAGINATION",
        "offset must be a nonnegative integer and limit must be an integer",
      )
    const size = Math.abs(limit)
    const accounts = this.state.accounts
      .list({ order: "oldest", where: (row) => row.tenantId === tenantId })
      .map((row) => row.value)
    const accountIds = new Set(accounts.map((row) => row.accountId))
    const rows =
      resource === "accounts"
        ? accounts
        : this.state.invoices
            .list({ where: (row) => accountIds.has(row.accountId) })
            .map((row) => row.value)
            .sort((a, b) => Number(a.invoiceNumber) - Number(b.invoiceNumber))
    if (limit < 0) rows.reverse()
    const total = rows.length
    const headers: Record<string, string> = {
      "x-killbill-pagination-currentoffset": String(offset),
      "x-killbill-pagination-totalnbrecords": String(total),
      "x-killbill-pagination-maxnbrecords": String(total),
    }
    if (offset + size < total) {
      const next = new URL(url)
      const namespace = request.headers.get("x-mockingbird-namespace")
      if (namespace && namespace !== "default")
        next.pathname = `${this.options.adminPrefix ?? "/__admin"}/ns/${encodeURIComponent(namespace)}${url.pathname}`
      next.searchParams.set("offset", String(offset + size))
      next.searchParams.set("limit", String(limit))
      headers["x-killbill-pagination-nextoffset"] = String(offset + size)
      headers["x-killbill-pagination-nextpageuri"] = next.href
    }
    const values = rows.slice(offset, offset + size).map((row) => {
      // Kill Bill 0.24.16 pages invoices without their components (amounts zero, no items).
      if (resource === "invoices") return this.invoiceJson(row as Invoice, false)
      const account = row as Account
      const both = url.searchParams.get("accountWithBalanceAndCBA") === "true"
      const balance = both || url.searchParams.get("accountWithBalance") === "true"
      const { tenantId: _tenantId, ...stored } = account
      const publicRow = balance
        ? this.publicAccount(account)
        : { ...this.accountDefaults(account), ...stored }
      return {
        ...publicRow,
        accountBalance: balance ? publicRow.accountBalance : null,
        accountCBA: both ? publicRow.accountCBA : null,
      }
    })
    return this.json(values, 200, headers)
  }
  private plan(name: string) {
    return this.state.plans.get(name)
  }
  /** The account's bundle keyed `externalKey` that still has an active base subscription. */
  private activeBundle(accountId: string, externalKey: string) {
    const today = isoDate(this.now())
    for (const { value: bundle } of this.state.bundles.list({
      order: "oldest",
      where: (row) => row.accountId === accountId && row.externalKey === externalKey,
    })) {
      for (const id of bundle.subscriptions) {
        const subscription = this.state.subscriptions.get(id)
        const plan = subscription ? this.plan(subscription.planName) : undefined
        if (!subscription || !plan || (plan.productCategory ?? "BASE") !== "BASE") continue
        const cancelled =
          subscription.cancelledDate !== undefined && subscription.cancelledDate <= today
        if (!cancelled) return { bundle, base: plan }
      }
    }
    return undefined
  }
  /**
   * Kill Bill 0.24 CatalogJson: a list of versions, plans nested on their products. The emulator
   * keeps one merged version named and dated after the tenant's latest upload (issue #742).
   */
  private catalogJson(tenantId: string) {
    const uploaded = this.state.catalogVersions.get(tenantId)
    // After an upload, the tenant's catalog is what it uploaded. Kill Bill 0.24.16 lists products,
    // their plans and the price list's plans by name (parity scenario bundle-keys-tags-fields).
    const plans = (
      uploaded?.plans
        ? uploaded.plans.flatMap((name) => this.state.plans.get(name) ?? [])
        : this.state.plans.list({ order: "oldest" }).map(({ value }) => value)
    ).sort((a, b) => a.name.localeCompare(b.name))
    const currencies = uploaded?.currencies?.length
      ? uploaded.currencies
      : [...new Set(plans.map((plan) => plan.currency ?? "USD"))]
    const productNames = [...new Set(plans.map((plan) => plan.product ?? plan.name))].sort()
    const phase = (
      type: string,
      prices: Array<{ currency: string; value: number }>,
      duration: { unit: string; number: number },
    ) => ({ type, prices, fixedPrices: [], duration, usages: [] })
    return [
      {
        name: uploaded?.name ?? "default",
        effectiveDate: uploaded?.effectiveDate
          ? catalogDate(uploaded.effectiveDate)
          : new Date(this.now()).toISOString(),
        currencies: currencies.length > 0 ? currencies : ["USD"],
        units: [],
        products: productNames.map((productName) => {
          const productPlans = plans.filter((plan) => (plan.product ?? plan.name) === productName)
          const first = productPlans[0]
          return {
            type: first?.productCategory ?? "BASE",
            name: productName,
            prettyName: productName,
            plans: productPlans.map((plan) => ({
              name: plan.name,
              prettyName: plan.name,
              recurringBillingMode: uploaded?.recurringBillingMode ?? "IN_ADVANCE",
              billingPeriod: planPeriod(plan),
              phases: [
                ...(plan.trial
                  ? [phase("TRIAL", [], { unit: plan.trial.unit, number: plan.trial.number })]
                  : []),
                phase("EVERGREEN", [{ currency: plan.currency ?? "USD", value: plan.amount }], {
                  unit: "UNLIMITED",
                  number: -1,
                }),
              ],
            })),
            included: [],
            available: first?.availableAddons ?? [],
          }
        }),
        priceLists: [{ name: "DEFAULT", plans: plans.map((plan) => plan.name) }],
      },
    ]
  }
  private location(request: Request, path: string) {
    return new URL(path, request.url).toString()
  }
  /** A stop day as Kill Bill reports it: the cancel instant on the day it ran, else that day. */
  private stopInstant(subscription: Subscription, day: string | undefined) {
    if (day === undefined) return null
    const at = subscription.cancelledAt
    return at && at.slice(0, 10) === day ? at : `${day}T00:00:00.000Z`
  }
  /**
   * DELETE /1.0/kb/subscriptions/{id} (Kill Bill 0.24.16, parity scenario `cancel-variants`).
   * Entitlement stops at the period end (entitlementPolicy END_OF_TERM), now (IMMEDIATE), else on
   * requestedDate or now. Billing stops at the period end (billingPolicy END_OF_TERM, and the
   * catalog default), now (IMMEDIATE), or on requestedDate with useRequestedDateForBilling. Billing
   * that stops inside a billed period credits its unused share: a REPAIR_ADJ invoice whose
   * CBA_ADJ lands as account credit. A requested instant before the subscription started is
   * EntitlementApiException 1001.
   */
  private async cancelSubscription(subscription: Subscription, url: URL, tenantId: string) {
    const now = this.now()
    const today = isoDate(now)
    const requested = url.searchParams.get("requestedDate") ?? undefined
    const requestedDay = requested?.slice(0, 10)
    if (
      requested?.includes("T") &&
      subscription.createdAt &&
      Date.parse(requested) < Date.parse(subscription.createdAt)
    )
      return this.javaException(
        400,
        "org.killbill.billing.entitlement.api.EntitlementApiException",
        1001,
        `Requested date ${requested} is not allowed to be prior to the previous transition ${new Date(Math.floor(Date.parse(subscription.createdAt) / 1000) * 1000).toISOString()}`,
      )
    const entitlementPolicy = url.searchParams.get("entitlementPolicy")
    const billingPolicy = url.searchParams.get("billingPolicy")
    const useRequested = url.searchParams.get("useRequestedDateForBilling") === "true"
    const periodEnd = subscription.chargedThroughDate ?? subscription.startDate
    const entitlementStop =
      entitlementPolicy === "END_OF_TERM"
        ? periodEnd
        : entitlementPolicy === "IMMEDIATE"
          ? today
          : (requestedDay ?? today)
    const billingStop =
      billingPolicy === "END_OF_TERM"
        ? periodEnd
        : billingPolicy === "IMMEDIATE"
          ? today
          : useRequested && requestedDay
            ? requestedDay
            : periodEnd
    const next: Subscription = {
      ...subscription,
      state:
        entitlementStop <= today && subscription.startDate <= today
          ? "CANCELLED"
          : subscription.state,
      cancelledDate: entitlementStop,
      billingEndDate: billingStop,
      cancelledAt: new Date(now).toISOString(),
      billingStopFirst: billingPolicy === null && useRequested && requested?.includes("T") === true,
      // Kill Bill 0.24.16 drops a plan change scheduled on or after the cancellation (parity
      // scenario change-end-of-term).
      planChanges: (subscription.planChanges ?? []).filter(
        (row) => row.applied || row.effectiveDate < entitlementStop,
      ),
    }
    if (subscription.pendingChangePlan !== undefined && billingStop <= periodEnd)
      delete next.pendingChangePlan
    this.state.subscriptions.insert(subscription.subscriptionId, next)
    await this.notifySubscriptionCancel(subscription, tenantId)
    if (billingStop < periodEnd) await this.repairUnusedPeriod(subscription, billingStop, tenantId)
    return undefined
  }
  /**
   * What a billed item is still worth: its amount less the item adjustments linked to it. Kill Bill
   * 0.24.16 repairs from this (100 adjusted by 15 repairs 85; parity scenario
   * cancel-after-item-adjust).
   */
  private netItemAmount(item: InvoiceItem) {
    const adjusted = (this.state.invoices.get(item.invoiceId)?.items ?? [])
      .filter(
        (row) => row.itemType === "ITEM_ADJ" && row.linkedInvoiceItemId === item.invoiceItemId,
      )
      .reduce((sum, row) => sum + row.amount, 0)
    return money(item.amount + adjusted)
  }
  /** Credit the unused share of the billed period that billing stops inside (REPAIR_ADJ + CBA_ADJ). */
  private async repairUnusedPeriod(subscription: Subscription, stop: string, tenantId: string) {
    const item = this.state.invoices
      .list({
        where: (row) => row.accountId === subscription.accountId && row.status === "COMMITTED",
      })
      .flatMap(({ value }) => value.items)
      .filter(
        (row) =>
          row.itemType === "RECURRING" &&
          row.subscriptionId === subscription.subscriptionId &&
          row.startDate <= stop &&
          typeof row.endDate === "string" &&
          stop < (row.endDate as string),
      )
      .at(-1)
    if (!item) return
    const end = item.endDate as string
    const share =
      (Date.parse(end) - Date.parse(stop)) / (Date.parse(end) - Date.parse(item.startDate))
    const credit = money(this.netItemAmount(item) * share)
    if (credit <= 0) return
    await this.createInvoice(
      subscription.accountId,
      tenantId,
      [
        {
          itemType: "REPAIR_ADJ",
          amount: -credit,
          startDate: stop,
          endDate: end,
          linkedInvoiceItemId: item.invoiceItemId,
          description: "Adjustment (subscription change)",
        },
        {
          itemType: "CBA_ADJ",
          amount: credit,
          startDate: stop,
          endDate: stop,
          description: "Adjustment (account credit)",
        },
      ],
      "Repair",
      { useCredit: false },
    )
  }
  /** Kill Bill 0.24.16 SubscriptionJson, including its entitlement, billing and blocking events. */
  private subscriptionJson(subscription: Subscription) {
    const {
      blockingStates: _blockingStates,
      bcdEffectiveFromDate: _bcd,
      bcdChanges: _bcdChanges,
      createdAt: _createdAt,
      cancelledAt: _cancelledAt,
      billingStopFirst: _billingStopFirst,
      billingPausedFrom: _billingPausedFrom,
      planChanges: _planChanges,
      billingAnchorDate: _billingAnchorDate,
      pendingChangePlan: _pendingChangePlan,
      trialEndDate: _trialEndDate,
      trialInvoiced: _trialInvoiced,
      ...stored
    } = subscription
    const plan = this.plan(subscription.planName)
    const period = planPeriod(plan)
    const product = plan?.product ?? subscription.planName
    const startedAt =
      subscription.createdAt && subscription.createdAt.slice(0, 10) === subscription.startDate
        ? subscription.createdAt
        : `${subscription.startDate}T00:00:00.000Z`
    const changes = subscription.planChanges ?? []
    const changeInstant = (change: (typeof changes)[number]) =>
      change.immediate ? change.createdAt : `${change.effectiveDate}T00:00:00.000Z`
    // Each event reports the plan in effect when it happens.
    const planAt = (instant: string) =>
      changes.filter((change) => changeInstant(change) <= instant).at(-1)?.planName ??
      changes[0]?.fromPlanName ??
      subscription.planName
    // A TRIAL phase ends trialEndDate at the start's time of day (Kill Bill 0.24.16, issue #739).
    const trialEnd = subscription.trialEndDate
      ? `${subscription.trialEndDate}${startedAt.slice(10)}`
      : undefined
    const inTrial = (instant: string) => trialEnd !== undefined && instant < trialEnd
    const event = (
      eventId: string,
      eventType: string,
      effectiveDate: string,
      serviceName: string,
      serviceStateName: string,
      blocked: { billing: boolean; entitlement: boolean },
      planName = planAt(effectiveDate),
      phase = `${planName}-${inTrial(effectiveDate) ? "trial" : "evergreen"}`,
    ) => {
      const eventPlan = this.plan(planName)
      return {
        auditLogs: [],
        billingPeriod: planPeriod(eventPlan),
        catalogEffectiveDate: startedAt,
        effectiveDate,
        eventId,
        eventType,
        isBlockedBilling: blocked.billing,
        isBlockedEntitlement: blocked.entitlement,
        phase,
        plan: planName,
        priceList: "DEFAULT",
        product: eventPlan?.product ?? planName,
        serviceName,
        serviceStateName,
      }
    }
    const events = [
      event(
        `${subscription.subscriptionId}-ent`,
        "START_ENTITLEMENT",
        startedAt,
        "entitlement-service",
        "ENT_STARTED",
        { billing: false, entitlement: false },
      ),
      event(
        `${subscription.subscriptionId}-bil`,
        "START_BILLING",
        startedAt,
        "billing-service",
        "START_BILLING",
        { billing: false, entitlement: false },
      ),
    ]
    if (trialEnd !== undefined)
      events.push(
        event(
          `${subscription.subscriptionId}-phase`,
          "PHASE",
          trialEnd,
          "entitlement+billing-service",
          "PHASE",
          { billing: false, entitlement: false },
        ),
      )
    for (const [index, change] of changes.entries())
      events.push(
        event(
          `${subscription.subscriptionId}-chg-${index}`,
          "CHANGE",
          changeInstant(change),
          "entitlement+billing-service",
          "CHANGE",
          { billing: false, entitlement: false },
          change.planName,
        ),
      )
    // Blocking states take effect in effective-date order, whatever order they were added in.
    const blocking = [...(subscription.blockingStates ?? [])].sort((a, b) =>
      a.effectiveDate.localeCompare(b.effectiveDate),
    )
    blocking.forEach((state, index) => {
      const at =
        state.requested || !state.createdAt
          ? `${state.effectiveDate}T00:00:00.000Z`
          : state.createdAt
      const blocked = {
        billing: state.isBlockBilling,
        entitlement: state.isBlockEntitlement === true,
      }
      const id = `${subscription.subscriptionId}-blk-${index}`
      // Kill Bill reports one event per service a blocking state starts or stops blocking.
      const previous = blocking
        .slice(0, index)
        .filter((entry) => entry.service === state.service)
        .at(-1)
      const was = {
        billing: previous?.isBlockBilling === true,
        entitlement: previous?.isBlockEntitlement === true,
      }
      if (blocked.entitlement !== was.entitlement)
        events.push(
          event(
            id,
            blocked.entitlement ? "PAUSE_ENTITLEMENT" : "RESUME_ENTITLEMENT",
            at,
            state.service,
            state.stateName,
            blocked,
          ),
        )
      if (blocked.billing !== was.billing)
        events.push(
          event(
            id,
            blocked.billing ? "PAUSE_BILLING" : "RESUME_BILLING",
            at,
            state.service,
            state.stateName,
            blocked,
          ),
        )
      if (blocked.billing === was.billing && blocked.entitlement === was.entitlement)
        events.push(event(id, "SERVICE_STATE_CHANGE", at, state.service, state.stateName, blocked))
    })
    const stops: Array<[string, ReturnType<typeof event>]> = []
    if (subscription.cancelledDate !== undefined)
      stops.push([
        `${subscription.cancelledDate}${subscription.billingStopFirst ? "1" : "0"}`,
        event(
          `${subscription.subscriptionId}-stop-ent`,
          "STOP_ENTITLEMENT",
          this.stopInstant(subscription, subscription.cancelledDate) as string,
          "entitlement-service",
          "ENT_CANCELLED",
          { billing: false, entitlement: true },
        ),
      ])
    if (subscription.billingEndDate !== undefined)
      stops.push([
        `${subscription.billingEndDate}${subscription.billingStopFirst ? "0" : "1"}`,
        event(
          `${subscription.subscriptionId}-stop-bil`,
          "STOP_BILLING",
          this.stopInstant(subscription, subscription.billingEndDate) as string,
          "billing-service",
          "STOP_BILLING",
          { billing: false, entitlement: false },
        ),
      ])
    // Kill Bill 0.24.16 lists the start events first and the stop events last (also for a
    // subscription cancelled before it starts), and plan changes and blocking states between
    // them by effective date.
    const [startEntitlement, startBilling, ...between] = events
    between.sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
    events.splice(
      0,
      events.length,
      ...[startEntitlement, startBilling, ...between].filter((e) => e !== undefined),
    )
    events.push(...stops.sort(([a], [b]) => a.localeCompare(b)).map(([, stop]) => stop))
    const today = isoDate(this.now())
    const entitlementBlocked = this.subscriptionBlocked(subscription, today, "entitlement")
    return {
      auditLogs: [],
      ...stored,
      billCycleDayLocal: this.reportedBillingDay(subscription),
      billingEndDate: this.stopInstant(subscription, subscription.billingEndDate),
      billingPeriod: period,
      billingStartDate: startedAt,
      bundleExternalKey:
        this.state.bundles.get(subscription.bundleId)?.externalKey ?? subscription.bundleId,
      cancelledDate: this.stopInstant(subscription, subscription.cancelledDate),
      chargedThroughDate: subscription.chargedThroughDate ?? null,
      events,
      priceList: "DEFAULT",
      priceOverrides: subscription.priceOverrides ?? null,
      // Kill Bill 0.24.16 lists the price of every plan the subscription has had or is changing
      // to, in order (parity scenarios change-*).
      prices: [changes[0]?.fromPlanName ?? subscription.planName, ...changes.map((c) => c.planName)]
        .filter((planName, index, all) => index === 0 || planName !== all[index - 1])
        .flatMap((planName) => {
          const pricePlan = this.plan(planName)
          const evergreen = {
            fixedPrice: null,
            phaseName: `${planName}-evergreen`,
            phaseType: pricePlan?.trial ? "EVERGREEN" : subscription.phaseType,
            planName,
            recurringPrice: pricePlan ? this.recurringAmount(subscription, pricePlan) : null,
            usagePrices: [],
          }
          if (!pricePlan?.trial) return [evergreen]
          const trial = {
            fixedPrice: pricePlan.trial.fixedPrice,
            phaseName: `${planName}-trial`,
            phaseType: "TRIAL",
            planName,
            recurringPrice: null,
            usagePrices: [],
          }
          return [trial, evergreen]
        }),
      phaseType:
        subscription.trialEndDate !== undefined
          ? subscription.trialEndDate > today
            ? "TRIAL"
            : "EVERGREEN"
          : subscription.phaseType,
      productCategory: plan?.productCategory ?? "BASE",
      productName: product,
      quantity: 1,
      sourceType: "NATIVE",
      startDate: startedAt,
      state:
        subscription.startDate > today
          ? "PENDING"
          : subscription.cancelledDate !== undefined && subscription.cancelledDate <= today
            ? "CANCELLED"
            : subscription.state === "ACTIVE" && entitlementBlocked
              ? "BLOCKED"
              : subscription.state,
    }
  }
  /** Kill Bill 0.24.16 InvoiceItemJson: catalog fields on subscription items, null elsewhere. */
  private invoiceItemJson(stored: InvoiceItem) {
    const { audit, ...item } = stored
    const plan = typeof item.planName === "string" ? this.plan(item.planName) : undefined
    const subscription =
      typeof item.subscriptionId === "string"
        ? this.state.subscriptions.get(item.subscriptionId)
        : undefined
    const recurring = item.itemType === "RECURRING" && plan !== undefined
    // A TRIAL phase's fixed item (Kill Bill 0.24.16: FIXED, phase `{plan}-trial`).
    const trial = item.itemType === "FIXED" && plan?.trial !== undefined
    const catalogItem = recurring || trial
    const phase = recurring ? `${plan.name}-evergreen` : trial ? `${plan?.name}-trial` : null
    const product = catalogItem ? (plan?.product ?? plan?.name ?? null) : null
    return {
      auditLogs: this.auditLogs(audit, "INVOICE_ITEM", item.invoiceItemId),
      bundleId: catalogItem ? (subscription?.bundleId ?? null) : null,
      catalogEffectiveDate: catalogItem
        ? (subscription?.createdAt ?? `${item.startDate}T00:00:00.000Z`)
        : null,
      childAccountId: null,
      childItems: null,
      itemDetails: null,
      linkedInvoiceItemId: null,
      phaseName: phase,
      prettyPhaseName: phase,
      prettyPlanName: catalogItem ? (plan?.name ?? null) : null,
      prettyProductName: product,
      prettyUsageName: null,
      productName: product,
      quantity: null,
      rate: recurring ? item.amount : null,
      usageName: null,
      ...item,
      description: recurring ? phase : item.description,
      planName: catalogItem ? (plan?.name ?? null) : (item.planName ?? null),
      subscriptionId: item.subscriptionId ?? null,
      endDate:
        item.endDate ?? (recurring ? addPeriod(item.startDate, plan.intervalDays) : item.startDate),
    }
  }
  /**
   * Kill Bill 0.24.16 InvoiceJson. The account invoice list carries amounts and items only with
   * includeInvoiceComponents=true; single-invoice reads always do.
   */
  private invoiceJson(stored: Invoice, components = true) {
    const { audit, ...invoice } = stored
    return {
      auditLogs: this.auditLogs(audit, "INVOICE", invoice.invoiceId),
      bundleKeys: null,
      credits: null,
      isParentInvoice: false,
      parentAccountId: null,
      parentInvoiceId: null,
      trackingIds: [],
      ...invoice,
      ...(components
        ? {
            balance: this.owed(stored),
            items: invoice.items.map((item) => this.invoiceItemJson(item)),
          }
        : { amount: 0, balance: 0, creditAdj: 0, refundAdj: 0, items: [] }),
    }
  }
  /** Kill Bill 0.24.16 PaymentJson, as GET /1.0/kb/paymentTransactions returns it. */
  private paymentJson(payment: Payment) {
    return {
      auditLogs: this.auditLogs(payment.audit, "PAYMENT", payment.paymentId, true),
      accountId: payment.accountId,
      authAmount: payment.authAmount,
      capturedAmount: payment.capturedAmount,
      creditedAmount: payment.creditedAmount,
      currency: payment.currency,
      paymentAttempts: null,
      paymentExternalKey: payment.paymentExternalKey,
      paymentId: payment.paymentId,
      paymentMethodId: payment.paymentMethodId ?? null,
      paymentNumber: payment.paymentNumber,
      purchasedAmount: payment.purchasedAmount,
      refundedAmount: payment.refundedAmount,
      transactions: payment.transactions.map((transaction) => ({
        auditLogs: this.auditLogs(
          transaction.audit,
          "TRANSACTION",
          transaction.transactionId,
          true,
        ),
        amount: transaction.amount,
        currency: transaction.currency,
        effectiveDate: transaction.effectiveDate,
        firstPaymentReferenceId: null,
        gatewayErrorCode: transaction.gatewayErrorCode ?? null,
        gatewayErrorMsg: transaction.gatewayErrorMsg ?? null,
        paymentExternalKey: payment.paymentExternalKey,
        paymentId: payment.paymentId,
        processedAmount: transaction.amount,
        processedCurrency: transaction.currency,
        properties: null,
        secondPaymentReferenceId: null,
        status: transaction.status,
        transactionExternalKey: transaction.transactionExternalKey,
        transactionId: transaction.transactionId,
        transactionType: transaction.transactionType,
      })),
    }
  }
  /**
   * POST /1.0/kb/invoices?accountId=…&targetDate=… (Kill Bill 0.24.16): invoice every period of the
   * account's active subscriptions that starts on or before targetDate, without moving the clock.
   * 201 with the invoice Location; nothing to invoice is a 404 with no entity (Tomcat's page).
   */
  private async invoiceThrough(request: Request, url: URL, tenantId: string) {
    const accountId = url.searchParams.get("accountId") ?? ""
    const account = this.account(accountId, tenantId)
    if (!account) return this.objectDoesNotExist("ACCOUNT", accountId)
    const targetDate = url.searchParams.get("targetDate") ?? isoDate(this.now())
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
      !Number.isFinite(Date.parse(targetDate)) ||
      isoDate(Date.parse(targetDate)) !== targetDate
    )
      return this.problem(400, "INVALID_DATE", "targetDate must be a valid YYYY-MM-DD date")
    const tooFar = this.targetTooFar(targetDate)
    if (tooFar) return tooFar
    // Kill Bill 0.24.16 answers 201 for an AUTO_INVOICING_OFF account and invoices nothing.
    if (this.autoInvoicingOff(accountId)) return this.empty(201)
    const today = isoDate(this.now())
    const due: Array<{ subscription: Subscription; planName: string; chargedThroughDate: string }> =
      []
    const items: Input[] = []
    for (const { value: subscription } of this.state.subscriptions.list({
      where: (row) => row.accountId === accountId && this.billable(row, targetDate),
    })) {
      const planName = subscription.pendingChangePlan ?? subscription.planName
      const plan = this.plan(planName)
      if (!plan) continue
      const periods = this.duePeriods({ ...subscription, planName }, plan, targetDate)
      if (periods.items.length === 0) continue
      const bound = this.safetyBound(subscription, planName, periods.items, today)
      if (bound) return bound
      items.push(
        ...periods.items.map((item) => ({ ...item, currency: plan.currency ?? account.currency })),
      )
      due.push({ subscription, planName, chargedThroughDate: periods.chargedThroughDate })
    }
    for (const { subscription, planName, chargedThroughDate } of due) {
      const next = { ...subscription, planName, chargedThroughDate, state: "ACTIVE" as const }
      delete next.pendingChangePlan
      delete next.billingPausedFrom
      this.clearEntitlement(subscription.subscriptionId)
      this.state.subscriptions.insert(subscription.subscriptionId, next)
    }
    if (items.length === 0) return this.tomcatNotFound()
    const created = await this.createInvoice(accountId, tenantId, items, "Recurring charge")
    if (!created) return this.objectDoesNotExist("ACCOUNT", accountId)
    const invoice = { ...(this.state.invoices.get(created.invoiceId) ?? created), targetDate }
    this.state.invoices.insert(invoice.invoiceId, invoice)
    const method = this.defaultPaymentMethod(accountId)
    if (method && invoice.balance > 0 && !this.autoPayOff(accountId))
      await this.pay(
        accountId,
        tenantId,
        { amount: invoice.balance, transactionType: "PURCHASE", currency: invoice.currency },
        invoice.invoiceId,
        method.paymentMethodId,
      )
    return this.empty(201, {
      location: this.location(request, `/1.0/kb/invoices/${invoice.invoiceId}`),
    })
  }
  /** The subscription's blocking states and its account's, the account's keyed apart. */
  private blockingStatesFor(subscription: Subscription) {
    return [
      ...(subscription.blockingStates ?? []),
      ...(this.state.accountBlocking.get(subscription.accountId)?.states ?? []).map((state) => ({
        ...state,
        service: `account:${state.service}`,
      })),
    ]
  }
  /** Billing, entitlement or change blocked on `date` by the latest state of any service. */
  private subscriptionBlocked(
    subscription: Subscription,
    date: string,
    kind: "billing" | "entitlement",
  ) {
    return blockedOn(this.blockingStatesFor(subscription), date, kind)
  }
  private async createInvoice(
    accountId: string,
    tenantId: string,
    itemInputs: Input[],
    description = "Invoice",
    options: { status?: Invoice["status"]; useCredit?: boolean; system?: boolean } = {},
  ) {
    const account = this.account(accountId, tenantId)
    if (!account) return undefined
    const invoiceId = this.newId("inv-")
    const date = isoDate(this.now())
    // A billing run writes as Kill Bill ("SubscriptionBaseTransition"), a client request as itself.
    const audit = this.stamp(options.system ? "SubscriptionBaseTransition" : undefined)
    const items: InvoiceItem[] = itemInputs.map((input) => ({
      ...input,
      ...(audit ? { audit } : {}),
      invoiceItemId: this.newId("item-"),
      invoiceId,
      accountId,
      itemType: typeof input.itemType === "string" ? input.itemType : "EXTERNAL_CHARGE",
      amount: money(input.amount),
      currency: typeof input.currency === "string" ? input.currency : account.currency,
      description: typeof input.description === "string" ? input.description : description,
      startDate: typeof input.startDate === "string" ? input.startDate : date,
    }))
    // Kill Bill 0.24.16: amount counts charges and item adjustments; CBA_ADJ items are the
    // invoice's creditAdj; a CREDIT_ADJ lowers the balance only.
    const sum = (types: string[], include: boolean) =>
      money(
        items
          .filter((i) => types.includes(i.itemType) === include)
          .reduce((s, i) => s + i.amount, 0),
      )
    const amount = sum(["CBA_ADJ", "CREDIT_ADJ"], false)
    let creditAdj = sum(["CBA_ADJ"], true)
    let balance = money(amount + sum(["CREDIT_ADJ"], true) + creditAdj)
    const status = options.status ?? "COMMITTED"
    // Kill Bill 0.24.16 turns what a committed invoice would owe below zero into account credit
    // (parity scenario `change-immediate-annual-to-biannual`: a move to a cheaper plan now).
    if (status === "COMMITTED" && balance < 0) {
      items.push({
        invoiceItemId: this.newId("item-"),
        invoiceId,
        accountId,
        itemType: "CBA_ADJ",
        amount: -balance,
        currency: account.currency,
        description: "Adjustment (account credit)",
        startDate: date,
        endDate: date,
        ...(audit ? { audit } : {}),
      })
      creditAdj = money(creditAdj - balance)
      balance = 0
    }
    // A new invoice uses the account credit (CBA) first: "Adjustment (use of account credit)".
    const available = options.useCredit === false ? 0 : this.accountCredit(accountId)
    const used = money(Math.min(available, balance))
    if (used > 0) {
      items.push({
        invoiceItemId: this.newId("item-"),
        invoiceId,
        accountId,
        itemType: "CBA_ADJ",
        amount: -used,
        currency: account.currency,
        description: "Adjustment (use of account credit)",
        startDate: date,
        ...(audit ? { audit } : {}),
      })
      creditAdj = money(creditAdj - used)
      balance = money(balance - used)
    }
    const invoice: Invoice = {
      ...(audit ? { audit } : {}),
      invoiceId,
      accountId,
      invoiceNumber: String(this.state.invoices.list().length + 1),
      invoiceDate: date,
      targetDate: date,
      currency: account.currency,
      status,
      amount,
      balance,
      creditAdj,
      refundAdj: 0,
      items,
    }
    this.state.invoices.insert(invoiceId, invoice)
    await this.emit("INVOICE_CREATION", "INVOICE", invoiceId, accountId, tenantId)
    if (invoice.status === "COMMITTED" && creditAdj > 0)
      // An existing invoice the new credit pays changed: INVOICE_ADJUSTMENT (issue #647 acceptance
      // criteria; best guess, not oracle-verified).
      for (const adjusted of this.useCreditOnOpenInvoices(accountId))
        await this.emit("INVOICE_ADJUSTMENT", "INVOICE", adjusted, accountId, tenantId)
    return this.state.invoices.get(invoiceId) ?? invoice
  }
  /**
   * Kill Bill 0.24.16 spends new account credit on the account's open invoices at once, oldest
   * first: each gets a CBA_ADJ "Adjustment (use of account credit)" up to its balance, and only the
   * rest stays as account credit (parity scenario credit-pays-open-invoice).
   */
  private useCreditOnOpenInvoices(accountId: string): string[] {
    const adjusted: string[] = []
    let available = this.accountCredit(accountId)
    const today = isoDate(this.now())
    const open = this.state.invoices
      .list({
        where: (row) =>
          row.accountId === accountId && row.status === "COMMITTED" && row.balance > 0,
      })
      .map(({ value }) => value)
      .sort((a, b) => Number(a.invoiceNumber) - Number(b.invoiceNumber))
    for (const invoice of open) {
      if (available <= 0) break
      const used = money(Math.min(available, invoice.balance))
      this.state.invoices.insert(invoice.invoiceId, {
        ...invoice,
        balance: money(invoice.balance - used),
        creditAdj: money(invoice.creditAdj - used),
        items: [
          ...invoice.items,
          {
            invoiceItemId: this.newId("item-"),
            invoiceId: invoice.invoiceId,
            accountId,
            itemType: "CBA_ADJ",
            amount: -used,
            currency: invoice.currency,
            description: "Adjustment (use of account credit)",
            startDate: today,
          },
        ],
      })
      available = money(available - used)
      adjusted.push(invoice.invoiceId)
    }
    return adjusted
  }

  /** Net successful purchase minus refund. Kill Bill 0.24.10 voids only when this is zero. */
  private netCollected(invoiceId: string) {
    return money(
      this.state.payments.list({ where: (payment) => payment.invoiceId === invoiceId }).reduce(
        (sum, { value }) =>
          sum +
          value.transactions.reduce((inner, transaction) => {
            if (transaction.status !== "SUCCESS") return inner
            if (transaction.transactionType === "PURCHASE") return inner + transaction.amount
            if (transaction.transactionType === "REFUND") return inner - transaction.amount
            return inner
          }, 0),
        0,
      ),
    )
  }
  /**
   * PUT /1.0/kb/invoices/{invoiceId}/voidInvoice (Kill Bill 0.24.10).
   * A paid invoice and a second void are both 400 via InvoiceApiExceptionMapper.fallback.
   */
  private async voidInvoice(invoice: Invoice, tenantId: string) {
    if (this.netCollected(invoice.invoiceId) !== 0)
      return this.problem(
        400,
        "CAN_NOT_VOID_INVOICE_THAT_IS_PAID",
        "Invoice can not be voided. Invoice is paid or partially paid.",
      )
    if (invoice.status === "VOID")
      return this.problem(
        400,
        "INVOICE_INVALID_STATUS",
        "The invoice status VOID is invalid. Current status is VOID",
      )
    this.state.invoices.insert(invoice.invoiceId, { ...invoice, status: "VOID", balance: 0 })
    await this.emit("INVOICE_VOID", "INVOICE", invoice.invoiceId, invoice.accountId, tenantId)
    return this.empty()
  }
  private transaction(
    payment: Payment,
    type: Transaction["transactionType"],
    amount: number,
    status: Transaction["status"],
    externalKey?: string,
  ) {
    const transactionId = this.newId("txn-")
    // Kill Bill 0.24.16 keys an unkeyed transaction (and payment) by its own id.
    const audit = this.stamp()
    const transaction: Transaction = {
      ...(audit ? { audit } : {}),
      transactionId,
      paymentId: payment.paymentId,
      transactionExternalKey: externalKey ?? transactionId,
      transactionType: type,
      effectiveDate: new Date(this.now()).toISOString(),
      status,
      amount: money(amount),
      currency: payment.currency,
      ...(status === "PAYMENT_FAILURE"
        ? { gatewayErrorCode: "DECLINED", gatewayErrorMsg: "Mockingbird declined payment" }
        : {}),
    }
    return transaction
  }
  private async pay(
    accountId: string,
    tenantId: string,
    input: Input,
    invoiceId?: string,
    paymentMethodId?: string,
    external = false,
    pluginProperties: PluginProperty[] = [],
  ) {
    const account = this.account(accountId, tenantId)
    if (!account) return undefined
    const paymentExternalKey =
      typeof input.paymentExternalKey === "string" ? input.paymentExternalKey : undefined
    const transactionExternalKey =
      typeof input.transactionExternalKey === "string" ? input.transactionExternalKey : undefined
    const prior = this.state.payments
      .list({
        where: (payment) =>
          payment.accountId === accountId &&
          ((paymentExternalKey !== undefined &&
            payment.paymentExternalKey === paymentExternalKey) ||
            (transactionExternalKey !== undefined &&
              payment.transactions.some(
                (transaction) => transaction.transactionExternalKey === transactionExternalKey,
              ))),
      })
      .map(({ value }) => value)[0]
    if (prior) return prior
    const settings = this.state.settings.get("settings") ?? {
      declineNext: false,
      pendingNext: false,
    }
    const amount = money(
      input.amount ?? (invoiceId ? this.state.invoices.get(invoiceId)?.balance : 0),
    )
    const paymentId = this.newId("pay-")
    const status: Transaction["status"] = external
      ? "SUCCESS"
      : settings.declineNext
        ? "PAYMENT_FAILURE"
        : settings.pendingNext
          ? "PENDING"
          : "SUCCESS"
    if (!external)
      this.state.settings.insert("settings", {
        ...settings,
        declineNext: false,
        pendingNext: false,
      })
    const type = (
      typeof input.transactionType === "string" ? input.transactionType : "PURCHASE"
    ) as Transaction["transactionType"]
    const paymentAudit = this.stamp()
    const payment: Payment = {
      ...(paymentAudit ? { audit: paymentAudit } : {}),
      paymentId,
      accountId,
      ...(invoiceId ? { invoiceId } : {}),
      paymentNumber: String(this.state.payments.list().length + 1),
      paymentExternalKey: paymentExternalKey ?? paymentId,
      authAmount: type === "AUTHORIZE" && status === "SUCCESS" ? amount : 0,
      capturedAmount: 0,
      purchasedAmount: type === "PURCHASE" && status === "SUCCESS" ? amount : 0,
      refundedAmount: 0,
      creditedAmount: type === "CREDIT" && status === "SUCCESS" ? amount : 0,
      currency: typeof input.currency === "string" ? input.currency : account.currency,
      ...(paymentMethodId ? { paymentMethodId } : {}),
      transactions: [],
      paymentAttempts: [],
    }
    const transaction = this.transaction(payment, type, amount, status, transactionExternalKey)
    if (pluginProperties.length > 0) transaction.pluginProperties = pluginProperties
    payment.transactions = [transaction]
    payment.paymentAttempts = [
      {
        paymentAttemptId: this.newId("attempt-"),
        accountId,
        paymentId,
        paymentExternalKey: payment.paymentExternalKey,
        transactionId: transaction.transactionId,
        transactionExternalKey: transaction.transactionExternalKey,
        transactionType: type,
        effectiveDate: transaction.effectiveDate,
        stateName: status,
      },
    ]
    this.state.payments.insert(paymentId, payment)
    if (invoiceId && status === "SUCCESS") {
      const invoice = this.state.invoices.get(invoiceId)
      if (invoice)
        this.state.invoices.insert(invoiceId, {
          ...invoice,
          balance: money(Math.max(0, invoice.balance - amount)),
        })
    }
    await this.emit(
      status === "SUCCESS"
        ? "PAYMENT_SUCCESS"
        : status === "PENDING"
          ? "PAYMENT_PENDING"
          : "PAYMENT_FAILED",
      "PAYMENT",
      paymentId,
      accountId,
      tenantId,
      this.paymentMeta(transaction),
    )
    if (invoiceId && type === "PURCHASE" && status !== "PENDING")
      await this.emit(
        status === "SUCCESS" ? "INVOICE_PAYMENT_SUCCESS" : "INVOICE_PAYMENT_FAILED",
        "INVOICE",
        invoiceId,
        this.state.invoices.get(invoiceId)?.accountId ?? accountId,
        tenantId,
        this.invoicePaymentMeta(payment, transaction),
      )
    return payment
  }
  /**
   * INVOICE_ADJUSTMENT (objectType INVOICE): Kill Bill 0.24.10 sends it when an invoice gains an
   * adjustment item (an adjusted refund's ITEM_ADJ, #652). Every writer of ITEM_ADJ / REPAIR_ADJ
   * items calls this one helper.
   */
  async notifyInvoiceAdjustment(invoiceId: string, tenantId: string) {
    const invoice = this.state.invoices.get(invoiceId)
    if (!invoice) return
    await this.emit("INVOICE_ADJUSTMENT", "INVOICE", invoiceId, invoice.accountId, tenantId)
  }
  /**
   * Kill Bill 0.24.10 (#652, immediate cancel): SUBSCRIPTION_CANCEL (entitlement),
   * ENTITLEMENT_CANCEL, SUBSCRIPTION_CANCEL (billing), ahead of any repair invoice. Sent when the
   * cancel is requested for every policy (best guess, not oracle-verified, for a future-dated stop).
   */
  private async notifySubscriptionCancel(subscription: Subscription, tenantId: string) {
    await this.notifySubscription("SUBSCRIPTION_CANCEL", subscription, tenantId, "REQUESTED")
    await this.emit(
      "ENTITLEMENT_CANCEL",
      "SUBSCRIPTION",
      subscription.subscriptionId,
      subscription.accountId,
      tenantId,
    )
    await this.notifySubscription("SUBSCRIPTION_CANCEL", subscription, tenantId, "EFFECTIVE")
  }
  async notifyInvoicePaymentSuccess(payment: Payment) {
    const account = this.state.accounts.get(payment.accountId)
    const transaction = payment.transactions.at(-1)
    if (!account || !transaction) return
    await this.emit(
      "PAYMENT_SUCCESS",
      "PAYMENT",
      payment.paymentId,
      payment.accountId,
      account.tenantId,
      this.paymentMeta(transaction),
    )
    if (payment.invoiceId && transaction.transactionType === "PURCHASE")
      await this.emit(
        "INVOICE_PAYMENT_SUCCESS",
        "INVOICE",
        payment.invoiceId,
        this.state.invoices.get(payment.invoiceId)?.accountId ?? payment.accountId,
        account.tenantId,
        this.invoicePaymentMeta(payment, transaction),
      )
  }
  private overdueState(accountId: string) {
    return this.overdueStateSince(this.earliestUnpaidInvoiceDates(accountId).get(accountId))
  }
  /** Each account's oldest unpaid invoice date, from one pass over the invoices. */
  private earliestUnpaidInvoiceDates(accountId?: string) {
    const earliest = new Map<string, string>()
    const unpaid = this.state.invoices.list({
      where: (invoice) =>
        (accountId === undefined || invoice.accountId === accountId) &&
        invoice.status !== "VOID" &&
        this.owed(invoice) > 0,
    })
    for (const { value: invoice } of unpaid) {
      const current = earliest.get(invoice.accountId)
      if (current === undefined || invoice.invoiceDate < current)
        earliest.set(invoice.accountId, invoice.invoiceDate)
    }
    return earliest
  }
  private overdueStateSince(earliest: string | undefined) {
    const ageDays =
      earliest === undefined
        ? undefined
        : Math.round(
            (Date.parse(`${isoDate(this.now())}T00:00:00.000Z`) -
              Date.parse(`${earliest}T00:00:00.000Z`)) /
              86_400_000,
          )
    const matched = ageDays !== undefined && ageDays >= OVERDUE_UNPAID_INVOICE_DAYS
    return {
      name: matched ? "OD1" : CLEAR_OVERDUE_STATE,
      externalMessage: "",
      isDisableEntitlementAndChangesBlocked: false,
      isBlockChanges: false,
      isClearState: !matched,
      reevaluationIntervalDays: null,
    }
  }
  private successfulTransaction(externalKey: string) {
    for (const { value } of this.state.payments.list()) {
      const transaction = value.transactions.find(
        (row) => row.transactionExternalKey === externalKey && row.status === "SUCCESS",
      )
      if (transaction) return transaction
    }
    return undefined
  }
  private creditedAgainst(paymentId: string) {
    return money(
      this.state.payments
        .list({ where: (payment) => payment.linkedPaymentId === paymentId })
        .reduce((sum, row) => sum + row.value.creditedAmount, 0),
    )
  }
  private refundableRemaining(payment: Payment) {
    return money(
      payment.purchasedAmount - payment.refundedAmount - this.creditedAgainst(payment.paymentId),
    )
  }
  /**
   * An invoice-payment refund on the invoice it paid (Kill Bill 0.24.16, probed): refundAdj drops by
   * the refund either way. With isAdjusted, ITEM_ADJ items ("Invoice item adjustment", linked to the
   * requested items, else the first item) lower the amount and the balance stays; without it the
   * refund reopens the balance. Kill Bill 0.24.10 (#648): an external refund marked isAdjusted with
   * no adjustments list leaves the invoice alone (only the CREDIT payment is recorded). Answers
   * whether it wrote ITEM_ADJ items, for the INVOICE_ADJUSTMENT notification.
   */
  private reopenInvoice(
    payment: Payment,
    amount: number,
    adjust: boolean,
    adjustments: unknown = [],
    external = false,
  ) {
    if (!payment.invoiceId) return false
    const invoice = this.state.invoices.get(payment.invoiceId)
    if (!invoice) return false
    const requested = refundAdjustments(adjustments)
    if (external && adjust && requested.length === 0) return false
    // An adjustment without an amount adjusts its whole item, never more than the refund left.
    let left = amount
    const targets = !adjust
      ? []
      : requested.length > 0
        ? requested.map((entry) => {
            const item = invoice.items.find((row) => row.invoiceItemId === entry.invoiceItemId)
            const wanted = money(entry.amount ?? item?.amount ?? left)
            const take = money(Math.min(wanted, left))
            left = money(left - take)
            return { itemId: entry.invoiceItemId as string, amount: take }
          })
        : [{ itemId: invoice.items[0]?.invoiceItemId, amount }]
    const audit = this.stamp()
    const items: InvoiceItem[] = targets.map((target) => ({
      invoiceItemId: this.newId("item-"),
      invoiceId: invoice.invoiceId,
      accountId: invoice.accountId,
      itemType: "ITEM_ADJ",
      amount: -target.amount,
      currency: invoice.currency,
      description: "Invoice item adjustment",
      startDate: isoDate(this.now()),
      ...(target.itemId ? { linkedInvoiceItemId: target.itemId } : {}),
      ...(audit ? { audit } : {}),
    }))
    const adjusted = money(targets.reduce((sum, target) => sum + target.amount, 0))
    this.state.invoices.insert(invoice.invoiceId, {
      ...invoice,
      amount: money(invoice.amount - adjusted),
      balance: money(invoice.balance + amount - adjusted),
      refundAdj: money(invoice.refundAdj - amount),
      items: [...invoice.items, ...items],
    })
    return items.length > 0
  }
  /** Kill Bill 0.24.16 `InvoicePaymentResource.createRefundWithAdjustments`. */
  private async refundInvoicePayment(
    request: Request,
    url: URL,
    payment: Payment,
    body: Input,
    tenantId: string,
  ) {
    const externalKey =
      typeof body.transactionExternalKey === "string" ? body.transactionExternalKey : undefined
    if (externalKey && this.successfulTransaction(externalKey))
      return this.problem(
        400,
        "PAYMENT_ACTIVE_TRANSACTION_KEY_EXISTS",
        `Successful transaction with external key ${externalKey} already exists`,
      )
    const amount =
      body.amount === undefined || body.amount === null
        ? this.refundableRemaining(payment)
        : money(body.amount)
    const external = url.searchParams.get("externalPayment") === "true"
    // Kill Bill 0.24.10 (#648) accepts an external refund above the payment (it records a CREDIT).
    if (
      !Number.isFinite(amount) ||
      amount <= 0 ||
      (!external && amount > this.refundableRemaining(payment))
    )
      return this.problem(400, "REFUND_AMOUNT_TOO_HIGH", "Refund amount exceeds purchased amount")
    const adjust = body.isAdjusted === true
    // Kill Bill 0.24.10 (#648): a non-external isAdjusted refund needs its item adjustments.
    if (!external && adjust && refundAdjustments(body.adjustments).length === 0)
      return this.javaException(
        400,
        "org.killbill.billing.payment.api.PaymentApiException",
        7199,
        "Plugin exception Missing invoice item adjustements during payment refund",
      )
    // externalPayment records a credit on a new payment. It does not add a REFUND to this one.
    if (external) {
      const requestedMethod = url.searchParams.get("paymentMethodId") ?? undefined
      if (requestedMethod) {
        const method = this.state.methods.get(requestedMethod)
        if (!method)
          return this.problem(404, "PAYMENT_NO_SUCH_PAYMENT_METHOD", "Payment method not found")
        if (method.accountId !== payment.accountId)
          return this.problem(
            400,
            "PAYMENT_METHOD_DIFFERENT_ACCOUNT_ID",
            "Payment method belongs to another account",
          )
      }
      const paymentMethodId = requestedMethod ?? payment.paymentMethodId
      const paymentId = this.newId("pay-")
      const creditAudit = this.stamp()
      const credit: Payment = {
        ...(creditAudit ? { audit: creditAudit } : {}),
        paymentId,
        accountId: payment.accountId,
        paymentNumber: String(this.state.payments.list().length + 1),
        // Kill Bill 0.24.16 gives the credit payment its own generated key, not its id.
        paymentExternalKey:
          typeof body.paymentExternalKey === "string"
            ? body.paymentExternalKey
            : this.newId("payment-key-"),
        authAmount: 0,
        capturedAmount: 0,
        purchasedAmount: 0,
        refundedAmount: 0,
        creditedAmount: amount,
        currency: typeof body.currency === "string" ? body.currency : payment.currency,
        ...(paymentMethodId ? { paymentMethodId } : {}),
        linkedPaymentId: payment.paymentId,
        transactions: [],
        paymentAttempts: [],
      }
      credit.transactions = [this.transaction(credit, "CREDIT", amount, "SUCCESS", externalKey)]
      this.state.payments.insert(paymentId, credit)
      const adjusted = this.reopenInvoice(payment, amount, adjust, body.adjustments, true)
      await this.emit(
        "PAYMENT_SUCCESS",
        "PAYMENT",
        paymentId,
        payment.accountId,
        tenantId,
        this.paymentMeta(credit.transactions[0] as Transaction),
      )
      // Kill Bill 0.24.10 (#652): the item adjustment, then the invoice payment it changed.
      if (adjusted && payment.invoiceId) {
        await this.notifyInvoiceAdjustment(payment.invoiceId, tenantId)
        await this.emit(
          "INVOICE_PAYMENT_SUCCESS",
          "INVOICE",
          payment.invoiceId,
          payment.accountId,
          tenantId,
        )
      }
      return this.empty(201, {
        location: this.location(request, `/1.0/kb/invoicePayments/${paymentId}`),
      })
    }
    const transaction = this.transaction(payment, "REFUND", amount, "SUCCESS", externalKey)
    this.state.payments.insert(payment.paymentId, {
      ...payment,
      refundedAmount: money(payment.refundedAmount + amount),
      transactions: [...payment.transactions, transaction],
    })
    const adjusted = this.reopenInvoice(payment, amount, adjust, body.adjustments)
    await this.emit(
      "PAYMENT_REFUND",
      "PAYMENT",
      payment.paymentId,
      payment.accountId,
      tenantId,
      this.paymentMeta(transaction),
    )
    if (adjusted && payment.invoiceId)
      await this.notifyInvoiceAdjustment(payment.invoiceId, tenantId)
    return this.empty(201, {
      location: this.location(request, `/1.0/kb/invoicePayments/${payment.paymentId}`),
    })
  }
  /**
   * Recurring price for this mock's single evergreen phase.
   * Kill Bill 0.24 applies a priceOverrides entry only to the phase it names
   * (`{planName}-evergreen`, or phaseType EVERGREEN when the name is omitted).
   */
  private recurringAmount(subscription: Subscription, plan: CatalogPlan) {
    const evergreen = `${plan.name}-evergreen`
    for (const raw of subscription.priceOverrides ?? []) {
      if (!raw || typeof raw !== "object") continue
      const phaseName = typeof raw.phaseName === "string" ? raw.phaseName : undefined
      const phaseType = typeof raw.phaseType === "string" ? raw.phaseType.toUpperCase() : undefined
      const matches =
        phaseName === evergreen || (phaseName === undefined && phaseType === "EVERGREEN")
      if (!matches || raw.recurringPrice === undefined || raw.recurringPrice === null) continue
      const price = money(raw.recurringPrice)
      if (Number.isFinite(price)) return price
    }
    return plan.amount
  }
  /**
   * ACCOUNT billing alignment (Kill Bill's default; issue #643, Kill Bill 0.24.10): a month-based
   * plan bills to the account's bill-cycle day. An account without one (0) takes the start day of
   * its first such subscription (`accountChanged`, reported as ACCOUNT_CHANGE); a later
   * subscription started on another day, with no subscription-level billCycleDayLocal, is billed
   * to the account's day (`day`): its first period is a prorated stub up to the next one. The
   * account BCD is recorded when the subscription is created, also for a future start (best
   * guess, not oracle-verified: Kill Bill records it on the first invoicing run).
   */
  private accountAlignedBcd(
    accountId: string,
    planName: string,
    start: string,
    subscriptionBcd: boolean,
  ): { day?: number; accountChanged: boolean } {
    const plan = this.plan(planName)
    const account = this.state.accounts.get(accountId)
    if (!plan || !account || periodMonths(plan.intervalDays) === 0) return { accountChanged: false }
    if ((plan.billingAlignment ?? "ACCOUNT") !== "ACCOUNT") return { accountChanged: false }
    const current = Number(account.billCycleDayLocal)
    if (!Number.isInteger(current) || current < 1 || current > 31) {
      this.state.accounts.insert(accountId, { ...account, billCycleDayLocal: dayOfMonth(start) })
      return { accountChanged: true }
    }
    if (subscriptionBcd || current === dayOfMonth(start)) return { accountChanged: false }
    return { day: current, accountChanged: false }
  }
  /** The subscription's BCD changes in effective-date order (older state kept only the latest). */
  private bcdSchedule(subscription: Subscription): NonNullable<Subscription["bcdChanges"]> {
    if (subscription.bcdChanges) return subscription.bcdChanges
    return subscription.billCycleDayLocal !== undefined &&
      subscription.bcdEffectiveFromDate !== undefined
      ? [{ day: subscription.billCycleDayLocal, effectiveFrom: subscription.bcdEffectiveFromDate }]
      : []
  }
  /** The BCD change in force for a period starting on `start`, if any. */
  private bcdChangeAt(subscription: Subscription, start: string) {
    return this.bcdSchedule(subscription)
      .filter((change) => change.effectiveFrom <= start)
      .at(-1)
  }
  /**
   * The BCD Kill Bill 0.24.16 reports: the start day until the clock reaches the first new billing
   * day on or after a BCD change's effective date (BCD 5 from 02-01 reads 5 from 02-05), then that
   * change's day.
   */
  private reportedBillingDay(subscription: Subscription) {
    const today = isoDate(this.now())
    let reported = Number((subscription.trialEndDate ?? subscription.startDate).slice(8, 10))
    for (const change of this.bcdSchedule(subscription)) {
      // The account's BCD is the subscription's from its start (issue #643: 20 on day one).
      if (change.fromAccount || today >= firstBillingDay(change)) reported = change.day
    }
    return reported
  }
  /**
   * The first new billing day of a BCD change still ahead of a period starting on `start`: Kill
   * Bill 0.24.16 ends that period there and bills the next from it (parity scenarios `bcd-twice`,
   * a monthly stub 04-05..04-10, and `change-immediate-biannual-to-annual-keeping-billing-day`,
   * an annual plan billed 01-01..07-01 then yearly from 07-01).
   */
  private nextBillingDayChange(subscription: Subscription, start: string) {
    return this.bcdSchedule(subscription)
      .filter((change) => !change.fromAccount && change.effectiveFrom > start)
      .map(firstBillingDay)
      .sort()[0]
  }
  /** The day of the month a period starting on `start` bills on: the BCD once it is effective. */
  private billingDay(subscription: Subscription, start: string) {
    return (
      this.bcdChangeAt(subscription, start)?.day ??
      Number((subscription.trialEndDate ?? subscription.startDate).slice(8, 10))
    )
  }
  /**
   * One billing period from `start`, as Kill Bill 0.24.16 cuts it (probed with the test clock).
   * Month-based plans bill calendar periods on the billing day, clamped to the month's last day;
   * periods longer than a month fall in the months of the subscription's anchor (its start, or the
   * day its plan last changed). A start off the billing day bills a stub up to the next one,
   * prorated over the period from `start` (02-01..02-05 of a $10 monthly plan is $1.43; an annual
   * plan changed on 04-11 bills 04-11..next 04-01 at 355/365), on the later of the BCD's effective
   * date and the last billing day on or before `start` (BCD 31 from 01-01 bills 02-01..02-28 on
   * 01-31). No period runs past the first new billing day of a later BCD change, and periods from
   * that day fall in its months. Day-based plans bill whole periods.
   */
  private billingPeriod(subscription: Subscription, plan: CatalogPlan, start: string) {
    const days = plan.intervalDays ?? 30
    const months = periodMonths(days)
    if (months === 0) return { end: addPeriod(start, days), fraction: 1, billOn: start }
    const { end: uncut, whole, billOn } = this.uncutBillingPeriod(subscription, plan, start, months)
    const cut = this.nextBillingDayChange(subscription, start)
    const end = cut !== undefined && cut < uncut ? cut : uncut
    return { end, fraction: (Date.parse(end) - Date.parse(start)) / whole, billOn }
  }
  /** A period before a later BCD change cuts it: its end, the span it is prorated over, its billing day. */
  private uncutBillingPeriod(
    subscription: Subscription,
    plan: CatalogPlan,
    start: string,
    months: number,
  ) {
    const days = plan.intervalDays ?? 30
    const day = this.billingDay(subscription, start)
    const [year, month] = start.split("-").map(Number) as [number, number]
    const onDay = (monthIndex: number) => {
      const last = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
      return isoDate(Date.UTC(year, monthIndex, Math.min(day, last)))
    }
    const change = this.bcdChangeAt(subscription, start)
    const anchors = [
      subscription.billingAnchorDate ?? subscription.trialEndDate ?? subscription.startDate,
    ]
    if (change && !change.fromAccount && firstBillingDay(change) <= start)
      anchors.push(firstBillingDay(change))
    const anchorMonth = Number((anchors.sort().at(-1) as string).slice(5, 7)) - 1
    const offset = (((month - 1 - anchorMonth) % months) + months) % months
    const aligned = month - 1 - offset
    const thisPeriod = onDay(aligned)
    if (thisPeriod === start) {
      const end = onDay(aligned + months)
      return { end, whole: Date.parse(end) - Date.parse(start), billOn: start }
    }
    const end = thisPeriod > start ? thisPeriod : onDay(aligned + months)
    const previous = thisPeriod < start ? thisPeriod : onDay(aligned - months)
    const effective = change?.effectiveFrom ?? start
    // Billed on a new billing day, the stub is prorated over that new period (BCD 5 from 01-01:
    // 02-01..02-05 is 4/31 of 01-05..02-05); otherwise over the period from its start (4/28).
    const realigned = previous > effective
    // A stub to the account's BCD is prorated over the period that ends on it (issue #643: 15/365
    // of an annual plan; for shorter plans this is a best guess, not oracle-verified).
    const whole =
      realigned || change?.fromAccount === true
        ? Date.parse(end) - Date.parse(previous)
        : Date.parse(addPeriod(start, days)) - Date.parse(start)
    return {
      end,
      whole,
      billOn: realigned ? previous : effective < start ? effective : start,
    }
  }
  /** The recurring items due through `through` (inclusive) and the charged-through date after them. */
  private duePeriods(subscription: Subscription, plan: CatalogPlan, through: string) {
    const items: Input[] = []
    let start =
      subscription.chargedThroughDate ?? subscription.trialEndDate ?? subscription.startDate
    // A subscription whose billing is blocked on `through` bills nothing. After a pause, Kill Bill
    // 0.24.16 bills from the resume day (parity scenario `billing-pause-resume`).
    if (this.subscriptionBlocked(subscription, through, "billing"))
      return { items, chargedThroughDate: start }
    if (subscription.billingPausedFrom !== undefined)
      start = this.billingTransition(subscription, through, false) ?? start
    // A hold that starts on the period end (a renewal-day move) bills from its release.
    else if (this.subscriptionBlocked(subscription, start, "billing")) {
      const release = this.billingTransition(subscription, through, false)
      if (release === undefined || release <= start) return { items, chargedThroughDate: start }
      start = release
    }
    while (true) {
      // A cancelled subscription bills nothing from the day its billing stops.
      if (subscription.billingEndDate !== undefined && start >= subscription.billingEndDate) break
      const { end, fraction, billOn } = this.billingPeriod(subscription, plan, start)
      if (billOn > through) break
      items.push({
        itemType: "RECURRING",
        amount: money(this.recurringAmount(subscription, plan) * fraction),
        currency: plan.currency ?? "USD",
        description: plan.name,
        startDate: start,
        endDate: end,
        subscriptionId: subscription.subscriptionId,
        planName: plan.name,
      })
      start = end
    }
    return { items, chargedThroughDate: start }
  }
  /** The earliest day one of the account's unblocked subscriptions next bills, if any. */
  private nextBillingDay(accountId: string) {
    const today = isoDate(this.now())
    const days = this.state.subscriptions
      .list({
        where: (row) =>
          row.accountId === accountId && (row.state === "ACTIVE" || row.state === "PENDING"),
      })
      .flatMap(({ value: subscription }) => {
        if (this.subscriptionBlocked(subscription, today, "billing")) return []
        const plan = this.plan(subscription.pendingChangePlan ?? subscription.planName)
        if (!plan) return []
        const start =
          subscription.chargedThroughDate ?? subscription.trialEndDate ?? subscription.startDate
        if (subscription.billingEndDate !== undefined && start >= subscription.billingEndDate)
          return []
        return [this.billingPeriod(subscription, plan, start).billOn]
      })
      .sort()
    return days[0]
  }
  /** A subscription bills from its start: active ones, and pending ones whose start has come. */
  private billable(subscription: Subscription, date: string) {
    return (
      subscription.state === "ACTIVE" ||
      (subscription.state === "PENDING" && subscription.startDate.slice(0, 10) <= date)
    )
  }
  /**
   * Kill Bill 0.24.16 refuses to create more than 15 items for one subscription in a day, previews
   * included (InvoiceApiException 4, parity scenario `invoice-target-dates`).
   */
  private safetyBound(subscription: Subscription, planName: string, items: Input[], today: string) {
    const createdToday = this.state.invoices
      .list({
        where: (row) => row.accountId === subscription.accountId && row.invoiceDate === today,
      })
      .flatMap(({ value }) => value.items)
      .filter((row) => row.subscriptionId === subscription.subscriptionId).length
    const item = items[Math.max(SAFETY_BOUND - createdToday, 0)]
    if (!item) return undefined
    return this.javaException(
      400,
      "org.killbill.billing.invoice.api.InvoiceApiException",
      4,
      `SAFETY BOUND TRIGGERED subscriptionId='${subscription.subscriptionId}', resultingItem=RECURRING{planName='${planName}', startDate=${item.startDate}, endDate=${item.endDate}, amount=${item.amount}}`,
    )
  }
  /**
   * Kill Bill 0.24.16 refuses a target date 37 months or more after today (InvoiceApiException
   * 4005; 2029-12-05 passed and 2029-12-06 failed on 2026-11-06, parity scenario
   * `invoice-target-dates`).
   */
  private targetTooFar(targetDate: string) {
    const today = new Date(`${isoDate(this.now())}T00:00:00.000Z`)
    const limit = isoDate(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 37, today.getUTCDate()),
    )
    if (targetDate < limit) return undefined
    return this.javaException(
      400,
      "org.killbill.billing.invoice.api.InvoiceApiException",
      4005,
      `The target date was too far in the future. Target Date: ${targetDate}`,
    )
  }
  /** The latest day on or before `date` that billing became blocked (`true`) or unblocked. */
  private billingTransition(subscription: Subscription, date: string, blocked: boolean) {
    const days = [...new Set(this.blockingStatesFor(subscription).map((s) => s.effectiveDate))]
      .filter((day) => day <= date)
      .sort()
    let previous = false
    let found: string | undefined
    for (const day of days) {
      const now = this.subscriptionBlocked(subscription, day, "billing")
      if (now !== previous && now === blocked) found = day
      previous = now
    }
    return found
  }
  /**
   * A billing pause that has taken effect credits the rest of the billed period it falls in, as
   * Kill Bill 0.24.16 does (REPAIR_ADJ + CBA_ADJ; parity scenario `billing-pause-resume`).
   */
  private async startBillingPause(subscription: Subscription, today: string, tenantId: string) {
    if (subscription.billingPausedFrom !== undefined) return subscription
    if (!this.subscriptionBlocked(subscription, today, "billing")) return subscription
    const from = this.billingTransition(subscription, today, true)
    if (from === undefined) return subscription
    const next = { ...subscription, billingPausedFrom: from }
    this.state.subscriptions.insert(subscription.subscriptionId, next)
    if (subscription.chargedThroughDate !== undefined && from < subscription.chargedThroughDate)
      await this.repairUnusedPeriod(subscription, from, tenantId)
    return next
  }
  /** The TRIAL phase's fixed item, billed once from the subscription's start to the trial end. */
  private trialItems(subscription: Subscription, plan: CatalogPlan): Input[] {
    if (!subscription.trialEndDate || subscription.trialInvoiced || !plan.trial) return []
    if (
      subscription.billingEndDate !== undefined &&
      subscription.billingEndDate <= subscription.startDate
    )
      return []
    return [
      {
        itemType: "FIXED",
        amount: plan.trial.fixedPrice,
        currency: plan.currency ?? "USD",
        description: `${plan.name}-trial`,
        startDate: subscription.startDate,
        endDate: subscription.trialEndDate,
        subscriptionId: subscription.subscriptionId,
        planName: plan.name,
      },
    ]
  }
  /**
   * The TRIAL phase ends on its day: the subscription moves to EVERGREEN and Kill Bill 0.24.16
   * sends SUBSCRIPTION_PHASE (EFFECTIVE) ahead of the first recurring invoice (issue #739).
   */
  private async endTrial(subscription: Subscription, today: string, tenantId: string) {
    if (subscription.phaseType !== "TRIAL" || !subscription.trialEndDate) return subscription
    if (subscription.trialEndDate > today) return subscription
    const next = { ...subscription, phaseType: "EVERGREEN" }
    this.state.subscriptions.insert(subscription.subscriptionId, next)
    await this.notifySubscription("SUBSCRIPTION_PHASE", next, tenantId, "EFFECTIVE")
    return next
  }
  private async billDue(tenantId: string, accountId?: string) {
    const today = isoDate(this.now())
    for (const { value: stored } of this.state.subscriptions.list({
      where: (s) =>
        (accountId === undefined || s.accountId === accountId) &&
        // Kill Bill 0.24.16 invoices nothing for an AUTO_INVOICING_OFF account (parity scenario
        // auto-invoicing-off); removing the tag bills what was held.
        !this.autoInvoicingOff(s.accountId) &&
        this.billable(s, today) &&
        this.account(s.accountId, tenantId) !== undefined,
    })) {
      const changed = await this.applyDuePlanChanges(stored, today, tenantId)
      const phased = await this.endTrial(changed, today, tenantId)
      const current = await this.startBillingPause(phased, today, tenantId)
      // An end-of-term plan change takes effect on the renewal it was scheduled for.
      const planName = current.pendingChangePlan ?? current.planName
      const plan = this.plan(planName)
      if (!plan) continue
      const subscription = { ...current, planName }
      const due = this.duePeriods(subscription, plan, today)
      const items = [...this.trialItems(subscription, plan), ...due.items]
      if (items.length === 0) continue
      if (current.pendingChangePlan !== undefined && due.items.length > 0)
        await this.notifySubscription("SUBSCRIPTION_CHANGE", current, tenantId, "EFFECTIVE")
      const invoice = await this.createInvoice(
        subscription.accountId,
        tenantId,
        items,
        "Recurring charge",
        { system: true },
      )
      const next = {
        ...subscription,
        chargedThroughDate: due.chargedThroughDate,
        state: "ACTIVE" as const,
        ...(subscription.trialEndDate ? { trialInvoiced: true } : {}),
      }
      delete next.pendingChangePlan
      delete next.billingPausedFrom
      this.clearEntitlement(subscription.subscriptionId)
      this.state.subscriptions.insert(subscription.subscriptionId, next)
      if (invoice) await this.autoPay(invoice, tenantId)
    }
  }
  /**
   * Kill Bill 0.24.10 skips automatic payment on an AUTO_PAY_OFF account, and pays only what is
   * still owed: a push-notification consumer may have paid the invoice during INVOICE_CREATION.
   */
  private async autoPay(invoice: Invoice, tenantId: string) {
    const method = this.state.methods
      .list({ where: (m) => m.accountId === invoice.accountId && m.isDefault })
      .map(({ value }) => value)[0]
    const owed = this.state.invoices.get(invoice.invoiceId)?.balance ?? 0
    if (method && owed > 0 && !this.autoPayOff(invoice.accountId))
      await this.pay(
        invoice.accountId,
        tenantId,
        { amount: owed, transactionType: "PURCHASE", currency: invoice.currency },
        invoice.invoiceId,
        method.paymentMethodId,
      )
  }
  /**
   * A plan change taking effect on `day`, as Kill Bill 0.24.16 bills it (parity scenarios
   * `change-immediate-*`, `change-requested-date`): one invoice with the new plan from that day to
   * its next billing day (the period now aligned to that month) and a REPAIR_ADJ for the unused
   * share of the old plan's billed period, then automatic payment of the difference.
   */
  private async applyPlanChange(
    subscription: Subscription,
    planName: string,
    day: string,
    tenantId: string,
    priceOverrides?: Record<string, unknown>[],
  ) {
    const plan = this.plan(planName)
    if (!plan) return subscription
    const items: Input[] = []
    const billed = this.state.invoices
      .list({
        where: (row) => row.accountId === subscription.accountId && row.status === "COMMITTED",
      })
      .flatMap(({ value }) => value.items)
      .filter(
        (row) =>
          row.itemType === "RECURRING" &&
          row.subscriptionId === subscription.subscriptionId &&
          row.startDate <= day &&
          typeof row.endDate === "string" &&
          day < row.endDate,
      )
      .at(-1)
    const next: Subscription = {
      ...subscription,
      planName,
      billingAnchorDate: day,
      chargedThroughDate: day,
      planChanges: (subscription.planChanges ?? []).map((change) =>
        !change.applied && change.planName === planName && change.effectiveDate === day
          ? { ...change, applied: true }
          : change,
      ),
      ...(priceOverrides ? { priceOverrides } : {}),
    }
    if (!priceOverrides) delete next.priceOverrides
    delete next.pendingChangePlan
    if (!this.subscriptionBlocked(next, day, "billing")) {
      const { end, fraction } = this.billingPeriod(next, plan, day)
      items.push({
        itemType: "RECURRING",
        amount: money(this.recurringAmount(next, plan) * fraction),
        currency: plan.currency ?? "USD",
        description: plan.name,
        startDate: day,
        endDate: end,
        subscriptionId: subscription.subscriptionId,
        planName: plan.name,
      })
      next.chargedThroughDate = end
    }
    if (billed) {
      const end = billed.endDate as string
      const share =
        (Date.parse(end) - Date.parse(day)) / (Date.parse(end) - Date.parse(billed.startDate))
      items.push({
        itemType: "REPAIR_ADJ",
        amount: -money(this.netItemAmount(billed) * share),
        startDate: day,
        endDate: end,
        linkedInvoiceItemId: billed.invoiceItemId,
        subscriptionId: subscription.subscriptionId,
        description: "Adjustment (subscription change)",
      })
    }
    this.clearEntitlement(subscription.subscriptionId)
    this.state.subscriptions.insert(subscription.subscriptionId, next)
    await this.notifySubscription("SUBSCRIPTION_CHANGE", next, tenantId, "EFFECTIVE")
    if (items.length > 0) {
      const invoice = await this.createInvoice(
        subscription.accountId,
        tenantId,
        items,
        "Plan change",
      )
      if (invoice) await this.autoPay(invoice, tenantId)
    }
    return next
  }
  /** Dated plan changes whose day has come take effect before the period is billed. */
  private async applyDuePlanChanges(subscription: Subscription, today: string, tenantId: string) {
    let current = subscription
    for (const change of subscription.planChanges ?? []) {
      if (change.applied || change.endOfTerm || change.effectiveDate > today) continue
      current = await this.applyPlanChange(current, change.planName, change.effectiveDate, tenantId)
    }
    return current
  }
  private entitlementNotificationId(subscriptionId: string) {
    return `entitlement:${subscriptionId}`
  }
  private scheduleEntitlement(subscription: Subscription) {
    const day = subscription.chargedThroughDate ?? subscription.startDate
    const id = this.entitlementNotificationId(subscription.subscriptionId)
    this.state.notifications.insert(id, {
      id,
      effectiveDate: `${day}T00:00:00.000Z`,
      kind: "ENTITLEMENT_CHANGE",
    })
  }
  private clearEntitlement(subscriptionId: string) {
    this.state.notifications.delete(this.entitlementNotificationId(subscriptionId))
  }
  // Kill Bill 0.24.10 TestResource counts a notification only when its effective
  // date is not after the clock. Bus events have no date filter.
  private queuesIdle() {
    const now = this.now()
    const due = this.state.notifications.list({
      where: (notification) => {
        const effective = Date.parse(notification.effectiveDate)
        return Number.isFinite(effective) && effective <= now
      },
    })
    return due.length === 0 && this.state.busEvents.count() === 0
  }
  private async waitForQueues(timeoutSec: number) {
    const deadline = Date.now() + timeoutSec * 1000
    while (!this.queuesIdle()) {
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return true
  }
  private async body(request: Request) {
    const text = await request.text()
    if (!text) return {}
    try {
      return JSON.parse(text) as Input
    } catch {
      return { raw: text }
    }
  }
  private async tenants(request: Request, url: URL) {
    if (request.method === "GET") {
      const apiKey = url.searchParams.get("apiKey")
      const tenant = apiKey ? this.tenantByApiKey(apiKey) : undefined
      return tenant
        ? this.json({
            tenantId: tenant.tenantId,
            externalKey: tenant.externalKey,
            apiKey: tenant.apiKey,
          })
        : this.problem(
            404,
            "TENANT_DOES_NOT_EXIST",
            `Tenant does not exist for api key ${apiKey ?? ""}`,
          )
    }
    if (request.method !== "POST")
      return this.problem(
        404,
        "NOT_FOUND",
        `No Kill Bill route for ${request.method} ${url.pathname}`,
      )
    const body = await this.body(request)
    const apiKey = typeof body.apiKey === "string" ? body.apiKey : ""
    const apiSecret = typeof body.apiSecret === "string" ? body.apiSecret : ""
    if (!apiKey || !apiSecret)
      return this.problem(400, "INVALID_TENANT", "apiKey and apiSecret are required")
    if (this.tenantByApiKey(apiKey)) {
      const key =
        typeof body.externalKey === "string" && body.externalKey ? body.externalKey : apiKey
      return this.problem(409, "TENANT_ALREADY_EXISTS", `Tenant already exists for key ${key}`)
    }
    const tenantId = this.newId("tenant-")
    const externalKey = typeof body.externalKey === "string" ? body.externalKey : ""
    this.state.tenants.insert(tenantId, {
      tenantId,
      externalKey,
      apiKey,
      apiSecret,
      callbacks: [],
    })
    this.audit(request, "TENANT", tenantId)
    return this.empty(201, { location: this.location(request, `/1.0/kb/tenants/${tenantId}`) })
  }
  private notificationCallback(request: Request, url: URL, tenant: Tenant) {
    if (request.method === "GET")
      return this.json({ key: NOTIFICATION_KEY, values: tenant.callbacks })
    if (request.method === "DELETE") {
      this.state.tenants.insert(tenant.tenantId, { ...tenant, callbacks: [] })
      return this.empty()
    }
    if (request.method === "POST") {
      const callback = url.searchParams.get("cb")
      if (!callback) return this.problem(400, "INVALID_CALLBACK", "cb is required")
      // PUSH_NOTIFICATION_CB is a single-value key: POST replaces the previous URL.
      this.state.tenants.insert(tenant.tenantId, { ...tenant, callbacks: [callback] })
      return this.empty(201, {
        location: this.location(request, "/1.0/kb/tenants/registerNotificationCallback"),
      })
    }
    return this.problem(
      404,
      "NOT_FOUND",
      `No Kill Bill route for ${request.method} ${url.pathname}`,
    )
  }

  /**
   * BLOCKING_STATE (Kill Bill 0.24.16, issue #739): its metaData names the blockable, the state and
   * whether billing or entitlement became blocked or unblocked (before and after this state).
   */
  private async notifyBlockingState(
    blockingType: "ACCOUNT" | "SUBSCRIPTION",
    blockableId: string,
    accountId: string,
    tenantId: string,
    before: BlockingState[],
    state: BlockingState,
  ) {
    const after = [...before, state]
    const day = state.effectiveDate
    const was = {
      billing: blockedOn(before, day, "billing"),
      entitlement: blockedOn(before, day, "entitlement"),
    }
    const now = {
      billing: blockedOn(after, day, "billing"),
      entitlement: blockedOn(after, day, "entitlement"),
    }
    await this.emit(
      "BLOCKING_STATE",
      blockingType,
      blockableId,
      accountId,
      tenantId,
      JSON.stringify({
        blockableId,
        service: state.service,
        stateName: state.stateName,
        blockingType,
        effectiveDate:
          state.requested || !state.createdAt
            ? `${state.effectiveDate}T00:00:00.000Z`
            : wholeSeconds(state.createdAt),
        transitionedToBlockedBilling: !was.billing && now.billing,
        transitionedToUnblockedBilling: was.billing && !now.billing,
        transitionedToBlockedEntitlement: !was.entitlement && now.entitlement,
        transitionedToUnblockedEntitlement: was.entitlement && !now.entitlement,
      }),
    )
  }
  private async recordAccountBlockingState(
    accountId: string,
    tenantId: string,
    state: BlockingState,
  ) {
    const before = this.state.accountBlocking.get(accountId)?.states ?? []
    this.state.accountBlocking.insert(accountId, { states: [...before, state] })
    await this.notifyBlockingState("ACCOUNT", accountId, accountId, tenantId, before, state)
  }
  /**
   * POST /1.0/kb/accounts/{id}/block (Kill Bill 0.24.16, issue #739): a blocking state on the
   * account applies to all its subscriptions (a billing pause credits the rest of each billed
   * period, as a subscription pause does). 201 with Kill Bill's Location.
   */
  private async addAccountBlockingState(
    request: Request,
    url: URL,
    body: Input,
    accountId: string,
    tenantId: string,
  ) {
    const state = this.blockingStateInput(url, body)
    if (state instanceof Response) return state
    await this.recordAccountBlockingState(accountId, tenantId, state)
    await this.billDue(tenantId, accountId)
    this.audit(request, "ACCOUNT", accountId)
    return this.empty(201, {
      location: this.location(
        request,
        `/1.0/kb/accounts/${accountId}/block?blockingStateTypes=ACCOUNT`,
      ),
    })
  }
  /** A BlockingStateJson body and its optional requestedDate, or the 400 that refuses it. */
  private blockingStateInput(url: URL, body: Input): BlockingState | Response {
    if (
      typeof body.stateName !== "string" ||
      !body.stateName ||
      typeof body.service !== "string" ||
      !body.service ||
      typeof body.isBlockBilling !== "boolean"
    )
      return this.problem(
        400,
        "INVALID_BLOCKING_STATE",
        "stateName, service and isBlockBilling are required",
      )
    if (
      (body.isBlockChange !== undefined && typeof body.isBlockChange !== "boolean") ||
      (body.isBlockEntitlement !== undefined && typeof body.isBlockEntitlement !== "boolean")
    )
      return this.problem(400, "INVALID_BLOCKING_STATE", "Blocking flags must be booleans")
    const effectiveDate = url.searchParams.get("requestedDate") ?? isoDate(this.now())
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) ||
      !Number.isFinite(Date.parse(effectiveDate)) ||
      isoDate(Date.parse(effectiveDate)) !== effectiveDate
    )
      return this.problem(400, "INVALID_DATE", "requestedDate must be a valid YYYY-MM-DD date")
    return {
      stateName: body.stateName,
      service: body.service,
      isBlockBilling: body.isBlockBilling,
      isBlockEntitlement: body.isBlockEntitlement === true,
      isBlockChange: body.isBlockChange === true,
      effectiveDate,
      createdAt: new Date(this.now()).toISOString(),
      ...(url.searchParams.has("requestedDate") ? { requested: true } : {}),
    }
  }
  /**
   * PUT /1.0/kb/bundles/{bundleId}/renameKey (issue #971): 204 and the bundle answers to the new key.
   * Kill Bill 0.24.16 resolves the bundle's account first, so an unknown id is ObjectDoesNotExist
   * (404, type=BUNDLE). A key another bundle of the tenant holds breaks Kill Bill's unique index
   * `bundles_external_key`; the emulator answers 400 naming that index (best guess, not
   * oracle-verified) and leaves the key unchanged.
   */
  private renameBundleKey(bundleId: string, body: Input, tenantId: string) {
    const bundle = this.state.bundles.get(bundleId)
    if (!bundle || !this.account(bundle.accountId, tenantId))
      return this.objectDoesNotExist("BUNDLE", bundleId)
    const externalKey = body.externalKey
    if (typeof externalKey !== "string" || externalKey === "")
      return this.javaException(
        400,
        "java.lang.IllegalArgumentException",
        null,
        "BundleJson externalKey needs to be set",
      )
    const taken = this.state.bundles.list({
      where: (row) =>
        row.bundleId !== bundleId &&
        row.externalKey === externalKey &&
        this.account(row.accountId, tenantId) !== undefined,
    })
    if (taken.length > 0)
      return this.javaException(
        400,
        "org.skife.jdbi.v2.exceptions.UnableToExecuteStatementException",
        null,
        `java.sql.SQLIntegrityConstraintViolationException: Duplicate entry '${externalKey}' for key 'bundles_external_key'`,
      )
    this.state.bundles.insert(bundleId, { ...bundle, externalKey })
    return this.empty()
  }
  /** Kill Bill 0.24.16 BundleJson for the account's bundles, optionally only those keyed `externalKey`. */
  private bundlesJson(accountId: string, externalKey: string | null) {
    return this.state.bundles
      .list({
        order: "oldest",
        where: (b) =>
          b.accountId === accountId && (externalKey === null || b.externalKey === externalKey),
      })
      .map(({ value }) => {
        const subscriptions = value.subscriptions
          .map((id) => this.state.subscriptions.get(id))
          .filter((row): row is Subscription => row !== undefined)
          .map((row) => this.subscriptionJson(row))
        // The bundle's events in a timeline beside its subscriptions.
        return {
          auditLogs: [],
          ...value,
          subscriptions,
          timeline: {
            auditLogs: [],
            accountId: value.accountId,
            bundleId: value.bundleId,
            events: subscriptions.flatMap((row) => row.events),
            externalKey: value.externalKey,
          },
        }
      })
  }
  private writtenOff(invoiceId: string) {
    return this.state.tags.get(`${invoiceId}\0${WRITTEN_OFF_TAG_ID}`) !== undefined
  }
  /** What an invoice still owes: nothing once it is tagged WRITTEN_OFF (Kill Bill 0.24.16). */
  private owed(invoice: Invoice) {
    return this.writtenOff(invoice.invoiceId) ? 0 : invoice.balance
  }
  /**
   * Tags on an account, invoice or subscription (Kill Bill 0.24.16, issue #738): POST a list of tag
   * definition ids (201), GET them, DELETE ?tagDef=… (204). TAG_CREATION and TAG_DELETION carry the
   * definition name for Kill Bill's built-in definitions.
   */
  private async tagsRoute(
    request: Request,
    url: URL,
    body: Input,
    objectType: string,
    objectId: string,
    accountId: string,
    tenantId: string,
  ) {
    const key = (definition: string) => `${objectId}\0${definition}`
    if (request.method === "GET")
      return this.json(
        this.state.tags.list({ where: (tag) => tag.objectId === objectId }).map(({ value }) => ({
          tagId: value.tagId ?? null,
          objectType: value.objectType ?? objectType,
          objectId,
          tagDefinitionId: value.tagDefinitionId,
          tagDefinitionName: TAG_DEFINITION_NAMES[value.tagDefinitionId] ?? null,
          auditLogs: [],
        })),
      )
    if (request.method === "DELETE") {
      for (const definition of url.searchParams.getAll("tagDef")) {
        const tag = this.state.tags.get(key(definition))
        if (!tag) continue
        this.state.tags.delete(key(definition))
        if (tag.tagId)
          await this.emit(
            "TAG_DELETION",
            "TAG",
            tag.tagId,
            accountId,
            tenantId,
            tagMeta(definition),
          )
      }
      return this.empty()
    }
    if (request.method !== "POST")
      return this.problem(
        404,
        "NOT_FOUND",
        `No Kill Bill route for ${request.method} ${url.pathname}`,
      )
    const ids = Array.isArray(body)
      ? body
      : Array.isArray(body.tagDefinitionIds)
        ? body.tagDefinitionIds
        : []
    for (const id of ids)
      if (typeof id === "string" && !this.state.tags.has(key(id))) {
        const tagId = this.newId("tag-")
        this.state.tags.insert(key(id), { tagId, objectId, objectType, tagDefinitionId: id })
        // Kill Bill 0.24.10 (#652): TAG_CREATION, objectType TAG, for each tag added.
        await this.emit("TAG_CREATION", "TAG", tagId, accountId, tenantId, tagMeta(id))
      }
    return this.empty(201, { location: this.location(request, url.pathname) })
  }
  /**
   * Custom fields on an account, subscription or invoice (Kill Bill 0.24.16, issue #738): POST
   * [{name, value}] (201), GET the list, PUT [{customFieldId, value}] (204), DELETE
   * ?customField=… (204), sending CUSTOM_FIELD_CREATION / _DELETION.
   */
  private async customFieldsRoute(
    request: Request,
    url: URL,
    body: Input,
    objectType: string,
    objectId: string,
    accountId: string,
    tenantId: string,
  ) {
    const fields = () =>
      this.state.customFields
        .list({ order: "oldest", where: (field) => field.objectId === objectId })
        .map(({ value }) => value)
    const inputs = (Array.isArray(body) ? body : []).map(object)
    if (request.method === "GET")
      return this.json(
        fields().map(({ accountId: _accountId, ...field }) => ({ ...field, auditLogs: [] })),
      )
    if (request.method === "DELETE") {
      const ids = url.searchParams.getAll("customField")
      for (const field of fields())
        if (ids.length === 0 || ids.includes(field.customFieldId)) {
          this.state.customFields.delete(field.customFieldId)
          await this.emit(
            "CUSTOM_FIELD_DELETION",
            "CUSTOM_FIELD",
            field.customFieldId,
            accountId,
            tenantId,
          )
        }
      return this.empty()
    }
    if (request.method === "PUT") {
      for (const input of inputs) {
        const field = fields().find((row) => row.customFieldId === input.customFieldId)
        if (!field || typeof input.value !== "string")
          return this.problem(400, "INVALID_CUSTOM_FIELD", "customFieldId and value are required")
        this.state.customFields.insert(field.customFieldId, { ...field, value: input.value })
      }
      return this.empty()
    }
    if (request.method !== "POST")
      return this.problem(
        404,
        "NOT_FOUND",
        `No Kill Bill route for ${request.method} ${url.pathname}`,
      )
    if (
      inputs.length === 0 ||
      inputs.some((input) => typeof input.name !== "string" || typeof input.value !== "string")
    )
      return this.problem(400, "INVALID_CUSTOM_FIELD", "Each custom field needs a name and a value")
    for (const input of inputs) {
      const customFieldId = this.newId("field-")
      this.state.customFields.insert(customFieldId, {
        customFieldId,
        objectId,
        objectType,
        accountId,
        name: input.name as string,
        value: input.value as string,
      })
      await this.emit("CUSTOM_FIELD_CREATION", "CUSTOM_FIELD", customFieldId, accountId, tenantId)
    }
    return this.empty(201, { location: this.location(request, url.pathname) })
  }
  /**
   * DELETE /1.0/kb/accounts/{id} (Kill Bill 0.24.16, issue #738) closes the account: with
   * cancelAllSubscriptions its subscriptions stop now (billing at the period end), with
   * writeOffUnpaidInvoices its unpaid invoices are tagged WRITTEN_OFF, and it is tagged
   * AUTO_INVOICING_OFF and blocked by account-service CLOSE_ACCOUNT. 204; the account stays
   * readable. itemAdjustUnpaidInvoices=true is not modelled.
   */
  private async closeAccount(url: URL, accountId: string, tenantId: string) {
    if (!this.account(accountId, tenantId)) return this.objectDoesNotExist("ACCOUNT", accountId)
    if (url.searchParams.get("itemAdjustUnpaidInvoices") === "true")
      return this.problem(
        400,
        "UNSUPPORTED_ACCOUNT_CLOSE",
        "The emulator does not model itemAdjustUnpaidInvoices=true; write unpaid invoices off instead",
      )
    const today = isoDate(this.now())
    if (url.searchParams.get("cancelAllSubscriptions") === "true") {
      const policy = new URL(
        "http://kill-bill/?entitlementPolicy=IMMEDIATE&billingPolicy=END_OF_TERM",
      )
      for (const { value } of this.state.subscriptions.list({
        order: "oldest",
        where: (row) =>
          row.accountId === accountId &&
          (row.cancelledDate === undefined || row.cancelledDate > today),
      }))
        await this.cancelSubscription(value, policy, tenantId)
    }
    if (url.searchParams.get("writeOffUnpaidInvoices") === "true")
      for (const { value } of this.state.invoices.list({
        where: (row) =>
          row.accountId === accountId && row.status === "COMMITTED" && this.owed(row) > 0,
      })) {
        const tagId = this.newId("tag-")
        this.state.tags.insert(`${value.invoiceId}\0${WRITTEN_OFF_TAG_ID}`, {
          tagId,
          objectId: value.invoiceId,
          objectType: "INVOICE",
          tagDefinitionId: WRITTEN_OFF_TAG_ID,
        })
        await this.emit(
          "TAG_CREATION",
          "TAG",
          tagId,
          accountId,
          tenantId,
          tagMeta(WRITTEN_OFF_TAG_ID),
        )
        await this.notifyInvoiceAdjustment(value.invoiceId, tenantId)
      }
    if (!this.autoInvoicingOff(accountId)) {
      const tagId = this.newId("tag-")
      this.state.tags.insert(`${accountId}\0${AUTO_INVOICING_OFF_TAG_ID}`, {
        tagId,
        objectId: accountId,
        objectType: "ACCOUNT",
        tagDefinitionId: AUTO_INVOICING_OFF_TAG_ID,
      })
      await this.emit(
        "TAG_CREATION",
        "TAG",
        tagId,
        accountId,
        tenantId,
        tagMeta(AUTO_INVOICING_OFF_TAG_ID),
      )
    }
    const closed = (this.state.accountBlocking.get(accountId)?.states ?? []).some(
      (state) => state.service === "account-service" && state.stateName === "CLOSE_ACCOUNT",
    )
    if (!closed)
      await this.recordAccountBlockingState(accountId, tenantId, {
        stateName: "CLOSE_ACCOUNT",
        service: "account-service",
        isBlockBilling: false,
        isBlockEntitlement: false,
        isBlockChange: true,
        effectiveDate: today,
        createdAt: new Date(this.now()).toISOString(),
      })
    return this.empty()
  }
  async fetch(request: Request): Promise<Response> {
    const level = (new URL(request.url).searchParams.get("audit") ?? "NONE").toUpperCase()
    // Kill Bill 0.24.16 stamps every row a request writes with its X-Killbill-CreatedBy, -Comment
    // and -Reason, and its X-Request-Id as userToken (one is generated, from the instance's ids,
    // when absent and the request writes).
    const audit: RequestAudit = {
      changeDate: new Date(Math.floor(this.now() / 1000) * 1000).toISOString(),
      changedBy: request.headers.get("x-killbill-createdby") ?? "",
      comments: request.headers.get("x-killbill-comment") ?? null,
      reasonCode: request.headers.get("x-killbill-reason") ?? null,
      userToken: request.headers.get("x-request-id") ?? "",
      level: level === "FULL" || level === "MINIMAL" ? level : "NONE",
    }
    this.retryDueNotifications()
    const scoped: KillBillAPI = Object.create(this)
    scoped.requestAudit = audit
    const response = await scoped.handle(request)
    await this.syncOverdue()
    return response
  }
  /**
   * OVERDUE_CHANGE, then BLOCKING_STATE (overdue-service), when an account's overdue state changed
   * since it was last evaluated: after every request, as Kill Bill 0.24.16 re-evaluates on invoice,
   * payment and clock events (issue #739).
   */
  private async syncOverdue() {
    const earliest = this.earliestUnpaidInvoiceDates()
    for (const { value: account } of this.state.accounts.list({ order: "oldest" })) {
      const name = this.overdueStateSince(earliest.get(account.accountId)).name
      const previous = this.state.overdue.get(account.accountId)?.name ?? CLEAR_OVERDUE_STATE
      if (name === previous) continue
      this.state.overdue.insert(account.accountId, { name })
      const { accountId, tenantId } = account
      await this.emit("OVERDUE_CHANGE", "ACCOUNT", accountId, accountId, tenantId)
      await this.recordAccountBlockingState(accountId, tenantId, {
        stateName: name,
        service: "overdue-service",
        isBlockBilling: false,
        isBlockEntitlement: false,
        isBlockChange: false,
        effectiveDate: isoDate(this.now()),
        createdAt: new Date(this.now()).toISOString(),
      })
    }
  }
  /** The audit stamp for rows the current request writes; billing runs write as Kill Bill. */
  private stamp(changedBy?: string): AuditStamp | undefined {
    const current = this.requestAudit
    if (!current) return undefined
    if (!current.userToken) current.userToken = this.newId("request-")
    const { level: _level, ...stamp } = current
    return changedBy ? { ...stamp, changedBy } : stamp
  }
  /** auditLogs for a read: [] unless audit=MINIMAL (the INSERT) or FULL (also the UPDATE). */
  private auditLogs(
    stamp: AuditStamp | undefined,
    objectType: string,
    objectId: string,
    updated = false,
  ) {
    const level = this.requestAudit?.level ?? "NONE"
    if (level === "NONE" || !stamp) return []
    const row = (changeType: string) => ({
      changeType,
      ...stamp,
      objectType,
      objectId,
      history: null,
    })
    return level === "FULL" && updated ? [row("INSERT"), row("UPDATE")] : [row("INSERT")]
  }
  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/1.0/healthcheck" || url.pathname === "/healthcheck")
      return this.json({ status: "UP" })
    if (!this.basicAuthorized(request)) return this.problem(401, "UNAUTHORIZED", "Unauthorized")
    // Permissions are global to the authenticated user, independent of tenant access.
    if (url.pathname === "/1.0/kb/security/permissions" && request.method === "GET")
      return this.json(["*:*"])
    // Kill Bill 0.24 TenantFilter skips api key headers on exactly /1.0/kb/tenants.
    if (url.pathname === "/1.0/kb/tenants") {
      if (request.method !== "GET" && !request.headers.get("x-killbill-createdby"))
        return this.problem(400, "MISSING_CREATED_BY", "X-Killbill-CreatedBy is required")
      return this.tenants(request, url)
    }
    const tenant = this.authenticatedTenant(request)
    if (!tenant) return this.problem(401, "UNAUTHORIZED", "Unauthorized")
    if (request.method !== "GET" && !request.headers.get("x-killbill-createdby"))
      return this.problem(400, "MISSING_CREATED_BY", "X-Killbill-CreatedBy is required")
    const tenantId = tenant.tenantId
    const path = url.pathname.replace(/^\/1\.0\/kb\/?/, "")
    const parts = path.split("/").filter(Boolean)
    const body = await this.body(request)
    if (
      (parts[0] === "accounts" || parts[0] === "invoices") &&
      parts[1] === "pagination" &&
      parts.length === 2 &&
      request.method === "GET"
    )
      return this.paginate(request, url, parts[0], tenantId)
    if (parts[0] === "tenants" && parts[1] === "registerNotificationCallback")
      return this.notificationCallback(request, url, tenant)
    if (parts[0] === "test" && parts[1] === "clock") {
      const zone = clockZone(url.searchParams.get("timeZone"))
      if (!zone) return this.problem(400, "INVALID_TIMEZONE", "Invalid timezone supplied")
      if (request.method === "GET") return this.json(clockJson(this.now(), zone))
      const requested =
        url.searchParams.get("requestedDate") ??
        (typeof body.requestedDate === "string" ? body.requestedDate : undefined)
      const settings = this.state.settings.get("settings") ?? {
        declineNext: false,
        pendingNext: false,
      }
      // Kill Bill 0.24.16: a POST with no requestedDate resets the test clock to the system time.
      if (requested === undefined && request.method === "POST") {
        const { clockMs: _clockMs, ...rest } = settings
        this.state.settings.insert("settings", rest)
        await this.billDue(tenantId)
        return this.json(clockJson(this.now(), zone))
      }
      const parsed = requested ? Date.parse(requested) : Number.NaN
      if (!Number.isFinite(parsed))
        return this.problem(400, "INVALID_DATE", "requestedDate is required")
      this.state.settings.insert("settings", { ...settings, clockMs: parsed })
      await this.billDue(tenantId)
      this.retryDueNotifications()
      return this.json(clockJson(parsed, zone))
    }
    if (parts[0] === "test" && parts[1] === "queues" && parts.length === 2) {
      if (request.method !== "GET")
        return this.problem(
          404,
          "NOT_FOUND",
          `No Kill Bill route for ${request.method} ${url.pathname}`,
        )
      const raw = url.searchParams.get("timeoutSec")
      if (raw !== null && !/^-?\d+$/.test(raw))
        return this.problem(
          400,
          "INVALID_TIMEOUT",
          "timeoutSec must be an integer number of seconds",
        )
      const timeoutSec = raw === null ? 5 : Number(raw)
      return this.empty((await this.waitForQueues(timeoutSec)) ? 200 : 412)
    }
    if (parts[0] === "catalog") {
      if (request.method === "GET")
        return request.headers.get("accept")?.includes("xml")
          ? new Response(
              this.state.plans
                .list()
                .map(({ value }) => `<plan name="${value.name}" amount="${value.amount}"/>`)
                .join(""),
              { headers: { "content-type": "application/xml" } },
            )
          : this.json(this.catalogJson(tenantId))
      const plans = Array.isArray(body.plans) ? body.plans : []
      for (const raw of plans) {
        const plan = object(raw)
        if (typeof plan.name === "string")
          this.state.plans.insert(plan.name, {
            name: plan.name,
            amount: money(plan.amount),
            ...(typeof plan.currency === "string" ? { currency: plan.currency } : {}),
            ...(typeof plan.intervalDays === "number" ? { intervalDays: plan.intervalDays } : {}),
          })
      }
      if (typeof body.raw === "string") {
        // Kill Bill 0.24.16 keeps one catalog version per effective date and tenant: uploading a
        // date the tenant already has is CatalogApiException 2080 (older and newer dates load).
        const effective = /<effectiveDate>\s*([^<]+?)\s*<\/effectiveDate>/i.exec(body.raw)?.[1]
        const stored = this.state.catalogVersions.get(tenantId)
        const versions = stored?.effectiveDates ?? []
        if (effective && versions.includes(effective))
          return this.javaException(
            400,
            "org.killbill.billing.catalog.api.CatalogApiException",
            2080,
            `Invalid catalog for tenant : ${this.tenantRecordId(tenantId)}`,
          )
        const plans = withBillingAlignment(body.raw, catalogPlans(body.raw), (row) =>
          planPeriod(row),
        )
        // GET /1.0/kb/catalog reads back the latest upload's name, date, currencies and products
        // (Kill Bill 0.24.16, issue #742).
        const currencies = /<currencies>([\s\S]*?)<\/currencies>/i.exec(body.raw)?.[1] ?? ""
        this.state.catalogVersions.insert(tenantId, {
          effectiveDates: effective ? [...versions, effective] : versions,
          name: tagText(body.raw, "catalogName") ?? "default",
          ...(effective ? { effectiveDate: effective } : {}),
          currencies: [...currencies.matchAll(/<currency>\s*([A-Za-z]+)\s*<\/currency>/gi)].map(
            (row) => (row[1] as string).toUpperCase(),
          ),
          recurringBillingMode: tagText(body.raw, "recurringBillingMode") ?? "IN_ADVANCE",
          plans: [...new Set([...(stored?.plans ?? []), ...plans.map((plan) => plan.name)])],
        })
        for (const plan of plans) this.state.plans.insert(plan.name, plan)
      }
      return this.empty(201)
    }
    if (parts[0] === "accounts" && parts.length === 1) {
      if (request.method === "GET") {
        const external = url.searchParams.get("externalKey")
        const account = external ? this.byExternal(external, tenantId) : undefined
        return account
          ? this.json(this.publicAccount(account))
          : this.accountKeyNotFound(external ?? "")
      }
      // Kill Bill 0.24.16 keys an unkeyed account by its own id (parity scenario
      // auto-invoicing-off), as it does payments and subscriptions.
      const accountId = this.newId("acc-")
      const externalKey = typeof body.externalKey === "string" ? body.externalKey : accountId
      // Kill Bill 0.24 maps ErrorCode.ACCOUNT_ALREADY_EXISTS (3000) to HTTP 409.
      const prior = this.byExternal(externalKey, tenantId)
      if (prior)
        return this.json(
          {
            className: "org.killbill.billing.account.api.AccountApiException",
            code: 3000,
            message: `Account already exists for key ${externalKey}`,
            causeClassName: null,
            causeMessage: null,
            stackTrace: [],
          },
          409,
        )
      if (typeof body.currency !== "string")
        return this.problem(400, "INVALID_ACCOUNT", "currency is required")
      const account: Account = {
        ...body,
        accountId,
        tenantId,
        externalKey,
        currency: body.currency,
        timeZone: typeof body.timeZone === "string" ? body.timeZone : "UTC",
        referenceTime: new Date(this.now()).toISOString(),
        accountBalance: 0,
        accountCBA: 0,
      }
      this.state.accounts.insert(accountId, account)
      this.audit(request, "ACCOUNT", accountId)
      await this.emit("ACCOUNT_CREATION", "ACCOUNT", accountId, accountId, tenantId)
      return this.empty(201, { location: this.location(request, `/1.0/kb/accounts/${accountId}`) })
    }
    if (parts[0] === "accounts" && parts.length === 2 && request.method === "GET") {
      const account = this.account(parts[1] as string, tenantId)
      return account
        ? this.json(this.publicAccount(account))
        : this.objectDoesNotExist("ACCOUNT", parts[1] as string)
    }
    if (parts[0] === "accounts" && parts.length === 2 && request.method === "PUT") {
      const account = this.account(parts[1] as string, tenantId)
      if (!account) return this.objectDoesNotExist("ACCOUNT", parts[1] as string)
      const immutable = ["accountId", "externalKey", "currency", "timeZone", "referenceTime"]
      for (const field of immutable)
        if (field in body && body[field] !== account[field])
          return this.problem(400, "INVALID_ACCOUNT", `${field} cannot be changed`)
      const mutable = ["name", "email"]
      for (const field of Object.keys(body))
        if (!immutable.includes(field) && !mutable.includes(field))
          return this.problem(
            400,
            "UNSUPPORTED_ACCOUNT_UPDATE",
            `Updating ${field} is not modelled`,
          )
      const changes: Input = {}
      for (const field of mutable) {
        const value = body[field]
        if (
          value === undefined ||
          (value === null && url.searchParams.get("treatNullAsReset") !== "true")
        )
          continue
        if (value !== null && typeof value !== "string")
          return this.problem(400, "INVALID_ACCOUNT", `${field} must be a string or null`)
        changes[field] = value
      }
      this.state.accounts.insert(account.accountId, { ...account, ...changes })
      this.audit(request, "ACCOUNT", account.accountId)
      await this.emit("ACCOUNT_CHANGE", "ACCOUNT", account.accountId, account.accountId, tenantId)
      return this.empty()
    }
    const accountId = parts[0] === "accounts" ? (parts[1] as string) : undefined
    if (accountId && parts[2] === "overdue" && parts.length === 3 && request.method === "GET") {
      if (!this.account(accountId, tenantId)) return this.objectDoesNotExist("ACCOUNT", accountId)
      return this.json(this.overdueState(accountId))
    }
    if (accountId && parts[2] && !this.account(accountId, tenantId))
      return this.objectDoesNotExist("ACCOUNT", accountId)
    if (accountId && parts[2] === "paymentMethods") {
      if (!this.account(accountId, tenantId)) return this.objectDoesNotExist("ACCOUNT", accountId)
      if (request.method === "GET")
        return this.json(
          this.state.methods
            .list({ where: (m) => m.accountId === accountId })
            .map(({ value }) => value),
        )
      const externalKey =
        typeof body.externalKey === "string" ? body.externalKey : this.newId("pm-key-")
      const prior = this.state.methods
        .list({
          where: (m) =>
            m.externalKey === externalKey && this.account(m.accountId, tenantId) !== undefined,
        })
        .map(({ value }) => value)[0]
      if (prior)
        return this.problem(400, "PAYMENT_METHOD_ALREADY_EXISTS", "Payment method already exists")
      const paymentMethodId = this.newId("pm-")
      const makeDefault =
        url.searchParams.get("isDefault") === "true" ||
        this.state.methods.list({ where: (m) => m.accountId === accountId }).length === 0
      if (makeDefault)
        for (const { value } of this.state.methods.list({
          where: (m) => m.accountId === accountId,
        }))
          this.state.methods.insert(value.paymentMethodId, { ...value, isDefault: false })
      const method: PaymentMethod = {
        ...body,
        paymentMethodId,
        accountId,
        externalKey,
        pluginName: typeof body.pluginName === "string" ? body.pluginName : "__EXTERNAL_PAYMENT__",
        isDefault: makeDefault,
      }
      this.state.methods.insert(paymentMethodId, method)
      this.audit(request, "PAYMENT_METHOD", paymentMethodId)
      return this.empty(201, {
        location: this.location(request, `/1.0/kb/paymentMethods/${paymentMethodId}`),
      })
    }
    if (parts[0] === "paymentMethods") {
      const method = parts[1]
        ? this.state.methods.get(parts[1])
        : this.state.methods
            .list({ where: (m) => m.externalKey === url.searchParams.get("externalKey") })
            .map(({ value }) => value)[0]
      return method && this.account(method.accountId, tenantId)
        ? this.json({ auditLogs: [], ...method })
        : this.problem(404, "PAYMENT_METHOD_DOES_NOT_EXIST", "Payment method not found")
    }
    if (parts[0] === "subscriptions" && parts.length === 1 && request.method === "POST") {
      const inputs = Array.isArray(body) ? (body as unknown as Input[]) : [body]
      // 0.24 createSubscription locates the subscription, not the bundle.
      let createdSubscriptionId = ""
      for (const input of inputs) {
        if (
          typeof input.accountId !== "string" ||
          !this.account(input.accountId, tenantId) ||
          typeof input.planName !== "string"
        )
          return this.problem(
            400,
            "INVALID_SUBSCRIPTION",
            "valid accountId and planName are required",
          )
        // Kill Bill 0.24.10 with no catalog uploaded fails before it looks the plan up.
        if (this.state.plans.list().length === 0)
          return this.javaException(
            500,
            "java.lang.IllegalStateException",
            null,
            `No existing versions in the VersionedCatalog catalog for input date ${javaDate(this.now())}`,
          )
        if (!this.plan(input.planName)) {
          const message = `Could not find any plans named '${input.planName}'`
          return this.javaException(
            400,
            "org.killbill.billing.subscription.api.user.SubscriptionBaseApiException",
            2021,
            message,
            { className: "org.killbill.billing.catalog.api.CatalogApiException", message },
          )
        }
        const givenKey = typeof input.externalKey === "string" ? input.externalKey : undefined
        const bundleKey =
          typeof input.bundleExternalKey === "string" && input.bundleExternalKey
            ? input.bundleExternalKey
            : undefined
        const plan = this.plan(input.planName) as CatalogPlan
        // Kill Bill 0.24.16 (issue #737): bundleExternalKey names the bundle. A bundle with that key
        // and an active base subscription refuses another base (1015) and takes an add-on its base
        // product makes available (else 1019); with no active base, a new bundle takes the key.
        const keyed =
          bundleKey === undefined ? undefined : this.activeBundle(input.accountId, bundleKey)
        if (keyed && plan.productCategory !== "ADD_ON")
          return this.javaException(
            400,
            "org.killbill.billing.subscription.api.user.SubscriptionBaseApiException",
            1015,
            `Subscription bundle ${bundleKey} already has a base subscription`,
          )
        if (keyed && !(keyed.base.availableAddons ?? []).includes(plan.product ?? plan.name))
          return this.javaException(
            400,
            "org.killbill.billing.subscription.api.user.SubscriptionBaseApiException",
            1019,
            `Can't create AddOn ${plan.name} for BasePlan ${keyed.base.product ?? keyed.base.name} (Not available)`,
          )
        const subscriptionId = this.newId("sub-")
        // Kill Bill 0.24.16 keys an unkeyed subscription and its bundle by their own ids.
        const externalKey = givenKey ?? subscriptionId
        if (
          this.state.subscriptions.list({
            where: (s) =>
              s.externalKey === externalKey && this.account(s.accountId, tenantId) !== undefined,
          }).length
        )
          return this.problem(
            400,
            "SUBSCRIPTION_ALREADY_EXISTS",
            "Subscription external key already exists",
          )
        const bundleId =
          typeof input.bundleId === "string"
            ? input.bundleId
            : (keyed?.bundle.bundleId ?? this.newId("bundle-"))
        if (!this.state.bundles.has(bundleId))
          this.state.bundles.insert(bundleId, {
            bundleId,
            accountId: input.accountId,
            externalKey: bundleKey ?? bundleId,
            subscriptions: [],
          })
        if (!createdSubscriptionId) createdSubscriptionId = subscriptionId
        // The emulator keeps one start day for entitlement and billing: a billingDate alone (no
        // entitlementDate) starts both on it (issue #645; best guess when the two differ).
        const date =
          url.searchParams.get("entitlementDate") ??
          url.searchParams.get("billingDate") ??
          isoDate(this.now())
        // A billCycleDayLocal sent on create is the BCD from the start: no change when it is the
        // start day, otherwise a change effective from the start.
        const { billCycleDayLocal: requestedBcd, bundleExternalKey: _bundleKey, ...fields } = input
        // A TRIAL phase bills nothing recurring: billing (and the account BCD) starts at its end.
        const trialEndDate = plan.trial ? addDuration(date, plan.trial) : undefined
        const aligned = this.accountAlignedBcd(
          input.accountId,
          input.planName,
          trialEndDate ?? date,
          typeof requestedBcd === "number",
        )
        const startBcd =
          typeof requestedBcd === "number" && requestedBcd !== dayOfMonth(date)
            ? { bcdChanges: [{ day: requestedBcd, effectiveFrom: date }] }
            : aligned.day !== undefined
              ? {
                  bcdChanges: [
                    { day: aligned.day, effectiveFrom: trialEndDate ?? date, fromAccount: true },
                  ],
                }
              : {}
        const subscription: Subscription = {
          ...fields,
          ...startBcd,
          subscriptionId,
          accountId: input.accountId,
          bundleId,
          externalKey,
          planName: input.planName,
          phaseType: plan.trial
            ? "TRIAL"
            : typeof input.phaseType === "string"
              ? input.phaseType
              : "EVERGREEN",
          state: date > isoDate(this.now()) ? "PENDING" : "ACTIVE",
          startDate: date,
          ...(trialEndDate ? { trialEndDate } : {}),
          // Kill Bill 0.24.16 reports chargedThroughDate null until the first invoice.
          createdAt: new Date(this.now()).toISOString(),
        }
        this.state.subscriptions.insert(subscriptionId, subscription)
        const bundle = this.state.bundles.get(bundleId)
        if (bundle)
          this.state.bundles.insert(bundleId, {
            ...bundle,
            subscriptions: [...bundle.subscriptions, subscriptionId],
          })
        this.audit(request, "SUBSCRIPTION", subscriptionId)
        await this.notifySubscription("SUBSCRIPTION_CREATION", subscription, tenantId, "REQUESTED")
        // Kill Bill 0.24.10 (#652): SUBSCRIPTION_CREATION (entitlement), ENTITLEMENT_CREATION,
        // ACCOUNT_CHANGE when the account BCD is set, then SUBSCRIPTION_CREATION (billing).
        await this.emit(
          "ENTITLEMENT_CREATION",
          "SUBSCRIPTION",
          subscriptionId,
          input.accountId,
          tenantId,
        )
        // Kill Bill records the account BCD a first ACCOUNT-aligned subscription sets (issue #643).
        if (aligned.accountChanged)
          await this.emit("ACCOUNT_CHANGE", "ACCOUNT", input.accountId, input.accountId, tenantId)
        await this.notifySubscription("SUBSCRIPTION_CREATION", subscription, tenantId, "EFFECTIVE")
      }
      await this.billDue(tenantId)
      return this.empty(201, {
        location: this.location(request, `/1.0/kb/subscriptions/${createdSubscriptionId}`),
      })
    }
    if (parts[0] === "subscriptions" && parts[1]) {
      const subscription = this.state.subscriptions.get(parts[1])
      if (!subscription || !this.account(subscription.accountId, tenantId))
        return this.objectDoesNotExist("SUBSCRIPTION", parts[1])
      if (parts[2] === "customFields" && parts.length === 3)
        return this.customFieldsRoute(
          request,
          url,
          body,
          "SUBSCRIPTION",
          subscription.subscriptionId,
          subscription.accountId,
          tenantId,
        )
      if (parts[2] === "tags" && parts.length === 3)
        return this.tagsRoute(
          request,
          url,
          body,
          "SUBSCRIPTION",
          subscription.subscriptionId,
          subscription.accountId,
          tenantId,
        )
      if (parts[2] === "block" && parts.length === 3) {
        if (request.method !== "POST")
          return this.problem(405, "METHOD_NOT_ALLOWED", "Use POST to add a blocking state")
        const state = this.blockingStateInput(url, body)
        if (state instanceof Response) return state
        const before = subscription.blockingStates ?? []
        this.state.subscriptions.insert(subscription.subscriptionId, {
          ...subscription,
          blockingStates: [...before, state],
        })
        await this.notifyBlockingState(
          "SUBSCRIPTION",
          subscription.subscriptionId,
          subscription.accountId,
          tenantId,
          before,
          state,
        )
        // Kill Bill re-runs the account's invoicing on a blocking state change: a pause credits
        // the rest of the period and a resume bills from that day.
        await this.billDue(tenantId, subscription.accountId)
        this.audit(request, "SUBSCRIPTION", subscription.subscriptionId)
        return this.empty(201, {
          location: this.location(
            request,
            `/1.0/kb/accounts/${subscription.accountId}/block?blockingStateTypes=SUBSCRIPTION`,
          ),
        })
      }
      if (parts[2] === "bcd" && parts.length === 3) {
        if (request.method !== "PUT")
          return this.problem(405, "METHOD_NOT_ALLOWED", "Use PUT to update the BCD")
        const day = body.billCycleDayLocal
        if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 31)
          return this.problem(
            400,
            "INVALID_BCD",
            "billCycleDayLocal must be an integer from 1 to 31",
          )
        // Kill Bill 0.24.16 moves the billing day of month-based plans of any length (an annual
        // plan reads it from its first new billing day on); day-based plans keep theirs.
        if (periodMonths(this.plan(subscription.planName)?.intervalDays) === 0) return this.empty()
        const effective = url.searchParams.get("effectiveFromDate") ?? isoDate(this.now())
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(effective) ||
          !Number.isFinite(Date.parse(effective)) ||
          isoDate(Date.parse(effective)) !== effective
        )
          return this.problem(
            400,
            "INVALID_DATE",
            "effectiveFromDate must be a valid YYYY-MM-DD date",
          )
        if (
          effective < isoDate(this.now()) ||
          url.searchParams.has("forceNewBcdWithPastEffectiveDate")
        )
          return this.problem(
            400,
            "UNSUPPORTED_BCD",
            "The emulator does not model retroactive BCD changes",
          )
        if (
          body.subscriptionId !== undefined &&
          body.subscriptionId !== subscription.subscriptionId
        )
          return this.problem(400, "INVALID_SUBSCRIPTION", "subscriptionId must match the path")
        // Kill Bill keeps every BCD change; a later one with the same effective date replaces it.
        const bcdChanges = [
          ...this.bcdSchedule(subscription).filter((change) => change.effectiveFrom !== effective),
          { day, effectiveFrom: effective },
        ].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
        this.state.subscriptions.insert(subscription.subscriptionId, {
          ...subscription,
          billCycleDayLocal: day,
          bcdEffectiveFromDate: effective,
          bcdChanges,
        })
        this.audit(request, "SUBSCRIPTION", subscription.subscriptionId)
        return this.empty()
      }
      if (parts[2] === "uncancel" && request.method === "PUT") {
        const next = { ...subscription, state: "ACTIVE" as const }
        delete next.cancelledDate
        delete next.billingEndDate
        delete next.cancelledAt
        delete next.billingStopFirst
        this.state.subscriptions.insert(subscription.subscriptionId, next)
        // Best guess, not oracle-verified: an uncancel is REQUESTED.
        await this.notifySubscription("SUBSCRIPTION_UNCANCEL", next, tenantId, "REQUESTED")
        return this.empty()
      }
      if (parts[2] === "undoChangePlan" && request.method === "PUT") {
        const pending = (subscription.planChanges ?? []).some((row) => !row.applied)
        if (!subscription.pendingChangePlan && !pending)
          return this.json(
            {
              className: "org.killbill.billing.subscription.api.user.SubscriptionBaseApiException",
              code: 1071,
              message:
                "Subscription (billing) " +
                `${subscription.subscriptionId} does not have a pending change plan: ` +
                "Failed to undo change plan",
              causeClassName: null,
              causeMessage: null,
              stackTrace: [],
            },
            400,
          )
        const next = {
          ...subscription,
          planChanges: (subscription.planChanges ?? []).filter((row) => row.applied),
        }
        delete next.pendingChangePlan
        this.state.subscriptions.insert(subscription.subscriptionId, next)
        return this.empty()
      }
      if (parts[2] === "changePlan" && request.method === "DELETE") {
        const next = {
          ...subscription,
          planChanges: (subscription.planChanges ?? []).filter((row) => row.applied),
        }
        delete next.pendingChangePlan
        this.state.subscriptions.insert(subscription.subscriptionId, next)
        this.clearEntitlement(subscription.subscriptionId)
        return this.empty()
      }
      if (request.method === "GET") return this.json(this.subscriptionJson(subscription))
      if (request.method === "DELETE") {
        // cancelSubscription sends the cancel notifications (before any repair invoice's).
        const rejected = await this.cancelSubscription(subscription, url, tenantId)
        if (rejected) return rejected
        return this.empty()
      }
      if (request.method === "PUT") {
        // Kill Bill 0.24.10 (#651): a plan by name or product spec, else a CatalogApiException.
        const spec = resolvePlanSpec(
          body,
          this.state.plans.list().map(({ value }) => value),
          (plan) => planPeriod(plan),
        )
        if (!spec) return this.problem(400, "INVALID_PLAN", "Unknown plan")
        if ("miss" in spec)
          return this.javaException(
            400,
            "org.killbill.billing.catalog.api.CatalogApiException",
            spec.miss.code,
            spec.miss.message,
          )
        const planName = spec.plan.name
        const today = isoDate(this.now())
        const requested = url.searchParams.get("requestedDate")
        const requestedDay = requested?.slice(0, 10)
        if (
          requestedDay !== undefined &&
          (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDay) ||
            isoDate(Date.parse(requestedDay)) !== requestedDay)
        )
          return this.problem(400, "INVALID_DATE", "requestedDate must be a valid date")
        const policy = url.searchParams.get("billingPolicy") ?? (requested ? null : "IMMEDIATE")
        const overrides = Array.isArray(body.priceOverrides)
          ? body.priceOverrides.map(object)
          : undefined
        const change = {
          planName,
          fromPlanName: subscription.planName,
          createdAt: new Date(this.now()).toISOString(),
        }
        // Kill Bill 0.24.16: SUBSCRIPTION_CHANGE REQUESTED now, EFFECTIVE when the plan changes
        // (at once for an immediate change, ahead of its invoice).
        await this.notifySubscription("SUBSCRIPTION_CHANGE", subscription, tenantId, "REQUESTED")
        // Kill Bill 0.24.16 (parity scenarios change-*): END_OF_TERM changes the plan on the
        // charged-through date; a requestedDate alone on that day; IMMEDIATE (or a day that has
        // come) now, billing the difference at once. Each is a CHANGE event from the request on.
        if (policy === "END_OF_TERM") {
          const day = subscription.chargedThroughDate ?? subscription.startDate
          const next = {
            ...subscription,
            pendingChangePlan: planName,
            planChanges: [
              ...(subscription.planChanges ?? []).filter((row) => row.applied),
              { ...change, effectiveDate: day, endOfTerm: true },
            ],
          }
          this.state.subscriptions.insert(subscription.subscriptionId, next)
          this.scheduleEntitlement(next)
        } else if (requestedDay !== undefined && requestedDay > today) {
          const next = {
            ...subscription,
            planChanges: [
              ...(subscription.planChanges ?? []).filter((row) => row.applied),
              { ...change, effectiveDate: requestedDay },
            ],
          }
          delete next.pendingChangePlan
          this.state.subscriptions.insert(subscription.subscriptionId, next)
        } else {
          const day = requestedDay ?? today
          const recorded = {
            ...subscription,
            planChanges: [
              ...(subscription.planChanges ?? []).filter((row) => row.applied),
              { ...change, effectiveDate: day, ...(requestedDay ? {} : { immediate: true }) },
            ],
          }
          await this.applyPlanChange(recorded, planName, day, tenantId, overrides)
        }
        return this.empty()
      }
    }
    if (accountId && parts[2] === "bundles" && request.method === "GET")
      return this.json(
        this.bundlesJson(accountId, url.searchParams.get("externalKey")).filter(
          (bundle) =>
            !url.searchParams.has("bundlesFilter") ||
            (url.searchParams.get("bundlesFilter") ?? "").split(",").includes(bundle.bundleId),
        ),
      )
    // Kill Bill 0.24.16 (issue #737): the tenant's bundles with that key, or SubscriptionApiException 1084.
    if (parts[0] === "bundles" && parts.length === 1 && request.method === "GET") {
      const key = url.searchParams.get("externalKey") ?? ""
      const found = this.state.accounts
        .list({ order: "oldest", where: (row) => row.tenantId === tenantId })
        .flatMap(({ value }) => this.bundlesJson(value.accountId, key))
      if (found.length > 0) return this.json(found)
      const message = `Could not find a bundle matching key ${key}`
      return this.javaException(
        404,
        "org.killbill.billing.entitlement.api.SubscriptionApiException",
        1084,
        message,
        {
          className: "org.killbill.billing.subscription.api.user.SubscriptionBaseApiException",
          message,
        },
      )
    }
    // Kill Bill 0.24.16 BundleResource.renameExternalKey -> SubscriptionApi.updateExternalKey (#971).
    if (
      parts[0] === "bundles" &&
      parts[2] === "renameKey" &&
      parts.length === 3 &&
      request.method === "PUT"
    )
      return this.renameBundleKey(parts[1] as string, body, tenantId)
    if (accountId && parts[2] === "invoicePayments" && request.method === "POST") {
      // Kill Bill 0.24.16 AccountResource.payAllInvoices (#972): paymentAmount caps the total paid.
      const rawAmount = url.searchParams.get("paymentAmount")
      const requestedAmount = rawAmount === null ? undefined : Number(rawAmount)
      if (
        rawAmount !== null &&
        (!/^\s*[+-]?(\d+\.?\d*|\.\d+)\s*$/.test(rawAmount) ||
          !Number.isFinite(requestedAmount) ||
          (requestedAmount as number) <= 0)
      )
        return this.problem(
          400,
          "INVALID_PAYMENT_AMOUNT",
          `paymentAmount must be a positive number, got '${rawAmount}'`,
        )
      const pluginProperties = pluginPropertiesOf(url)
      const targetDate = url.searchParams.get("targetDate") ?? isoDate(this.now())
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
        !Number.isFinite(Date.parse(targetDate)) ||
        isoDate(Date.parse(targetDate)) !== targetDate
      )
        return this.problem(400, "INVALID_DATE", "targetDate must be a valid YYYY-MM-DD date")
      // Oldest first: Kill Bill orders invoices by target date (INVOICE_MODEL_DAO_COMPARATOR); ties
      // by invoice number (best guess, not oracle-verified).
      const unpaid = this.state.invoices
        .list({
          where: (invoice) =>
            invoice.accountId === accountId &&
            invoice.status !== "VOID" &&
            this.owed(invoice) > 0 &&
            invoice.targetDate <= targetDate,
        })
        .map(({ value }) => value)
        .sort(
          (a, b) =>
            a.targetDate.localeCompare(b.targetDate) ||
            Number(a.invoiceNumber) - Number(b.invoiceNumber),
        )
      if (unpaid.length === 0) return this.empty()
      const external = url.searchParams.get("externalPayment") === "true"
      const methodId = external
        ? this.externalPaymentMethod(accountId).paymentMethodId
        : (url.searchParams.get("paymentMethodId") ??
          this.defaultPaymentMethod(accountId)?.paymentMethodId)
      let remaining =
        requestedAmount === undefined ? Number.POSITIVE_INFINITY : money(requestedAmount as number)
      let paid = 0
      for (const invoice of unpaid) {
        if (remaining <= 0) break
        const owed = this.state.invoices.get(invoice.invoiceId)?.balance ?? 0
        const amount = money(Math.min(owed, remaining))
        if (amount <= 0) continue
        await this.pay(
          accountId,
          tenantId,
          { amount, transactionType: "PURCHASE" },
          invoice.invoiceId,
          methodId,
          external,
          pluginProperties,
        )
        paid += 1
        remaining = money(remaining - amount)
      }
      // Kill Bill 0.24.16 turns what an external paymentAmount leaves over into account credit
      // (invoiceApi.insertCredits); a payment-method payment leaves it unspent.
      if (external && Number.isFinite(remaining) && remaining > 0)
        await this.createInvoice(
          accountId,
          tenantId,
          [
            { itemType: "CREDIT_ADJ", amount: -remaining },
            { itemType: "CBA_ADJ", amount: remaining, description: "Adjustment (account credit)" },
          ],
          "Credit",
          { status: "COMMITTED", useCredit: false },
        )
      if (paid === 0) return this.empty()
      return this.empty(201, {
        location: this.location(request, `/1.0/kb/accounts/${accountId}/invoices`),
      })
    }
    if (accountId && parts[2] === "invoices" && request.method === "GET") {
      const components = url.searchParams.get("includeInvoiceComponents") === "true"
      return this.json(
        this.state.invoices
          .list({ where: (i) => i.accountId === accountId })
          .map(({ value }) => value)
          // Kill Bill lists invoices by number; an update must not move one to the end.
          .sort((a, b) => Number(a.invoiceNumber) - Number(b.invoiceNumber))
          .map((value) => this.invoiceJson(value, components)),
      )
    }
    if (accountId && parts[2] === "tags" && parts.length === 3) {
      const held = this.autoInvoicingOff(accountId)
      const answer = await this.tagsRoute(
        request,
        url,
        body,
        "ACCOUNT",
        accountId,
        accountId,
        tenantId,
      )
      // Removing AUTO_INVOICING_OFF bills what was held.
      if (request.method === "DELETE" && held && !this.autoInvoicingOff(accountId))
        await this.billDue(tenantId, accountId)
      return answer
    }
    if (accountId && parts[2] === "customFields" && parts.length === 3)
      return this.customFieldsRoute(request, url, body, "ACCOUNT", accountId, accountId, tenantId)
    if (accountId && parts.length === 2 && request.method === "DELETE")
      return this.closeAccount(url, accountId, tenantId)
    if (accountId && parts[2] === "block" && parts.length === 3 && request.method === "POST")
      return this.addAccountBlockingState(request, url, body, accountId, tenantId)
    if (
      parts[0] === "invoices" &&
      parts[1] === "charges" &&
      parts[2] &&
      request.method === "POST"
    ) {
      const inputs = Array.isArray(body) ? (body as unknown as Input[]) : [body]
      const invoice = await this.createInvoice(parts[2], tenantId, inputs)
      return invoice
        ? this.empty(201, {
            location: this.location(request, `/1.0/kb/invoices/${invoice.invoiceId}`),
          })
        : this.objectDoesNotExist("ACCOUNT", parts[2])
    }
    if (parts[0] === "credits" && request.method === "POST") {
      const inputs = Array.isArray(body) ? (body as unknown as Input[]) : [body]
      const account = inputs[0]?.accountId
      if (typeof account !== "string")
        return this.problem(400, "INVALID_CREDIT", "accountId required")
      // Kill Bill 0.24.16: each credit is a CREDIT_ADJ (-amount) and a CBA_ADJ (+amount) on a new
      // invoice, COMMITTED with autoCommit=true and DRAFT otherwise; the answer is 200 with the
      // CREDIT_ADJ items, their amounts positive.
      const today = isoDate(this.now())
      const invoice = await this.createInvoice(
        account,
        tenantId,
        inputs.flatMap((item) => {
          const amount = Math.abs(money(item.amount))
          return [
            {
              ...item,
              itemType: "CREDIT_ADJ",
              amount: -amount,
              startDate: today,
              endDate: today,
            },
            {
              itemType: "CBA_ADJ",
              amount,
              description: "Adjustment (account credit)",
              startDate: today,
              endDate: today,
            },
          ]
        }),
        "Credit",
        {
          status: url.searchParams.get("autoCommit") === "true" ? "COMMITTED" : "DRAFT",
          useCredit: false,
        },
      )
      if (!invoice) return this.objectDoesNotExist("ACCOUNT", account)
      return this.json(
        invoice.items
          .filter((item) => item.itemType === "CREDIT_ADJ")
          .map((item) => ({ ...this.invoiceItemJson(item), amount: -item.amount })),
      )
    }
    if (parts[0] === "invoices" && parts.length === 1 && request.method === "POST")
      return this.invoiceThrough(request, url, tenantId)
    if (parts[0] === "paymentTransactions" && parts.length === 1 && request.method === "GET") {
      const key = url.searchParams.get("transactionExternalKey") ?? ""
      const payment = this.state.payments
        .list({
          where: (row) =>
            this.account(row.accountId, tenantId) !== undefined &&
            row.transactions.some((transaction) => transaction.transactionExternalKey === key),
        })
        .map(({ value }) => value)[0]
      if (!payment)
        return this.javaException(
          404,
          "org.killbill.billing.payment.api.PaymentApiException",
          7020,
          `Payment ${key} does not exist`,
        )
      return this.json(this.paymentJson(payment))
    }
    if (parts[0] === "invoices" && parts[1] === "dryRun" && request.method === "POST") {
      const previewAccountId = url.searchParams.get("accountId") ?? ""
      const account = this.account(previewAccountId, tenantId)
      if (!account) return this.objectDoesNotExist("ACCOUNT", previewAccountId)
      const upcoming = body.dryRunType === "UPCOMING_INVOICE"
      if (
        body.dryRunAction !== undefined ||
        (body.dryRunType !== undefined && body.dryRunType !== "TARGET_DATE" && !upcoming)
      )
        return this.problem(
          400,
          "UNSUPPORTED_DRY_RUN",
          "Emulator supports TARGET_DATE and UPCOMING_INVOICE previews only",
        )
      // Kill Bill 0.24.16 (issue #740): UPCOMING_INVOICE previews the account's next invoice, the
      // one due on its earliest next billing day, and ignores targetDate; nothing due is 204.
      const next = upcoming ? this.nextBillingDay(previewAccountId) : undefined
      if (upcoming && next === undefined) return this.empty()
      const targetDate = next ?? url.searchParams.get("targetDate") ?? isoDate(this.now())
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
        !Number.isFinite(Date.parse(targetDate)) ||
        isoDate(Date.parse(targetDate)) !== targetDate
      )
        return this.problem(400, "INVALID_DATE", "targetDate must be a valid YYYY-MM-DD date")
      // Preview ids are UUIDs derived from the request, so a preview consumes no ids.
      const previewId = uuidFrom(opaqueToken(`preview:${previewAccountId}:${targetDate}`, 32))
      const items: InvoiceItem[] = []
      for (const { value: subscription } of this.state.subscriptions.list({
        where: (value) => value.accountId === previewAccountId && this.billable(value, targetDate),
      })) {
        if (this.subscriptionBlocked(subscription, targetDate, "billing")) continue
        const planName = subscription.pendingChangePlan ?? subscription.planName
        const plan = this.plan(planName)
        if (!plan) continue
        // Preview the due recurring charges without consuming IDs, advancing the clock,
        // applying scheduled changes, creating invoices or sending payment notifications.
        const due = this.duePeriods({ ...subscription, planName }, plan, targetDate).items
        const bound = this.safetyBound(subscription, planName, due, isoDate(this.now()))
        if (bound) return bound
        for (const [index, item] of due.entries())
          items.push({
            ...item,
            invoiceItemId: uuidFrom(
              opaqueToken(`preview-item:${subscription.subscriptionId}:${targetDate}:${index}`, 32),
            ),
            invoiceId: previewId,
            accountId: previewAccountId,
            currency: plan.currency ?? account.currency,
          } as InvoiceItem)
      }
      if (items.length === 0) return this.empty()
      const amount = money(items.reduce((total, item) => total + item.amount, 0))
      return this.json({
        invoiceId: previewId,
        accountId: previewAccountId,
        invoiceNumber: null,
        invoiceDate: isoDate(this.now()),
        targetDate,
        currency: account.currency,
        status: "COMMITTED",
        amount,
        balance: amount,
        creditAdj: 0,
        refundAdj: 0,
        items,
      })
    }
    // Kill Bill 0.24.16 (issue #738): an unknown number is InvoiceApiException 4018, answered 400.
    if (parts[0] === "invoices" && parts[1] === "byNumber" && parts.length === 3) {
      const invoice = this.state.invoices
        .list({
          where: (row) =>
            row.invoiceNumber === parts[2] && this.account(row.accountId, tenantId) !== undefined,
        })
        .map(({ value }) => value)[0]
      return invoice
        ? this.json(this.invoiceJson(invoice))
        : this.javaException(
            400,
            "org.killbill.billing.invoice.api.InvoiceApiException",
            4018,
            `No invoice could be found for number ${parts[2]}.`,
          )
    }
    if (parts[0] === "invoices" && parts[1]) {
      const invoice = this.state.invoices.get(parts[1])
      if (!invoice || !this.account(invoice.accountId, tenantId))
        return this.objectDoesNotExist("INVOICE", parts[1])
      if (parts[2] === "tags" && parts.length === 3)
        return this.tagsRoute(
          request,
          url,
          body,
          "INVOICE",
          invoice.invoiceId,
          invoice.accountId,
          tenantId,
        )
      if (parts[2] === "customFields" && parts.length === 3)
        return this.customFieldsRoute(
          request,
          url,
          body,
          "INVOICE",
          invoice.invoiceId,
          invoice.accountId,
          tenantId,
        )
      if (parts.length === 2 && request.method === "POST") {
        const item = invoice.items.find(
          (candidate) => candidate.invoiceItemId === body.invoiceItemId,
        )
        if (
          !item ||
          body.accountId !== invoice.accountId ||
          invoice.status === "VOID" ||
          item.amount <= 0 ||
          item.itemType === "ITEM_ADJ"
        )
          return this.problem(
            400,
            "INVALID_INVOICE_ITEM_ADJUSTMENT",
            "A positive invoice item and its accountId are required",
          )
        const adjusted = invoice.items
          .filter(
            (candidate) =>
              candidate.itemType === "ITEM_ADJ" &&
              candidate.linkedInvoiceItemId === item.invoiceItemId,
          )
          .reduce((total, candidate) => total + candidate.amount, 0)
        const remaining = money(item.amount + adjusted)
        const amount = body.amount === undefined ? remaining : body.amount
        if (
          typeof amount !== "number" ||
          !Number.isFinite(amount) ||
          amount <= 0 ||
          money(amount) <= 0 ||
          money(amount) > remaining ||
          (body.currency !== undefined && body.currency !== item.currency)
        )
          return this.problem(
            400,
            "INVALID_INVOICE_ITEM_ADJUSTMENT",
            "Adjustment must be positive, use the item currency, and not exceed its remaining amount",
          )
        const adjustmentAudit = this.stamp()
        const adjustment: InvoiceItem = {
          invoiceItemId: this.newId("item-"),
          invoiceId: invoice.invoiceId,
          accountId: invoice.accountId,
          itemType: "ITEM_ADJ",
          amount: -money(amount),
          currency: item.currency,
          description:
            typeof body.description === "string" ? body.description : "Invoice item adjustment",
          startDate: isoDate(this.now()),
          linkedInvoiceItemId: item.invoiceItemId,
          ...(adjustmentAudit ? { audit: adjustmentAudit } : {}),
        }
        // Kill Bill 0.24.16 (parity scenario `item-adjust-paid`): what the adjustment takes
        // beyond the open balance becomes account credit (CBA_ADJ), so the balance stays at 0.
        const credit = money(money(amount) - Math.max(invoice.balance, 0))
        const cba: InvoiceItem[] =
          credit > 0
            ? [
                {
                  invoiceItemId: this.newId("item-"),
                  invoiceId: invoice.invoiceId,
                  accountId: invoice.accountId,
                  itemType: "CBA_ADJ",
                  amount: credit,
                  currency: item.currency,
                  description: "Adjustment (account credit)",
                  startDate: isoDate(this.now()),
                  ...(adjustmentAudit ? { audit: adjustmentAudit } : {}),
                },
              ]
            : []
        this.state.invoices.insert(invoice.invoiceId, {
          ...invoice,
          amount: money(invoice.amount - money(amount)),
          balance: money(invoice.balance - money(amount) + Math.max(credit, 0)),
          creditAdj: money(invoice.creditAdj + Math.max(credit, 0)),
          items: [...invoice.items, adjustment, ...cba],
        })
        if (credit > 0) this.useCreditOnOpenInvoices(invoice.accountId)
        // Best guess, not oracle-verified: an item adjustment notifies as an adjusted refund does.
        await this.notifyInvoiceAdjustment(invoice.invoiceId, tenantId)
        return this.empty(201, {
          location: this.location(request, `/1.0/kb/invoices/${invoice.invoiceId}`),
        })
      }
      if (parts[2] === "voidInvoice" && request.method === "PUT")
        return this.voidInvoice(invoice, tenantId)
      // Kill Bill 0.24.16: 204, and a committed credit becomes account credit (parity scenario
      // `account-credit-draft`).
      if (parts[2] === "commitInvoice" && request.method === "PUT") {
        if (invoice.status === "DRAFT") {
          this.state.invoices.insert(invoice.invoiceId, { ...invoice, status: "COMMITTED" })
          if (invoice.creditAdj > 0) this.useCreditOnOpenInvoices(invoice.accountId)
        }
        return this.empty()
      }
      if (parts[2] === "payments") {
        if (request.method === "GET")
          return this.json(
            this.state.payments
              .list({ where: (payment) => payment.invoiceId === invoice.invoiceId })
              .map(({ value }) => this.invoicePayment(value, invoice.invoiceId)),
          )
        const externalPayment = url.searchParams.get("externalPayment") === "true"
        if (externalPayment && typeof body.paymentMethodId === "string")
          return this.problem(
            400,
            "INVALID_PAYMENT",
            "InvoicePaymentJson should not contain a paymentMethodId when this is an external payment",
          )
        // Kill Bill 0.24.10 takes no payment on an invoice with nothing owed (204) and refuses an
        // amount above the balance (PaymentApiException 7199), for external and method payments.
        if (invoice.balance <= 0) return this.empty()
        const requestedAmount = body.purchasedAmount ?? body.amount
        if (requestedAmount !== undefined && money(requestedAmount) > invoice.balance)
          return this.json(
            {
              className: "org.killbill.billing.payment.api.PaymentApiException",
              code: 7199,
              message:
                `Plugin exception Invalid amount '${String(requestedAmount)}' for invoice ` +
                `'${invoice.invoiceId}': invoice balance is = '${invoice.balance.toFixed(2)}'`,
              causeClassName: null,
              causeMessage: null,
              stackTrace: [],
            },
            400,
          )
        const payerId = typeof body.accountId === "string" ? body.accountId : invoice.accountId
        const requestedMethod =
          typeof body.paymentMethodId === "string" ? body.paymentMethodId : undefined
        const paymentMethodId = externalPayment
          ? this.account(payerId, tenantId)
            ? this.externalPaymentMethod(payerId).paymentMethodId
            : undefined
          : (requestedMethod ?? this.defaultPaymentMethod(payerId)?.paymentMethodId)
        const payment = await this.pay(
          payerId,
          tenantId,
          {
            ...body,
            amount: requestedAmount ?? invoice.balance,
            transactionType: externalPayment ? "PURCHASE" : (body.transactionType ?? "PURCHASE"),
          },
          invoice.invoiceId,
          paymentMethodId,
          externalPayment,
        )
        return payment
          ? this.empty(201, {
              location: this.location(request, `/1.0/kb/payments/${payment.paymentId}`),
            })
          : this.problem(400, "PAYMENT_FAILED", "Payment could not be created")
      }
      if (request.method === "GET") return this.json(this.invoiceJson(invoice))
      if (request.method === "DELETE") {
        if (this.netCollected(invoice.invoiceId) !== 0)
          return this.problem(409, "INVOICE_NOT_WRITABLE", "Paid invoice cannot be voided")
        this.state.invoices.insert(invoice.invoiceId, { ...invoice, status: "VOID", balance: 0 })
        await this.emit("INVOICE_VOID", "INVOICE", invoice.invoiceId, invoice.accountId, tenantId)
        return this.empty()
      }
    }
    if (parts[0] === "accounts" && parts[1] === "payments" && request.method === "POST") {
      const account = url.searchParams.get("externalKey")
        ? this.byExternal(url.searchParams.get("externalKey") as string, tenantId)
        : undefined
      if (!account) return this.accountKeyNotFound(url.searchParams.get("externalKey") ?? "")
      const payment = await this.pay(
        account.accountId,
        tenantId,
        body,
        undefined,
        url.searchParams.get("paymentMethodId") ?? undefined,
      )
      return payment
        ? this.empty(201, {
            location: this.location(request, `/1.0/kb/payments/${payment.paymentId}`),
          })
        : this.problem(400, "PAYMENT_FAILED", "Payment failed")
    }
    if (parts[0] === "invoicePayments" && parts[1]) {
      const payment = this.state.payments.get(parts[1])
      if (!payment) return this.problem(404, "PAYMENT_DOES_NOT_EXIST", "Payment not found")
      if (parts[2] === "refunds" && request.method === "POST")
        return this.refundInvoicePayment(request, url, payment, body, tenantId)
      if (request.method === "GET" && !parts[2]) return this.json(this.invoicePayment(payment))
    }
    if (parts[0] === "payments" && parts[1]) {
      const payment = this.state.payments.get(parts[1])
      if (!payment || !this.account(payment.accountId, tenantId))
        return this.problem(404, "PAYMENT_DOES_NOT_EXIST", "Payment not found")
      if (parts[2] === "refunds" && request.method === "POST") {
        const amount = money(body.amount ?? payment.purchasedAmount - payment.refundedAmount)
        if (amount <= 0 || amount > payment.purchasedAmount - payment.refundedAmount)
          return this.problem(
            400,
            "INVALID_REFUND_AMOUNT",
            "Refund amount exceeds purchased amount",
          )
        const transaction = this.transaction(
          payment,
          "REFUND",
          amount,
          "SUCCESS",
          typeof body.transactionExternalKey === "string" ? body.transactionExternalKey : undefined,
        )
        const next = {
          ...payment,
          refundedAmount: money(payment.refundedAmount + amount),
          transactions: [...payment.transactions, transaction],
        }
        this.state.payments.insert(payment.paymentId, next)
        // The default invoice payment control plugin reopens the invoice by the refund.
        this.reopenInvoice(payment, amount, false)
        await this.emit(
          "PAYMENT_REFUND",
          "PAYMENT",
          payment.paymentId,
          payment.accountId,
          tenantId,
          this.paymentMeta(transaction),
        )
        return this.empty(201, {
          location: this.location(request, `/1.0/kb/payments/${payment.paymentId}`),
        })
      }
      if (request.method === "GET") return this.json(this.paymentJson(payment))
    }
    return this.problem(
      404,
      "NOT_FOUND",
      `No Kill Bill route for ${request.method} ${url.pathname}`,
    )
  }
}

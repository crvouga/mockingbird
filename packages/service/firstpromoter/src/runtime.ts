import {
  type AdminRoutes,
  bearerToken,
  type Clock,
  createRuntime as createServiceRuntime,
  createWebhookHub,
  type FaultPreset,
  type MockControls,
  type RequestLog,
  type ServiceRuntime,
  signers,
  type WebhookEndpoint,
  type WebhookHub,
} from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import { document } from "./generated/openapi.js"
import { FIRSTPROMOTER_NAMESPACE, FirstPromoterAPI } from "./index.js"
import type { Campaign, CommissionUnit, Settings } from "./state.js"

/** Where our backend receives FirstPromoter webhooks (`users.controller.ts`, Basic auth). */
export const WEBHOOK_PATH = "/users/webhooks/first-promoter"

/**
 * Every named FirstPromoter misbehaviour our consumer branches on, switched on with
 * `POST /__admin/faults {"preset": "<name>"}` (add `count` to limit it).
 */
export const FIRSTPROMOTER_PRESETS: Record<string, FaultPreset> = {
  batch_partial_failure: {
    description:
      "The first selected commission fails; other items complete normally (synthetic test control)",
    rules: [
      { operationId: "FulfillCommissions", effect: "batch_partial_failure" },
      { operationId: "DestroyCommissions", effect: "batch_partial_failure" },
    ],
  },
  created_but_500: {
    description:
      "Promoter create stores the promoter, then answers 500 (the next attempt must adopt it by cust_id)",
    rules: [{ operationId: "CreatePromoter", effect: "created_but_500" }],
  },
  lookup_unavailable: {
    description: "Promoter lookups answer 503 (our client must neither create nor adopt)",
    rules: [
      {
        operationId: "GetPromoter",
        status: 503,
        body: { message: "Service temporarily unavailable" },
      },
    ],
  },
  no_campaign: {
    description: "Promoters come back with no promoter_campaigns (no ref_link to adopt)",
    rules: [
      { operationId: "GetPromoter", effect: "no_campaign" },
      { operationId: "CreatePromoter", effect: "no_campaign" },
    ],
  },
  unauthorized: {
    description: "Every call answers 401 (a revoked API key)",
    rules: [{ status: 401, body: { message: "Unauthorized" } }],
  },
  rate_limited: {
    description: "Every call answers 429 Too Many Requests",
    rules: [
      {
        status: 429,
        headers: { "retry-after": "1" },
        body: { message: "Too many requests. Please retry later." },
      },
    ],
  },
  server_error: {
    description: "Every call answers 500",
    rules: [{ status: 500, body: { message: "Internal server error" } }],
  },
  connection_drop: {
    description: "The connection drops before a response (our 10 s timeout path)",
    rules: [{ drop: true }],
  },
  webhook_duplicate: {
    description: "The next webhook is delivered twice",
    webhook: { mode: "duplicate" },
  },
  webhook_drop: {
    description: "The next webhook is never delivered",
    webhook: { mode: "drop" },
  },
}

type WebhookHubOptionsSubset = {
  retryDelaysMs?: readonly number[]
  fetch?: (request: Request) => Promise<Response>
}

export type FirstPromoterRuntimeOptions = {
  sqlite?: SqliteClient
  clock?: Clock
  seed?: number | string
  adminPrefix?: string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
  settings?: Partial<Settings>
  /**
   * Where webhooks go (`POST /users/webhooks/first-promoter`). `secret` is
   * `"<FIRST_PROMOTER_WEBHOOK_AUTH_USERNAME>:<FIRST_PROMOTER_WEBHOOK_AUTH_PASSWORD>"`, sent as
   * `Authorization: Basic <base64>`.
   */
  webhooks?: Omit<WebhookEndpoint, "id"> & WebhookHubOptionsSubset
}

export type FirstPromoterRuntime = ServiceRuntime<FirstPromoterAPI> & {
  readonly webhooks: WebhookHub
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const adminError = (status: number, message: string) =>
  json(status, { error: { type: "mockingbird_admin", message } })
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const adminRoutes = (runtime: ServiceRuntime<FirstPromoterAPI>): AdminRoutes => ({
  "POST /promo-codes": ({ body, namespace }) => {
    if (
      !isRecord(body) ||
      typeof body.promo_code !== "string" ||
      !body.promo_code.trim() ||
      !Number.isInteger(body.promoter_campaign_id)
    )
      return adminError(400, "expected {promo_code, promoter_campaign_id}")
    const api = runtime.instance(namespace)
    if (!api.commissions.enrolment(Number(body.promoter_campaign_id)))
      return adminError(400, "unknown promoter campaign")
    api.state.promoCodes.insert(body.promo_code, {
      promoter_campaign_id: Number(body.promoter_campaign_id),
    })
    return json(201, {
      promo_code: body.promo_code,
      promoter_campaign_id: body.promoter_campaign_id,
    })
  },
  "POST /commissions": ({ body, namespace }) => {
    if (
      !isRecord(body) ||
      !Number.isInteger(body.promoter_campaign_id) ||
      !Number.isInteger(body.amount) ||
      Number(body.amount) < 0
    )
      return adminError(
        400,
        "expected {promoter_campaign_id, amount, unit?, status?, fulfilled?, referral_id?}",
      )
    const units = ["cash", "credits", "points", "free_months", "mon_discount", "discount_per"]
    const unit = body.unit ?? "points"
    const status = body.status ?? "approved"
    if (
      !units.includes(String(unit)) ||
      !["pending", "approved", "denied"].includes(String(status)) ||
      (body.fulfilled !== undefined && typeof body.fulfilled !== "boolean") ||
      (body.is_paid !== undefined && typeof body.is_paid !== "boolean") ||
      (body.referral_id !== undefined && !Number.isInteger(body.referral_id)) ||
      (body.sale_amount !== undefined &&
        (!Number.isInteger(body.sale_amount) || Number(body.sale_amount) < 0))
    )
      return adminError(400, "invalid commission fixture")
    const api = runtime.instance(namespace)
    const row = api.commissions.seed({
      promoter_campaign_id: Number(body.promoter_campaign_id),
      referral_id: typeof body.referral_id === "number" ? body.referral_id : null,
      amount: Number(body.amount),
      unit: unit as CommissionUnit,
      status: status as "pending" | "approved" | "denied",
      fulfilled: body.fulfilled === true,
      is_paid: body.is_paid === true,
      commission_type: body.referral_id === undefined ? "custom" : "sale",
      sale_amount: typeof body.sale_amount === "number" ? body.sale_amount : 0,
      original_sale_currency: null,
      event_id: typeof body.event_id === "string" ? body.event_id : null,
      plan_id: null,
    })
    return row
      ? json(201, api.commissions.render(row))
      : adminError(400, "unknown or mismatched promoter campaign/referral")
  },
  "PUT /commissions/:id": ({ body, namespace, params }) => {
    const status = isRecord(body) ? body.status : undefined
    if (status !== "pending" && status !== "approved" && status !== "denied")
      return adminError(400, "status: pending | approved | denied")
    const { commissions } = runtime.instance(namespace)
    const row = commissions.changeStatus(Number(params.id), status)
    return row ? json(200, commissions.render(row)) : adminError(404, "unknown commission")
  },
  "GET /promoters": ({ namespace }) =>
    json(200, {
      promoters: runtime
        .instance(namespace)
        .state.all()
        .map((promoter) => ({
          ...promoter,
          auth_token: runtime.instance(namespace).state.authToken(promoter),
        })),
    }),
  "POST /promoters": ({ body, namespace }) => {
    if (!isRecord(body) || typeof body.email !== "string") {
      return adminError(400, 'expected {"email", "cust_id"?, "first_name"?, "ref_token"?}')
    }
    const text = (key: string) =>
      typeof body[key] === "string" ? (body[key] as string) : undefined
    const api = runtime.instance(namespace)
    const promoter = api.seedPromoter({
      email: body.email,
      ...(text("cust_id") !== undefined ? { cust_id: text("cust_id") } : {}),
      ...(text("first_name") !== undefined ? { first_name: text("first_name") } : {}),
      ...(text("last_name") !== undefined ? { last_name: text("last_name") } : {}),
      ...(text("ref_token") !== undefined ? { ref_token: text("ref_token") } : {}),
      ...(typeof body.campaign_id === "number" ? { campaign_id: body.campaign_id } : {}),
    })
    return json(201, { ...api.render(promoter), auth_token: api.state.authToken(promoter) })
  },
  "POST /clicks": ({ body, namespace }) => {
    if (!isRecord(body) || typeof body.ref_token !== "string") {
      return adminError(400, 'expected {"ref_token": "<promoter ref token>"}')
    }
    const click = runtime.instance(namespace).click(body.ref_token)
    return click
      ? json(201, click)
      : adminError(404, `no promoter with ref_token ${body.ref_token}`)
  },
  "GET /referrals": ({ namespace }) =>
    json(200, {
      referrals: runtime
        .instance(namespace)
        .state.referrals.list({ order: "oldest" })
        .map((row) => row.value),
    }),
  "POST /referrals/:id/convert": ({ params, body, namespace }) => {
    const amount = isRecord(body) && typeof body.saleAmount === "number" ? body.saleAmount : 0
    const referral = runtime.instance(namespace).convert(Number(params.id), amount)
    return referral ? json(200, referral) : adminError(404, `no attributed referral ${params.id}`)
  },
  "GET /settings": ({ namespace }) => json(200, runtime.instance(namespace).state.current()),
  "PUT /settings": ({ body, namespace }) => {
    if (!isRecord(body)) return adminError(400, "expected a JSON object")
    const patch: Partial<Settings> = {}
    if (typeof body.website === "string") patch.website = body.website
    if (typeof body.defaultCampaignId === "number") patch.defaultCampaignId = body.defaultCampaignId
    if (typeof body.autoConvert === "boolean") patch.autoConvert = body.autoConvert
    if (typeof body.promoCodeCreatesReferral === "boolean")
      patch.promoCodeCreatesReferral = body.promoCodeCreatesReferral
    if (body.campaigns !== undefined) {
      if (!Array.isArray(body.campaigns)) return adminError(400, "campaigns: Campaign[]")
      patch.campaigns = body.campaigns as Campaign[]
    }
    return json(200, runtime.instance(namespace).state.update(patch))
  },
})

/**
 * The FirstPromoter mock with Mockingbird's full service contract: `/__admin/health`, `/__admin/*`,
 * namespaces by header, by `/__admin/ns/<name>` path prefix (in `FIRST_PROMOTER_API_URL`), or by API
 * key (`PUT /__admin/credentials {"credentials": {"<FIRST_PROMOTER_API_KEY>": "<namespace>"}}`),
 * clock control, fault presets, Basic-auth webhooks and a request journal.
 */
export const createRuntime = (options: FirstPromoterRuntimeOptions = {}): FirstPromoterRuntime => {
  const { retryDelaysMs, fetch: send, ...endpoint } = options.webhooks ?? { url: "" }
  const hub = createWebhookHub({
    signer: signers.header("authorization", (secret) => `Basic ${btoa(secret)}`),
    ...(retryDelaysMs ? { retryDelaysMs } : {}),
    ...(send ? { fetch: send } : {}),
    endpoints: options.webhooks ? [endpoint as WebhookEndpoint] : [],
  })
  const runtime = createServiceRuntime<FirstPromoterAPI>({
    name: FIRSTPROMOTER_NAMESPACE,
    document,
    ...(options.sqlite ? { sqlite: options.sqlite } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.adminPrefix !== undefined ? { adminPrefix: options.adminPrefix } : {}),
    ...(options.adminKey !== undefined ? { adminKey: options.adminKey } : {}),
    ...(options.adminControls !== undefined ? { adminControls: options.adminControls } : {}),
    ...(options.onLog ? { onLog: options.onLog } : {}),
    // v2 sends `Authorization: Bearer`, the legacy v1 API `X-API-KEY`.
    credential: (request) =>
      bearerToken(request) ?? (request.headers.get("x-api-key")?.trim() || undefined),
    presets: FIRSTPROMOTER_PRESETS,
    webhooks: hub,
    create: ({ sqlite, namespace, publicNamespace, clock }) =>
      new FirstPromoterAPI({
        sqlite,
        namespace,
        now: clock.now,
        ...(options.settings ? { settings: options.settings } : {}),
        onCommissionWebhook: (event) =>
          hub.publish({
            namespace: publicNamespace,
            type: event.event_type,
            body: event,
            id: event.event_id,
            headers: { "x-event-id": event.event_id, "x-event-type": event.event_type },
          }),
        onWebhook: (event) =>
          hub.publish({
            namespace: publicNamespace,
            type: event.event.type,
            body: event,
            id: `fp_evt_${event.event.id}`,
          }),
      }),
    describe: () => ({ webhooks: hub.endpoints("default").length > 0 ? "on" : "off" }),
    admin: adminRoutes,
  })
  return Object.assign(runtime, { webhooks: hub })
}

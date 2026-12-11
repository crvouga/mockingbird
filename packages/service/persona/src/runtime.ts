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
import {
  INQUIRY_ACTIONS,
  type InquiryAction,
  inquiryResource,
  PERSONA_NAMESPACE,
  PersonaAPI,
} from "./index.js"
import type { Settings, SignatureFault } from "./state.js"

/** The header our receiver verifies: `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export const PERSONA_SIGNATURE_HEADER = "Persona-Signature"

const jsonApiError = (status: number, title: string, detail: string) => ({
  status,
  body: { errors: [{ title, detail, status: String(status) }] },
})

/**
 * Every named Persona misbehaviour our consumer branches on, switched on with
 * `POST /__admin/faults {"preset": "<name>"}` (add `count` to limit it).
 */
export const PERSONA_PRESETS: Record<string, FaultPreset> = {
  list_fails: {
    description:
      "GET /inquiries answers 500: our reusable-inquiry lookup fails open and creates a new one",
    rules: [
      {
        operationId: "ListInquiries",
        ...jsonApiError(500, "Internal Server Error", "Something went wrong"),
      },
    ],
  },
  create_fails: {
    description: "POST /inquiries answers 500 (our createInquiry throws with the composed message)",
    rules: [
      {
        operationId: "CreateInquiry",
        ...jsonApiError(500, "Internal Server Error", "Something went wrong"),
      },
    ],
  },
  not_found: {
    description: "GET /inquiries/{id} answers 404 even for a real inquiry",
    rules: [{ operationId: "GetInquiry", effect: "not_found" }],
  },
  unauthorized: {
    description: "Every API call answers 401 (a revoked PERSONA_API_KEY)",
    rules: [
      {
        pathPrefix: "/inquiries",
        ...jsonApiError(401, "Must be authenticated to access this endpoint", "Invalid API key"),
      },
    ],
  },
  rate_limited: {
    description: "Every API call answers 429 Too Many Requests",
    rules: [
      {
        pathPrefix: "/inquiries",
        ...jsonApiError(429, "Too Many Requests", "Rate limit exceeded"),
        headers: { "retry-after": "1" },
      },
    ],
  },
  server_error: {
    description: "Every API call answers 500",
    rules: [
      {
        pathPrefix: "/inquiries",
        ...jsonApiError(500, "Internal Server Error", "Something went wrong"),
      },
    ],
  },
  slow: {
    description: "Every API call takes 3 s",
    rules: [{ pathPrefix: "/inquiries", latencyMs: 3_000 }],
  },
  webhook_duplicate: {
    description: "The next webhook is delivered twice",
    webhook: { mode: "duplicate" },
  },
  webhook_reorder: {
    description: "The next two webhooks arrive swapped",
    webhook: { mode: "reorder" },
  },
  webhook_drop: {
    description: "The next webhook is never delivered",
    webhook: { mode: "drop" },
  },
}

/**
 * How the next webhooks are signed wrong (`POST /__admin/signature-faults`): `mismatch` keeps
 * the length (our receiver answers 401), `short` truncates the hex (our receiver's
 * `timingSafeEqual` throws on the length mismatch, a 500).
 */
export type { SignatureFault } from "./state.js"

export type PersonaRuntimeOptions = {
  sqlite?: SqliteClient
  clock?: Clock | Pick<Clock, "now">
  seed?: number | string
  adminPrefix?: string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
  settings?: Partial<Settings>
  /** Where events go (`POST /v1/identify-verification/webhook`), signed with `secret`. */
  webhooks?: Omit<WebhookEndpoint, "id"> & {
    retryDelaysMs?: readonly number[]
    fetch?: (request: Request) => Promise<Response>
  }
}

export type PersonaRuntime = ServiceRuntime<PersonaAPI> & { readonly webhooks: WebhookHub }

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const adminError = (status: number, message: string) =>
  json(status, { error: { type: "mockingbird_admin", message } })
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const adminRoutes = (runtime: ServiceRuntime<PersonaAPI>): AdminRoutes => {
  const routes: AdminRoutes = {
    "GET /inquiries": ({ namespace }) =>
      json(200, { inquiries: runtime.instance(namespace).inquiries().map(inquiryResource) }),
    "GET /settings": ({ namespace }) => json(200, runtime.instance(namespace).state.current()),
    "PUT /settings": ({ body, namespace }) => {
      if (!isRecord(body)) return adminError(400, "expected a JSON object")
      const patch: Partial<Settings> = {}
      for (const key of ["apiKeys", "templates"] as const) {
        if (body[key] === undefined) continue
        if (!Array.isArray(body[key])) return adminError(400, `${key}: string[]`)
        patch[key] = (body[key] as unknown[]).map(String)
      }
      return json(200, runtime.instance(namespace).state.update(patch))
    },
    "PUT /webhook-secrets": ({ body, namespace }) => {
      const secrets: unknown = isRecord(body) ? body.secrets : undefined
      const order = isRecord(body) && body.order !== undefined ? body.order : "forward"
      if (
        !Array.isArray(secrets) ||
        secrets.length < 1 ||
        secrets.length > 2 ||
        !secrets.every(
          (secret): secret is string => typeof secret === "string" && !!secret.trim(),
        ) ||
        new Set(secrets).size !== secrets.length ||
        (order !== "forward" && order !== "reverse")
      ) {
        return adminError(
          400,
          'expected one or two distinct nonempty secrets and order "forward" or "reverse"',
        )
      }
      runtime.instance(namespace).state.webhookSecrets = { secrets, order }
      return json(200, { secrets: secrets.map(() => "(set)"), order })
    },
    "DELETE /webhook-secrets": ({ namespace }) => {
      runtime.instance(namespace).state.webhookSecrets = undefined
      return json(200, { status: "ok" })
    },
    "POST /signature-faults": ({ body, namespace }) => {
      const mode = isRecord(body) ? body.mode : undefined
      if (mode !== "mismatch" && mode !== "short") {
        return adminError(400, 'expected {"mode": "mismatch" | "short", "count"?: n}')
      }
      const count = isRecord(body) && typeof body.count === "number" ? body.count : 1
      const pending = runtime.instance(namespace).state.enqueueSignatureFault(mode, count)
      return json(201, { namespace, mode, pending })
    },
  }
  for (const action of INQUIRY_ACTIONS) {
    routes[`POST /inquiries/:id/${action}`] = ({ params, namespace }) => {
      const moved = runtime
        .instance(namespace)
        .transition(params.id as string, action as InquiryAction)
      if (typeof moved === "string") {
        return adminError(moved.startsWith("no inquiry") ? 404 : 409, moved)
      }
      return json(200, inquiryResource(moved))
    }
  }
  return routes
}

/**
 * The Persona mock with Mockingbird's full service contract: `/__admin/health`, `/__admin/*`,
 * namespaces by header, by `/__admin/ns/<name>` path prefix, or by API key
 * (`PUT /__admin/credentials {"credentials": {"<PERSONA_API_KEY>": "<namespace>"}}`), clock
 * control, fault presets, `Persona-Signature` webhooks and a request journal.
 */
export const createRuntime = (options: PersonaRuntimeOptions = {}): PersonaRuntime => {
  const { retryDelaysMs, fetch: send, ...endpoint } = options.webhooks ?? { url: "" }
  const sign = signers.timestamped(PERSONA_SIGNATURE_HEADER)
  const sendAttempt = async (request: Request) => {
    const { signal } = request
    signal.throwIfAborted()
    let abort: (() => void) | undefined
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason)
          signal.addEventListener("abort", abort, { once: true })
        }),
        (send ?? fetch)(new Request(request, { redirect: "manual" })),
      ])
    } finally {
      if (abort) signal.removeEventListener("abort", abort)
    }
  }
  const hub: WebhookHub = createWebhookHub({
    signer: signers.custom(async (input) => {
      // Restored messages carry their destination namespace. The ID also identifies
      // the namespace for older in-flight events evicted from the message history.
      const namespace =
        hub
          .messages()
          .reverse()
          .find((message) => message.id === input.messageId)?.namespace ??
        /^([^:]+):evt_/.exec(input.messageId)?.[1]
      const rotation =
        namespace === undefined ? undefined : runtime.instance(namespace).state.webhookSecrets
      const secrets = rotation?.secrets ?? (input.secret ? [input.secret] : [])
      if (!secrets.length) return {}
      const ordered = rotation?.order === "reverse" ? [...secrets].reverse() : secrets
      const fault = input.tags.signatureFault as SignatureFault | undefined
      const signatures = await Promise.all(
        ordered.map(async (secret) => {
          const headers = await sign({ ...input, secret })
          const value = headers[PERSONA_SIGNATURE_HEADER] as string
          if (fault === "short") {
            return value.replace(/v1=([0-9a-f]+)/, (_, hex: string) => `v1=${hex.slice(0, 16)}`)
          }
          if (fault === "mismatch") {
            return value.replace(
              /v1=([0-9a-f])/,
              (_, first: string) => `v1=${first === "0" ? "1" : "0"}`,
            )
          }
          return value
        }),
      )
      return { [PERSONA_SIGNATURE_HEADER]: signatures.join(" ") }
    }),
    retryDelaysMs: retryDelaysMs ?? [
      0, 3_000, 64_000, 729_000, 4_096_000, 15_625_000, 46_656_000, 117_649_000,
    ],
    timeoutMs: 5_000,
    delivered: (status) => status === 200 || status === 201 || status === 202 || status === 204,
    fetch: sendAttempt,
    endpoints: options.webhooks ? [endpoint as WebhookEndpoint] : [],
  })
  const runtime: ServiceRuntime<PersonaAPI> = createServiceRuntime<PersonaAPI>({
    name: PERSONA_NAMESPACE,
    document,
    ...(options.sqlite ? { sqlite: options.sqlite } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.adminPrefix !== undefined ? { adminPrefix: options.adminPrefix } : {}),
    ...(options.adminKey !== undefined ? { adminKey: options.adminKey } : {}),
    ...(options.adminControls !== undefined ? { adminControls: options.adminControls } : {}),
    ...(options.onLog ? { onLog: options.onLog } : {}),
    credential: bearerToken,
    presets: PERSONA_PRESETS,
    webhooks: hub,
    create: ({ sqlite, namespace, publicNamespace, clock }) => {
      let api: PersonaAPI
      api = new PersonaAPI({
        sqlite,
        namespace,
        publicNamespace,
        now: clock.now,
        ...(options.settings ? { settings: options.settings } : {}),
        onWebhook: (event) => {
          const fault = api.state.takeSignatureFault()
          // Event ids repeat across namespaces (per-namespace sequences); message ids must not.
          const id = `${publicNamespace}:${event.data.id}`
          hub.publish({
            namespace: publicNamespace,
            type: event.data.attributes.name,
            body: event,
            id,
            ...(fault ? { tags: { signatureFault: fault } } : {}),
          })
        },
      })
      return api
    },
    describe: () => ({ webhooks: hub.endpoints("default").length > 0 ? "on" : "off" }),
    admin: adminRoutes,
  })
  return Object.assign(runtime, { webhooks: hub })
}

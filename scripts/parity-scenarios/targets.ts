import {
  type Json,
  object,
  type RequestSpec,
  type Scenario,
  type Target,
  Unavailable,
} from "./core.ts"
import { GITHUB_VERSION } from "./github.ts"
import { STRIPE_VERSION, stripeEvents } from "./stripe.ts"

const origins = {
  stripe: "https://api.stripe.com",
  paddle: "https://sandbox-api.paddle.com",
  github: "https://api.github.com",
}
export const credentialName = { stripe: "STRIPE_SECRET_KEY", paddle: "PADDLE_API_KEY" }
export function credentialProblem(
  service: Scenario["service"],
  env: Record<string, string | undefined>,
): string | undefined {
  if (service === "github") return undefined
  const name = credentialName[service]
  const value = env[name]
  if (!value) return `missing ${name}`
  const valid =
    service === "stripe" ? /^(sk|rk)_test_/.test(value) : value.startsWith("pdl_sdbx_apikey_")
  return valid ? undefined : `${name} must be a vendor sandbox/test key`
}

function headers(service: Scenario["service"], key: string, spec: RequestSpec): Headers {
  const result = new Headers({
    accept: "application/json",
    "user-agent": "mockingbird-business-parity",
  })
  if (service === "stripe") result.set("Stripe-Version", STRIPE_VERSION)
  if (service === "paddle") result.set("Paddle-Version", "1")
  if (service === "github") result.set("X-GitHub-Api-Version", GITHUB_VERSION)
  if (spec.ifNoneMatch) result.set("if-none-match", spec.ifNoneMatch)
  // This sentinel is intentionally invalid, not an invented credential.
  const token = spec.auth === "invalid" ? "mockingbird-intentionally-invalid" : key
  if (spec.auth === "malformed") result.set("authorization", "malformed")
  else if (spec.auth === "basic") result.set("authorization", `Basic ${btoa(`${token}:`)}`)
  else if (spec.auth !== "none" && token) result.set("authorization", `Bearer ${token}`)
  if (spec.form) result.set("content-type", "application/x-www-form-urlencoded")
  if (spec.json) result.set("content-type", "application/json")
  return result
}

export function requestFor(
  service: Scenario["service"],
  key: string,
  path: string,
  spec: RequestSpec,
): Request {
  const origin = origins[service]
  const url = new URL(path, origin)
  if (!path.startsWith("/") || path.startsWith("//") || url.origin !== origin)
    throw new Unavailable("request outside the vendor allowlist")
  if (service === "github" && spec.method && spec.method !== "GET")
    throw new Unavailable("GitHub live writes are not supported")
  return new Request(url, {
    method: spec.method ?? "GET",
    headers: headers(service, key, spec),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    ...(spec.form
      ? { body: new URLSearchParams(Object.entries(spec.form).map(([k, v]) => [k, String(v)])) }
      : {}),
    ...(spec.json ? { body: JSON.stringify(spec.json) } : {}),
  })
}

type API = { fetch(request: Request): Promise<Response> | Response }
type WebhookOracle = {
  cursor(): number
  collect(cursor: number, expected: number, requestIds: ReadonlySet<string>): Promise<unknown[]>
  settle(quietMs: number, maxMs: number): Promise<void>
  close(): Promise<void>
}

/** Load the checkout source at runtime; root script typechecks must not pull service UI sources in. */
export async function mockTarget(scenario: Scenario): Promise<Target> {
  const source = new URL(`../../packages/service/${scenario.service}/src/index.ts`, import.meta.url)
    .href
  const module = (await import(source)) as Record<
    string,
    new (
      options?: Record<string, unknown>,
    ) => API
  >
  const Constructor =
    module[{ stripe: "StripeAPI", paddle: "PaddleAPI", github: "GitHubAPI" }[scenario.service]]
  if (!Constructor) throw new Unavailable("emulator entry point is unavailable")
  const events: Json[] = []
  const customers = new Set<string>()
  const instance = new Constructor({
    ...(scenario.service === "github"
      ? {
          tokens: {},
          fixtures: {
            tokens: {},
            users: [{ login: "octocat" }],
            repos: [{ owner: "octocat", name: "Hello-World", default_branch: "master" }],
          },
        }
      : {}),
    webhookApiVersion: STRIPE_VERSION,
    onWebhook: (event: { body: string }) => events.push(JSON.parse(event.body) as Json),
  })
  const key =
    scenario.service === "stripe"
      ? "sk_test_mockingbird_scenario"
      : scenario.service === "paddle"
        ? "pdl_sdbx_apikey_mockingbird_scenario"
        : ""
  return {
    async request(path, spec) {
      const response = await instance.fetch(requestFor(scenario.service, key, path, spec))
      if (
        scenario.service === "stripe" &&
        path === "/v1/customers" &&
        spec.method === "POST" &&
        response.ok
      ) {
        const body = object((await response.clone().json()) as Json)
        if (typeof body.id === "string") customers.add(body.id)
      }
      return response
    },
    ...(scenario.webhooks ? { events: async () => stripeEvents(events, customers) } : {}),
  }
}

export async function liveTarget(
  scenario: Scenario,
  env: Record<string, string | undefined> = process.env,
): Promise<Target> {
  const problem = credentialProblem(scenario.service, env)
  if (problem) throw new Unavailable(problem)
  const key = scenario.service === "github" ? "" : (env[credentialName[scenario.service]] ?? "")
  const requestIds = new Set<string>()
  const customers = new Set<string>()
  let oracle: WebhookOracle | undefined
  if (scenario.webhooks) {
    if (!Bun.which("stripe"))
      throw new Unavailable("Stripe CLI is required for delivered webhook comparisons")
    const path = new URL("../../packages/service/stripe/scripts/webhook-oracle.ts", import.meta.url)
      .href
    const { startStripeWebhookOracle } = (await import(path)) as {
      startStripeWebhookOracle(key: string): Promise<WebhookOracle>
    }
    try {
      oracle = await startStripeWebhookOracle(key)
    } catch {
      throw new Unavailable("Stripe webhook listener could not start")
    }
  }
  const cursor = oracle?.cursor() ?? 0
  let previous = 0
  return {
    async request(path, spec) {
      const delay = 250 - (Date.now() - previous)
      if (delay > 0) await Bun.sleep(delay)
      previous = Date.now()
      const response = await fetch(requestFor(scenario.service, key, path, spec))
      if (
        scenario.service !== "github" &&
        (!spec.auth || spec.auth === "basic") &&
        [401, 403].includes(response.status)
      ) {
        throw new Unavailable(
          `${credentialName[scenario.service]} was rejected or lacks the operation's sandbox permission`,
        )
      }
      const requestId = response.headers.get("request-id")
      if (requestId) requestIds.add(requestId)
      if (
        scenario.service === "stripe" &&
        path === "/v1/customers" &&
        spec.method === "POST" &&
        response.ok
      ) {
        const body = object((await response.clone().json()) as Json)
        if (typeof body.id === "string") customers.add(body.id)
      }
      return response
    },
    ...(oracle
      ? {
          events: async () => {
            // Collect after the clock is ready and webhook delivery has gone quiet. Retries are
            // deduplicated by Stripe event ID in the shared collector, not by event type.
            await oracle.settle(2_000, 15_000)
            return stripeEvents((await oracle.collect(cursor, 0, requestIds)) as Json[], customers)
          },
          close: () => oracle.close(),
        }
      : {}),
  }
}

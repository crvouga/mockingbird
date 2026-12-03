import {
  type AdminRoutes,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type MockCreateOptions,
  outboxAdminRoutes,
  type RequestLog,
  type ServiceRuntime,
} from "@crvouga/mockingbird-service"
import { credential } from "./auth.js"
import { document, SINCH_NAMESPACE, SinchAPI, type SinchAPIOptions } from "./index.js"
import { record, usNumber } from "./settings.js"

export type SinchRuntimeOptions = MockCreateOptions &
  Pick<SinchAPIOptions, "settings" | "callbackFetch"> & {
    onLog?: (entry: RequestLog) => void
  }

const profiles = [
  {
    name: "verification",
    pathPrefix: "/verification/v1/",
    rate: { errorCode: 42900, message: "Request capacity exceeded" },
    outage: {
      errorCode: 50300,
      message: "Service is temporarily unavailable, please try again later.",
    },
  },
  {
    name: "auth",
    pathPrefix: "/oauth2/token",
    rate: { error: "rate_limited" },
    outage: { error: "service_unavailable" },
  },
  {
    name: "lookup",
    pathPrefix: "/v2/projects/",
    rate: { error: "rate_limited" },
    outage: { error: "service_unavailable" },
  },
]
const presets: Record<string, FaultPreset> = Object.fromEntries(
  profiles.flatMap(({ name, pathPrefix, rate, outage }) => [
    [
      `${name}_rate_limited`,
      {
        description: `Sinch ${name} responds with HTTP 429`,
        rules: [{ pathPrefix, status: 429, body: rate, headers: { "retry-after": "1" } }],
      },
    ],
    [
      `${name}_unavailable`,
      {
        description: `Sinch ${name} responds with HTTP 503`,
        rules: [{ pathPrefix, status: 503, body: outage }],
      },
    ],
  ]),
)

const adminError = (message: string) =>
  Response.json({ error: { type: "mockingbird_admin", message } }, { status: 400 })

const admin = (runtime: ServiceRuntime<SinchAPI>): AdminRoutes => ({
  ...outboxAdminRoutes(runtime, (api) => api.outbox),
  "GET /phones/:number": ({ params, namespace }) =>
    usNumber(params.number)
      ? Response.json(runtime.instance(namespace).phone(params.number))
      : adminError("expected a +1 phone number"),
  "PUT /phones/:number": ({ params, body, namespace }) => {
    if (!usNumber(params.number) || !record(body))
      return adminError("expected a +1 phone number and JSON object")
    const { lookup, withhold } = body
    if (
      lookup !== undefined &&
      lookup !== "eligible" &&
      lookup !== "unsupported" &&
      lookup !== "unavailable"
    )
      return adminError("lookup must be eligible, unsupported or unavailable")
    if (withhold !== undefined && typeof withhold !== "boolean")
      return adminError("withhold must be a boolean")
    return Response.json(
      runtime.instance(namespace).setPhone(params.number, {
        ...(lookup === undefined ? {} : { lookup }),
        ...(withhold === undefined ? {} : { withhold }),
      }),
    )
  },
  "POST /verifications/:reference/code": ({ params, body, namespace }) =>
    record(body) && typeof body.code === "string" && params.reference !== undefined
      ? runtime.instance(namespace).reportCode(params.reference, body.code)
      : adminError("expected a string code"),
})

export const createRuntime = (options: SinchRuntimeOptions = {}): ServiceRuntime<SinchAPI> => {
  const { settings, callbackFetch, ...common } = options
  let runtime: ServiceRuntime<SinchAPI> | undefined
  runtime = createServiceRuntime({
    ...common,
    name: SINCH_NAMESPACE,
    document,
    credential,
    presets,
    admin,
    state: ["verifications", "phones", "tokens", "outbox"].map((name) => ({ name })),
    create: ({ sqlite, namespace, clock, rng }) =>
      new SinchAPI({
        sqlite,
        namespace,
        now: clock.now,
        rng,
        ...(settings && { settings }),
        ...(callbackFetch && { callbackFetch }),
      }),
    onClockChange: (namespace) => runtime?.instance(namespace).expire(),
    beforeRestore: (api) => api.clearCallbacks(),
  })
  return runtime
}

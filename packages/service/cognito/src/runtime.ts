import {
  type AdminRoutes,
  type Clock,
  type FaultPreset,
  type MockControls,
  outboxAdminRoutes,
  type RequestLog,
  type ServiceRuntime,
  createRuntime as serviceRuntime,
} from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import {
  type CognitoFixtures,
  redactedAppClient,
  redactedUpstreamProviders,
  redactedUser,
  validateAppClient,
  validateCognitoFixtures,
  validateManagedLoginVersion,
  validateUpstreamProviders,
} from "./fixtures.js"
import { document } from "./generated/openapi.js"
import { accessKeyCredential, COGNITO_NAMESPACE, CognitoAPI, type UpstreamFetch } from "./index.js"
import type { CognitoAppClient, CognitoSeedUser, CognitoUpstreamProvider } from "./state.js"

import { validateTriggerRules } from "./triggers.js"

export const COGNITO_PRESETS: Record<string, FaultPreset> = {
  throttled: {
    description: "The next Cognito operation returns TooManyRequestsException",
    rules: [
      {
        operationId: "CognitoRpc",
        status: 400,
        body: { __type: "TooManyRequestsException", message: "Rate exceeded" },
      },
    ],
  },
  unavailable: {
    description: "The next Cognito operation returns InternalErrorException",
    rules: [
      {
        operationId: "CognitoRpc",
        status: 500,
        body: { __type: "InternalErrorException", message: "Internal error" },
      },
    ],
  },
}
export type CognitoRuntimeOptions = {
  sqlite?: SqliteClient
  clock?: Clock | Pick<Clock, "now">
  seed?: number | string
  adminPrefix?: string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
  poolId?: string
  clientId?: string
  region?: string
  users?: readonly CognitoSeedUser[]
  /** Hosted-UI app clients (callback URLs, identity providers, scopes, optional secret). */
  appClients?: readonly CognitoAppClient[]
  /** Hosted UI without a pool domain: 1 is the Classic hosted UI (default), 2 is managed login. */
  managedLoginVersion?: 1 | 2
  /**
   * Upstream OAuth providers by `identity_provider` name (`Google`, …): authorize redirects there
   * and `GET /oauth2/idpresponse` exchanges the returned code. Other providers keep the picker.
   */
  upstreamProviders?: Readonly<Record<string, CognitoUpstreamProvider>>
  /** The `fetch` that reaches the upstream token and userinfo URLs (default: the global fetch). */
  upstreamFetch?: UpstreamFetch
  fixtures?: CognitoFixtures
  baseUrl?: string
  /** UsernameAttributes: sign up with an email or phone number; the username is the generated sub. */
  usernameAttributes?: readonly ("email" | "phone_number")[]
  /** UsernameConfiguration.CaseSensitive (default false). */
  usernameCaseSensitive?: boolean
}
export type CognitoRuntime = ServiceRuntime<CognitoAPI>
const json = (body: unknown, status = 200) => Response.json(body, { status })
const adminError = (message: string, status = 400) =>
  json({ error: { type: "mockingbird_admin", message } }, status)
const admin = (runtime: CognitoRuntime): AdminRoutes => ({
  // Every message Cognito delivered: `?to=&since=&limit=`, plus `channel`, `trigger`, `username`.
  ...outboxAdminRoutes(
    runtime,
    (api) => api.state.outbox,
    (params) => {
      const filters = (["channel", "trigger", "username"] as const).flatMap((key) => {
        const value = params.get(key)
        return value === null ? [] : [[key, value] as const]
      })
      return filters.length
        ? (item) => filters.every(([key, value]) => item[key] === value)
        : undefined
    },
  ),
  "POST /hosted-ui/next-account": ({ namespace, body }) => {
    const username = (body as { username?: unknown } | null)?.username
    if (typeof username !== "string") return adminError("username is required")
    const api = runtime.instance(namespace)
    if (!api.pickableUsers().some((user) => user.username === username))
      return adminError(
        "user not found; the picker offers the pool's own (not federated) users",
        404,
      )
    api.state.nextAccount.insert("next", { username })
    return json({ username })
  },
  // The hosted UI's namespace settings: managed login version and upstream providers (no secrets out).
  "GET /hosted-ui/settings": ({ namespace }) => {
    const api = runtime.instance(namespace)
    const settings = api.hostedSettings()
    return json({
      managedLoginVersion: settings.managedLoginVersion,
      upstreamProviders: redactedUpstreamProviders({ ...settings.upstreamProviders }),
      domains: api.state.domains.list({ order: "oldest" }).map(({ value }) => value),
    })
  },
  "POST /hosted-ui/settings": ({ namespace, body }) => {
    const input = body as Record<string, unknown> | null
    if (!input || typeof input !== "object" || Array.isArray(input))
      return adminError("expected a settings object")
    for (const key of Object.keys(input))
      if (!["managedLoginVersion", "upstreamProviders"].includes(key))
        return adminError(`${key}: unknown field`)
    const api = runtime.instance(namespace)
    try {
      const stored = api.state.hostedSettings.get("settings") ?? {}
      api.state.hostedSettings.insert("settings", {
        ...stored,
        ...(input.managedLoginVersion !== undefined
          ? {
              managedLoginVersion: validateManagedLoginVersion(
                input.managedLoginVersion,
                "managedLoginVersion",
              ),
            }
          : {}),
        ...(input.upstreamProviders !== undefined
          ? {
              upstreamProviders: validateUpstreamProviders(
                input.upstreamProviders,
                "upstreamProviders",
              ),
            }
          : {}),
      })
    } catch (error) {
      return adminError((error as Error).message)
    }
    const settings = api.hostedSettings()
    return json({
      managedLoginVersion: settings.managedLoginVersion,
      upstreamProviders: redactedUpstreamProviders({ ...settings.upstreamProviders }),
    })
  },
  "GET /triggers": ({ namespace }) =>
    json(runtime.instance(namespace).state.triggerRules.get("rules") ?? []),
  "POST /triggers": ({ namespace, body }) => {
    let rules: ReturnType<typeof validateTriggerRules>
    try {
      rules = validateTriggerRules(body)
    } catch (error) {
      return adminError((error as Error).message)
    }
    runtime.instance(namespace).state.triggerRules.insert("rules", rules)
    return new Response(null, { status: 204 })
  },
  "DELETE /triggers": ({ namespace }) => {
    runtime.instance(namespace).state.triggerRules.delete("rules")
    return new Response(null, { status: 204 })
  },
  "GET /trigger-journal": ({ namespace }) =>
    json(
      runtime
        .instance(namespace)
        .state.triggerJournal.list({ order: "oldest" })
        .map(({ value }) => value),
    ),
  "GET /app-clients": ({ namespace }) =>
    json({ appClients: runtime.instance(namespace).appClients().map(redactedAppClient) }),
  "POST /app-clients": ({ namespace, body }) => {
    let client: CognitoAppClient
    try {
      client = validateAppClient(body, "appClient")
    } catch (error) {
      return adminError((error as Error).message)
    }
    runtime.instance(namespace).state.appClients.insert(client.clientId, client)
    return json(redactedAppClient(client), 201)
  },
  "GET /users": ({ namespace }) =>
    json({
      users: runtime
        .instance(namespace)
        .state.users.list({ order: "oldest" })
        .map(({ value }) => redactedUser(value)),
    }),
  "POST /users": ({ namespace, body }) => {
    const input = body as Partial<CognitoSeedUser> | null
    if (!input || typeof input.username !== "string" || typeof input.password !== "string")
      return json(
        { error: { type: "mockingbird_admin", message: "username and password are required" } },
        400,
      )
    return json(redactedUser(runtime.instance(namespace).state.put(input as CognitoSeedUser)), 201)
  },
  "GET /codes": ({ namespace, url }) => {
    const username = url.searchParams.get("username")
    if (!username) return adminError("the username query parameter is required")
    const user = runtime.instance(namespace).state.find(username)
    return user
      ? json({
          username: user.username,
          confirmationCode: user.confirmationCode,
          resetCode: user.resetCode,
        })
      : json({ error: { type: "mockingbird_admin", message: "user not found" } }, 404)
  },
  "POST /keys/rotate": async ({ namespace, body }) =>
    json(
      await runtime
        .instance(namespace)
        .rotateSigningKey((body as { retainPrevious?: boolean } | null)?.retainPrevious !== false),
    ),
  "POST /sessions/revoke": ({ namespace, body }) => {
    const username = (body as { username?: unknown } | null)?.username
    if (typeof username !== "string")
      return json({ error: { type: "mockingbird_admin", message: "username is required" } }, 400)
    const api = runtime.instance(namespace)
    for (const row of api.state.sessions.list({
      where: (session) => session.username === username,
    }))
      api.state.sessions.update(row.id, { ...row.value, revoked: true })
    return json({ revoked: true })
  },
})
export const createRuntime = (options: CognitoRuntimeOptions = {}): CognitoRuntime => {
  const fixtures = options.fixtures ? validateCognitoFixtures(options.fixtures) : undefined
  if (fixtures && options.users) throw new Error("fixtures.users and users cannot both be supplied")
  if (fixtures?.appClients && options.appClients)
    throw new Error("fixtures.appClients and appClients cannot both be supplied")
  if (fixtures?.managedLoginVersion !== undefined && options.managedLoginVersion !== undefined)
    throw new Error("fixtures.managedLoginVersion and managedLoginVersion cannot both be supplied")
  if (fixtures?.upstreamProviders && options.upstreamProviders)
    throw new Error("fixtures.upstreamProviders and upstreamProviders cannot both be supplied")
  const managedLoginVersion = fixtures?.managedLoginVersion ?? options.managedLoginVersion
  const upstreamProviders = fixtures?.upstreamProviders ?? options.upstreamProviders
  const appClients = (fixtures?.appClients ?? options.appClients)?.map((client, i) =>
    validateAppClient(client, `appClients[${i}]`),
  )
  return serviceRuntime({
    name: COGNITO_NAMESPACE,
    document,
    presets: COGNITO_PRESETS,
    ...(options.sqlite ? { sqlite: options.sqlite } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.adminPrefix !== undefined ? { adminPrefix: options.adminPrefix } : {}),
    ...(options.adminKey !== undefined ? { adminKey: options.adminKey } : {}),
    ...(options.adminControls !== undefined ? { adminControls: options.adminControls } : {}),
    ...(options.onLog ? { onLog: options.onLog } : {}),
    credential: accessKeyCredential,
    create: ({ sqlite, namespace, publicNamespace, adminPrefix, clock }) =>
      new CognitoAPI({
        sqlite,
        namespace,
        publicNamespace,
        adminPrefix,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        now: clock.now,
        ...(options.poolId ? { poolId: options.poolId } : {}),
        ...(options.clientId ? { clientId: options.clientId } : {}),
        ...(options.region ? { region: options.region } : {}),
        ...(options.usernameAttributes ? { usernameAttributes: options.usernameAttributes } : {}),
        ...(options.usernameCaseSensitive !== undefined
          ? { usernameCaseSensitive: options.usernameCaseSensitive }
          : {}),
        ...((fixtures?.users ?? options.users) ? { users: fixtures?.users ?? options.users } : {}),
        ...(appClients ? { appClients } : {}),
        ...(managedLoginVersion !== undefined ? { managedLoginVersion } : {}),
        ...(upstreamProviders ? { upstreamProviders } : {}),
        ...(options.upstreamFetch ? { upstreamFetch: options.upstreamFetch } : {}),
      }),
    admin,
  })
}

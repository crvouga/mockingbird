import { requestBaseUrl } from "@crvouga/mockingbird-core"
import {
  type APIOptions,
  bootSqlite,
  Collection,
  sigV4AccessKeyId,
} from "@crvouga/mockingbird-service"
import { clearNamespace } from "@crvouga/mockingbird-sqlite"
import { CognitoSigner, type CognitoSigningKey } from "./crypto.js"
import { redactedUser, validateManagedLoginVersion, validateUpstreamProviders } from "./fixtures.js"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import {
  basicCredentials,
  cookieValue,
  errorPage,
  pickerPage,
  providerType,
  redirectTo,
  redirectToUrl,
  S256_ONLY,
  SSO_COOKIE,
  SSO_TTL_MS,
  SYSTEM_SCOPES,
  s256,
  ssoCookie,
  TOKEN_CORS,
  tokenJson,
  withCookie,
} from "./hosted-ui.js"
import { poolName, type SrpChallenge, serverB, startSrp, verifySrp } from "./srp.js"
import {
  type CognitoAppClient,
  type CognitoAttribute,
  type CognitoBranding,
  type CognitoGroup,
  type CognitoMessage,
  type CognitoMessageTrigger,
  type CognitoSeedUser,
  CognitoState,
  type CognitoUpstreamProvider,
  type CognitoUser,
  type HostedGrant,
  type TokenOrigin,
} from "./state.js"
import {
  type MigrationRule,
  type MigrationSource,
  type PreSignUpRule,
  type PreSignUpSource,
  type TriggerInvocation,
  verifiedAttributes,
} from "./triggers.js"

export type { CognitoFixtures } from "./fixtures.js"
export type { CognitoRuntime, CognitoRuntimeOptions } from "./runtime.js"
export { COGNITO_PRESETS, createRuntime } from "./runtime.js"
export type {
  CognitoAppClient,
  CognitoAttribute,
  CognitoBranding,
  CognitoDomain,
  CognitoGroup,
  CognitoMessage,
  CognitoMessageTrigger,
  CognitoSeedUser,
  CognitoUpstreamProvider,
  CognitoUser,
} from "./state.js"
export { document, operationIds, supportedOperationIds }
export const COGNITO_NAMESPACE = "cognito"
export const accessKeyCredential = sigV4AccessKeyId

/** What reaches an upstream provider's token and userinfo URLs; the global `fetch` by default. */
export type UpstreamFetch = (input: string, init?: RequestInit) => Promise<Response>
export type CognitoAPIOptions = APIOptions & {
  poolId?: string
  clientId?: string
  region?: string
  users?: readonly CognitoSeedUser[]
  /** App clients for the hosted UI; the default client is registered with no callback URLs. */
  appClients?: readonly CognitoAppClient[]
  /** Hosted-UI version when the pool has no domain: 1 is Classic (the default), 2 is managed login. */
  managedLoginVersion?: 1 | 2
  /** Upstream OAuth providers by `identity_provider` name; others keep the account picker. */
  upstreamProviders?: Readonly<Record<string, CognitoUpstreamProvider>>
  /** The `fetch` used to reach an upstream provider's token and userinfo URLs (default global). */
  upstreamFetch?: UpstreamFetch
  baseUrl?: string
  publicNamespace?: string
  adminPrefix?: string
  /**
   * The pool's UsernameAttributes: users sign up with an email address or phone number, and
   * Cognito generates the username (the sub). Omitted, any username is accepted.
   */
  usernameAttributes?: readonly ("email" | "phone_number")[]
  /** UsernameConfiguration.CaseSensitive; false (the default) matches usernames and aliases case-insensitively. */
  usernameCaseSensitive?: boolean
}
const headers = (requestId: string) => ({
  "content-type": "application/x-amz-json-1.1",
  "x-amzn-requestid": requestId,
  "cache-control": "no-store",
})
const attr = (user: CognitoUser, name: string) =>
  user.attributes.find((value) => value.Name === name)?.Value
// Cognito signs ID and access tokens with different keys, so each token type has its own ring.
const KEY_RINGS = { id: "ring", access: "access-ring" } as const
type KeyRing = (typeof KEY_RINGS)[keyof typeof KEY_RINGS]
/** Cognito's default sender and message templates (no custom VerificationMessageTemplate). */
export const COGNITO_DEFAULT_SENDER = "no-reply@verificationemail.com"
const SMS_SENDER = "Cognito"
const VERIFICATION_SUBJECT = "Your verification code"
const verificationMessage = (code: string) => `Your verification code is ${code}.`
const INVITATION_SUBJECT = "Your temporary password"
const invitationMessage = (username: string, password: string) =>
  `Your username is ${username} and temporary password is ${password}.`
type Medium = "EMAIL" | "SMS"
const ATTRIBUTE_FOR: Record<Medium, "email" | "phone_number"> = {
  EMAIL: "email",
  SMS: "phone_number",
}
/** Where a verification code goes: the email address if the user has one, else the phone. */
const verificationMedium = (user: CognitoUser): Medium | null =>
  attr(user, "email") ? "EMAIL" : attr(user, "phone_number") ? "SMS" : null
const codeDeliveryDetails = (user: CognitoUser) => {
  const medium = verificationMedium(user)
  if (!medium)
    return { Destination: user.username, DeliveryMedium: "EMAIL", AttributeName: "email" }
  return {
    Destination: attr(user, ATTRIBUTE_FOR[medium]),
    DeliveryMedium: medium,
    AttributeName: ATTRIBUTE_FOR[medium],
  }
}
/**
 * A user's attributes as the API lists them: `sub` once, first, from `user.sub`; a stored `sub`
 * attribute (a seed may carry one) never repeats it.
 */
const listedAttributes = (user: CognitoUser): CognitoAttribute[] => [
  { Name: "sub", Value: user.sub },
  ...user.attributes.filter((attribute) => attribute.Name !== "sub"),
]
/**
 * Claims an ID token sets itself; a user attribute of the same name never overrides one.
 * https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-id-token.html
 */
const RESERVED_ID_CLAIMS = new Set([
  "sub",
  "iss",
  "aud",
  "exp",
  "iat",
  "nbf",
  "jti",
  "auth_time",
  "token_use",
  "nonce",
  "at_hash",
  "origin_jti",
  "event_id",
  "identities",
  "username",
  "client_id",
  "scope",
])
/** Attributes the ID token types as booleans; every other attribute is a string claim. */
const BOOLEAN_CLAIMS = new Set(["email_verified", "phone_number_verified"])
/**
 * The user's attributes as top-level ID-token claims (standard and `custom:*`), with the
 * `*_verified` flags as booleans. Reserved and `cognito:*` claim names are left to the token.
 */
const attributeClaims = (user: CognitoUser): Record<string, unknown> => {
  const claims: Record<string, unknown> = {}
  for (const { Name, Value } of user.attributes) {
    if (Value === undefined || RESERVED_ID_CLAIMS.has(Name) || Name.startsWith("cognito:")) continue
    claims[Name] = BOOLEAN_CLAIMS.has(Name) ? Value === "true" : Value
  }
  return claims
}
/** A user as ListUsers and AdminCreateUser return it; AttributesToGet narrows the attributes. */
const publicUser = (user: CognitoUser, attributesToGet?: unknown) => {
  const attributes = listedAttributes(user)
  return {
    Username: user.username,
    Attributes: Array.isArray(attributesToGet)
      ? attributes.filter((attribute) => attributesToGet.includes(attribute.Name))
      : attributes,
    UserCreateDate: user.createdAt / 1000,
    UserLastModifiedDate: (user.modifiedAt ?? user.createdAt) / 1000,
    Enabled: user.enabled,
    UserStatus: user.status,
  }
}
const attributesOf = (body: Record<string, unknown>) =>
  Array.isArray(body.UserAttributes) ? (body.UserAttributes as CognitoAttribute[]) : []
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE = /^\+\d{4,15}$/
/** Attributes a user verifies with a code: changing one through UpdateUserAttributes sends one. */
const VERIFIABLE = new Set(["email", "phone_number"])
/** Operations IAM-authorized like the Admin* ones, though their names do not say so. */
const IAM_OPERATIONS = new Set([
  "ListUsers",
  "ListUsersInGroup",
  "CreateGroup",
  "GetGroup",
  "ListGroups",
  "DeleteGroup",
  "DescribeUserPool",
  "DescribeUserPoolClient",
  "CreateUserPoolDomain",
  "UpdateUserPoolDomain",
  "DeleteUserPoolDomain",
  "DescribeUserPoolDomain",
  "CreateManagedLoginBranding",
  "DeleteManagedLoginBranding",
  "DescribeManagedLoginBrandingByClient",
])
/** `prompt` values the authorization endpoint knows (authorization-endpoint docs). */
const PROMPTS = ["none", "login", "consent", "select_account"]
const DOMAIN_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const CUSTOM_DOMAIN_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/
/** ListUsers' searchable attributes (custom attributes are not searchable). */
const SEARCHABLE = new Set([
  "username",
  "email",
  "phone_number",
  "name",
  "given_name",
  "family_name",
  "preferred_username",
  "cognito:user_status",
  "status",
  "sub",
])
const AUTH_FLOWS = [
  "USER_SRP_AUTH",
  "REFRESH_TOKEN_AUTH",
  "REFRESH_TOKEN",
  "CUSTOM_AUTH",
  "ADMIN_NO_SRP_AUTH",
  "USER_PASSWORD_AUTH",
  "ADMIN_USER_PASSWORD_AUTH",
  "USER_AUTH",
]
/** Real Cognito flows the emulator does not model; they answer an explicit error. */
const UNSUPPORTED_FLOWS = ["CUSTOM_AUTH", "USER_AUTH"]
const PAGE_TOKEN = /^mockingbird-page:(\d+)$/
/**
 * One page of at most `limit` (0 to 60; 0 or absent means 60) items after `token`, or the
 * InvalidParameterException message for a bad limit or a token this emulator did not issue.
 */
function paginate<T>(
  items: T[],
  limit: unknown,
  token: unknown,
): { items: T[]; next?: string } | { error: string } {
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit)))
    return {
      error: `Value '${String(limit)}' at 'limit' failed to satisfy constraint: Member must be an integer`,
    }
  if (typeof limit === "number" && (limit < 0 || limit > 60))
    return {
      error: `1 validation error detected: Value '${limit}' at 'limit' failed to satisfy constraint: Member must have value ${limit < 0 ? "greater than or equal to 0" : "less than or equal to 60"}`,
    }
  let offset = 0
  if (token !== undefined) {
    let decoded = ""
    try {
      decoded = typeof token === "string" ? atob(token) : ""
    } catch {}
    const match = PAGE_TOKEN.exec(decoded)
    offset = match ? Number(match[1]) : Number.NaN
    if (!Number.isSafeInteger(offset) || offset > items.length)
      return { error: "Invalid pagination token." }
  }
  const size = typeof limit === "number" && limit > 0 ? limit : 60
  const end = offset + size
  return {
    items: items.slice(offset, end),
    ...(end < items.length ? { next: btoa(`mockingbird-page:${end}`) } : {}),
  }
}

/** The grant of one authorization request, before it becomes a transaction or a code. */
type AuthGrant = Omit<HostedGrant, "kind" | "expires" | "upstream" | "username">
const authGrant = (grant: HostedGrant): AuthGrant => {
  const {
    kind: _kind,
    expires: _expires,
    upstream: _upstream,
    username: _username,
    ...rest
  } = grant
  return rest
}
/** The provider and subject an `identities` entry names (either spelling). */
const identityNames = (identity: Record<string, unknown>) => ({
  provider: identity.providerName ?? identity.ProviderName,
  subject: identity.userId ?? identity.ProviderAttributeValue,
})
/** Upstream claims copied onto a federated user. */
const UPSTREAM_ATTRIBUTES = [
  "email",
  "email_verified",
  "name",
  "given_name",
  "family_name",
  "picture",
  "phone_number",
]
const base64urlBytes = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0))

export class CognitoAPI {
  readonly state: CognitoState
  private readonly signingKeys: Collection<CognitoSigningKey[]>
  private readonly initializingKeys = new Map<KeyRing, Promise<CognitoSigningKey[]>>()
  private readonly publicNamespace: string
  private readonly adminPrefix: string
  private readonly baseUrl: string | undefined
  private readonly sqlite
  private readonly namespace: string
  private readonly now: () => number
  private readonly poolId: string
  private readonly defaultClientId: string
  private readonly configuredClients: readonly CognitoAppClient[]
  private readonly configuredVersion: 1 | 2
  private readonly configuredUpstreams: Readonly<Record<string, CognitoUpstreamProvider>>
  private readonly upstreamFetch: UpstreamFetch
  private readonly region: string
  private readonly usernameAttributes: readonly ("email" | "phone_number")[]
  private readonly caseSensitive: boolean
  /** Attributes that sign a user in, and so must be unique: email, plus any username attribute. */
  private readonly aliases: readonly string[]
  constructor(options: CognitoAPIOptions = {}) {
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? COGNITO_NAMESPACE
    this.now = options.now ?? Date.now
    this.poolId = options.poolId ?? "us-east-1_mockingbird"
    this.defaultClientId = options.clientId ?? "mockingbird-client"
    this.configuredClients = structuredClone(options.appClients ?? [])
    this.configuredVersion = validateManagedLoginVersion(
      options.managedLoginVersion ?? 1,
      "managedLoginVersion",
    )
    this.configuredUpstreams = validateUpstreamProviders(
      options.upstreamProviders ?? {},
      "upstreamProviders",
    )
    this.upstreamFetch = options.upstreamFetch ?? ((input, init) => fetch(input, init))
    this.region = options.region ?? this.poolId.split("_")[0] ?? "us-east-1"
    this.usernameAttributes = [...new Set(options.usernameAttributes ?? [])]
    this.caseSensitive = options.usernameCaseSensitive === true
    this.aliases = [...new Set(["email", ...this.usernameAttributes])]
    this.publicNamespace = options.publicNamespace ?? "default"
    this.adminPrefix = options.adminPrefix ?? "/__admin"
    this.baseUrl = options.baseUrl?.replace(/\/+$/, "")
    if (this.baseUrl) {
      const url = new URL(this.baseUrl)
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error("baseUrl must be HTTP(S) without credentials, query or fragment")
    }
    this.signingKeys = new Collection(this.sqlite, this.namespace, "cognito_signing_keys")
    this.state = new CognitoState(this.sqlite, this.namespace, options.users ?? [], {
      caseSensitive: this.caseSensitive,
      aliases: this.aliases,
    })
  }
  async reset() {
    clearNamespace(this.sqlite, this.namespace)
    this.state.seed()
  }
  private async keyRing(name: KeyRing): Promise<CognitoSigningKey[]> {
    const stored = this.signingKeys.get(name)
    if (stored) return stored
    // Concurrent first requests share initialization. Subsequent requests always read storage,
    // so portable restore and time travel cannot leave an obsolete in-memory signer behind.
    // A ring missing from an older archive (the access ring) is created on first use.
    let pending = this.initializingKeys.get(name)
    if (!pending) {
      pending = new CognitoSigner()
        .export()
        .then((key) => {
          const ring = this.signingKeys.get(name) ?? [key]
          this.signingKeys.insert(name, ring)
          return ring
        })
        .finally(() => this.initializingKeys.delete(name))
      this.initializingKeys.set(name, pending)
    }
    return pending
  }
  async rotateSigningKey(retainPrevious = true) {
    const rotate = async (name: KeyRing) => {
      await this.keyRing(name)
      const key = await new CognitoSigner().export()
      const retained = retainPrevious ? (this.signingKeys.get(name) ?? []).slice(0, 2) : []
      this.signingKeys.insert(name, [key, ...retained])
      return key.kid
    }
    return { kid: await rotate(KEY_RINGS.id), accessKid: await rotate(KEY_RINGS.access) }
  }
  /**
   * Signs each token with its type's current key (picked by `token_use`) and stamps a fresh
   * `jti` plus the sign-in's `origin_jti` and `event_id`.
   */
  private async tokenSigner(origin: TokenOrigin) {
    const signers = {
      id: new CognitoSigner((await this.keyRing(KEY_RINGS.id))[0]),
      access: new CognitoSigner((await this.keyRing(KEY_RINGS.access))[0]),
    }
    return {
      sign: (claims: Record<string, unknown> & { token_use: "id" | "access" }) =>
        signers[claims.token_use].sign({
          ...claims,
          jti: this.state.uuid("jti"),
          origin_jti: origin.originJti,
          event_id: origin.eventId,
        }),
    }
  }
  /** The public origin plus namespace prefix: the hosted-UI domain in this emulator. */
  private publicBase(request: Request) {
    const prefix =
      this.publicNamespace === "default"
        ? ""
        : `${this.adminPrefix}/ns/${encodeURIComponent(this.publicNamespace)}`
    return `${this.baseUrl ?? requestBaseUrl(request)}${prefix}`
  }
  private issuer(request: Request, poolId = this.poolId) {
    return `${this.publicBase(request)}/${encodeURIComponent(poolId)}`
  }
  /** Admin-registered clients win over configured ones; the default client always exists. */
  appClient(clientId: unknown): CognitoAppClient | undefined {
    if (typeof clientId !== "string" || !clientId) return undefined
    return (
      this.state.appClients.get(clientId) ??
      this.configuredClients.find((client) => client.clientId === clientId) ??
      (clientId === this.defaultClientId ? { clientId, callbackUrls: [] } : undefined)
    )
  }
  /** Hosted-UI settings in force: what an admin set wins, field by field, over the runtime options. */
  hostedSettings(): {
    managedLoginVersion: 1 | 2
    upstreamProviders: Readonly<Record<string, CognitoUpstreamProvider>>
  } {
    const stored = this.state.hostedSettings.get("settings")
    return {
      managedLoginVersion: stored?.managedLoginVersion ?? this.configuredVersion,
      upstreamProviders: stored?.upstreamProviders ?? this.configuredUpstreams,
    }
  }
  private poolDomain() {
    return this.state.domains.list({
      order: "oldest",
      where: (domain) => domain.userPoolId === this.poolId,
    })[0]?.value
  }
  /** The pool's domain decides; without one the namespace setting does (1, Classic, by default). */
  managedLoginVersion(): 1 | 2 {
    return this.poolDomain()?.managedLoginVersion ?? this.hostedSettings().managedLoginVersion
  }
  private brandingFor(clientId: string) {
    return this.state.branding.list({ where: (branding) => branding.clientId === clientId })[0]
      ?.value
  }
  appClients(): CognitoAppClient[] {
    const clients = new Map<string, CognitoAppClient>()
    clients.set(this.defaultClientId, { clientId: this.defaultClientId, callbackUrls: [] })
    for (const client of this.configuredClients) clients.set(client.clientId, client)
    for (const { value } of this.state.appClients.list({ order: "oldest" }))
      clients.set(value.clientId, value)
    return [...clients.values()]
  }
  /** Records the message Cognito would send `user` over `medium`; no-op without that attribute. */
  private deliver(
    user: CognitoUser,
    medium: Medium,
    trigger: CognitoMessageTrigger,
    content: { code: string | null; subject: string; body: string },
  ): CognitoMessage | undefined {
    const attributeName = ATTRIBUTE_FOR[medium]
    const to = attr(user, attributeName)
    if (!to) return undefined
    const email = medium === "EMAIL"
    return this.state.outbox.record({
      id: this.state.messageId(),
      to,
      createdAt: new Date(this.now()).toISOString(),
      channel: email ? "email" : "sms",
      deliveryMedium: medium,
      attributeName,
      username: user.username,
      trigger,
      code: content.code,
      from: email ? COGNITO_DEFAULT_SENDER : SMS_SENDER,
      subject: email ? content.subject : null,
      body: content.body,
    })
  }
  private sendCode(user: CognitoUser, trigger: CognitoMessageTrigger, code: string) {
    const medium = verificationMedium(user)
    if (medium)
      this.deliver(user, medium, trigger, {
        code,
        subject: VERIFICATION_SUBJECT,
        body: verificationMessage(code),
      })
    return codeDeliveryDetails(user)
  }
  /**
   * AdminCreateUser's invitation: the temporary password over each DesiredDeliveryMediums the
   * user has an attribute for. Without DesiredDeliveryMediums Cognito defaults to SMS; a user
   * with no phone_number gets it by email instead (best guess, not oracle-verified).
   */
  private invite(user: CognitoUser, password: string, desired: unknown) {
    const requested = Array.isArray(desired)
      ? desired.filter((m): m is Medium => m === "EMAIL" || m === "SMS")
      : []
    const fallback: Medium[] = attr(user, "phone_number") ? ["SMS"] : ["EMAIL"]
    for (const medium of requested.length ? requested : fallback)
      this.deliver(user, medium, "AdminCreateUser", {
        code: null,
        subject: INVITATION_SUBJECT,
        body: invitationMessage(user.username, password),
      })
  }
  private requestId() {
    return this.state.token("req-")
  }
  private response(body: unknown, status = 200, requestId = this.requestId()) {
    return new Response(JSON.stringify(body), { status, headers: headers(requestId) })
  }
  private error(type: string, message: string, status = 400) {
    return this.response({ __type: type, message }, status)
  }
  private requireUser(username: unknown) {
    return typeof username === "string" ? this.state.find(username) : undefined
  }
  /** Stores `changes` and moves UserLastModifiedDate. */
  private save(user: CognitoUser, changes: Partial<CognitoUser>) {
    return this.state.put({ ...user, ...changes, modifiedAt: this.now() })
  }
  private revokeAll(username: string) {
    for (const row of this.state.sessions.list({
      where: (session) => session.username === username,
    }))
      this.state.sessions.update(row.id, { ...row.value, revoked: true })
  }
  private passwordValid(value: unknown) {
    return (
      typeof value === "string" &&
      value.length >= 8 &&
      /[A-Z]/.test(value) &&
      /[a-z]/.test(value) &&
      /\d/.test(value)
    )
  }
  /** The first invalid attribute's error, or undefined: email format, then alias uniqueness. */
  private attributeError(attributes: CognitoAttribute[], user?: CognitoUser) {
    for (const { Name, Value } of attributes) {
      if (Name === "email" && Value !== undefined && !EMAIL.test(Value))
        return this.error("InvalidParameterException", "Invalid email address format.")
      if (Name === "phone_number" && Value !== undefined && !PHONE.test(Value))
        return this.error("InvalidParameterException", "Invalid phone number format.")
    }
    if (!user) return undefined
    for (const { Name, Value } of attributes)
      if (this.aliases.includes(Name) && Value && this.state.aliasOwner(Name, Value, user))
        return this.error(
          "AliasExistsException",
          `An account with the given ${Name === "email" ? "email" : "phone_number"} already exists.`,
        )
    return undefined
  }
  private logTrigger(
    triggerSource: TriggerInvocation["triggerSource"],
    decision: TriggerInvocation["decision"],
  ) {
    const journal = this.state.triggerJournal
    journal.insert(String(journal.nextSequence()), { triggerSource, decision })
  }

  private preSignUp(
    triggerSource: PreSignUpSource,
    clientId: string,
    attributes: CognitoAttribute[],
  ) {
    const rules = (this.state.triggerRules.get("rules") ?? []).filter(
      (rule): rule is PreSignUpRule =>
        rule.decision !== "accept" && rule.triggerSource === triggerSource,
    )
    if (!rules.length) return undefined
    const incoming = new Map(attributes.map(({ Name, Value }) => [Name, Value]))
    const rule = rules.find((rule) => {
      if (rule.clientId !== undefined && rule.clientId !== clientId) return false
      if (
        !Object.entries(rule.userAttributes ?? {}).every(
          ([name, value]) => incoming.get(name) === value,
        )
      )
        return false
      if (rule.nativeEmailCollision === undefined) return true
      const email = incoming.get("email")
      return (
        rule.nativeEmailCollision ===
        Boolean(
          email &&
            this.state.users
              .list()
              .some(
                ({ value: user }) =>
                  user.status !== "EXTERNAL_PROVIDER" &&
                  user.attributes.some(
                    ({ Name, Value }) =>
                      Name === "email" &&
                      Value !== undefined &&
                      this.state.fold(Value) === this.state.fold(email),
                  ),
              ),
        )
      )
    })
    this.logTrigger(triggerSource, rule?.decision ?? "no_match")
    return rule
  }

  private migrateUser(
    triggerSource: MigrationSource,
    clientId: string,
    username: unknown,
    password?: unknown,
  ) {
    if (typeof username !== "string" || !username) return undefined
    const rules = (this.state.triggerRules.get("rules") ?? []).filter(
      (rule): rule is MigrationRule =>
        rule.decision === "accept" && rule.triggerSource === triggerSource,
    )
    if (!rules.length) return undefined
    const rule = rules.find(
      (rule) =>
        (rule.clientId === undefined || rule.clientId === clientId) &&
        (rule.username === undefined ||
          this.state.fold(rule.username) === this.state.fold(username)) &&
        (rule.triggerSource !== "UserMigration_Authentication" || rule.password === password),
    )
    this.logTrigger(triggerSource, rule?.decision ?? "no_match")
    if (!rule) return undefined
    const attributes = Object.entries(rule.userAttributes).map(([Name, Value]) => ({ Name, Value }))
    const created = this.newUser(username, attributes)
    if (created instanceof Response) return created
    const resetting = rule.triggerSource === "UserMigration_ForgotPassword"
    return this.state.put({
      ...created,
      password: resetting ? crypto.randomUUID() : rule.password,
      createdAt: this.now(),
      confirmed: !resetting,
      status: resetting ? "RESET_REQUIRED" : "CONFIRMED",
    })
  }

  private preSignUpError(message: string) {
    return `PreSignUp failed with error ${message}.`
  }

  /**
   * SignUp and AdminCreateUser: validates the username and attributes, and in a pool whose
   * usernameAttributes include email or phone_number turns the alias into a generated username
   * (the sub) plus that attribute, as Cognito does.
   */
  private newUser(
    username: unknown,
    attributes: CognitoAttribute[],
    trigger?: { source: PreSignUpSource; clientId: string },
  ):
    | Response
    | { username: string; sub?: string; attributes: CognitoAttribute[]; confirmed?: boolean } {
    if (typeof username !== "string" || !username)
      return this.error("InvalidParameterException", "Username is required")
    const invalid = this.attributeError(attributes)
    if (invalid) return invalid
    let normalized = attributes
    if (this.usernameAttributes.length) {
      const name = this.usernameAttributes.find((attribute) =>
        (attribute === "email" ? EMAIL : PHONE).test(username),
      )
      if (!name)
        return this.error(
          "InvalidParameterException",
          this.usernameAttributes.length > 1
            ? "Username should be either an email or a phone number."
            : this.usernameAttributes[0] === "email"
              ? "Username should be an email."
              : "Username should be a phone number.",
        )
      normalized = [
        ...attributes.filter((attribute) => attribute.Name !== name),
        { Name: name, Value: username },
      ]
    }
    const decision = trigger && this.preSignUp(trigger.source, trigger.clientId, normalized)
    if (decision?.decision === "reject")
      return this.error("UserLambdaValidationException", this.preSignUpError(decision.message))
    if (this.state.find(username))
      return this.error(
        "UsernameExistsException",
        this.usernameAttributes.length
          ? "An account with the given email already exists."
          : "An account with the given username already exists.",
      )
    for (const { Name, Value } of normalized)
      if (this.aliases.includes(Name) && Value && this.state.aliasOwner(Name, Value))
        return this.error(
          "UsernameExistsException",
          `An account with the given ${Name} already exists.`,
        )
    const sub = this.usernameAttributes.length ? this.state.newSub() : undefined
    const signUp = trigger?.source === "PreSignUp_SignUp" ? decision : undefined
    return {
      ...(sub === undefined ? { username } : { username: sub, sub }),
      attributes: verifiedAttributes(normalized, signUp),
      ...(signUp?.autoConfirmUser ? { confirmed: true } : {}),
    }
  }
  /** With PreventUserExistenceErrors, the delivery Cognito pretends to make for an unknown user. */
  private simulatedDelivery(username: unknown) {
    const name = typeof username === "string" ? username : ""
    const [local = "", domain = ""] = name.split("@")
    return {
      CodeDeliveryDetails: {
        Destination: domain ? `${local.slice(0, 1)}***@${domain.slice(0, 1)}***` : "***",
        DeliveryMedium: "EMAIL",
        AttributeName: "email",
      },
    }
  }
  private preventsExistenceErrors(clientId: string) {
    return this.appClient(clientId)?.preventUserExistenceErrors === true
  }
  private challenge(
    user: CognitoUser,
    clientId: string,
    name: "NEW_PASSWORD_REQUIRED" | "PASSWORD_VERIFIER",
    srp?: SrpChallenge,
  ) {
    const session = this.state.token("challenge-")
    this.state.sessions.insert(session, {
      username: user.username,
      clientId,
      expires: this.now() + 300_000,
      revoked: false,
      kind: "challenge",
      challenge: name,
      ...(srp ? { srp } : {}),
    })
    return session
  }
  /**
   * After the password checks out: a disabled, reset-required or unconfirmed user is refused,
   * a FORCE_CHANGE_PASSWORD user gets NEW_PASSWORD_REQUIRED, anyone else gets tokens.
   */
  private async signedIn(request: Request, user: CognitoUser, clientId: string) {
    if (!user.enabled) return this.error("NotAuthorizedException", "User is disabled.")
    if (user.status === "RESET_REQUIRED")
      return this.error("PasswordResetRequiredException", "Password reset required for the user")
    if (user.status === "FORCE_CHANGE_PASSWORD")
      return this.response({
        ChallengeName: "NEW_PASSWORD_REQUIRED",
        ChallengeParameters: {
          USER_ID_FOR_SRP: user.username,
          requiredAttributes: "[]",
          userAttributes: JSON.stringify(
            Object.fromEntries(user.attributes.map(({ Name, Value }) => [Name, Value ?? ""])),
          ),
        },
        Session: this.challenge(user, clientId, "NEW_PASSWORD_REQUIRED"),
      })
    if (!user.confirmed) return this.error("UserNotConfirmedException", "User is not confirmed.")
    return this.response({ AuthenticationResult: await this.tokens(request, user, clientId) })
  }
  private async passwordAuth(
    request: Request,
    parameters: Record<string, unknown>,
    clientId: string,
    migrate: boolean,
  ) {
    const user =
      this.requireUser(parameters.USERNAME) ??
      (migrate
        ? this.migrateUser(
            "UserMigration_Authentication",
            clientId,
            parameters.USERNAME,
            parameters.PASSWORD,
          )
        : undefined)
    if (user instanceof Response) return user
    if (!user || user.status === "EXTERNAL_PROVIDER" || user.password !== parameters.PASSWORD)
      return this.error("NotAuthorizedException", "Incorrect username or password.")
    return this.signedIn(request, user, clientId)
  }
  /** InitiateAuth USER_SRP_AUTH: the PASSWORD_VERIFIER challenge for the client's SRP_A. */
  private async srpAuth(parameters: Record<string, unknown>, clientId: string) {
    const user = this.requireUser(parameters.USERNAME)
    if (!user || user.status === "EXTERNAL_PROVIDER")
      return this.error("NotAuthorizedException", "Incorrect username or password.")
    const srp = await startSrp(parameters.SRP_A, this.state.token("srp-"))
    if (!srp) return this.error("InvalidParameterException", "Invalid SRP_A value.")
    const srpB = await serverB(srp, poolName(this.poolId), user.username, user.password)
    return this.response({
      ChallengeName: "PASSWORD_VERIFIER",
      ChallengeParameters: {
        SALT: srp.salt,
        SECRET_BLOCK: srp.secretBlock,
        SRP_B: srpB.toString(16),
        USERNAME: user.username,
        USER_ID_FOR_SRP: user.username,
      },
      Session: this.challenge(user, clientId, "PASSWORD_VERIFIER", srp),
    })
  }
  private async refreshAuth(request: Request, token: unknown, clientId: string) {
    const session = typeof token === "string" ? this.state.sessions.get(token) : undefined
    const user = session && this.state.find(session.username)
    if (
      session?.kind !== "refresh" ||
      session.clientId !== clientId ||
      session.revoked ||
      session.expires <= this.now() ||
      !user?.enabled
    )
      return this.error("NotAuthorizedException", "Invalid Refresh Token")
    return this.response({
      AuthenticationResult: await this.tokens(
        request,
        user,
        session.clientId,
        false,
        session.origin,
        session.authTime,
        session.scope !== undefined ? { scope: session.scope } : {},
      ),
    })
  }
  /** InitiateAuth and AdminInitiateAuth: each modelled flow, and an explicit error otherwise. */
  private async initiateAuth(
    request: Request,
    body: Record<string, unknown>,
    clientId: string,
    admin: boolean,
  ) {
    const flow = body.AuthFlow
    const parameters = (body.AuthParameters ?? {}) as Record<string, unknown>
    if (flow === "REFRESH_TOKEN_AUTH" || flow === "REFRESH_TOKEN")
      return this.refreshAuth(request, parameters.REFRESH_TOKEN, clientId)
    if (flow === "USER_SRP_AUTH") return this.srpAuth(parameters, clientId)
    const password = admin
      ? ["ADMIN_USER_PASSWORD_AUTH", "ADMIN_NO_SRP_AUTH"]
      : ["USER_PASSWORD_AUTH"]
    if (password.includes(flow as string))
      return this.passwordAuth(request, parameters, clientId, !admin)
    // Cognito's answer for a flow that belongs to the other operation.
    const other = admin ? ["USER_PASSWORD_AUTH"] : ["ADMIN_USER_PASSWORD_AUTH", "ADMIN_NO_SRP_AUTH"]
    if (other.includes(flow as string))
      return this.error("InvalidParameterException", "Initiate Auth method not supported.")
    if (UNSUPPORTED_FLOWS.includes(flow as string))
      return this.error(
        "InvalidParameterException",
        `AuthFlow ${flow} is not supported by the Mockingbird Cognito emulator.`,
      )
    return this.error(
      "InvalidParameterException",
      `1 validation error detected: Value '${String(flow)}' at 'authFlow' failed to satisfy constraint: Member must satisfy enum value set: [${AUTH_FLOWS.join(", ")}]`,
    )
  }
  /** RespondToAuthChallenge and AdminRespondToAuthChallenge. */
  private async respondToChallenge(request: Request, body: Record<string, unknown>) {
    const id = typeof body.Session === "string" ? body.Session : undefined
    const session = id ? this.state.sessions.get(id) : undefined
    const responses = (body.ChallengeResponses ?? {}) as Record<string, unknown>
    const user = session?.kind === "challenge" ? this.state.find(session.username) : undefined
    if (!id || !session || session.revoked || session.expires <= this.now() || !user)
      return this.error("NotAuthorizedException", "Invalid session for the user")
    const challenge = session.challenge ?? "NEW_PASSWORD_REQUIRED"
    if (typeof body.ChallengeName === "string" && body.ChallengeName !== challenge)
      return this.error("InvalidParameterException", "Invalid challenge name for the session.")
    if (challenge === "PASSWORD_VERIFIER") {
      this.state.sessions.update(id, { ...session, revoked: true })
      const verified =
        session.srp &&
        (await verifySrp(session.srp, poolName(this.poolId), user.username, user.password, {
          secretBlock: responses.PASSWORD_CLAIM_SECRET_BLOCK,
          timestamp: responses.TIMESTAMP,
          signature: responses.PASSWORD_CLAIM_SIGNATURE,
        }))
      if (!verified) return this.error("NotAuthorizedException", "Incorrect username or password.")
      return this.signedIn(request, user, session.clientId)
    }
    if (!this.passwordValid(responses.NEW_PASSWORD))
      return this.error("InvalidPasswordException", "Password did not conform with policy")
    const updated = this.save(user, {
      password: responses.NEW_PASSWORD as string,
      confirmed: true,
      status: "CONFIRMED",
    })
    this.state.sessions.update(id, { ...session, revoked: true })
    return this.response({
      AuthenticationResult: await this.tokens(request, updated, session.clientId),
    })
  }
  /** ListUsers' Filter as a predicate, or the InvalidParameterException message. */
  private filter(value: unknown): ((user: CognitoUser) => boolean) | string {
    if (value === undefined || value === "") return () => true
    const match =
      typeof value === "string"
        ? /^\s*([\w:]+)\s*(\^?=)\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(value)
        : null
    if (!match) return "Error while parsing filter."
    const [, name = "", operator, raw = ""] = match
    if (!SEARCHABLE.has(name)) return `Invalid search attribute: ${name}`
    const wanted = raw.replace(/\\(.)/g, "$1")
    const read = (user: CognitoUser) =>
      name === "username"
        ? this.state.fold(user.username)
        : name === "sub"
          ? user.sub
          : name === "cognito:user_status"
            ? user.status
            : name === "status"
              ? user.enabled
                ? "Enabled"
                : "Disabled"
              : attr(user, name)
    const target = name === "username" ? this.state.fold(wanted) : wanted
    return (user) => {
      const actual = read(user)
      if (actual === undefined) return false
      return operator === "=" ? actual === target : actual.startsWith(target)
    }
  }
  private group(group: CognitoGroup) {
    return {
      GroupName: group.groupName,
      UserPoolId: this.poolId,
      ...(group.description !== undefined ? { Description: group.description } : {}),
      ...(group.roleArn !== undefined ? { RoleArn: group.roleArn } : {}),
      ...(group.precedence !== undefined ? { Precedence: group.precedence } : {}),
      CreationDate: group.createdAt / 1000,
      LastModifiedDate: group.modifiedAt / 1000,
    }
  }
  private userPool() {
    const users = this.state.users.list().length
    return {
      Id: this.poolId,
      Name: poolName(this.poolId),
      Arn: `arn:aws:cognito-idp:${this.region}:000000000000:userpool/${this.poolId}`,
      ...(this.usernameAttributes.length ? { UsernameAttributes: this.usernameAttributes } : {}),
      UsernameConfiguration: { CaseSensitive: this.caseSensitive },
      Policies: {
        PasswordPolicy: {
          MinimumLength: 8,
          RequireUppercase: true,
          RequireLowercase: true,
          RequireNumbers: true,
          RequireSymbols: false,
        },
      },
      MfaConfiguration: "OFF",
      EstimatedNumberOfUsers: users,
    }
  }
  private userPoolClient(client: CognitoAppClient) {
    return {
      UserPoolId: this.poolId,
      ClientName: client.clientId,
      ClientId: client.clientId,
      ...(client.clientSecret !== undefined ? { ClientSecret: client.clientSecret } : {}),
      ExplicitAuthFlows: [
        "ALLOW_USER_PASSWORD_AUTH",
        "ALLOW_USER_SRP_AUTH",
        "ALLOW_ADMIN_USER_PASSWORD_AUTH",
        "ALLOW_REFRESH_TOKEN_AUTH",
      ],
      CallbackURLs: client.callbackUrls,
      ...(client.logoutUrls ? { LogoutURLs: client.logoutUrls } : {}),
      AllowedOAuthFlows: client.allowedOAuthFlows ?? ["code"],
      AllowedOAuthFlowsUserPoolClient: (client.allowedOAuthFlows ?? ["code"]).length > 0,
      ...(client.identityProviders ? { SupportedIdentityProviders: client.identityProviders } : {}),
      AllowedOAuthScopes: client.scopes ?? SYSTEM_SCOPES,
      PreventUserExistenceErrors: client.preventUserExistenceErrors ? "ENABLED" : "LEGACY",
    }
  }
  private async tokens(
    request: Request,
    user: CognitoUser,
    clientId: string,
    includeRefresh = true,
    origin: TokenOrigin = {
      originJti: this.state.uuid("origin_jti"),
      eventId: this.state.uuid("event_id"),
    },
    authTime?: number,
    oauth: { scope?: string; nonce?: string } = {},
  ) {
    const now = Math.floor(this.now() / 1000)
    const issuer = this.issuer(request)
    const identities = redactedUser(user).identities
    const common = {
      iss: issuer,
      sub: user.sub,
      auth_time: authTime ?? now,
      iat: now,
      exp: now + 3600,
      ...(user.groups.length ? { "cognito:groups": user.groups } : {}),
    }
    const signer = await this.tokenSigner(origin)
    // Keep user attributes in the ID token and username in the access token.
    const access = await signer.sign({
      ...common,
      username: user.username,
      client_id: clientId,
      token_use: "access",
      scope: oauth.scope ?? "aws.cognito.signin.user.admin",
    })
    const id = await signer.sign({
      // Attributes go first, so the token's own claims below always win.
      ...attributeClaims(user),
      email_verified: attr(user, "email_verified") === "true",
      ...common,
      "cognito:username": user.username,
      ...(identities.length ? { identities } : {}),
      ...(oauth.nonce !== undefined ? { nonce: oauth.nonce } : {}),
      aud: clientId,
      token_use: "id",
    })
    this.state.sessions.insert(access, {
      username: user.username,
      clientId,
      expires: (now + 3600) * 1000,
      revoked: false,
      kind: "access",
      origin,
    })
    let refresh: string | undefined
    if (includeRefresh) {
      refresh = this.state.token("refresh-")
      this.state.sessions.insert(refresh, {
        username: user.username,
        clientId,
        expires: (now + 2_592_000) * 1000,
        revoked: false,
        kind: "refresh",
        origin,
        authTime: now,
        ...(oauth.scope !== undefined ? { scope: oauth.scope } : {}),
      })
    }
    return {
      AccessToken: access,
      IdToken: id,
      ...(refresh ? { RefreshToken: refresh } : {}),
      ExpiresIn: 3600,
      TokenType: "Bearer",
    }
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const discovery = /^\/([^/]+)\/\.well-known\/openid-configuration$/.exec(url.pathname)
    if (request.method === "GET" && discovery) {
      const issuer = this.issuer(request, decodeURIComponent(discovery[1] as string))
      return Response.json({
        issuer,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        authorization_endpoint: `${this.publicBase(request)}/oauth2/authorize`,
        token_endpoint: `${this.publicBase(request)}/oauth2/token`,
        response_types_supported: ["code", "token"],
        scopes_supported: SYSTEM_SCOPES,
        code_challenge_methods_supported: S256_ONLY,
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
      })
    }
    const jwks = /^\/([^/]+)\/\.well-known\/jwks\.json$/.exec(url.pathname)
    if (request.method === "GET" && jwks)
      return Response.json({
        keys: (
          await Promise.all(
            [...(await this.keyRing(KEY_RINGS.id)), ...(await this.keyRing(KEY_RINGS.access))].map(
              (key) => new CognitoSigner(key).jwks(),
            ),
          )
        ).flatMap((set) => set.keys),
      })
    const hosted = await this.hosted(request, url)
    if (hosted) return hosted
    if (request.method !== "POST" || url.pathname !== "/")
      return this.error("ResourceNotFoundException", "Not found", 404)
    let body: Record<string, unknown>
    try {
      body = (await request.json()) as Record<string, unknown>
    } catch {
      return this.error("SerializationException", "Could not parse request body")
    }
    const target = request.headers.get("x-amz-target")?.split(".").at(-1) ?? ""
    if (
      (target.startsWith("Admin") || IAM_OPERATIONS.has(target)) &&
      !request.headers.get("authorization")
    )
      return this.error(
        "UnrecognizedClientException",
        "The security token included in the request is invalid.",
      )
    // A missing UserPoolId or ClientId falls back to the configured pool and default client.
    if (typeof body.UserPoolId === "string" && body.UserPoolId !== this.poolId)
      return this.error("ResourceNotFoundException", `User pool ${body.UserPoolId} does not exist.`)
    if (typeof body.ClientId === "string" && !this.appClient(body.ClientId))
      return this.error(
        "ResourceNotFoundException",
        `User pool client ${body.ClientId} does not exist.`,
      )
    const clientId = typeof body.ClientId === "string" ? body.ClientId : this.defaultClientId
    const username = body.Username
    if (target === "SignUp") {
      if (typeof username !== "string" || !this.passwordValid(body.Password))
        return this.error("InvalidPasswordException", "Password did not conform with policy")
      const created = this.newUser(username, attributesOf(body), {
        source: "PreSignUp_SignUp",
        clientId,
      })
      if (created instanceof Response) return created
      const user = this.state.put({
        ...created,
        password: body.Password as string,
        createdAt: this.now(),
        ...(created.confirmed ? {} : { confirmationCode: "123456" }),
      })
      return this.response({
        UserSub: user.sub,
        UserConfirmed: user.confirmed,
        ...(user.confirmed ? {} : { CodeDeliveryDetails: this.sendCode(user, "SignUp", "123456") }),
      })
    }
    if (target === "ConfirmSignUp" || target === "AdminConfirmSignUp") {
      const user = this.requireUser(username)
      if (!user)
        return target === "ConfirmSignUp" && this.preventsExistenceErrors(clientId)
          ? this.error(
              "CodeMismatchException",
              "Invalid verification code provided, please try again.",
            )
          : this.error("UserNotFoundException", "User does not exist.")
      if (user.status !== "UNCONFIRMED")
        return this.error(
          "NotAuthorizedException",
          `User cannot be confirmed. Current status is ${user.status}`,
        )
      if (target === "ConfirmSignUp" && body.ConfirmationCode !== user.confirmationCode)
        return this.error(
          "CodeMismatchException",
          "Invalid verification code provided, please try again.",
        )
      this.save(user, { confirmed: true, status: "CONFIRMED" })
      return this.response({})
    }
    if (target === "ResendConfirmationCode") {
      const user = this.requireUser(username)
      if (!user)
        return this.preventsExistenceErrors(clientId)
          ? this.response(this.simulatedDelivery(username))
          : this.error("UserNotFoundException", "User does not exist.")
      if (user.status !== "UNCONFIRMED")
        return this.error("InvalidParameterException", "User is already confirmed.")
      const updated = this.state.put({ ...user, confirmationCode: "123456" })
      return this.response({
        CodeDeliveryDetails: this.sendCode(updated, "ResendConfirmationCode", "123456"),
      })
    }
    if (target === "InitiateAuth" || target === "AdminInitiateAuth")
      return this.initiateAuth(request, body, clientId, target === "AdminInitiateAuth")
    if (target === "RespondToAuthChallenge" || target === "AdminRespondToAuthChallenge")
      return this.respondToChallenge(request, body)
    if (target === "GetTokensFromRefreshToken")
      return this.refreshAuth(request, body.RefreshToken, clientId)
    if (target === "ForgotPassword") {
      const user =
        this.requireUser(username) ??
        this.migrateUser("UserMigration_ForgotPassword", clientId, username)
      if (user instanceof Response) return user
      if (!user)
        return this.preventsExistenceErrors(clientId)
          ? this.response(this.simulatedDelivery(username))
          : this.error("UserNotFoundException", "User does not exist.")
      const updated = this.state.put({ ...user, resetCode: "654321" })
      return this.response({
        CodeDeliveryDetails: this.sendCode(updated, "ForgotPassword", "654321"),
      })
    }
    if (target === "ConfirmForgotPassword") {
      const user = this.requireUser(username)
      if (!user && this.preventsExistenceErrors(clientId))
        return this.error(
          "CodeMismatchException",
          "Invalid verification code provided, please try again.",
        )
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      if (body.ConfirmationCode !== user.resetCode)
        return this.error(
          "CodeMismatchException",
          "Invalid verification code provided, please try again.",
        )
      if (!this.passwordValid(body.Password))
        return this.error("InvalidPasswordException", "Password did not conform with policy")
      const { resetCode: _resetCode, ...withoutCode } = user
      this.state.users.insert(user.username, {
        ...withoutCode,
        password: body.Password as string,
        modifiedAt: this.now(),
        // AdminResetUserPassword's RESET_REQUIRED ends with the new password.
        ...(user.status === "RESET_REQUIRED" ? { status: "CONFIRMED", confirmed: true } : {}),
      })
      return this.response({})
    }
    if (target === "AdminCreateUser") {
      const created = this.newUser(username, attributesOf(body), {
        source: "PreSignUp_AdminCreateUser",
        clientId,
      })
      if (created instanceof Response) return created
      const temporary =
        typeof body.TemporaryPassword === "string" ? body.TemporaryPassword : "Mockingbird1"
      const user = this.state.put({
        ...created,
        password: temporary,
        createdAt: this.now(),
        status: "FORCE_CHANGE_PASSWORD",
      })
      if (body.MessageAction !== "SUPPRESS")
        this.invite(user, temporary, body.DesiredDeliveryMediums)
      return this.response({ User: publicUser(user) })
    }
    if (target === "AdminSetUserPassword") {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      if (!this.passwordValid(body.Password))
        return this.error("InvalidPasswordException", "Password did not conform with policy")
      this.save(user, {
        password: body.Password as string,
        confirmed: body.Permanent === true,
        status: body.Permanent === true ? "CONFIRMED" : "FORCE_CHANGE_PASSWORD",
      })
      return this.response({})
    }
    if (target === "AdminGetUser") {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      const { Attributes, ...rest } = publicUser(user)
      return this.response({ ...rest, UserAttributes: Attributes })
    }
    if (target === "AdminUpdateUserAttributes" || target === "UpdateUserAttributes") {
      const self = target === "UpdateUserAttributes"
      const user = self ? this.userForAccess(body.AccessToken) : this.requireUser(username)
      if (!user)
        return self
          ? this.error("NotAuthorizedException", "Access Token has been revoked")
          : this.error("UserNotFoundException", "User does not exist.")
      const incoming = attributesOf(body)
      const invalid = this.attributeError(incoming, user)
      if (invalid) return invalid
      const names = new Set(incoming.map((value) => value.Name))
      // A user who changes their own email must verify it again (Cognito's default).
      const changed = self
        ? incoming.find(
            ({ Name, Value }) =>
              VERIFIABLE.has(Name) && Value !== undefined && Value !== attr(user, Name),
          )
        : undefined
      const unverified = changed
        ? [{ Name: `${changed.Name}_verified`, Value: "false" }].filter(
            ({ Name }) => !names.has(Name),
          )
        : []
      const updated = this.save(user, {
        attributes: [
          ...user.attributes.filter(
            (value) => !names.has(value.Name) && !unverified.some((u) => u.Name === value.Name),
          ),
          ...incoming,
          ...unverified,
        ],
        ...(changed ? { attributeCode: "123456" } : {}),
      })
      if (!changed) return this.response(self ? { CodeDeliveryDetailsList: [] } : {})
      const medium: Medium = changed.Name === "email" ? "EMAIL" : "SMS"
      this.deliver(updated, medium, "UpdateUserAttributes", {
        code: "123456",
        subject: VERIFICATION_SUBJECT,
        body: verificationMessage("123456"),
      })
      return this.response({
        CodeDeliveryDetailsList: [
          { Destination: changed.Value, DeliveryMedium: medium, AttributeName: changed.Name },
        ],
      })
    }
    if (target === "VerifyUserAttribute") {
      const user = this.userForAccess(body.AccessToken)
      if (!user) return this.error("NotAuthorizedException", "Access Token has been revoked")
      const name = body.AttributeName
      if (typeof name !== "string" || !VERIFIABLE.has(name))
        return this.error("InvalidParameterException", "Invalid attribute name.")
      if (!user.attributeCode || body.Code !== user.attributeCode)
        return this.error(
          "CodeMismatchException",
          "Invalid verification code provided, please try again.",
        )
      const { attributeCode: _code, ...rest } = user
      this.state.users.insert(user.username, {
        ...rest,
        modifiedAt: this.now(),
        attributes: [
          ...user.attributes.filter((value) => value.Name !== `${name}_verified`),
          { Name: `${name}_verified`, Value: "true" },
        ],
      })
      return this.response({})
    }
    if (target === "AdminDeleteUserAttributes") {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      const names = Array.isArray(body.UserAttributeNames) ? body.UserAttributeNames : []
      this.save(user, {
        attributes: user.attributes.filter((value) => !names.includes(value.Name)),
      })
      return this.response({})
    }
    if (target === "ListUsers") {
      const matches = this.filter(body.Filter)
      if (typeof matches === "string") return this.error("InvalidParameterException", matches)
      const users = this.state.users
        .list({ order: "oldest" })
        .map(({ value }) => value)
        .filter(matches)
      const page = paginate(users, body.Limit, body.PaginationToken)
      if ("error" in page) return this.error("InvalidParameterException", page.error)
      return this.response({
        Users: page.items.map((user) => publicUser(user, body.AttributesToGet)),
        ...(page.next ? { PaginationToken: page.next } : {}),
      })
    }
    if (["AdminDeleteUser", "DeleteUser"].includes(target)) {
      const user =
        target === "DeleteUser" ? this.userForAccess(body.AccessToken) : this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      this.state.users.delete(user.username)
      return this.response({})
    }
    if (target === "GetUser") {
      const user = this.userForAccess(body.AccessToken)
      if (!user) return this.error("NotAuthorizedException", "Access Token has been revoked")
      return this.response({
        Username: user.username,
        UserAttributes: listedAttributes(user),
      })
    }
    if (target === "ChangePassword") {
      const user = this.userForAccess(body.AccessToken)
      if (!user || user.password !== body.PreviousPassword)
        return this.error("NotAuthorizedException", "Incorrect username or password.")
      if (!this.passwordValid(body.ProposedPassword))
        return this.error("InvalidPasswordException", "Password did not conform with policy")
      this.save(user, { password: body.ProposedPassword as string })
      return this.response({})
    }
    if (target === "GlobalSignOut") {
      const user = this.userForAccess(body.AccessToken)
      if (!user) return this.error("NotAuthorizedException", "Access Token has been revoked")
      this.revokeAll(user.username)
      return this.response({})
    }
    if (target === "RevokeToken") {
      const token = typeof body.Token === "string" ? body.Token : ""
      const session = this.state.sessions.get(token)
      if (session?.kind === "access")
        return this.error("UnsupportedTokenTypeException", "Unsupported token type")
      // As in RFC 7009, an unknown or already revoked token is not an error.
      if (session?.kind !== "refresh") return this.response({})
      if (session.clientId !== clientId)
        return this.error("UnauthorizedException", "Invalid client for the refresh token")
      this.state.sessions.update(token, { ...session, revoked: true })
      const originJti = session.origin?.originJti
      if (originJti)
        for (const row of this.state.sessions.list({
          where: (other) => other.kind === "access" && other.origin?.originJti === originJti,
        }))
          this.state.sessions.update(row.id, { ...row.value, revoked: true })
      return this.response({})
    }
    if (target === "AdminResetUserPassword") {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      const updated = this.save(user, { status: "RESET_REQUIRED", resetCode: "654321" })
      this.sendCode(updated, "ForgotPassword", "654321")
      return this.response({})
    }
    if (target === "AdminDisableUser" || target === "AdminEnableUser") {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      this.save(user, { enabled: target === "AdminEnableUser" })
      // Disabling a user revokes its tokens (AdminDisableUser API reference).
      if (target === "AdminDisableUser") this.revokeAll(user.username)
      return this.response({})
    }
    if (target === "CreateGroup") {
      const name = body.GroupName
      if (typeof name !== "string" || !name)
        return this.error("InvalidParameterException", "GroupName is required")
      if (this.state.groups.has(name))
        return this.error("GroupExistsException", `A group with the name ${name} already exists.`)
      const now = this.now()
      const group: CognitoGroup = {
        groupName: name,
        ...(typeof body.Description === "string" ? { description: body.Description } : {}),
        ...(typeof body.Precedence === "number" ? { precedence: body.Precedence } : {}),
        ...(typeof body.RoleArn === "string" ? { roleArn: body.RoleArn } : {}),
        createdAt: now,
        modifiedAt: now,
      }
      this.state.groups.insert(name, group)
      return this.response({ Group: this.group(group) })
    }
    const groupName = typeof body.GroupName === "string" ? body.GroupName : ""
    const group = this.state.groups.get(groupName)
    if (target === "GetGroup") {
      if (!group) return this.error("ResourceNotFoundException", "Group not found.")
      return this.response({ Group: this.group(group) })
    }
    if (target === "DeleteGroup") {
      if (!group) return this.error("ResourceNotFoundException", "Group not found.")
      for (const { value } of this.state.users.list())
        if (value.groups.includes(groupName))
          this.save(value, { groups: value.groups.filter((name) => name !== groupName) })
      this.state.groups.delete(groupName)
      return this.response({})
    }
    if (target === "ListGroups") {
      const groups = this.state.groups.list({ order: "oldest" }).map(({ value }) => value)
      const page = paginate(groups, body.Limit, body.NextToken)
      if ("error" in page) return this.error("InvalidParameterException", page.error)
      return this.response({
        Groups: page.items.map((value) => this.group(value)),
        ...(page.next ? { NextToken: page.next } : {}),
      })
    }
    if (target === "ListUsersInGroup") {
      if (!group) return this.error("ResourceNotFoundException", "Group not found.")
      const users = this.state.users
        .list({ order: "oldest" })
        .map(({ value }) => value)
        .filter((user) => user.groups.includes(groupName))
      const page = paginate(users, body.Limit, body.NextToken)
      if ("error" in page) return this.error("InvalidParameterException", page.error)
      return this.response({
        Users: page.items.map((user) => publicUser(user)),
        ...(page.next ? { NextToken: page.next } : {}),
      })
    }
    if (target === "AdminListGroupsForUser") {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      const groups = user.groups.flatMap((name) => this.state.groups.get(name) ?? [])
      const page = paginate(groups, body.Limit, body.NextToken)
      if ("error" in page) return this.error("InvalidParameterException", page.error)
      return this.response({
        Groups: page.items.map((value) => this.group(value)),
        ...(page.next ? { NextToken: page.next } : {}),
      })
    }
    if (["AdminAddUserToGroup", "AdminRemoveUserFromGroup"].includes(target)) {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      if (!group) return this.error("ResourceNotFoundException", "Group not found.")
      const groups =
        target === "AdminAddUserToGroup"
          ? [...new Set([...user.groups, groupName])]
          : user.groups.filter((value) => value !== groupName)
      this.save(user, { groups })
      return this.response({})
    }
    if (target === "DescribeUserPool") return this.response({ UserPool: this.userPool() })
    if (target === "DescribeUserPoolClient")
      return this.response({
        UserPoolClient: this.userPoolClient(this.appClient(clientId) as CognitoAppClient),
      })
    if (target === "AdminLinkProviderForUser") {
      const destination = (body.DestinationUser ?? {}) as Record<string, unknown>
      const source = (body.SourceUser ?? {}) as Record<string, unknown>
      const user = this.requireUser(destination.ProviderAttributeValue)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      this.save(user, { identities: [...user.identities, source] })
      return this.response({})
    }
    if (target === "AdminUserGlobalSignOut") {
      const user = this.requireUser(username)
      if (!user) return this.error("UserNotFoundException", "User does not exist.")
      this.revokeAll(user.username)
      return this.response({})
    }
    const managed = this.managedLoginOperation(target, body, clientId)
    if (managed) return managed
    return this.error("UnknownOperationException", `Unknown operation ${target}`)
  }
  /** Domain and managed-login-branding operations; undefined for any other target. */
  private managedLoginOperation(
    target: string,
    body: Record<string, unknown>,
    clientId: string,
  ): Response | undefined {
    const invalid = (message: string) => this.error("InvalidParameterException", message)
    const timestamp = (ms: number) => ms / 1000
    const domainOperations = [
      "CreateUserPoolDomain",
      "UpdateUserPoolDomain",
      "DeleteUserPoolDomain",
      "DescribeUserPoolDomain",
    ]
    if (domainOperations.includes(target)) {
      const name = body.Domain
      if (typeof name !== "string" || !name)
        return invalid(
          "1 validation error detected: Value null at 'domain' failed to satisfy constraint: Member must not be null",
        )
      const existing = this.state.domains.get(name)
      if (target === "DescribeUserPoolDomain")
        return this.response({
          DomainDescription: existing
            ? {
                AWSAccountId: "000000000000",
                Domain: existing.domain,
                UserPoolId: existing.userPoolId,
                ManagedLoginVersion: existing.managedLoginVersion,
                Status: "ACTIVE",
                Version: new Date(existing.modifiedAt)
                  .toISOString()
                  .replace(/\D/g, "")
                  .slice(0, 14),
                ...(existing.customDomainConfig
                  ? { CustomDomainConfig: existing.customDomainConfig }
                  : {}),
              }
            : {},
        })
      const version = body.ManagedLoginVersion
      if (version !== undefined && version !== 1 && version !== 2)
        return invalid(
          `Value '${String(version)}' at 'managedLoginVersion' is invalid: use 1 (Classic hosted UI) or 2 (managed login).`,
        )
      const custom = body.CustomDomainConfig
      if (custom !== undefined && (typeof custom !== "object" || custom === null))
        return invalid("CustomDomainConfig must be an object.")
      const result = (domain: { managedLoginVersion: 1 | 2; customDomainConfig?: unknown }) => ({
        ...(domain.customDomainConfig ? { CloudFrontDomain: "mockingbird.cloudfront.net" } : {}),
        ManagedLoginVersion: domain.managedLoginVersion,
      })
      if (target === "CreateUserPoolDomain") {
        if (!(custom ? CUSTOM_DOMAIN_NAME : DOMAIN_NAME).test(name))
          return invalid(`Invalid domain name ${name}: use lowercase letters, numbers and hyphens.`)
        if (existing)
          return invalid("This domain name is not available. Please choose another one.")
        // The emulator serves every domain at one origin, so one domain per pool is modelled.
        if (this.poolDomain())
          return invalid(
            "The Mockingbird Cognito emulator models one domain per user pool; delete the existing domain first.",
          )
        const domain = {
          domain: name,
          userPoolId: this.poolId,
          managedLoginVersion: (version ?? 1) as 1 | 2,
          ...(custom ? { customDomainConfig: custom as Record<string, unknown> } : {}),
          createdAt: this.now(),
          modifiedAt: this.now(),
        }
        this.state.domains.insert(name, domain)
        return this.response(result(domain))
      }
      if (!existing || existing.userPoolId !== this.poolId)
        return this.error("ResourceNotFoundException", `Domain ${name} does not exist.`)
      if (target === "DeleteUserPoolDomain") {
        this.state.domains.delete(name)
        return this.response({})
      }
      const updated = {
        ...existing,
        managedLoginVersion: (version ?? existing.managedLoginVersion) as 1 | 2,
        ...(custom ? { customDomainConfig: custom as Record<string, unknown> } : {}),
        modifiedAt: this.now(),
      }
      this.state.domains.insert(name, updated)
      return this.response(result(updated))
    }
    const brandingBody = (branding: CognitoBranding) => ({
      ManagedLoginBrandingId: branding.managedLoginBrandingId,
      UserPoolId: branding.userPoolId,
      UseCognitoProvidedValues: branding.useCognitoProvidedValues,
      ...(branding.settings !== undefined ? { Settings: branding.settings } : {}),
      ...(branding.assets !== undefined ? { Assets: branding.assets } : {}),
      CreationDate: timestamp(branding.createdAt),
      LastModifiedDate: timestamp(branding.modifiedAt),
    })
    if (target === "CreateManagedLoginBranding") {
      if (typeof body.ClientId !== "string")
        return invalid(
          "1 validation error detected: Value null at 'clientId' failed to satisfy constraint: Member must not be null",
        )
      if (this.brandingFor(clientId))
        return this.error(
          "ManagedLoginBrandingExistsException",
          `Managed login branding already exists for client ${clientId}.`,
        )
      const useProvided = body.UseCognitoProvidedValues
      if (useProvided !== undefined && typeof useProvided !== "boolean")
        return invalid("UseCognitoProvidedValues must be a boolean.")
      // Cognito's provided values and custom Settings or Assets are exclusive (managed login docs).
      if (useProvided === true && (body.Settings !== undefined || body.Assets !== undefined))
        return invalid(
          "UseCognitoProvidedValues cannot be true when Settings or Assets are provided.",
        )
      const branding: CognitoBranding = {
        managedLoginBrandingId: this.state.uuid("branding"),
        userPoolId: this.poolId,
        clientId,
        // Best guess: with neither Settings nor Assets given, Cognito's own values apply.
        useCognitoProvidedValues:
          useProvided ?? (body.Settings === undefined && body.Assets === undefined),
        ...(body.Settings !== undefined ? { settings: body.Settings } : {}),
        ...(body.Assets !== undefined ? { assets: body.Assets } : {}),
        createdAt: this.now(),
        modifiedAt: this.now(),
      }
      this.state.branding.insert(branding.managedLoginBrandingId, branding)
      return this.response({ ManagedLoginBranding: brandingBody(branding) })
    }
    if (target === "DescribeManagedLoginBrandingByClient") {
      const branding = this.brandingFor(clientId)
      return branding
        ? this.response({ ManagedLoginBranding: brandingBody(branding) })
        : this.error(
            "ResourceNotFoundException",
            `Managed login branding for client ${clientId} does not exist.`,
          )
    }
    if (target === "DeleteManagedLoginBranding") {
      const id = body.ManagedLoginBrandingId
      if (typeof id !== "string" || !this.state.branding.has(id))
        return this.error("ResourceNotFoundException", "Managed login branding does not exist.")
      this.state.branding.delete(id)
      return this.response({})
    }
    return undefined
  }
  /** Users the hosted-UI picker offers: the pool's own (not federated) accounts. */
  pickableUsers(): CognitoUser[] {
    return this.state.users
      .list({ order: "oldest" })
      .map(({ value }) => value)
      .filter((user) => user.status !== "EXTERNAL_PROVIDER")
  }
  /**
   * Hosted UI: /oauth2/authorize (and its /login alias), /oauth2/idpresponse, /logout,
   * /oauth2/token and /error. Returns undefined for every other route.
   */
  private async hosted(request: Request, url: URL): Promise<Response | undefined> {
    const path = url.pathname
    if ((path === "/oauth2/authorize" || path === "/login") && request.method === "GET")
      return this.authorize(request, url)
    if (path === "/oauth2/idpresponse" && request.method === "GET")
      return this.idpCallback(request, url)
    if (path === "/oauth2/idpresponse" && request.method === "POST") {
      const form = new URLSearchParams(await request.text())
      return this.idpResponse(
        request,
        form.get("transaction"),
        form.get("username"),
        form.get("action"),
      )
    }
    if (path === "/logout" && request.method === "GET") return this.logout(request, url)
    if (path === "/oauth2/token" && request.method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: {
          ...TOKEN_CORS,
          "access-control-allow-headers":
            request.headers.get("access-control-request-headers") ?? "authorization, content-type",
        },
      })
    if (path === "/oauth2/token" && request.method === "POST") return this.token(request)
    if (path === "/error" && request.method === "GET")
      return errorPage(
        url.searchParams.get("error") ?? "unknown_error",
        url.searchParams.get("error_description") ?? "",
      )
    return undefined
  }
  private authorize(request: Request, url: URL): Response | Promise<Response> {
    const p = url.searchParams
    const base = this.publicBase(request)
    const client = this.appClient(p.get("client_id"))
    // Without a valid client and registered callback URL there is nowhere safe to send an
    // error, so the hosted UI's own /error page answers.
    if (!client)
      return redirectTo(`${base}/error`, {
        error: "invalid_client",
        client_id: p.get("client_id") ?? "",
      })
    const redirectUri = p.get("redirect_uri") ?? ""
    if (!client.callbackUrls.includes(redirectUri))
      return redirectTo(`${base}/error`, { error: "redirect_mismatch", client_id: client.clientId })
    const state = p.get("state") ?? undefined
    const fail = (error: string, description?: string) =>
      redirectTo(redirectUri, { error, error_description: description, state })
    const responseType = p.get("response_type")
    if (!responseType) return fail("invalid_request")
    if (responseType !== "code" && responseType !== "token")
      return fail("unsupported_response_type")
    if (
      !(client.allowedOAuthFlows ?? ["code"]).includes(
        responseType === "token" ? "implicit" : "code",
      )
    )
      return fail(
        "unauthorized_client",
        `The ${responseType === "token" ? "implicit" : "authorization code"} grant is not enabled for this app client`,
      )
    const challenge = p.get("code_challenge") ?? undefined
    const method = p.get("code_challenge_method") ?? undefined
    if (
      (challenge === undefined) !== (method === undefined) ||
      (method !== undefined && method !== "S256")
    )
      return fail("invalid_request")
    if (p.has("idp_identifier") && !p.has("identity_provider"))
      return fail(
        "invalid_request",
        "idp_identifier is not modelled by this emulator; use identity_provider",
      )
    const provider = p.get("identity_provider") ?? "COGNITO"
    if (client.identityProviders && !client.identityProviders.includes(provider))
      return fail("invalid_request", "Login option is not available. Please try another one")
    // `prompt` exists on managed login (v2) only; the Classic hosted UI ignores it.
    const version = this.managedLoginVersion()
    const prompts = version === 2 ? (p.get("prompt") ?? "").split(/\s+/).filter(Boolean) : []
    if (
      prompts.some((value) => !PROMPTS.includes(value)) ||
      (prompts.includes("none") && prompts.length > 1)
    )
      return fail("invalid_request", "Unsupported prompt value")
    // Requested scopes the client does not allow are ignored; none requested means all allowed.
    const allowed = client.scopes ?? SYSTEM_SCOPES
    const requested = (p.get("scope") ?? "").split(/[\s+]+/).filter(Boolean)
    const scope = (requested.length ? requested.filter((s) => allowed.includes(s)) : allowed).join(
      " ",
    )
    const nonce = p.get("nonce") ?? undefined
    const grant: AuthGrant = {
      clientId: client.clientId,
      redirectUri,
      responseType,
      ...(state !== undefined ? { state } : {}),
      scope,
      provider,
      ...(challenge !== undefined ? { challenge } : {}),
      ...(nonce !== undefined ? { nonce } : {}),
    }
    // A valid SSO session answers without a sign-in, unless prompt=login asks for a fresh one;
    // prompt=none never shows one.
    const session = this.ssoUser(request)
    if (prompts.includes("none") && !session) return fail("login_required")
    if (session && !prompts.includes("login")) return this.issue(request, grant, session)
    const expires = this.now() + 600_000
    const upstream =
      provider === "COGNITO" ? undefined : this.hostedSettings().upstreamProviders[provider]
    if (upstream) {
      const transaction = this.state.token("txn-")
      this.state.hosted.insert(transaction, {
        kind: "transaction",
        upstream: true,
        ...grant,
        expires,
      })
      const target = new URL(upstream.authorizeUrl)
      target.searchParams.set("client_id", upstream.clientId)
      target.searchParams.set("response_type", "code")
      target.searchParams.set("redirect_uri", `${base}/oauth2/idpresponse`)
      target.searchParams.set("scope", upstream.scopes ?? "openid email profile")
      target.searchParams.set("state", transaction)
      // Managed login forwards every prompt value but `none` to the IdP; Classic sends none.
      const forwarded = prompts.filter((value) => value !== "none")
      if (forwarded.length) target.searchParams.set("prompt", forwarded.join(" "))
      return redirectToUrl(target.toString())
    }
    if (version === 2 && provider === "COGNITO" && !this.brandingFor(client.clientId))
      return errorPage(
        "managed_login_branding_missing",
        `Managed login is on, but app client ${client.clientId} has no managed login branding. Create one with CreateManagedLoginBranding.`,
      )
    const transaction = this.state.token("txn-")
    this.state.hosted.insert(transaction, { kind: "transaction", ...grant, expires })
    const next = this.state.nextAccount.get("next")
    if (next) {
      this.state.nextAccount.delete("next")
      return this.idpResponse(request, transaction, next.username, null)
    }
    return pickerPage(base, transaction, provider, this.pickableUsers())
  }
  /** The user of the request's valid SSO session (the `cognito` cookie), if any. */
  private ssoUser(request: Request): CognitoUser | undefined {
    const id = cookieValue(request.headers.get("cookie"), SSO_COOKIE)
    const session = id ? this.state.sso.get(id) : undefined
    if (!session || session.expires <= this.now()) return undefined
    const user = this.state.users.get(session.username)
    return user?.enabled ? user : undefined
  }
  /** Where the SSO cookie lives: the hosted-UI domain's path. */
  private cookieScope(request: Request) {
    const base = this.publicBase(request)
    return { path: new URL(base).pathname, secure: base.startsWith("https:") }
  }
  /** Signs `user` in on the response: a new SSO session replaces the request's, and its cookie is set. */
  private startSession(request: Request, response: Response, user: CognitoUser): Response {
    const previous = cookieValue(request.headers.get("cookie"), SSO_COOKIE)
    if (previous) this.state.sso.delete(previous)
    const id = this.state.token("sso-")
    this.state.sso.insert(id, {
      username: user.username,
      authTime: this.now(),
      expires: this.now() + SSO_TTL_MS,
    })
    const { path, secure } = this.cookieScope(request)
    return withCookie(response, ssoCookie(id, SSO_TTL_MS / 1000, path, secure))
  }
  /** The redirect that completes an authorization for `user`: a code, or tokens for the implicit grant. */
  private async issue(request: Request, grant: AuthGrant, user: CognitoUser): Promise<Response> {
    if (grant.responseType === "token") {
      const tokens = await this.tokens(request, user, grant.clientId, false, undefined, undefined, {
        scope: grant.scope,
        ...(grant.nonce !== undefined ? { nonce: grant.nonce } : {}),
      })
      const fragment = new URLSearchParams()
      if (grant.scope.split(" ").includes("openid")) fragment.set("id_token", tokens.IdToken)
      fragment.set("access_token", tokens.AccessToken)
      fragment.set("token_type", "Bearer")
      fragment.set("expires_in", String(tokens.ExpiresIn))
      if (grant.state !== undefined) fragment.set("state", grant.state)
      const target = new URL(grant.redirectUri)
      target.hash = fragment.toString()
      return redirectToUrl(target.toString())
    }
    const code = this.state.uuid("code")
    const { state, ...rest } = grant
    this.state.hosted.insert(code, {
      ...rest,
      kind: "code",
      username: user.username,
      // Authorization codes are valid for five minutes (authorization-endpoint docs).
      expires: this.now() + 300_000,
    })
    return redirectTo(grant.redirectUri, { code, state })
  }
  /** The picker's form post: signs the picked account in, or cancels. */
  private async idpResponse(
    request: Request,
    transactionId: string | null,
    username: string | null,
    action: string | null,
  ): Promise<Response> {
    const grant = transactionId ? this.state.hosted.get(transactionId) : undefined
    // An upstream transaction completes only through the provider's callback, never the picker.
    if (grant?.kind !== "transaction" || grant.upstream || grant.expires <= this.now())
      return errorPage("invalid_request", "The sign-in session expired or does not exist")
    this.state.hosted.delete(transactionId as string)
    const back = (params: Record<string, string | undefined>) =>
      redirectTo(grant.redirectUri, { ...params, state: grant.state })
    if (action === "cancel") return back({ error: "access_denied" })
    const picked = username ? this.state.users.get(username) : undefined
    if (!picked || picked.status === "EXTERNAL_PROVIDER")
      return errorPage("invalid_request", "Unknown account")
    const user =
      grant.provider === "COGNITO" ? picked : this.federate(grant.provider, picked, grant.clientId)
    if (typeof user === "string")
      return back({ error: "invalid_request", error_description: this.preSignUpError(user) })
    if (!user.enabled)
      return back({ error: "invalid_request", error_description: "User is disabled." })
    if (grant.provider === "COGNITO" && !user.confirmed)
      return back({ error: "invalid_request", error_description: "User is not confirmed." })
    return this.startSession(request, await this.issue(request, authGrant(grant), user), user)
  }
  /**
   * GET /oauth2/idpresponse: the upstream provider's callback. Exchanges its `code` at the
   * configured token URL, reads the account, signs it in as the federated user and redirects the
   * app. Best guess from the Cognito docs, not oracle-verified.
   */
  private async idpCallback(request: Request, url: URL): Promise<Response> {
    const p = url.searchParams
    const transactionId = p.get("state")
    const grant = transactionId ? this.state.hosted.get(transactionId) : undefined
    if (grant?.kind !== "transaction" || !grant.upstream || grant.expires <= this.now())
      return errorPage("invalid_request", "The sign-in session expired or does not exist")
    this.state.hosted.delete(transactionId as string)
    const back = (error: string, description?: string) =>
      redirectTo(grant.redirectUri, { error, error_description: description, state: grant.state })
    const failure = `Unable to sign in with ${grant.provider}`
    if (p.get("error"))
      return p.get("error") === "access_denied"
        ? back("access_denied")
        : back("invalid_request", failure)
    const upstream = this.hostedSettings().upstreamProviders[grant.provider]
    const code = p.get("code")
    if (!upstream || !code) return back("invalid_request", failure)
    const claims = await this.upstreamClaims(
      upstream,
      code,
      `${this.publicBase(request)}/oauth2/idpresponse`,
    )
    if (!claims) return back("invalid_request", failure)
    const attributes = UPSTREAM_ATTRIBUTES.flatMap((name) =>
      claims.attributes[name] === undefined || claims.attributes[name] === null
        ? []
        : [{ Name: name, Value: String(claims.attributes[name]) }],
    )
    const user = this.federateIdentity(grant.provider, claims.subject, attributes, grant.clientId)
    if (typeof user === "string") return back("invalid_request", this.preSignUpError(user))
    if (!user.enabled) return back("invalid_request", "User is disabled.")
    return this.startSession(request, await this.issue(request, authGrant(grant), user), user)
  }
  /**
   * Trades an upstream authorization code for the signed-in account's subject and claims: the
   * userinfo document when a URL is configured, else the id_token's payload (read, not verified,
   * since it came straight from the token endpoint over the configured URL). Undefined on any failure.
   */
  private async upstreamClaims(
    provider: CognitoUpstreamProvider,
    code: string,
    redirectUri: string,
  ): Promise<{ subject: string; attributes: Record<string, unknown> } | undefined> {
    const object = (value: unknown): Record<string, unknown> | undefined =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
    try {
      const exchanged = await this.upstreamFetch(provider.tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: provider.clientId,
          client_secret: provider.clientSecret,
        }).toString(),
      })
      if (!exchanged.ok) return undefined
      const tokens = object(await exchanged.json())
      let claims: Record<string, unknown> | undefined
      if (provider.userinfoUrl) {
        if (typeof tokens?.access_token !== "string") return undefined
        const info = await this.upstreamFetch(provider.userinfoUrl, {
          headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json" },
        })
        if (!info.ok) return undefined
        claims = object(await info.json())
      } else if (typeof tokens?.id_token === "string") {
        const payload = tokens.id_token.split(".")[1]
        claims = payload
          ? object(JSON.parse(new TextDecoder().decode(base64urlBytes(payload))))
          : undefined
      }
      const subject = claims?.sub
      if (!claims || (typeof subject !== "string" && typeof subject !== "number") || subject === "")
        return undefined
      return { subject: String(subject), attributes: claims }
    } catch {
      return undefined
    }
  }
  /**
   * GET /logout: ends the hosted-UI SSO session and clears its cookie, then redirects to
   * `logout_uri` (which wins), or to /login with the authorize parameters when `redirect_uri` is
   * given. Tokens already issued stay valid, as the docs say. A bad request changes nothing.
   */
  private logout(request: Request, url: URL): Response {
    const p = url.searchParams
    const base = this.publicBase(request)
    const client = this.appClient(p.get("client_id"))
    const reject = (error: string) =>
      redirectTo(`${base}/error`, {
        error,
        client_id: client?.clientId ?? p.get("client_id") ?? "",
      })
    if (!client) return reject("invalid_client")
    const logoutUri = p.get("logout_uri")
    const redirectUri = p.get("redirect_uri")
    let target: string
    if (logoutUri !== null) {
      const allowed = client.logoutUrls
        ? client.logoutUrls.includes(logoutUri)
        : this.webUrl(logoutUri)
      if (!allowed) return reject("redirect_mismatch")
      target = logoutUri
    } else if (redirectUri !== null) {
      if (!client.callbackUrls.includes(redirectUri)) return reject("redirect_mismatch")
      const responseType = p.get("response_type")
      if (responseType !== "code" && responseType !== "token") return reject("invalid_request")
      const login = new URL(`${base}/login`)
      login.searchParams.set("client_id", client.clientId)
      login.searchParams.set("response_type", responseType)
      login.searchParams.set("redirect_uri", redirectUri)
      login.searchParams.set("scope", p.get("scope") ?? (client.scopes ?? SYSTEM_SCOPES).join(" "))
      for (const name of ["state", "nonce"])
        if (p.has(name)) login.searchParams.set(name, p.get(name) as string)
      target = login.toString()
    } else return reject("invalid_request")
    const session = cookieValue(request.headers.get("cookie"), SSO_COOKIE)
    if (session) this.state.sso.delete(session)
    const { path, secure } = this.cookieScope(request)
    return withCookie(redirectToUrl(target), ssoCookie("", 0, path, secure))
  }
  /** A `logout_uri` for a client with no sign-out URLs: anything but a script-bearing scheme. */
  private webUrl(value: string): boolean {
    try {
      return !["javascript:", "data:", "vbscript:", "file:"].includes(new URL(value).protocol)
    } catch {
      return false
    }
  }
  /**
   * The user a federated sign-in lands on. The picked pool account stands in for the provider
   * account: its provider subject is the subject it is already linked under, else its `sub`.
   */
  private federate(provider: string, picked: CognitoUser, clientId: string): CognitoUser | string {
    const own = picked.identities
      .map(identityNames)
      .find((identity) => identity.provider === provider)
    const subject = typeof own?.subject === "string" ? own.subject : picked.sub
    return this.federateIdentity(
      provider,
      subject,
      picked.attributes.filter((attribute) => attribute.Name !== "sub"),
      clientId,
    )
  }
  /**
   * The user for provider account `subject`. A native user linked to that subject with
   * AdminLinkProviderForUser signs in as itself; otherwise Cognito's `<Provider>_<subject>` user is
   * created on first sign-in (a PreSignUp rejection returns its message instead).
   */
  private federateIdentity(
    provider: string,
    subject: string,
    attributes: CognitoAttribute[],
    clientId: string,
  ): CognitoUser | string {
    const linked = this.pickableUsers().find((user) =>
      user.identities.some((identity) => {
        const n = identityNames(identity)
        return n.provider === provider && n.subject === subject
      }),
    )
    if (linked) return linked
    const username = `${provider}_${subject}`
    const existing = this.state.users.get(username)
    if (existing) return existing
    const decision = this.preSignUp("PreSignUp_ExternalProvider", clientId, attributes)
    if (decision?.decision === "reject") return decision.message
    return this.state.put({
      username,
      // Federated users cannot sign in with a password; USER_PASSWORD_AUTH rejects them.
      password: "",
      createdAt: this.now(),
      attributes: verifiedAttributes(attributes, decision),
      confirmed: true,
      status: "EXTERNAL_PROVIDER",
      identities: [
        {
          userId: subject,
          providerName: provider,
          providerType: providerType(provider),
          issuer: null,
          primary: "true",
          dateCreated: String(this.now()),
        },
      ],
    })
  }
  private async token(request: Request): Promise<Response> {
    const fail = (error: string, description?: string) =>
      tokenJson({ error, ...(description ? { error_description: description } : {}) }, 400)
    const form = new URLSearchParams(await request.text())
    const basic = basicCredentials(request.headers.get("authorization"))
    const bodyId = form.get("client_id")
    if (basic && bodyId && basic.id !== bodyId) return fail("invalid_client")
    const client = this.appClient(basic?.id ?? bodyId)
    if (!client) return fail("invalid_client")
    if (client.clientSecret !== undefined) {
      const secret = basic?.secret ?? form.get("client_secret")
      if (secret !== client.clientSecret) return fail("invalid_client")
    }
    const grantType = form.get("grant_type")
    if (grantType === "authorization_code") {
      const code = form.get("code")
      if (!code) return fail("invalid_request")
      const grant = this.state.hosted.get(code)
      if (grant?.kind !== "code") return fail("invalid_grant")
      // A code is single use: any redemption attempt consumes it.
      this.state.hosted.delete(code)
      if (grant.expires <= this.now() || grant.clientId !== client.clientId)
        return fail("invalid_grant")
      const redirectUri = form.get("redirect_uri")
      if (!redirectUri) return fail("invalid_request")
      if (redirectUri !== grant.redirectUri) return fail("unauthorized_client", "invalid_redirect")
      if (grant.challenge !== undefined) {
        const verifier = form.get("code_verifier")
        if (!verifier || (await s256(verifier)) !== grant.challenge) return fail("invalid_grant")
      }
      const user = grant.username ? this.state.users.get(grant.username) : undefined
      if (!user?.enabled) return fail("invalid_grant")
      const tokens = await this.tokens(request, user, client.clientId, true, undefined, undefined, {
        scope: grant.scope,
        ...(grant.nonce !== undefined ? { nonce: grant.nonce } : {}),
      })
      return tokenJson({
        access_token: tokens.AccessToken,
        ...(grant.scope.split(" ").includes("openid") ? { id_token: tokens.IdToken } : {}),
        refresh_token: tokens.RefreshToken,
        token_type: "Bearer",
        expires_in: tokens.ExpiresIn,
      })
    }
    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token")
      if (!refreshToken) return fail("invalid_request")
      const session = this.state.sessions.get(refreshToken)
      const user = session && this.state.users.get(session.username)
      if (
        session?.kind !== "refresh" ||
        session.clientId !== client.clientId ||
        session.revoked ||
        session.expires <= this.now() ||
        !user ||
        !user.enabled
      )
        return fail("invalid_grant")
      const scope = session.scope ?? "aws.cognito.signin.user.admin"
      const tokens = await this.tokens(
        request,
        user,
        client.clientId,
        false,
        session.origin,
        session.authTime,
        { scope },
      )
      return tokenJson({
        access_token: tokens.AccessToken,
        // Refreshes of API sign-ins (no stored scope) carry an ID token, as InitiateAuth does.
        ...(session.scope === undefined || scope.split(" ").includes("openid")
          ? { id_token: tokens.IdToken }
          : {}),
        token_type: "Bearer",
        expires_in: tokens.ExpiresIn,
      })
    }
    if (grantType === "client_credentials")
      return fail("unsupported_grant_type", "client_credentials is not modelled by this emulator")
    return fail(grantType ? "unsupported_grant_type" : "invalid_request")
  }
  private userForAccess(value: unknown) {
    const session = typeof value === "string" ? this.state.sessions.get(value) : undefined
    return session?.kind === "access" && !session.revoked && session.expires > this.now()
      ? this.state.find(session.username)
      : undefined
  }
}

import {
  type APIOptions,
  basicAuth,
  bearerToken,
  bodyIssues,
  bootSqlite,
  Collection,
  createRng,
  createService,
  defineOperations,
  IdSequence,
  type OperationContext,
  OutboxStore,
  type Rng,
  type Service,
  timingSafeEqual,
  toBase64,
} from "@crvouga/mockingbird-service"
import { signature, signed, tokenPrefix } from "./auth.js"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import {
  type CodeType,
  codeType,
  expiryMs,
  parseSettings,
  record,
  type Settings,
  usNumber,
} from "./settings.js"

export type { OperationId, SupportedOperationId } from "./generated/openapi.js"
export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type { Settings } from "./settings.js"

export const SINCH_NAMESPACE = "sinch"
const TOKEN_TTL = 3600
const verificationPath = "/verification/v1/verifications"
const encoder = new TextEncoder()

export type SinchAPIOptions = APIOptions & {
  settings?: Partial<Settings>
  callbackFetch?: (url: string, init: RequestInit) => Promise<Response>
  rng?: Rng
}

type Identity = { type: "number"; endpoint: string }
type Verification = {
  id: string
  method: "sms"
  identity: Identity
  reference?: string
  status: "PENDING" | "DENIED" | "ERROR" | "SUCCESSFUL" | "FAIL"
  expiresAt?: number
}
type Message = { id: string; to: string; createdAt: string; body: string; codes: string[] }
type Phone = {
  lookup: "eligible" | "unsupported" | "unavailable"
  withhold: boolean
  lookups: number
  verificationWrites: number
}
type Token = { expiresAt: number }

const verificationError = (status: number, errorCode: number, message: string) =>
  Response.json({ errorCode, message }, { status })

const unauthorized = (error: "invalid_client" | "invalid_token") =>
  Response.json(
    { error },
    {
      status: 401,
      headers: { "www-authenticate": error === "invalid_client" ? "Basic" : "Bearer" },
    },
  )

const missing = () => verificationError(404, 40400, "Requested resource was not found.")

export class SinchAPI {
  readonly outbox: OutboxStore<Message>
  readonly sqlite: Service["sqlite"]
  private readonly service: Service
  private readonly verifications: Collection<Verification>
  private readonly phones: Collection<Phone>
  private readonly tokens: Collection<Token>
  private readonly ids: IdSequence
  private readonly now: () => number
  private readonly rng: Rng
  private readonly settings: Settings
  private readonly send: NonNullable<SinchAPIOptions["callbackFetch"]>
  private readonly callbacks = new Map<string, Verification>()

  constructor(options: SinchAPIOptions = {}) {
    const namespace = options.namespace ?? SINCH_NAMESPACE
    this.sqlite = bootSqlite(options.sqlite)
    this.settings = parseSettings(options.settings ?? {})
    this.now = options.now ?? Date.now
    this.rng = options.rng ?? createRng()
    this.send = options.callbackFetch ?? fetch
    this.verifications = new Collection(this.sqlite, namespace, "verifications")
    this.phones = new Collection(this.sqlite, namespace, "phones")
    this.tokens = new Collection(this.sqlite, namespace, "tokens")
    this.outbox = new OutboxStore(this.sqlite, namespace)
    this.ids = new IdSequence(this.sqlite, namespace, namespace)
    this.service = createService({
      sqlite: this.sqlite,
      namespace,
      document,
      now: this.now,
      notFound: (request) =>
        new URL(request.url).pathname.startsWith("/v2/")
          ? Response.json({ error: "not_found" }, { status: 404 })
          : missing(),
      onError: (_error, request) =>
        new URL(request.url).pathname.startsWith("/verification/")
          ? verificationError(500, 50000, "Internal server error.")
          : Response.json({ error: "server_error" }, { status: 500 }),
      handlers: defineOperations<SupportedOperationId>({
        StartVerification: (context) => this.start(context),
        VerificationStatusByReference: (context) => this.status(context.params.reference ?? ""),
        IssueToken: (context) => this.issueToken(context),
        LookupNumber: (context) => this.lookup(context),
      }),
    })
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    const verification =
      (request.method === "POST" && path === verificationPath) ||
      (request.method === "GET" && path.startsWith(`${verificationPath}/reference/`))
    if (
      verification &&
      !(await signed(
        request,
        this.now(),
        this.settings.applicationKey,
        this.settings.applicationSecret,
      ))
    )
      return verificationError(403, 40102, "Invalid signature")
    return this.service.fetch(request)
  }

  clearCallbacks(): void {
    this.callbacks.clear()
  }

  async reset(): Promise<void> {
    this.clearCallbacks()
    await this.service.reset()
  }

  phone(number: string): Phone {
    return (
      this.phones.get(number) ?? {
        lookup: "eligible",
        withhold: false,
        lookups: 0,
        verificationWrites: 0,
      }
    )
  }

  setPhone(number: string, patch: Partial<Phone>): Phone {
    const old = this.phones.get(number)
    const next = { ...(old ?? this.phone(number)), ...patch }
    if (old) this.phones.update(number, next)
    else this.phones.insert(number, next)
    return next
  }

  expire(): void {
    for (const { id, value } of this.verifications.list()) this.expireOne(id, value)
  }

  private expireOne(key: string, value: Verification): Verification {
    if (value.status !== "PENDING" || value.expiresAt === undefined || this.now() < value.expiresAt)
      return value
    const expired: Verification = { ...value, status: "FAIL" }
    this.verifications.update(key, expired)
    return expired
  }

  private status(reference: string): Response {
    const key = `ref:${reference}`
    const value = this.verifications.get(key)
    if (!value) return missing()
    const { id, method, identity, status } = this.expireOne(key, value)
    return Response.json({ id, method, identity, status, countryId: "US", reference })
  }

  reportCode(reference: string, code: string): Response {
    const key = `ref:${reference}`
    const value = this.verifications.get(key)
    if (!value) return missing()
    const verification = this.expireOne(key, value)
    if (verification.status !== "PENDING" || !this.outbox.get(value.id)?.codes.includes(code))
      return verificationError(400, 40003, "Invalid identity or code.")
    this.verifications.update(key, { ...verification, status: "SUCCESSFUL" })
    return this.status(reference)
  }

  private async start(context: OperationContext): Promise<Response> {
    const body = context.body.kind === "json" ? context.body.value : null
    if (
      bodyIssues(context).length ||
      !record(body) ||
      !record(body.identity) ||
      !usNumber(body.identity.endpoint)
    )
      return verificationError(400, 40003, "Invalid identity or code.")
    const number = body.identity.endpoint
    const reference = typeof body.reference === "string" ? body.reference : undefined
    const sms = record(body.smsOptions) ? body.smsOptions : {}
    if (sms.expiry !== undefined && !expiryMs(sms.expiry))
      return verificationError(400, 40000, "Invalid SMS expiry.")
    const phone = this.phone(number)
    this.setPhone(number, { verificationWrites: phone.verificationWrites + 1 })
    if (reference !== undefined && this.verifications.get(`ref:${reference}`))
      return verificationError(409, 40900, "Reference already defined")

    const id = this.ids.next("", 20)
    const key = reference === undefined ? `id:${id}` : `ref:${reference}`
    const verification: Verification = {
      id,
      method: "sms",
      identity: { type: "number", endpoint: number },
      ...(reference === undefined ? {} : { reference }),
      status: "PENDING",
    }
    this.verifications.insert(key, verification)
    const response = () => Response.json({ id, method: "sms" }, { status: 201 })
    if (phone.withhold) return response()

    let override: Record<string, unknown> = {}
    if (this.settings.callbackUrl) {
      this.callbacks.set(key, verification)
      const result = await this.requestEvent(this.settings.callbackUrl, {
        ...body,
        id,
        event: "VerificationRequestEvent",
      })
      if (this.callbacks.get(key) !== verification || this.verifications.get(key)?.id !== id)
        return verificationError(500, 50000, "Internal server error.")
      this.callbacks.delete(key)
      if (!result || result.action === "deny") {
        const status = result ? "DENIED" : "ERROR"
        this.verifications.update(key, { ...verification, status })
        return result
          ? verificationError(403, 40300, "Denied by callback.")
          : verificationError(500, 50000, "Invalid callback.")
      }
      override = record(result.sms) ? result.sms : {}
    }

    const kind = override.codeType ?? sms.codeType
    const type = codeType(kind) ? kind : "Numeric"
    const code = typeof override.code === "string" ? override.code : this.generateCode(type)
    const expiry = expiryMs(override.expiry ?? sms.expiry) || 300_000
    const now = this.now()
    this.sqlite.transaction(() => {
      this.outbox.record({
        id,
        to: number,
        createdAt: new Date(now).toISOString(),
        body: `Your verification code is ${code}`,
        codes: [code],
      })
      this.verifications.update(key, { ...verification, expiresAt: now + expiry })
    })
    return response()
  }

  private generateCode(type: CodeType): string {
    const digits = "0123456789"
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    const pick = (alphabet: string) => alphabet.charAt(this.rng.int(0, alphabet.length - 1))
    if (type === "Alphanumeric")
      return (
        pick(digits) +
        pick(letters) +
        Array.from({ length: 4 }, () => pick(digits + letters)).join("")
      )
    return Array.from({ length: 6 }, () => pick(type === "Alpha" ? letters : digits)).join("")
  }

  private async requestEvent(
    url: string,
    event: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const timestamp = new Date(this.now()).toISOString()
    const body = JSON.stringify(event)
    const contentType = "application/json"
    try {
      const digest = await signature(
        this.settings.applicationSecret,
        "POST",
        new URL(url).pathname,
        timestamp,
        contentType,
        encoder.encode(body),
      )
      const response = await this.send(url, {
        method: "POST",
        headers: {
          "content-type": contentType,
          "x-timestamp": timestamp,
          authorization: `Application ${this.settings.applicationKey}:${digest}`,
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      })
      if (!response.ok) return undefined
      const result: unknown = await response.json()
      if (!record(result) || (result.action !== "allow" && result.action !== "deny"))
        return undefined
      const sms = result.sms
      if (
        result.action === "allow" &&
        sms !== undefined &&
        (!record(sms) ||
          (sms.code !== undefined && (typeof sms.code !== "string" || sms.code.length === 0)) ||
          (sms.codeType !== undefined && !codeType(sms.codeType)) ||
          (sms.expiry !== undefined && !expiryMs(sms.expiry)))
      )
        return undefined
      return result
    } catch {
      return undefined
    }
  }

  private issueToken(context: OperationContext): Response {
    const auth = basicAuth(context.request)
    if (
      auth?.username !== this.settings.keyId ||
      !timingSafeEqual(auth.password, this.settings.keySecret) ||
      context.body.kind !== "form" ||
      context.body.value.grant_type !== "client_credentials"
    )
      return unauthorized("invalid_client")
    const token = `${tokenPrefix}${toBase64(encoder.encode(auth.username))}.${this.ids.next("token_")}`
    this.tokens.insert(token, { expiresAt: this.now() + TOKEN_TTL * 1000 })
    return Response.json(
      { access_token: token, token_type: "Bearer", expires_in: TOKEN_TTL },
      { headers: { "cache-control": "no-store", pragma: "no-cache" } },
    )
  }

  private lookup(context: OperationContext): Response {
    const token = bearerToken(context.request)
    const entry = token ? this.tokens.get(token) : undefined
    if (!entry || entry.expiresAt <= this.now()) return unauthorized("invalid_token")
    const body = context.body.kind === "json" ? context.body.value : null
    if (bodyIssues(context).length || !record(body) || !usNumber(body.number))
      return Response.json({ error: "invalid_request" }, { status: 400 })
    const number = body.number
    const phone = this.phone(number)
    this.setPhone(number, { lookups: phone.lookups + 1 })
    if (phone.lookup === "unavailable")
      return Response.json({ error: "service_unavailable" }, { status: 503 })
    return Response.json({
      number,
      countryCode: "+1",
      line: { type: phone.lookup === "eligible" ? "Mobile" : "Landline" },
    })
  }
}

export { createRuntime, type SinchRuntimeOptions } from "./runtime.js"

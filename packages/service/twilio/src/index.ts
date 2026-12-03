import type { FetchAPI } from "@crvouga/mockingbird-core"
import {
  getTwilioStore,
  ProviderExpansion,
  type ProviderOptions,
  seedTwilio,
  selectOperations,
  type TwilioSeedConfig,
  twilioPlugin,
} from "@crvouga/mockingbird-http-provider"
import type { OpenAPIDocument } from "@crvouga/mockingbird-openapi"
import {
  type APIOptions,
  AT_HEADER,
  annotateResponse,
  basicAuth,
  bootSqlite,
  createService,
  DroppedConnectionError,
  defineOperations,
  faultEffect,
  fromBase64,
  HttpError,
  jsonRes,
  type OperationContext,
  type Service,
  toBase64,
} from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import { Hono } from "hono"
import {
  callbackUrl,
  deliveryErrors,
  e164,
  type MessageDelivery,
  type Refusal,
  refusalMessages,
  type StatusChange,
} from "./delivery.js"
import { syncFromExpanded, syncToExpanded } from "./expanded-state.js"
import { type NativeOperationId, nativeOperationIds, vendorDocument } from "./native-operations.js"
import { e164Key, type LookupResult, lookup, lookupBody } from "./phone.js"
import {
  type LookupOverride,
  type MessageRecord,
  type RecordingRecord,
  type TwilioOutboxItem,
  TwilioState,
  type VerificationRecord,
  type VerifySettings,
} from "./state.js"
import { durationSeconds, mixDownToMono, readWav, synthesizeWav } from "./wav.js"

export type { FetchAPI } from "@crvouga/mockingbird-core"
export type { SqliteClient } from "@crvouga/mockingbird-sqlite"
export type { OperationId, SupportedOperationId } from "./generated/openapi.js"
export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type { LookupResult, ValidationError } from "./phone.js"
export { e164Key, lookup } from "./phone.js"
export { TWILIO_PRODUCTS, twilioMockUrl } from "./rewrite.js"
export type {
  LookupOverride,
  MessageRecord,
  RecordingRecord,
  TwilioOutboxItem,
  VerificationRecord,
  VerificationStatus,
  VerifySettings,
} from "./state.js"
export { DEFAULT_VERIFY_SETTINGS } from "./state.js"
export type { WavFormat } from "./wav.js"
export { mixDownToMono, readWav, synthesizeWav } from "./wav.js"

export const TWILIO_NAMESPACE = "twilio"

/** The account sid used when a request carries an API key (`SK…`) instead of an account sid. */
export const DEFAULT_ACCOUNT_SID = "AC00000000000000000000000000000000"

export type TwilioAPIOptions = APIOptions &
  Pick<ProviderOptions, "tokens" | "baseUrl" | "publicNamespace" | "adminPrefix" | "random"> & {
    fixtures?: TwilioSeedConfig
    /** Initial Verify settings for the namespace (fixed code, expiry, attempt limits). */
    verify?: Partial<VerifySettings>
    /**
     * Accepted `AccountSid → AuthToken` pairs. Omitted: any `AC…`/`SK…` username with a
     * non-empty password authenticates (Twilio's test credentials included).
     */
    accounts?: Record<string, string>
    onMessageStatus?: (
      message: MessageRecord,
      callback: string | undefined,
      token: string | undefined,
    ) => void
    onDeliveryScheduled?: () => void
  }

/** Twilio's JSON error body, `{code, message, more_info, status}`, with `X-Twilio-Error-Code`. */
export const twilioError = (status: number, code: number, message: string): Response =>
  jsonRes(
    status,
    { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status },
    { "x-twilio-error-code": String(code) },
  )

const fail = (status: number, code: number, message: string) =>
  new HttpError(
    status,
    { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status },
    { "x-twilio-error-code": String(code) },
  )

const SID = (prefix: string) => new RegExp(`^${prefix}[0-9a-f]{32}$`, "i")
const ACCOUNT_SID = SID("AC")
const SERVICE_SID = SID("VA")
const MESSAGING_SERVICE_SID = SID("MG")

/** Paths whose last segment is `{Sid}.json` / `{Sid}.wav`: routed as `{Sid}/.json` internally. */
const SUFFIXED = /\/(Messages|Recordings)\/([^/]+?)\.(json|wav)$/

/** The contract with `{Sid}.ext` segments split, which the router can match. */
const routingDocument = (source: OpenAPIDocument): OpenAPIDocument => ({
  ...source,
  paths: Object.fromEntries(
    Object.entries(source.paths ?? {}).map(([path, item]) => [
      path.replace(/\{Sid\}\.(json|wav)$/, "{Sid}/.$1"),
      item,
    ]),
  ),
})
const ROUTING = routingDocument(selectOperations(vendorDocument, nativeOperationIds))

/** The path Twilio names in a 404: the upstream path, without the mock's product prefix. */
const upstreamPath = (pathname: string) =>
  pathname.replace(/^\/(api|verify|lookups)(?=\/)/, "").replace(/\/\.(json|wav)$/, ".$1")

/** Twilio's ISO timestamps carry whole seconds. */
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")

/** RFC 2822, as the 2010-04-01 API writes dates: `Thu, 24 Aug 2023 05:01:45 +0000`. */
const rfc2822 = (ms: number) => new Date(ms).toUTCString().replace("GMT", "+0000")

const GSM = /^[\n\r\x20-\x7E£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¤¡ÄÖÑÜ§¿äöñüà€]*$/

/** SMS segments: 160/153 GSM-7 characters, 70/67 UCS-2 characters. */
const segments = (body: string) => {
  const length = [...body].length
  if (length === 0) return 1
  const [single, part] = GSM.test(body) ? [160, 153] : [70, 67]
  return length <= single ? 1 : Math.ceil(length / part)
}

/** The form body as flat strings; repeated keys keep every value. */
const formFields = (value: unknown): Record<string, string | string[]> => {
  if (typeof value !== "object" || value === null) return {}
  const out: Record<string, string | string[]> = Object.create(null)
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string") out[key] = item
    else if (Array.isArray(item)) out[key] = item.map(String)
    else if (item !== undefined && item !== null) out[key] = String(item)
  }
  return out
}

const formOf = ({ body }: OperationContext) =>
  formFields(body.kind === "form" || body.kind === "json" ? body.value : undefined)

const one = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value.at(-1) : value

const many = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value]

export type LatestVerification = {
  sid: string
  code: string
  status: VerificationRecord["status"]
  to: string
  channel: string
  serviceSid: string
  attempts: number
  sendAttempts: number
  createdAt: string
  expiresAt: string
}

export type PutRecordingInput = {
  /** WAV bytes; omitted means a synthesised 16-bit 8 kHz PCM recording. */
  wav?: Uint8Array
  /** For a synthesised recording. Default 2 (a dual-channel call recording). */
  channels?: number
  seconds?: number
  accountSid?: string
  callSid?: string
}

/**
 * Stateful mock of Twilio Lookup v2, Verify v2, Programmable Messaging and call Recordings,
 * with each product routed by its host carried as a path prefix (`/lookups`, `/verify`,
 * `/api`).
 */
export class TwilioAPI implements FetchAPI {
  readonly app: Hono
  readonly sqlite: SqliteClient
  readonly state: TwilioState
  private tail: Promise<unknown> = Promise.resolve()
  private readonly expansion: ProviderExpansion
  private readonly service: Service
  private readonly now: () => number
  private readonly callbackTokens = new Map<string, string>()
  private readonly onMessageStatus: TwilioAPIOptions["onMessageStatus"]
  private readonly onDeliveryScheduled: TwilioAPIOptions["onDeliveryScheduled"]
  private readonly accounts: Record<string, string> | undefined

  constructor(options: TwilioAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? TWILIO_NAMESPACE
    this.now = options.now ?? (() => Date.now())
    this.accounts = options.accounts
    this.onMessageStatus = options.onMessageStatus
    this.onDeliveryScheduled = options.onDeliveryScheduled
    this.state = new TwilioState(sqlite, namespace, options.verify ?? {})
    const handlers = defineOperations<NativeOperationId>({
      FetchPhoneNumber: (context) => this.fetchPhoneNumber(context),
      CreateVerification: (context) => this.createVerification(context),
      FetchVerification: (context) => this.fetchVerification(context),
      UpdateVerification: (context) => this.updateVerification(context),
      CreateVerificationCheck: (context) => this.createVerificationCheck(context),
      CreateMessage: (context) => this.createMessage(context),
      ListMessages: (context) => this.listMessages(context),
      FetchMessage: (context) => this.fetchMessage(context),
      FetchRecordingMedia: (context) => this.fetchRecordingMedia(context),
      FetchRecording: (context) => this.fetchRecording(context),
      DeleteRecording: (context) => this.deleteRecording(context),
    })
    this.service = createService({
      document: ROUTING,
      handlers,
      sqlite,
      namespace,
      now: this.now,
      notFound: (request) =>
        twilioError(
          404,
          20404,
          `The requested resource ${upstreamPath(new URL(request.url).pathname)} was not found`,
        ),
      onError: (error) => {
        if (error instanceof HttpError) return error.toResponse()
        throw error
      },
      before: (context) => this.authenticate(context),
    })
    this.app = new Hono().all("*", (c) => this.fetch(c.req.raw))
    this.sqlite = this.service.sqlite
    this.expansion = new ProviderExpansion(
      twilioPlugin,
      selectOperations(vendorDocument, nativeOperationIds),
      {
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.tokens ? { tokens: options.tokens } : {}),
        ...(options.random ? { random: options.random } : {}),
        sqlite,
        namespace,
        now: this.now,
      },
    )
    if (options.fixtures) {
      this.expansion.configureFixtures(options.fixtures, seedTwilio)
      syncFromExpanded(this.state, this.expansion)
    }
  }

  async recordForwarded(request: Request, response: Response): Promise<void> {
    const path = new URL(request.url).pathname
    const sms = /\/(?:2010-04-01)\/Accounts\/[^/]+\/Messages\.json$/.test(path)
    const verify = /\/v2\/Services\/[^/]+\/Verifications$/.test(path)
    if (request.method !== "POST" || (!sms && !verify)) return
    const fields = new URLSearchParams(await request.text())
    const result: unknown = await response.json().catch(() => undefined)
    if (
      !result ||
      typeof result !== "object" ||
      !("sid" in result) ||
      typeof result.sid !== "string"
    )
      return
    const to = fields.get("To") ?? ""
    this.state.outbox.record({
      id: `upstream:${result.sid}`,
      upstream: true,
      sentForReal: true,
      kind: verify ? "verify" : "sms",
      sid: result.sid,
      to,
      from: fields.get("From"),
      messagingServiceSid: fields.get("MessagingServiceSid"),
      body: fields.get("Body") ?? "",
      channel: verify
        ? (fields.get("Channel") ?? "unknown")
        : to.startsWith("whatsapp:")
          ? "whatsapp"
          : "sms",
      ...(fields.getAll("MediaUrl").length ? { mediaUrls: fields.getAll("MediaUrl") } : {}),
      createdAt: new Date(this.now()).toISOString(),
    })
  }

  fetch(request: Request): Promise<Response> {
    const result = this.tail.then(
      () => this.handleFetch(request),
      () => this.handleFetch(request),
    )
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
  private async handleFetch(request: Request): Promise<Response> {
    const routed = new URL(request.url)
    if (!this.expansion.legacyHandles(request) && routed.pathname.startsWith("/api/")) {
      routed.pathname = routed.pathname.slice(4)
      const canonical = new Request(routed, request)
      if (this.expansion.handles(canonical)) request = canonical
    }
    if (this.expansion.handles(request)) {
      syncToExpanded(this.state, this.expansion)
      const response = await this.expansion.fetch(this.bridgeCredentials(request))
      syncFromExpanded(this.state, this.expansion)
      return response
    }
    const url = new URL(request.url)
    const suffixed = SUFFIXED.exec(url.pathname)
    if (!suffixed) {
      const response = await this.service.fetch(request)
      return response
    }
    url.pathname = url.pathname.replace(SUFFIXED, "/$1/$2/.$3")
    const response = await this.service.fetch(new Request(url, request))
    return response
  }

  async reset(): Promise<void> {
    await this.tail
    this.callbackTokens.clear()
    await this.service.reset()
    await this.expansion.reset()
    syncFromExpanded(this.state, this.expansion)
  }

  /**
   * The vendor-compatible routes (`/2010-04-01/…` and the rest of the expansion) check Basic
   * auth against their own store, which holds only the seeded account. Credentials the native
   * routes accept are accepted there too (#762): the account they act for is created in that
   * store on first use, and the request is passed on with the token it holds. Credentials the
   * native rule rejects are passed on unchanged, so the seeded account keeps working.
   */
  private bridgeCredentials(request: Request): Request {
    const credentials = basicAuth(request)
    if (!credentials || this.rejects(credentials.username, credentials.password)) return request
    const accounts = getTwilioStore(this.expansion.store).accounts
    const sid = credentials.username.startsWith("AC") ? credentials.username : DEFAULT_ACCOUNT_SID
    const account =
      accounts.findOneBy("sid", sid) ??
      accounts.insert({
        sid,
        friendly_name: "Local Twilio Account",
        auth_token: credentials.password,
        status: "active",
        owner_account_sid: null,
      })
    const headers = new Headers(request.headers)
    headers.set("authorization", `Basic ${btoa(`${account.sid}:${account.auth_token}`)}`)
    return new Request(request, { headers })
  }

  /** The native credential rule: the 401 a Basic `username:password` gets, if any. */
  private rejects(username: string, password: string): Response | undefined {
    if (!username || !password || !/^(AC|SK)/.test(username)) {
      return twilioError(401, 20003, "Authenticate")
    }
    if (this.accounts !== undefined) {
      const expected = this.accounts[username]
      if (expected === undefined) return twilioError(401, 20003, "Authenticate")
      if (expected !== password) {
        return twilioError(
          401,
          20003,
          `authentication failed, auth token is not valid for account ${username}`,
        )
      }
    }
    return undefined
  }

  private authenticate(context: OperationContext): Response | undefined {
    const credentials = basicAuth(context.request)
    return this.rejects(credentials?.username ?? "", credentials?.password ?? "")
  }

  /** The account a request acts for: the path's, else the Basic username when it is one. */
  private accountOf(context: OperationContext): string {
    const fromPath = context.params.AccountSid
    if (fromPath) return fromPath
    const username = basicAuth(context.request)?.username ?? ""
    return username.startsWith("AC") ? username : DEFAULT_ACCOUNT_SID
  }

  private requireAccount(context: OperationContext) {
    const account = context.params.AccountSid ?? ""
    if (!ACCOUNT_SID.test(account)) {
      throw fail(
        404,
        20404,
        `The requested resource ${upstreamPath(context.url.pathname)} was not found`,
      )
    }
    return account
  }

  // ---- Lookup v2 -----------------------------------------------------------------------------

  /** Lookup validity, with any `PUT /__admin/lookups/:e164` override applied. */
  resolveLookup(raw: string, countryCode?: string): LookupResult {
    const computed = lookup(raw, countryCode)
    const override =
      this.state.lookups.get(computed.phone_number) ?? this.state.lookups.get(e164Key(raw))
    if (!override) return computed
    if (override.valid) return { ...computed, valid: true, validation_errors: [] }
    return {
      ...computed,
      calling_country_code: null,
      country_code: null,
      valid: false,
      validation_errors:
        override.validationErrors.length > 0 ? override.validationErrors : ["INVALID_BUT_POSSIBLE"],
    }
  }

  private fetchPhoneNumber(context: OperationContext): Response {
    const raw = context.params.PhoneNumber ?? ""
    const country =
      typeof context.query.CountryCode === "string" ? context.query.CountryCode : undefined
    const result = this.resolveLookup(raw, country)
    return jsonRes(200, lookupBody(result, raw, country))
  }

  // ---- Verify v2 -----------------------------------------------------------------------------

  private requireService(context: OperationContext): string {
    const sid = context.params.ServiceSid ?? ""
    if (!SERVICE_SID.test(sid)) {
      throw fail(
        404,
        20404,
        `The requested resource ${upstreamPath(context.url.pathname)} was not found`,
      )
    }
    return sid
  }

  /** The verification as of now: a pending one past its expiry becomes `expired`. */
  private current(verification: VerificationRecord): VerificationRecord {
    const ttl = this.state.verify().ttlSeconds * 1000
    if (verification.status !== "pending" || this.now() < verification.createdAtMs + ttl) {
      return verification
    }
    const expired = { ...verification, status: "expired" as const }
    this.state.verifications.update(verification.sid, expired)
    return expired
  }

  private verificationBody(v: VerificationRecord) {
    return {
      sid: v.sid,
      service_sid: v.serviceSid,
      account_sid: v.accountSid,
      to: v.to,
      channel: v.channel,
      status: v.status,
      valid: v.status === "approved",
      lookup: { carrier: null },
      amount: null,
      payee: null,
      send_code_attempts: v.sendAttempts.map((a) => ({
        attempt_sid: a.attemptSid,
        channel: a.channel,
        time: a.time,
      })),
      sna: null,
      date_created: v.dateCreated,
      date_updated: v.dateUpdated,
      url: `https://verify.twilio.com/v2/Services/${v.serviceSid}/Verifications/${v.sid}`,
    }
  }

  /** `To` as Verify accepts it: an email for the email channel, else a valid E.164 number. */
  private verifyRecipient(to: string | undefined, channel: string): string {
    if (to === undefined || to.trim() === "") throw fail(400, 60200, "Invalid parameter `To`: ")
    if (channel === "email") {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
        throw fail(400, 60200, `Invalid parameter \`To\`: ${to}`)
      }
      return to.trim().toLowerCase()
    }
    const result = to.trim().startsWith("+") ? this.resolveLookup(to) : undefined
    if (!result?.valid) throw fail(400, 60200, `Invalid parameter \`To\`: ${to}`)
    return result.phone_number
  }

  private createVerification(context: OperationContext): Response {
    const serviceSid = this.requireService(context)
    const form = formOf(context)
    const channel = one(form.Channel)
    if (!channel || !["sms", "call", "email", "whatsapp", "sna", "auto"].includes(channel)) {
      throw fail(400, 60200, `Invalid parameter \`Channel\`: ${channel ?? ""}`)
    }
    const to = this.verifyRecipient(one(form.To), channel)
    const customCode = one(form.CustomCode)
    if (customCode !== undefined && !/^[0-9]{4,10}$/.test(customCode)) {
      throw fail(400, 60200, `Invalid parameter \`CustomCode\`: ${customCode}`)
    }
    const settings = this.state.verify()
    const now = this.now()
    const history = this.state.verificationsTo(to, serviceSid).map((v) => this.current(v))
    const windowStart = now - settings.sendWindowSeconds * 1000
    const recentSends = history
      .flatMap((v) => v.sendAttempts)
      .filter((attempt) => attempt.timeMs > windowStart).length
    if (recentSends >= settings.maxSendAttempts) {
      throw fail(429, 60203, "Max send attempts reached")
    }
    const attempt = {
      attemptSid: this.state.sid("VL"),
      channel,
      time: isoSeconds(now),
      timeMs: now,
    }
    // A pending verification to the same number is re-sent (same sid, same code).
    const pending = history.find((v) => v.status === "pending")
    const verification: VerificationRecord = pending
      ? {
          ...pending,
          channel,
          sendAttempts: [...pending.sendAttempts, attempt],
          dateUpdated: isoSeconds(now),
        }
      : (() => {
          const sid = this.state.sid("VE")
          return {
            sid,
            serviceSid,
            accountSid: this.accountOf(context),
            to,
            channel,
            code: customCode ?? settings.fixedCode ?? this.state.code(sid),
            status: "pending" as const,
            attempts: 0,
            sendAttempts: [attempt],
            createdAtMs: now,
            dateCreated: isoSeconds(now),
            dateUpdated: isoSeconds(now),
          }
        })()
    if (pending) this.state.verifications.update(verification.sid, verification)
    else this.state.verifications.insert(verification.sid, verification)
    this.state.outbox.record({
      id: attempt.attemptSid,
      kind: "verify",
      sid: verification.sid,
      to,
      from: null,
      messagingServiceSid: null,
      body: `Your verification code is: ${verification.code}`,
      channel,
      code: verification.code,
      createdAt: new Date(now).toISOString(),
    })
    return annotateResponse(jsonRes(201, this.verificationBody(verification)), {
      ids: { verificationSid: verification.sid },
    })
  }

  private findVerification(context: OperationContext, sid: string): VerificationRecord {
    const serviceSid = this.requireService(context)
    const found = this.state.verifications.get(sid)
    const verification = found && found.serviceSid === serviceSid ? this.current(found) : undefined
    if (!verification || verification.status === "expired") {
      throw fail(
        404,
        20404,
        `The requested resource ${upstreamPath(context.url.pathname)} was not found`,
      )
    }
    return verification
  }

  private fetchVerification(context: OperationContext): Response {
    const verification = this.findVerification(context, context.params.Sid ?? "")
    return annotateResponse(jsonRes(200, this.verificationBody(verification)), {
      ids: { verificationSid: verification.sid },
    })
  }

  private updateVerification(context: OperationContext): Response {
    const verification = this.findVerification(context, context.params.Sid ?? "")
    const status = one(formOf(context).Status)
    if (status !== "canceled" && status !== "approved") {
      throw fail(400, 60200, `Invalid parameter \`Status\`: ${status ?? ""}`)
    }
    if (verification.status !== "pending") {
      throw fail(
        404,
        20404,
        `The requested resource ${upstreamPath(context.url.pathname)} was not found`,
      )
    }
    const updated: VerificationRecord = {
      ...verification,
      status,
      dateUpdated: isoSeconds(this.now()),
    }
    this.state.verifications.update(verification.sid, updated)
    return annotateResponse(jsonRes(200, this.verificationBody(updated)), {
      ids: { verificationSid: updated.sid },
    })
  }

  private createVerificationCheck(context: OperationContext): Response {
    const serviceSid = this.requireService(context)
    const form = formOf(context)
    const code = one(form.Code)
    if (code === undefined || code === "") throw fail(400, 60200, "Invalid parameter `Code`: ")
    const verificationSid = one(form.VerificationSid)
    const to = one(form.To)
    if (verificationSid === undefined && to === undefined) {
      throw fail(400, 60200, "Either a 'To' number or 'VerificationSid' must be specified")
    }
    const notFound = () =>
      fail(404, 20404, `The requested resource ${upstreamPath(context.url.pathname)} was not found`)
    let found: VerificationRecord | undefined
    if (verificationSid !== undefined) {
      const byId = this.state.verifications.get(verificationSid)
      found = byId && byId.serviceSid === serviceSid ? byId : undefined
    } else {
      const normalized = to?.includes("@") ? to.toLowerCase() : e164Key(to ?? "")
      found = this.state
        .verificationsTo(normalized, serviceSid)
        .map((v) => this.current(v))
        .find((v) => v.status === "pending")
    }
    const verification = found ? this.current(found) : undefined
    // Twilio keeps only pending verifications checkable: approved, canceled and expired are 404.
    if (verification?.status !== "pending") throw notFound()
    if (verification.attempts >= this.state.verify().maxCheckAttempts) {
      throw fail(429, 60202, "Max check attempts reached")
    }
    const now = this.now()
    const approved = code === verification.code
    const updated: VerificationRecord = {
      ...verification,
      attempts: verification.attempts + 1,
      status: approved ? "approved" : "pending",
      dateUpdated: isoSeconds(now),
    }
    this.state.verifications.update(verification.sid, updated)
    return annotateResponse(
      jsonRes(200, {
        sid: updated.sid,
        service_sid: updated.serviceSid,
        account_sid: updated.accountSid,
        to: updated.to,
        channel: updated.channel,
        status: updated.status,
        valid: approved,
        amount: null,
        payee: null,
        sna_attempts_error_codes: [],
        date_created: updated.dateCreated,
        date_updated: updated.dateUpdated,
      }),
      { ids: { verificationSid: updated.sid } },
    )
  }

  // ---- Messaging -----------------------------------------------------------------------------

  private optOutKey(accountSid: string, recipient: string, sender: string) {
    return JSON.stringify([
      accountSid,
      recipient,
      /^\+?[0-9(). -]+$/.test(sender) ? e164Key(sender) : sender,
    ])
  }

  applyOptOutKeyword(params: Record<string, string>): void {
    const recipient = params.From ?? ""
    const sender = params.MessagingServiceSid || params.To
    const account = params.AccountSid
    if (!e164.test(recipient) || !sender || !account) return
    const keyword = params.Body?.trim().toUpperCase() ?? ""
    const key = this.optOutKey(account, recipient, sender)
    if (["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"].includes(keyword)) {
      if (!this.state.optOuts.has(key)) this.state.optOuts.insert(key, true)
    } else if (["START", "UNSTOP", "YES"].includes(keyword)) {
      this.state.optOuts.delete(key)
    }
  }

  private readMessage(form: ReturnType<typeof formOf>) {
    const to = one(form.To)
    const body = one(form.Body) ?? ""
    const from = one(form.From)
    const messagingServiceSid = one(form.MessagingServiceSid)
    const media = many(form.MediaUrl)
    if (to === undefined || to.trim() === "")
      throw fail(400, 21604, "A 'To' phone number is required.")
    if (body === "" && media.length === 0) throw fail(400, 21602, "Message body is required.")
    if (!from && !messagingServiceSid) throw fail(400, 21603, "A 'From' phone number is required.")
    if (messagingServiceSid !== undefined && !MESSAGING_SERVICE_SID.test(messagingServiceSid)) {
      throw fail(400, 21701, `The Messaging Service Sid ${messagingServiceSid} is invalid.`)
    }
    if ([...body].length > 1600) {
      throw fail(400, 21617, "The concatenated message body exceeds the 1600 character limit.")
    }
    // WhatsApp senders and recipients are channel addresses: `whatsapp:+15551234567`. Twilio
    // validates the number behind the prefix and echoes the address with the prefix kept.
    const whatsapp = /^whatsapp:/i.test(to.trim())
    const recipient = this.resolveLookup(whatsapp ? to.trim().slice("whatsapp:".length) : to)
    if (!recipient.valid) throw fail(400, 21211, `Invalid 'To' Phone Number: ${to}`)
    const address = whatsapp ? `whatsapp:${recipient.phone_number}` : recipient.phone_number
    return { address, body, from, messagingServiceSid, media, whatsapp }
  }

  private refusalFor(
    accountSid: string,
    { address, from, messagingServiceSid }: ReturnType<TwilioAPI["readMessage"]>,
  ): Refusal | undefined {
    const sender = messagingServiceSid || from
    if (sender && this.state.optOuts.has(this.optOutKey(accountSid, address, sender)))
      return { code: 21610 }
    return this.state.recipients.get(address)?.refuse
  }

  private refusalResponse({ code, status = 400 }: Refusal) {
    return annotateResponse(twilioError(status, code, refusalMessages[code]), {
      ids: { errorCode: String(code) },
    })
  }

  // The runtime calls this before taking a counted fault. Invalid input still follows the
  // usual authentication and validation path.
  async beforeFaults(request: Request): Promise<Response | undefined> {
    if (!request.headers.has(AT_HEADER)) this.tickDeliveries()
    if (request.method !== "POST") return undefined
    const match = /^\/api\/2010-04-01\/Accounts\/(AC[0-9a-f]{32})\/Messages\.json$/i.exec(
      new URL(request.url).pathname,
    )
    const accountSid = match?.[1]
    if (!accountSid || this.state.recipients.count() + this.state.optOuts.count() === 0)
      return undefined
    const auth = basicAuth(request)
    if (this.rejects(auth?.username ?? "", auth?.password ?? "")) return undefined
    let form: ReturnType<typeof formOf>
    try {
      const copy = request.clone()
      if (copy.headers.get("content-type")?.includes("application/json")) {
        form = formFields(await copy.json())
      } else {
        form = Object.create(null) as ReturnType<typeof formOf>
        for (const [key, value] of await copy.formData()) {
          if (typeof value !== "string") continue
          const prior = form[key]
          form[key] = prior === undefined ? value : [...many(prior), value]
        }
      }
      const refusal = this.refusalFor(accountSid, this.readMessage(form))
      return refusal ? this.refusalResponse(refusal) : undefined
    } catch (error) {
      if (error instanceof HttpError || error instanceof TypeError || error instanceof SyntaxError)
        return undefined
      throw error
    }
  }

  private createMessage(context: OperationContext): Response {
    const accountSid = this.requireAccount(context)
    const form = formOf(context)
    const input = this.readMessage(form)
    const refusal = this.refusalFor(accountSid, input)
    if (refusal) return this.refusalResponse(refusal)
    const { address, body, from, messagingServiceSid, media, whatsapp } = input
    const now = this.now()
    const sid = this.state.sid(media.length > 0 ? "MM" : "SM")
    const base = `/2010-04-01/Accounts/${accountSid}/Messages/${sid}`
    // Messaging Service with no From: accepted, and num_segments stays 0 until a sender is chosen.
    // From, alone or with MessagingServiceSid, is queued and both fields are kept.
    const selectingSender = Boolean(messagingServiceSid) && !from
    const message: MessageRecord = {
      sid,
      account_sid: accountSid,
      api_version: "2010-04-01",
      body,
      to: address,
      from: from ?? null,
      messaging_service_sid: messagingServiceSid ?? null,
      status: selectingSender ? "accepted" : "queued",
      direction: "outbound-api",
      num_segments: selectingSender ? "0" : String(segments(body)),
      num_media: String(media.length),
      price: null,
      price_unit: "USD",
      error_code: null,
      error_message: null,
      date_created: rfc2822(now),
      date_updated: rfc2822(now),
      date_sent: null,
      uri: `${base}.json`,
      subresource_uris: { media: `${base}/Media.json`, feedback: `${base}/Feedback.json` },
    }
    this.state.messages.insert(sid, message)
    this.state.outbox.record({
      id: sid,
      kind: "sms",
      sid,
      to: address,
      from: from ?? null,
      messagingServiceSid: messagingServiceSid ?? null,
      body,
      channel: whatsapp ? "whatsapp" : "sms",
      ...(media.length > 0 ? { mediaUrls: media } : {}),
      createdAt: new Date(now).toISOString(),
    })
    const messagingService = messagingServiceSid
      ? getTwilioStore(this.expansion.store).messagingServices.findOneBy("sid", messagingServiceSid)
      : undefined
    const callback = callbackUrl(
      one(form.StatusCallback) ??
        (messagingService?.account_sid === accountSid
          ? messagingService.status_callback
          : undefined),
    )
    const deliver = this.state.recipients.get(address)?.deliver
    const auth = basicAuth(context.request)
    this.trackDelivery(
      message,
      callback,
      deliver,
      auth?.username === accountSid ? auth.password : undefined,
    )
    // The resource exists; the caller never sees the response bytes.
    if (faultEffect(context.request, "accepted_then_socket_drop") !== undefined) {
      throw new DroppedConnectionError()
    }
    if (faultEffect(context.request, "missing_sid") !== undefined) {
      const { sid: messageSid, ...withoutSid } = message
      return annotateResponse(jsonRes(201, withoutSid), { ids: { messageSid } })
    }
    return annotateResponse(jsonRes(201, message), { ids: { messageSid: sid } })
  }

  private trackDelivery(
    message: MessageRecord,
    callback: string | undefined,
    deliver: (StatusChange & { afterMs?: number }) | undefined,
    token: string | undefined,
  ): void {
    if (!callback && !deliver) return
    const delivery: MessageDelivery = {
      ...(callback ? { callback } : {}),
      ...(deliver
        ? {
            pending: {
              status: deliver.status,
              ...(deliver.errorCode !== undefined ? { errorCode: deliver.errorCode } : {}),
              dueAt: this.now() + (deliver.afterMs ?? 0),
            },
          }
        : {}),
    }
    this.state.deliveries.insert(message.sid, delivery)
    if (callback && token && !this.accounts?.[message.account_sid])
      this.callbackTokens.set(message.sid, token)
    if (delivery.pending) this.onDeliveryScheduled?.()
  }

  changeMessageStatus(sid: string, change: StatusChange, at = this.now()): MessageRecord {
    const message = this.state.messages.get(sid)
    if (!message) throw fail(404, 20404, "The requested resource was not found")
    const pending = ["accepted", "queued", "sending"].includes(message.status)
    if (!pending && (message.status !== "sent" || change.status === "sent"))
      throw fail(409, 20001, "Invalid Message status transition")
    const date = rfc2822(at)
    const sent = ["sent", "delivered", "undelivered"].includes(change.status)
    const updated: MessageRecord = {
      ...message,
      status: change.status,
      date_updated: date,
      date_sent: message.date_sent ?? (sent ? date : null),
      error_code: change.errorCode ?? null,
      error_message: change.errorCode === undefined ? null : deliveryErrors[change.errorCode],
    }
    const delivery = this.state.deliveries.get(sid)
    this.sqlite.transaction(() => {
      this.state.messages.update(sid, updated)
      if (delivery?.pending && change.status !== "sent") {
        if (delivery.callback) this.state.deliveries.update(sid, { callback: delivery.callback })
        else this.state.deliveries.delete(sid)
      }
    })
    if (this.onMessageStatus) {
      const store = getTwilioStore(this.expansion.store)
      const callback =
        delivery?.callback ?? callbackUrl(store.messages.findOneBy("sid", sid)?.status_callback)
      const token =
        this.callbackTokens.get(sid) ??
        store.accounts.findOneBy("sid", message.account_sid)?.auth_token
      this.onMessageStatus(updated, callback, token)
    }
    return updated
  }

  tickDeliveries(): number | undefined {
    const now = this.now()
    let next: number | undefined
    for (const { id, value } of this.state.deliveries.list()) {
      const pending = value.pending
      if (!pending) continue
      if (pending.dueAt > now) {
        next = Math.min(next ?? pending.dueAt, pending.dueAt)
        continue
      }
      // Clear first so a scheduled "sent" transition also runs only once.
      if (value.callback) this.state.deliveries.update(id, { callback: value.callback })
      else this.state.deliveries.delete(id)
      try {
        this.changeMessageStatus(id, pending, pending.dueAt)
      } catch (error) {
        if (!(error instanceof HttpError && [404, 409].includes(error.toResponse().status)))
          throw error
      }
    }
    return next
  }

  private fetchMessage(context: OperationContext): Response {
    const accountSid = this.requireAccount(context)
    const message = this.state.messages.get(context.params.Sid ?? "")
    if (!message || message.account_sid !== accountSid) {
      throw fail(
        404,
        20404,
        `The requested resource ${upstreamPath(context.url.pathname)} was not found`,
      )
    }
    return annotateResponse(jsonRes(200, message), { ids: { messageSid: message.sid } })
  }

  private listMessages(context: OperationContext): Response {
    const accountSid = this.requireAccount(context)
    const query = context.url.searchParams
    const pageSize = Number(query.get("PageSize") ?? 50)
    const page = Number(query.get("Page") ?? 0)
    if (pageSize > 1000) throw fail(400, 20007, "Page size too large")
    if (
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      !Number.isSafeInteger(page) ||
      page < 0
    ) {
      throw fail(400, 400, "Invalid paging parameters")
    }
    const records = this.state.messages
      .list({ order: "newest" })
      .map((row) => row.value)
      .filter((message) => message.account_sid === accountSid)
      .filter(
        (message) =>
          (!query.has("To") || message.to === query.get("To")) &&
          (!query.has("From") || message.from === query.get("From")),
      )
    let start = 0
    const token = query.get("PageToken")
    if (token !== null) {
      const match = /^(PA|PB)((?:SM|MM)[0-9a-f]{32})$/i.exec(token)
      const index = match ? records.findIndex((message) => message.sid === match[2]) : -1
      if (!match || index < 0) throw fail(400, 21481, "Invalid PageToken")
      start = match[1]?.toUpperCase() === "PA" ? index + 1 : Math.max(0, index - pageSize)
    }
    const messages = records.slice(start, start + pageSize)
    const path = `/2010-04-01/Accounts/${accountSid}/Messages.json`
    const uri = (number: number, cursor?: string) => {
      const params = new URLSearchParams(query)
      params.set("PageSize", String(pageSize))
      params.set("Page", String(number))
      params.delete("PageToken")
      if (cursor) params.set("PageToken", cursor)
      return `${path}?${params}`
    }
    const last = messages.at(-1)
    const first = messages[0]
    return jsonRes(200, {
      messages,
      page,
      page_size: pageSize,
      start,
      end: start + messages.length - 1,
      uri: uri(page, token ?? undefined),
      first_page_uri: uri(0),
      next_page_uri:
        last && start + messages.length < records.length ? uri(page + 1, `PA${last.sid}`) : null,
      previous_page_uri: first && start > 0 ? uri(Math.max(0, page - 1), `PB${first.sid}`) : null,
    })
  }

  // ---- Recordings ----------------------------------------------------------------------------

  private findRecording(context: OperationContext): RecordingRecord {
    this.requireAccount(context)
    const recording = this.state.recordings.get(context.params.Sid ?? "")
    if (!recording || recording.deleted) {
      throw fail(
        404,
        20404,
        `The requested resource ${upstreamPath(context.url.pathname)} was not found`,
      )
    }
    return recording
  }

  private fetchRecordingMedia(context: OperationContext): Response {
    const recording = this.findRecording(context)
    const bytes = fromBase64(recording.wavBase64)
    // Twilio mixes a dual-channel recording down to mono unless asked for both channels.
    const served =
      String(context.query.RequestedChannels ?? "") === "2" ? bytes : mixDownToMono(bytes)
    return annotateResponse(
      new Response(served as BodyInit, {
        status: 200,
        headers: { "content-type": "audio/x-wav", "content-length": String(served.byteLength) },
      }),
      { ids: { recordingSid: recording.sid } },
    )
  }

  private recordingBody(recording: RecordingRecord) {
    const uri = `/2010-04-01/Accounts/${recording.accountSid}/Recordings/${recording.sid}`
    return {
      sid: recording.sid,
      account_sid: recording.accountSid,
      api_version: "2010-04-01",
      call_sid: recording.callSid,
      conference_sid: null,
      status: "completed",
      channels: recording.channels,
      duration: String(recording.duration),
      source: "RecordVerb",
      price: null,
      price_unit: "USD",
      error_code: null,
      encryption_details: null,
      start_time: recording.createdAt,
      date_created: recording.createdAt,
      date_updated: recording.createdAt,
      uri: `${uri}.json`,
      media_url: `https://api.twilio.com${uri}`,
    }
  }

  private fetchRecording(context: OperationContext): Response {
    const recording = this.findRecording(context)
    return annotateResponse(jsonRes(200, this.recordingBody(recording)), {
      ids: { recordingSid: recording.sid },
    })
  }

  private deleteRecording(context: OperationContext): Response {
    const recording = this.findRecording(context)
    this.state.recordings.update(recording.sid, { ...recording, deleted: true, wavBase64: "" })
    return annotateResponse(new Response(null, { status: 204 }), {
      ids: { recordingSid: recording.sid },
    })
  }

  // ---- Admin-plane helpers -------------------------------------------------------------------

  /** The newest verification to a number (what `GET /__admin/verify/:e164/latest` answers). */
  latestVerification(to: string): LatestVerification | undefined {
    const key = to.includes("@") ? to.toLowerCase() : e164Key(to)
    const newest = this.state.verificationsTo(key).at(0)
    if (!newest) return undefined
    const v = this.current(newest)
    return {
      sid: v.sid,
      code: v.code,
      status: v.status,
      to: v.to,
      channel: v.channel,
      serviceSid: v.serviceSid,
      attempts: v.attempts,
      sendAttempts: v.sendAttempts.length,
      createdAt: v.dateCreated,
      expiresAt: isoSeconds(v.createdAtMs + this.state.verify().ttlSeconds * 1000),
    }
  }

  setLookup(e164: string, override: LookupOverride): void {
    this.state.lookups.insert(e164Key(e164), override)
  }

  /** Store (or synthesise) a recording so `GET …/Recordings/{sid}.wav` serves it. */
  putRecording(sid: string, input: PutRecordingInput = {}): RecordingRecord {
    const wav =
      input.wav ?? synthesizeWav({ channels: input.channels ?? 2, seconds: input.seconds ?? 1 })
    const format = readWav(wav)
    const recording: RecordingRecord = {
      sid,
      accountSid: input.accountSid ?? DEFAULT_ACCOUNT_SID,
      callSid: input.callSid ?? this.state.sid("CA"),
      wavBase64: toBase64(wav),
      channels: format?.channels ?? 0,
      duration: durationSeconds(wav),
      createdAt: rfc2822(this.now()),
      deleted: false,
    }
    this.state.recordings.insert(sid, recording)
    return recording
  }

  outbox(): TwilioOutboxItem[] {
    return this.state.outbox.list()
  }

  messages(): MessageRecord[] {
    return this.state.messages.list({ order: "oldest" }).map((row) => row.value)
  }
}

export type {
  InboundSmsInput,
  TwilioAppWebhooks,
  TwilioRuntime,
  TwilioRuntimeOptions,
  VoiceWebhookKind,
} from "./runtime.js"
export { createRuntime, TWILIO_PRESETS, TWILIO_WEBHOOK_EVENTS } from "./runtime.js"

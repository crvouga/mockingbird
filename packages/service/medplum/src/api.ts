import type { FetchAPI } from "@crvouga/mockingbird-core"
import { bootSqlite, Collection } from "@crvouga/mockingbird-service"
import { clearNamespace, type SqliteClient } from "@crvouga/mockingbird-sqlite"
import {
  allOk,
  badRequest,
  ContentType,
  conflict,
  createReference,
  forbidden,
  getReferenceString,
  getStatus,
  MEDPLUM_VERSION,
  multipleMatches,
  normalizeErrorString,
  normalizeOperationOutcome,
  notFound,
  OperationOutcomeError,
  Operator,
  parseReference,
  resolveId,
  stringify,
  tooManyRequests,
  unauthorized,
  type WithId,
} from "@medplum/core"
import type {
  Binary,
  Bot,
  ClientApplication,
  DomainConfiguration,
  IdentityProvider,
  Login,
  OperationOutcome,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  ProjectSetting,
  Reference,
  RelatedPerson,
  Resource,
  Subscription,
  User,
  UserSecurityRequest,
} from "@medplum/fhirtypes"
import { getAccessPolicyForMembership } from "./auth/access-policy.js"
import {
  base64UrlDecode,
  decodeJwt,
  generateSigningKey,
  type JwtPayload,
  type SigningKey,
  sha256Base64Url,
  sha256Hex,
  signJwt,
  verifyJwt,
} from "./auth/jwt.js"
import {
  BOTS_NOT_EMULATED,
  botResponse,
  type MedplumBotContext,
  type MedplumBotHandler,
  runBotHandler,
} from "./bots.js"
import { type BinaryStorage, handleFhir } from "./fhir/http.js"
import { MockRepository, type RepositoryServices } from "./fhir/repo.js"
import { FhirStore } from "./fhir/store.js"
import { type Delivery, RestHookSubscriptions } from "./fhir/subscriptions.js"
import {
  BodyParseError,
  contentCouldNotBeParsed,
  expressNotFound,
  json,
  type ParsedBody,
  parseBody,
  type RequestIds,
  respond,
  sendOutcome,
} from "./http.js"
import { IdSource, uuidFrom } from "./ids.js"
import { ensureSchema } from "./schema.js"

/** The self-hosted server's seeded super admin (seed.ts), and the mock's defaults for it. */
export const SUPER_ADMIN_EMAIL = "admin@example.com"
export const SUPER_ADMIN_PASSWORD = "medplum_admin"
export const SUPER_ADMIN_CLIENT_ID = "6f3f0c17-8bd1-4a56-9d5a-6b21e5b0a101"
export const SUPER_ADMIN_CLIENT_SECRET = "mockingbird-local-secret"

/** The ready-to-use project every namespace seeds, with a client application consumers sign in with. */
export const DEFAULT_PROJECT_ID = "a3b8f042-1d1e-4d0a-9f4c-6d6f636b6272"
export const DEFAULT_CLIENT_ID = "b4c9e153-2e2f-4e1b-8a5d-6d6f636b6272"
export const DEFAULT_CLIENT_SECRET = "mockingbird-medplum-client-secret"

/** Medplum's default base URL, `http://localhost:8103/`. */
export const DEFAULT_BASE_URL = "http://localhost:8103/"

const R4_PROJECT_ID = "161452d9-43b7-5c29-aa7b-c85680fa45c6"

export type MedplumUserFixture = {
  email: string
  password: string
  firstName?: string
  lastName?: string
  /** The profile resource type. Default `Practitioner`. */
  profileType?: "Practitioner" | "Patient" | "RelatedPerson"
  /** Project admin. Default false. */
  admin?: boolean
  /** Pin the id of the profile resource (the profile is written with `PUT` semantics). Default: generated. */
  profileId?: string
  /**
   * Extra fields merged over the generated profile (`name`, `telecom`), for example `extension`,
   * `identifier` or `birthDate`. `resourceType` and `id` come from `profileType` and `profileId`.
   */
  profile?: Partial<Practitioner | Patient | RelatedPerson>
}

/** A `UserSecurityRequest` as the emulator's stand-in for the email Medplum would have sent. */
export type MedplumSecurityRequest = {
  id: string
  type: NonNullable<UserSecurityRequest["type"]>
  secret: string
  /** The recipient's email address. */
  email: string
  /** The link the email carries: `<appBaseUrl>setpassword/<id>/<secret>`. */
  url: string
  redirectUri?: string
  used: boolean
}

export type MedplumAPIOptions = {
  /** Sync SQLite client. Defaults to `@crvouga/mockingbird-service-sqlite`. */
  sqlite?: SqliteClient
  /** Clock for `meta.lastUpdated`, token lifetimes and history. Default `Date.now`. */
  now?: () => number
  /** Storage namespace. Default `medplum`. */
  namespace?: string
  /**
   * The server's public base URL (`config.baseUrl`), with a trailing slash: it appears in
   * `fullUrl`s, search links, `Location` headers and token issuers. Default `http://localhost:8103/`.
   */
  baseUrl?: string
  /** Seed for generated ids and secrets. Default: the namespace. */
  seed?: number | string
  /** The seeded super admin. */
  superAdmin?: { email?: string; password?: string; clientId?: string; clientSecret?: string }
  /**
   * The ready-to-use project: its id, name, and client application (id and secret).
   * `false` seeds only the super admin, like a fresh self-hosted server.
   */
  project?:
    | false
    | {
        id?: string
        name?: string
        clientId?: string
        clientSecret?: string
        /** Whether the default client is a project admin (needed for `/admin/projects/*`). Default true. */
        clientAdmin?: boolean
        /** `Project.features`, e.g. `["bots"]` to let bots run. Default none. */
        features?: NonNullable<Project["features"]>
        /** Users with a password login in the default project. */
        users?: MedplumUserFixture[]
      }
  /**
   * Resources written as the system once the users are seeded (ids are kept, so a fixture can pin
   * them and `reference`s between them hold). `meta.project` defaults to the default project.
   * They are re-seeded by `reset()`.
   */
  resources?: Resource[]
  /** The web app's base URL (`config.appBaseUrl`), the host of password-reset links. Default `http://localhost:3000/`. */
  appBaseUrl?: string
  /**
   * Called when `/auth/resetpassword` creates a `UserSecurityRequest`, in place of the email the
   * server would send (not called when the request body has `sendEmail: false`). The requests are
   * also listed by `GET /__admin/medplum/security-requests`.
   */
  onSecurityRequest?: (request: MedplumSecurityRequest) => void
  /**
   * `fetch` for calls to third parties: a client's `identityProvider.userInfoUrl` during token
   * exchange, and Google's signing keys for `/auth/google`. Default: global `fetch`.
   */
  externalFetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** The server's own Google client id (`config.googleClientId`) for `/auth/google`. Default none. */
  googleClientId?: string
  /**
   * Runs Bots in place of their deployed code: called for `Bot/$execute` and for subscriptions
   * whose endpoint is `Bot/<id>`. Without it, `$execute` answers an emulator-limitation 400 and
   * Bot subscriptions are inert. The project still needs the `bots` feature, as on the server.
   */
  bots?: MedplumBotHandler
  /** Largest `_offset` accepted (`maxSearchOffset`). Default unlimited, as on the server. */
  maxSearchOffset?: number
}

type AuthState = {
  login: Login
  project: WithId<Project>
  membership: WithId<ProjectMembership>
  accessToken?: string
  /** `X-Medplum-On-Behalf-Of`: the member the caller acts as, and their profile. */
  onBehalfOfMembership?: WithId<ProjectMembership>
  onBehalfOf?: WithId<Resource>
}

/** Work to finish once the namespace lock is released, so it may call back into the API. */
type Unlocked = () => Promise<Response>

/** The claims of a Google ID token that sign-in reads (`GoogleCredentialClaims`, oauth/utils.ts). */
type GoogleCredentialClaims = {
  iss?: string
  aud?: string | string[]
  exp?: number
  email?: string
  given_name?: string
  family_name?: string
  picture?: string
}

const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"

type LoginRecord = WithId<Login>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const stringField = (body: unknown, key: string): string | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined
  return typeof value === "string" ? value : undefined
}

const tokenError = (error: string, description?: string, status = 400): Response =>
  json(status, { error, error_description: description })

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange"
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token"
const MIN_PASSWORD_LENGTH = 8
const MAX_PASSWORD_LENGTH = 72
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Stateful mock of a self-hosted Medplum server: FHIR R4 REST (CRUD, versioning, history,
 * search with the server's semantics, batch and transaction bundles, patch, `$validate`,
 * GraphQL), OAuth2 (password login, authorization code with PKCE, client credentials,
 * refresh tokens) and the project admin API, all in memory over SQLite and WebCrypto so it runs
 * wherever JavaScript does.
 *
 * Each namespace seeds the server's super admin and a ready project with a client application
 * ({@link DEFAULT_CLIENT_ID} / {@link DEFAULT_CLIENT_SECRET}).
 */
export class MedplumAPI implements FetchAPI {
  readonly sqlite: SqliteClient
  readonly namespace: string
  readonly baseUrl: string
  private readonly now: () => number
  private readonly options: MedplumAPIOptions
  readonly store: FhirStore
  private readonly subscriptions: RestHookSubscriptions
  private readonly idSource: IdSource
  private readonly logins: Collection<LoginRecord>
  private readonly binaryData: Collection<{ base64: string }>
  private signingKey: Promise<SigningKey> | undefined

  constructor(options: MedplumAPIOptions = {}) {
    this.options = options
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? "medplum"
    this.now = options.now ?? (() => Date.now())
    const base = options.baseUrl ?? DEFAULT_BASE_URL
    this.baseUrl = base.endsWith("/") ? base : `${base}/`
    this.store = new FhirStore(this.sqlite, this.namespace)
    this.subscriptions = new RestHookSubscriptions(this.store, this.now, (delivery) =>
      this.runSubscriptionBot(delivery),
    )
    this.idSource = new IdSource(
      this.sqlite,
      this.namespace,
      String(options.seed ?? this.namespace),
    )
    this.logins = new Collection<LoginRecord>(this.sqlite, this.namespace, "medplum:logins")
    this.binaryData = new Collection<{ base64: string }>(
      this.sqlite,
      this.namespace,
      "medplum:binary",
    )
  }

  // ------------------------------------------------------------------ plumbing

  private services(): RepositoryServices {
    return {
      store: this.store,
      notify: (resource, previous, interaction) =>
        this.subscriptions.enqueue(resource, previous, interaction),
      now: this.now,
      writeTime: () => this.writeTime(),
      generateId: () => this.idSource.uuid(),
      baseUrl: this.baseUrl,
      maxSearchOffset: this.options.maxSearchOffset,
      sign: (data) => this.sign(data),
      writeBinary: (binary, bytes) => this.binaries().write(binary, bytes),
    }
  }

  private lastWrite = 0

  /**
   * Writes get strictly increasing `lastUpdated` instants: a real server's writes are never in
   * the same millisecond, and cursor paging and `_sort=_lastUpdated` rely on it.
   */
  private writeTime(): number {
    this.lastWrite = Math.max(this.now(), this.lastWrite + 1)
    return this.lastWrite
  }

  private hmacKey: Promise<CryptoKey> | undefined

  /** HMAC-SHA256 (base64) with a per-instance key: the signature of presigned storage URLs. */
  private async sign(data: string): Promise<string> {
    this.hmacKey ??= crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(uuidFrom(`${this.namespace}:storage-key`)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    const signature = await crypto.subtle.sign(
      "HMAC",
      await this.hmacKey,
      new TextEncoder().encode(data),
    )
    let binary = ""
    for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte)
    return btoa(binary)
  }

  /** A repository that sees and may write everything, as the server's system repository. */
  systemRepo(): MockRepository {
    return new MockRepository(this.services(), {
      projects: [],
      author: { reference: "system" },
      superAdmin: true,
      extendedMode: true,
    })
  }

  private key(): Promise<SigningKey> {
    this.signingKey ??= generateSigningKey(uuidFrom(`${this.namespace}:jwk`))
    return this.signingKey
  }

  private binaries(): BinaryStorage {
    return {
      write: (binary: Binary, bytes: Uint8Array) => {
        let binaryString = ""
        for (const byte of bytes) binaryString += String.fromCharCode(byte)
        this.binaryData.insert(`${binary.id}/${binary.meta?.versionId}`, {
          base64: btoa(binaryString),
        })
      },
      read: (binary: Binary) => {
        let stored = this.binaryData.get(`${binary.id}/${binary.meta?.versionId}`)
        if (!stored) {
          // A metadata-only update keeps the previous version's content (`copyBinary`).
          const versions = this.store.history("Binary", binary.id as string)
          for (const version of versions) {
            stored = this.binaryData.get(`${binary.id}/${version.versionId}`)
            if (stored) break
          }
        }
        if (!stored) return undefined
        const decoded = atob(stored.base64)
        return Uint8Array.from(decoded, (c) => c.charCodeAt(0))
      },
    }
  }

  private requestIds(request: Request): RequestIds {
    const traceparent = request.headers.get("traceparent")
    const traceFromParent = traceparent?.split("-")[1]
    const traceId =
      request.headers.get("x-trace-id") ??
      (traceFromParent && /^[0-9a-f]{32}$/.test(traceFromParent)
        ? (traceparent ?? undefined)
        : undefined) ??
      this.idSource.uuid()
    return { requestId: this.idSource.uuid(), traceId }
  }

  // ------------------------------------------------------------------ seeding

  /**
   * Seed the super admin and the default project. The repository is async-shaped but never
   * awaits real I/O, so this runs to completion before the first request is served.
   */
  private seeding: Promise<void> | undefined

  private ensureSeeded(): Promise<void> {
    this.seeding ??= ensureSchema()
      .then(() => this.seedData())
      .then(() => {
        // Seeding does not count against the write clock: a suite's first write lands at `now`.
        this.lastWrite = 0
      })
    return this.seeding
  }

  /** Resolves once the FHIR definitions are loaded and the namespace is seeded (the first request does this too). */
  ready(): Promise<void> {
    return this.ensureSeeded()
  }

  private async seedData(): Promise<void> {
    if (this.store.rows("Project").length > 0) return
    const system = this.systemRepo()
    const superAdmin = this.options.superAdmin ?? {}
    const email = (superAdmin.email ?? SUPER_ADMIN_EMAIL).toLowerCase()
    const user = await system.createResource<User>({
      resourceType: "User",
      firstName: "Medplum",
      lastName: "Admin",
      email,
      passwordHash: await this.hashPassword(superAdmin.password ?? SUPER_ADMIN_PASSWORD),
    })
    const superProject = await system.createResource<Project>({
      resourceType: "Project",
      name: "Super Admin",
      owner: createReference(user),
      superAdmin: true,
      strictMode: true,
    })
    await system.updateResource<Project>({
      resourceType: "Project",
      id: R4_PROJECT_ID,
      name: "FHIR R4",
    })
    const practitioner = await this.createProfile(
      superProject,
      "Practitioner",
      "Medplum",
      "Admin",
      email,
    )
    await this.createMembership(user, superProject, practitioner, { admin: true })
    const client = await system.updateResource<ClientApplication>({
      meta: { project: superProject.id },
      resourceType: "ClientApplication",
      id: superAdmin.clientId ?? SUPER_ADMIN_CLIENT_ID,
      name: "Default Super Admin Client",
      secret: superAdmin.clientSecret ?? SUPER_ADMIN_CLIENT_SECRET,
    })
    await system.createResource<ProjectMembership>({
      meta: { project: superProject.id },
      resourceType: "ProjectMembership",
      project: createReference(superProject),
      user: createReference(client),
      profile: createReference(client),
    })

    const defaults = this.options.project
    if (defaults === false) {
      await this.seedResources(undefined)
      return
    }
    const project = await system.updateResource<Project>({
      resourceType: "Project",
      id: defaults?.id ?? DEFAULT_PROJECT_ID,
      name: defaults?.name ?? "Mockingbird",
      strictMode: true,
      ...(defaults?.features ? { features: defaults.features } : {}),
    })
    const projectClient = await system.updateResource<ClientApplication>({
      meta: { project: project.id },
      resourceType: "ClientApplication",
      id: defaults?.clientId ?? DEFAULT_CLIENT_ID,
      name: "Mockingbird Client",
      secret: defaults?.clientSecret ?? DEFAULT_CLIENT_SECRET,
    })
    await system.createResource<ProjectMembership>({
      meta: { project: project.id },
      resourceType: "ProjectMembership",
      project: createReference(project),
      user: createReference(projectClient),
      profile: createReference(projectClient),
      ...(defaults?.clientAdmin === false ? {} : { admin: true }),
    })
    for (const fixture of defaults?.users ?? []) await this.addUserNow(fixture, project.id)
    await this.seedResources(project.id)
  }

  private async seedResources(projectId: string | undefined): Promise<void> {
    for (const resource of this.options.resources ?? [])
      await this.putResourceNow(resource, projectId)
  }

  private async hashPassword(password: string): Promise<string> {
    return `mockingbird-sha256$${await sha256Hex(password)}`
  }

  private async createProfile(
    project: WithId<Project>,
    resourceType: "Patient" | "Practitioner" | "RelatedPerson",
    firstName: string,
    lastName: string,
    email: string | undefined,
    pinned?: { id?: string; fields?: Partial<Practitioner | Patient | RelatedPerson> },
  ): Promise<WithId<Practitioner>> {
    const { meta, ...fields } = pinned?.fields ?? {}
    const profile = {
      name: [{ given: [firstName], family: lastName }],
      telecom: email ? [{ system: "email", use: "work", value: email }] : undefined,
      ...fields,
      resourceType,
      meta: { ...meta, project: project.id },
      ...(pinned?.id ? { id: pinned.id } : {}),
    } as Practitioner
    const system = this.systemRepo()
    return (await (profile.id
      ? system.updateResource(profile as WithId<Practitioner>)
      : system.createResource(profile))) as WithId<Practitioner>
  }

  private createMembership(
    user: WithId<User>,
    project: WithId<Project>,
    profile: WithId<Resource>,
    details?: Partial<ProjectMembership>,
  ): Promise<WithId<ProjectMembership>> {
    return this.systemRepo().createResource<ProjectMembership>({
      ...details,
      resourceType: "ProjectMembership",
      project: createReference(project),
      user: createReference(user),
      profile: createReference(profile) as Reference<Practitioner>,
    })
  }

  /** Add a user with a password login to a project (default: the default project). */
  async addUser(
    fixture: MedplumUserFixture,
    projectId: string | undefined = undefined,
  ): Promise<{
    user: WithId<User>
    profile: WithId<Resource>
    membership: WithId<ProjectMembership>
  }> {
    await this.ensureSeeded()
    return this.addUserNow(fixture, projectId ?? this.defaultProjectId())
  }

  private async addUserNow(fixture: MedplumUserFixture, projectId: string) {
    const system = this.systemRepo()
    const project = system.readResourceImpl<Project>("Project", projectId)
    const user = await system.createResource<User>({
      resourceType: "User",
      firstName: fixture.firstName ?? "Mock",
      lastName: fixture.lastName ?? "User",
      email: fixture.email.toLowerCase(),
      passwordHash: await this.hashPassword(fixture.password),
      project: createReference(project),
    })
    const profile = await this.createProfile(
      project,
      fixture.profileType ?? "Practitioner",
      fixture.firstName ?? "Mock",
      fixture.lastName ?? "User",
      fixture.email,
      { id: fixture.profileId, fields: fixture.profile },
    )
    const membership = await this.createMembership(
      user,
      project,
      profile,
      fixture.admin ? { admin: true } : {},
    )
    return { user, profile, membership }
  }

  // ------------------------------------------------------------------ lifecycle

  async reset(): Promise<void> {
    this.subscriptions.reset()
    clearNamespace(this.sqlite, this.namespace)
    this.seeding = undefined
    await this.ensureSeeded()
  }

  // ------------------------------------------------------------------ authentication

  /** `getClientApplicationMembership`: the membership whose user is `subject`. */
  private membershipFor(subject: Reference): WithId<ProjectMembership> | undefined {
    return this.store
      .rows("ProjectMembership")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<ProjectMembership>)
      .find((membership) => membership.user?.reference === subject.reference)
  }

  private readSystem<T extends Resource>(reference: Reference | undefined): WithId<T> | undefined {
    if (!reference?.reference) return undefined
    try {
      const [type, id] = parseReference(reference)
      return this.systemRepo().readResourceImpl<T>(type, id)
    } catch {
      return undefined
    }
  }

  private readLogin(id: string): LoginRecord | undefined {
    return this.logins.get(id)
  }

  /** Logins are resources on the server: every save is a new version. */
  private saveLogin(login: LoginRecord): LoginRecord {
    const saved: LoginRecord = {
      ...login,
      meta: {
        ...login.meta,
        versionId: this.idSource.uuid(),
        lastUpdated: new Date(this.now()).toISOString(),
      },
    }
    this.logins.insert(saved.id, saved)
    return saved
  }

  private async authenticate(request: Request): Promise<AuthState | undefined> {
    const header = request.headers.get("authorization")
    if (!header) return undefined
    const [scheme, credential] = header.split(" ")
    if (!scheme || !credential) return undefined
    if (scheme === "Bearer") return this.authenticateBearer(credential)
    if (scheme === "Basic") return this.authenticateBasic(credential)
    return undefined
  }

  private async authenticateBearer(token: string): Promise<AuthState | undefined> {
    const claims = await verifyJwt(await this.key(), token, {
      issuer: this.baseUrl,
      now: this.now(),
    })
    if (!claims || claims.aud !== this.baseUrl || claims.refresh_secret !== undefined)
      return undefined
    const login = typeof claims.login_id === "string" ? this.readLogin(claims.login_id) : undefined
    if (!login?.membership || login.revoked) return undefined
    const membership = this.readSystem<ProjectMembership>(login.membership)
    if (!membership || membership.active === false) return undefined
    const project = this.readSystem<Project>(membership.project)
    if (!project) return undefined
    return { login, project, membership, accessToken: token }
  }

  private authenticateBasic(credential: string): AuthState | undefined {
    let decoded: string
    try {
      decoded = atob(credential)
    } catch {
      return undefined
    }
    const [username, password] = decoded.split(":")
    if (!username || !password) return undefined
    const client = this.readSystem<ClientApplication>({
      reference: `ClientApplication/${username}`,
    })
    if (!client || client.secret !== password) return undefined
    if (client.status && client.status !== "active") return undefined
    const membership = this.membershipFor({ reference: `ClientApplication/${client.id}` })
    if (!membership || membership.active === false) return undefined
    const project = this.readSystem<Project>(membership.project)
    if (!project) return undefined
    const login: LoginRecord = {
      resourceType: "Login",
      id: this.idSource.uuid(),
      user: createReference(client),
      authMethod: "client",
      authTime: new Date(this.now()).toISOString(),
    }
    return { login, project, membership }
  }

  /** `getRepoForLogin`: the repository an authenticated request works through. */
  private repoFor(auth: AuthState, request: Request): MockRepository {
    const system = this.systemRepo()
    // The on-behalf-of member's access policy applies; the caller stays the author.
    const membership = auth.onBehalfOfMembership ?? auth.membership
    const accessPolicy = getAccessPolicyForMembership(system, auth.project, membership)
    const profile = this.readSystem<Resource>(auth.membership.profile)
    const projects: WithId<Project>[] = [auth.project]
    for (const link of auth.project.link ?? []) {
      const linked = this.readSystem<Project>(link.project)
      if (linked) projects.push(linked)
    }
    return new MockRepository(this.services(), {
      projects,
      currentProject: auth.project,
      author: profile ? createReference(profile) : (auth.membership.profile as Reference),
      superAdmin: auth.project.superAdmin,
      projectAdmin: membership.admin,
      accessPolicy,
      extendedMode: request.headers.get("x-medplum") === "extended",
      onBehalfOf: auth.onBehalfOf ? createReference(auth.onBehalfOf) : undefined,
    })
  }

  /** `tryAddOnBehalfOf` (oauth/utils.ts): honour `X-Medplum-On-Behalf-Of` for project admins. */
  private async addOnBehalfOf(auth: AuthState, request: Request): Promise<void> {
    const header = request.headers.get("x-medplum-on-behalf-of")
    if (!header) return
    if (!auth.membership.admin && !auth.project.superAdmin)
      throw new OperationOutcomeError(forbidden)
    const repo = this.repoFor(auth, request)
    let membership: WithId<ProjectMembership> | undefined
    if (header.startsWith("ProjectMembership/")) {
      membership = await repo.readReference<ProjectMembership>({ reference: header })
    } else {
      membership = await repo.searchOne<ProjectMembership>({
        resourceType: "ProjectMembership",
        filters: [
          { code: "profile", operator: Operator.EQUALS, value: header },
          {
            code: "project",
            operator: Operator.EQUALS,
            value: getReferenceString(auth.project),
          },
        ],
      })
      if (!membership) throw new OperationOutcomeError(forbidden)
    }
    auth.onBehalfOf = await repo.readReference(membership.profile as Reference)
    auth.onBehalfOfMembership = membership
  }

  // ------------------------------------------------------------------ tokens

  private async issueTokens(login: LoginRecord, client: ClientApplication | undefined) {
    const key = await this.key()
    const now = Math.floor(this.now() / 1000)
    const membership = this.readSystem<ProjectMembership>(
      login.membership,
    ) as WithId<ProjectMembership>
    const user = this.readSystem<User | ClientApplication>(login.user) as WithId<
      User | ClientApplication
    >
    const profile = membership.profile as Reference
    const clientId = login.client ? resolveId(login.client) : undefined
    if (!login.granted) this.saveLogin({ ...login, granted: true })
    const lifetime = (text: string | undefined, fallback: number) => {
      const match = /^(\d+)([smhdwy])$/.exec(text ?? "")
      if (!match) return fallback
      const unit = { s: 1, m: 60, h: 3600, d: 86400, w: 604800, y: 31557600 }[match[2] as "s"]
      return Number(match[1]) * unit
    }
    const accessLifetime = lifetime(client?.accessTokenLifetime, 3600)
    const refreshLifetime = lifetime(client?.refreshTokenLifetime, 1209600)
    const base = (payload: JwtPayload, seconds: number): JwtPayload => {
      const out: JwtPayload = {}
      for (const [k, v] of Object.entries(payload)) if (v !== undefined) out[k] = v
      return {
        ...out,
        jti: this.idSource.uuid(),
        iat: now,
        nbf: now,
        iss: this.baseUrl,
        exp: now + seconds,
      }
    }
    const email =
      login.scope?.includes("email") && user.resourceType === "User" ? user.email : undefined
    const authTime = Date.parse(login.authTime as string) / 1000
    const idToken = await signJwt(
      key,
      base(
        {
          client_id: clientId,
          login_id: login.id,
          fhirUser: profile.reference,
          email,
          aud: clientId,
          sub: user.id,
          nonce: login.nonce,
          auth_time: authTime,
        },
        3600,
      ),
    )
    const accessToken = await signJwt(
      key,
      base(
        {
          aud: this.baseUrl,
          client_id: clientId,
          login_id: login.id,
          sub: user.id,
          username: user.id,
          scope: login.scope,
          profile: profile.reference,
          email,
        },
        accessLifetime,
      ),
    )
    const refreshToken = login.refreshSecret
      ? await signJwt(
          key,
          base(
            {
              aud: this.baseUrl,
              client_id: clientId,
              login_id: login.id,
              refresh_secret: login.refreshSecret,
            },
            refreshLifetime,
          ),
        )
      : undefined
    let patient: string | undefined
    if (profile.reference?.startsWith("Patient/"))
      patient = profile.reference.replace("Patient/", "")
    return json(200, {
      token_type: "Bearer",
      expires_in: accessLifetime,
      scope: login.scope,
      id_token: idToken,
      access_token: accessToken,
      refresh_token: refreshToken,
      project: membership.project,
      profile: membership.profile,
      patient,
      smart_style_url: `${this.baseUrl}fhir/R4/.well-known/smart-styles.json`,
      need_patient_banner: Boolean(patient),
    })
  }

  // ------------------------------------------------------------------ /auth and /oauth2

  private async handleLogin(request: Request, body: unknown): Promise<Response> {
    const email = stringField(body, "email")
    const password = stringField(body, "password")
    const issues: { field: string; msg: string }[] = []
    if (!email || !EMAIL.test(email))
      issues.push({ field: "email", msg: "Valid email address is required" })
    if (!password || password.length < 8)
      issues.push({ field: "password", msg: "Password must be at least 8 characters" })
    else if (new TextEncoder().encode(password).length > 72) {
      issues.push({ field: "password", msg: "Password must be no more than 72 characters" })
    }
    if (issues.length > 0) return this.invalidRequest(issues)
    const clientId = stringField(body, "clientId")
    let projectId = stringField(body, "projectId")
    let client: WithId<ClientApplication> | undefined
    if (clientId) {
      client = this.readSystem<ClientApplication>({ reference: `ClientApplication/${clientId}` })
      if (!client) throw new OperationOutcomeError(notFound)
      const clientProject = client.meta?.project
      if (projectId && projectId !== "new" && clientProject && projectId !== clientProject) {
        throw new OperationOutcomeError(badRequest("Invalid projectId"))
      }
      projectId = projectId ?? clientProject
    }
    this.validatePkce(body, client)
    const user = this.userByEmail(email as string, projectId)
    if (!user) throw new OperationOutcomeError(badRequest("User not found"))
    if (!user.passwordHash || user.passwordHash !== (await this.hashPassword(password as string))) {
      throw new OperationOutcomeError(badRequest("Email or password is invalid"))
    }
    return this.startLogin(request, body, {
      user,
      client,
      projectId,
      authMethod: "password",
      scope: stringField(body, "scope") || "openid",
      allowNoMembership: projectId === "new",
    })
  }

  /**
   * The rest of `tryLogin` and `sendLoginResult` (oauth/utils.ts, auth/utils.ts) once the user
   * is authenticated: a Login, bound now when the user has exactly one membership.
   */
  private startLogin(
    request: Request,
    body: unknown,
    options: {
      user: WithId<User>
      client: WithId<ClientApplication> | undefined
      projectId: string | undefined
      authMethod: NonNullable<Login["authMethod"]>
      scope: string
      allowNoMembership: boolean
      pictureUrl?: string | undefined
    },
  ): Response {
    const { user, client, projectId, scope } = options
    const offline = scope.split(" ").some((s) => s === "offline" || s === "offline_access")
    const remember = isRecord(body) && body.remember === true
    const refresh = offline || remember || Boolean(client?.grantType?.includes("refresh_token"))
    let login: LoginRecord = {
      resourceType: "Login",
      id: this.idSource.uuid(),
      client: client && createReference(client),
      project: projectId ? { reference: `Project/${projectId}` } : undefined,
      profileType: stringField(body, "resourceType") as Login["profileType"],
      user: createReference(user),
      authMethod: options.authMethod,
      authTime: new Date(this.now()).toISOString(),
      code: this.idSource.secret(16),
      cookie: this.idSource.secret(16),
      refreshSecret: refresh ? this.idSource.secret(32) : undefined,
      scope,
      nonce: stringField(body, "nonce") || this.idSource.uuid(),
      codeChallenge: stringField(body, "codeChallenge"),
      codeChallengeMethod: stringField(body, "codeChallengeMethod") as Login["codeChallengeMethod"],
      remoteAddress: remoteAddressOf(request),
      userAgent: request.headers.get("user-agent") ?? undefined,
      pictureUrl: options.pictureUrl,
    }
    const memberships = this.membershipsForLogin(login)
    if (memberships.length === 0 && !options.allowNoMembership)
      throw new OperationOutcomeError(badRequest("User not found"))
    if (login.project?.reference === "Project/new") {
      this.saveLogin(login)
      return json(200, { login: login.id })
    }
    this.saveLogin(login)
    if (memberships.length === 1)
      login = this.setLoginMembership(login, memberships[0] as WithId<ProjectMembership>)
    if (login.membership) return json(200, { login: login.id, code: login.code })
    return json(200, {
      login: login.id,
      memberships: memberships.map((m) => ({
        id: m.id,
        project: m.project,
        profile: m.profile,
        identifier: m.identifier,
      })),
    })
  }

  /** `validatePkce` (oauth/utils.ts). */
  private validatePkce(body: unknown, client: ClientApplication | undefined): void {
    if (client?.pkceOptional) return
    const codeChallenge = stringField(body, "codeChallenge")
    const codeChallengeMethod = stringField(body, "codeChallengeMethod")
    if (!codeChallenge && codeChallengeMethod)
      throw new OperationOutcomeError(badRequest("Invalid code challenge", "code_challenge"))
    if (codeChallenge && !codeChallengeMethod) {
      throw new OperationOutcomeError(
        badRequest("Invalid code challenge method", "code_challenge_method"),
      )
    }
    if (codeChallengeMethod && codeChallengeMethod !== "plain" && codeChallengeMethod !== "S256") {
      throw new OperationOutcomeError(
        badRequest("Invalid code challenge method", "code_challenge_method"),
      )
    }
  }

  /** `POST /auth/changepassword` (auth/changepassword.ts). */
  private async handleChangePassword(auth: AuthState, body: unknown): Promise<Response> {
    const oldPassword = stringField(body, "oldPassword")
    const newPassword = stringField(body, "newPassword")
    const issues: { field: string; msg: string }[] = []
    if (!oldPassword) issues.push({ field: "oldPassword", msg: "Missing oldPassword" })
    const passwordIssue = this.passwordIssue(newPassword)
    if (passwordIssue) issues.push({ field: "newPassword", msg: passwordIssue })
    if (issues.length > 0) return this.invalidRequest(issues)
    const user = this.readSystem<User>(auth.membership.user)
    if (!user || user.resourceType !== "User") throw new OperationOutcomeError(notFound)
    if (!user.passwordHash) {
      throw new OperationOutcomeError(badRequest("Existing password not set", "oldPassword"))
    }
    if (user.passwordHash !== (await this.hashPassword(oldPassword as string))) {
      throw new OperationOutcomeError(badRequest("Incorrect password", "oldPassword"))
    }
    await this.setPassword(user, newPassword as string)
    return sendOutcome(allOk, this.freshIds())
  }

  /** The `newPassword` / `password` validator: 8 characters to 72 bytes. */
  private passwordIssue(password: string | undefined): string | undefined {
    if (!password || password.length < MIN_PASSWORD_LENGTH)
      return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`
    if (new TextEncoder().encode(password).length > MAX_PASSWORD_LENGTH)
      return `Password must be no more than ${MAX_PASSWORD_LENGTH} characters`
    return undefined
  }

  /** `setPassword` (auth/setpassword.ts): store the hash and revoke every login of the user. */
  private async setPassword(user: WithId<User>, password: string): Promise<void> {
    await this.systemRepo().updateResource<User>({
      ...user,
      passwordHash: await this.hashPassword(password),
    })
    for (const entry of this.logins.list()) {
      if (entry.value.user?.reference === `User/${user.id}` && !entry.value.revoked)
        this.saveLogin({ ...entry.value, revoked: true })
    }
  }

  /** `POST /auth/google` (auth/google.ts). */
  private async handleGoogle(request: Request, body: unknown): Promise<Response> {
    const googleClientId = stringField(body, "googleClientId")
    const googleCredential = stringField(body, "googleCredential")
    const issues: { field: string; msg: string }[] = []
    if (!googleClientId) issues.push({ field: "googleClientId", msg: "Missing googleClientId" })
    if (!googleCredential)
      issues.push({ field: "googleCredential", msg: "Missing googleCredential" })
    if (issues.length > 0) return this.invalidRequest(issues)

    const requested = stringField(body, "projectId")
    let projectId =
      requested && (UUID.test(requested) || requested === "new") ? requested : undefined
    const clientId = stringField(body, "clientId")
    let client: WithId<ClientApplication> | undefined
    if (clientId) {
      client = this.readSystem<ClientApplication>({ reference: `ClientApplication/${clientId}` })
      if (!client) throw new OperationOutcomeError(notFound)
      const clientProject = client.meta?.project
      if (projectId !== undefined && projectId !== clientProject)
        throw new OperationOutcomeError(badRequest("Invalid projectId"))
      projectId = clientProject
    }
    if (googleClientId !== this.options.googleClientId) {
      // Any other Google client id must belong to a project's site.
      const projects = this.store
        .rows("Project")
        .filter((row) => !row.deleted && row.content)
        .map((row) => row.content as WithId<Project>)
        .filter(
          (p) =>
            p.site?.some((site) => site.googleClientId === googleClientId) &&
            (!projectId || p.id === projectId),
        )
      if (projects.length === 0)
        return sendOutcome(badRequest("Invalid googleClientId"), this.freshIds())
      if (projects.length === 1) projectId = projects[0]?.id
    }

    let claims: GoogleCredentialClaims
    try {
      claims = await this.verifyGoogleCredential(
        googleCredential as string,
        googleClientId as string,
      )
    } catch (error) {
      return sendOutcome(badRequest((error as Error).message), this.freshIds())
    }
    const email = String(claims.email ?? "").toLowerCase()
    const external = this.externalAuthFor(email)
    if (external) return json(200, external)

    let user = this.userByEmail(email, projectId)
    if (!user) {
      if (!(isRecord(body) && body.createUser))
        return sendOutcome(badRequest("User not found"), this.freshIds())
      user = await this.systemRepo().createResource<User>({
        resourceType: "User",
        firstName: claims.given_name as string,
        lastName: claims.family_name as string,
        email,
        project:
          projectId && projectId !== "new" ? { reference: `Project/${projectId}` } : undefined,
      })
    }
    this.validatePkce(body, client)
    return this.startLogin(request, body, {
      user,
      client,
      projectId,
      authMethod: "google",
      scope: stringField(body, "scope") || "openid offline_access",
      allowNoMembership: Boolean(isRecord(body) && body.createUser) || projectId === "new",
      pictureUrl: claims.picture,
    })
  }

  /**
   * `jwtVerify(credential, createRemoteJWKSet(GOOGLE_CERTS), { issuer, audience, RS256 })`, with
   * WebCrypto. Google's keys are fetched through `externalFetch`; errors carry jose's messages.
   */
  private async verifyGoogleCredential(
    credential: string,
    audience: string,
  ): Promise<GoogleCredentialClaims> {
    const parts = credential.split(".")
    if (parts.length !== 3) throw new Error("Invalid Compact JWS")
    let header: { alg?: string; kid?: string }
    let claims: GoogleCredentialClaims
    try {
      header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0] as string)))
      claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1] as string)))
    } catch {
      throw new Error("Invalid Compact JWS")
    }
    if (header.alg !== "RS256")
      throw new Error('"alg" (Algorithm) Header Parameter value not allowed')
    const fetcher = this.options.externalFetch ?? ((input, init) => fetch(input, init))
    const response = await fetcher(GOOGLE_CERTS_URL, { headers: { accept: "application/json" } })
    if (!response.ok) throw new Error("Expected 200 OK from the JSON Web Key Set HTTP response")
    const { keys = [] } = (await response.json()) as { keys?: (JsonWebKey & { kid?: string })[] }
    const jwk = keys.find((key) => key.kty === "RSA" && (!header.kid || key.kid === header.kid))
    if (!jwk) throw new Error("no applicable key found in the JSON Web Key Set")
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    )
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64UrlDecode(parts[2] as string),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    )
    if (!valid) throw new Error("signature verification failed")
    if (claims.iss !== "https://accounts.google.com")
      throw new Error('unexpected "iss" claim value')
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!aud.includes(audience)) throw new Error('unexpected "aud" claim value')
    if (typeof claims.exp === "number" && claims.exp <= Math.floor(this.now() / 1000))
      throw new Error('"exp" claim timestamp check failed')
    return claims
  }

  /** `isExternalAuth` (auth/method.ts): the domain's external identity provider, if any. */
  private externalAuthFor(email: string): { domain: string; authorizeUrl: string } | undefined {
    const domain = email.split("@")[1] as string
    const config = this.store
      .rows("DomainConfiguration")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as DomainConfiguration)
      .find((c) => c.domain?.toLowerCase() === domain)
    const idp = config?.identityProvider
    if (!idp?.authorizeUrl || !idp.clientId) return undefined
    try {
      const url = new URL(idp.authorizeUrl)
      url.searchParams.set("client_id", idp.clientId)
      url.searchParams.set("redirect_uri", `${this.baseUrl}auth/external`)
      url.searchParams.set("response_type", "code")
      url.searchParams.set("scope", "openid profile email")
      return { domain, authorizeUrl: url.toString() }
    } catch {
      throw new OperationOutcomeError(badRequest("Failed to construct URL for the domain"))
    }
  }

  private userByEmail(email: string, projectId: string | undefined): WithId<User> | undefined {
    const users = this.store
      .rows("User")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<User>)
    const lowered = email.toLowerCase()
    if (projectId && projectId !== "new") {
      const inProject = users.find(
        (u) => u.email === lowered && u.project?.reference === `Project/${projectId}`,
      )
      if (inProject) return inProject
    }
    return users.find((u) => u.email === lowered && !u.project)
  }

  private membershipsForLogin(login: Login): WithId<ProjectMembership>[] {
    if (login.project?.reference === "Project/new") return []
    let memberships = this.store
      .rows("ProjectMembership")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<ProjectMembership>)
      .filter((m) => m.user?.reference === login.user?.reference && m.active !== false)
      .filter((m) => !login.project?.reference || m.project?.reference === login.project.reference)
    if (login.profileType)
      memberships = memberships.filter((m) =>
        m.profile?.reference?.startsWith(login.profileType as string),
      )
    return memberships
  }

  private invalidRequest(issues: { field: string; msg: string }[]): Response {
    return sendOutcome(
      {
        resourceType: "OperationOutcome",
        id: this.idSource.uuid(),
        issue: issues.map((issue) => ({
          severity: "error",
          code: "invalid",
          expression: issue.field ? [issue.field] : undefined,
          details: { text: issue.msg },
        })),
      },
      { requestId: this.idSource.uuid(), traceId: this.idSource.uuid() },
    )
  }

  private handleProfile(body: unknown): Response {
    const loginId = stringField(body, "login")
    const profileId = stringField(body, "profile")
    const login = loginId ? this.readLogin(loginId) : undefined
    if (!login) throw new OperationOutcomeError(badRequest("Login not found"))
    if (login.revoked) throw new OperationOutcomeError(badRequest("Login revoked"))
    if (login.granted) throw new OperationOutcomeError(badRequest("Login granted"))
    if (login.membership) throw new OperationOutcomeError(badRequest("Login profile already set"))
    const membership = this.readSystem<ProjectMembership>({
      reference: `ProjectMembership/${profileId}`,
    })
    if (!membership) throw new OperationOutcomeError(notFound)
    const updated = this.setLoginMembership(login, membership)
    return json(200, { login: updated.id, code: updated.code })
  }

  /** `setLoginMembership` (oauth/utils.ts): bind a login to one membership. */
  private setLoginMembership(
    login: LoginRecord,
    membership: WithId<ProjectMembership>,
  ): LoginRecord {
    if (login.revoked) throw new OperationOutcomeError(badRequest("Login revoked"))
    if (login.granted) throw new OperationOutcomeError(badRequest("Login granted"))
    if (login.membership) throw new OperationOutcomeError(badRequest("Login profile already set"))
    if (membership.user?.reference !== login.user?.reference)
      throw new OperationOutcomeError(badRequest("Invalid profile"))
    if (membership.active === false)
      throw new OperationOutcomeError(badRequest("Profile not active"))
    const project = this.readSystem<Project>(membership.project)
    if (!project) throw new OperationOutcomeError(notFound)
    const updated: LoginRecord = {
      ...login,
      project: createReference(project),
      membership: createReference(membership),
    }
    // Refresh tokens are disabled for super admins.
    if (project.superAdmin) updated.refreshSecret = undefined
    return this.saveLogin(updated)
  }

  private clientCredentialsFrom(
    request: Request,
    body: unknown,
  ): { clientId?: string; clientSecret?: string; error?: string } {
    const header = request.headers.get("authorization")
    if (header) {
      if (!header.startsWith("Basic ")) return { error: "Invalid authorization header" }
      let decoded = ""
      try {
        decoded = atob(header.split(" ")[1] ?? "")
      } catch {
        decoded = ""
      }
      const [clientId, clientSecret] = decoded.split(":")
      return { clientId, clientSecret }
    }
    return {
      clientId: stringField(body, "client_id"),
      clientSecret: stringField(body, "client_secret"),
    }
  }

  private async handleToken(request: Request, parsed: ParsedBody): Promise<Response> {
    if (parsed.kind !== "form")
      return respond(400, "Unsupported content type", "text/html; charset=utf-8")
    const body = parsed.value
    const grantType = stringField(body, "grant_type")
    if (!grantType) return tokenError("invalid_request", "Missing grant_type")
    if (grantType === "client_credentials") {
      const { clientId, clientSecret, error } = this.clientCredentialsFrom(request, body)
      if (error) return tokenError("invalid_request", error)
      if (!clientId) return tokenError("invalid_request", "Missing client_id")
      if (!clientSecret) return tokenError("invalid_request", "Missing client_secret")
      const client = this.readSystem<ClientApplication>({
        reference: `ClientApplication/${clientId}`,
      })
      if (!client || (client.status && client.status !== "active"))
        return tokenError("invalid_request", "Invalid client")
      if (!client.secret) return tokenError("invalid_request", "Invalid client")
      if (
        client.secret !== clientSecret &&
        (client.retiringSecret ?? client.secret) !== clientSecret
      ) {
        return tokenError("invalid_request", "Invalid secret")
      }
      const membership = this.membershipFor({ reference: `ClientApplication/${client.id}` })
      if (!membership) return tokenError("invalid_request", "Invalid client")
      const login = this.saveLogin({
        resourceType: "Login",
        id: this.idSource.uuid(),
        authMethod: "client",
        user: createReference(client),
        client: createReference(client),
        membership: createReference(membership),
        authTime: new Date(this.now()).toISOString(),
        granted: true,
        scope: stringField(body, "scope") || "openid",
        remoteAddress: remoteAddressOf(request),
        userAgent: request.headers.get("user-agent") ?? undefined,
      })
      return this.issueTokens(login, client)
    }
    if (grantType === "authorization_code") {
      const { clientId, clientSecret, error } = this.clientCredentialsFrom(request, body)
      if (error) return tokenError("invalid_request", error)
      const code = stringField(body, "code")
      if (!code) return tokenError("invalid_request", "Missing code")
      const login = this.logins.list({ where: (l) => l.code === code })[0]?.value
      if (!login) return tokenError("invalid_request", "Invalid code")
      if (clientId && login.client?.reference !== `ClientApplication/${clientId}`) {
        return tokenError("invalid_request", "Invalid client")
      }
      if (!login.membership) return tokenError("invalid_request", "Invalid profile")
      if (login.granted) {
        this.saveLogin({ ...login, revoked: true })
        return tokenError("invalid_grant", "Token already granted")
      }
      if (login.revoked) return tokenError("invalid_grant", "Token revoked")
      const client = clientId
        ? this.readSystem<ClientApplication>({ reference: `ClientApplication/${clientId}` })
        : this.readSystem<ClientApplication>(login.client)
      if ((clientId || login.client) && !client)
        return tokenError("invalid_request", "Invalid client")
      if (!client?.pkceOptional) {
        if (login.codeChallenge) {
          const verifier = stringField(body, "code_verifier")
          if (!verifier) return tokenError("invalid_request", "Missing code verifier")
          const ok =
            (login.codeChallengeMethod === "plain" && login.codeChallenge === verifier) ||
            (login.codeChallengeMethod === "S256" &&
              login.codeChallenge === (await sha256Base64Url(verifier)))
          if (!ok) return tokenError("invalid_request", "Invalid code verifier")
        } else {
          return tokenError("invalid_request", "Missing verification context")
        }
      } else if (clientSecret && client?.secret !== clientSecret) {
        return tokenError("invalid_request", "Invalid secret")
      }
      return this.issueTokens(login, client)
    }
    if (grantType === "refresh_token") {
      const refreshToken = stringField(body, "refresh_token")
      if (!refreshToken) return tokenError("invalid_request", "Invalid refresh token")
      const claims = await verifyJwt(await this.key(), refreshToken, {
        issuer: this.baseUrl,
        now: this.now(),
      })
      if (!claims) return tokenError("invalid_request", "Invalid refresh token")
      const login =
        typeof claims.login_id === "string" ? this.readLogin(claims.login_id) : undefined
      if (!login) return sendOutcome(badRequest("Not found"), this.requestIds(request))
      if (login.refreshSecret === undefined || !claims.refresh_secret)
        return tokenError("invalid_request", "Invalid refresh token")
      if (login.revoked) return tokenError("invalid_grant", "Token revoked")
      const membership = this.readSystem<ProjectMembership>(login.membership)
      if (membership?.active === false) return tokenError("access_denied", "Profile not active")
      if (login.refreshSecret !== claims.refresh_secret)
        return tokenError("invalid_request", "Invalid token")
      const client = login.client ? this.readSystem<ClientApplication>(login.client) : undefined
      if (login.client && !client) return tokenError("invalid_request", "Invalid client")
      const updated = this.saveLogin({ ...login, refreshSecret: this.idSource.secret(32) })
      return this.issueTokens(updated, client)
    }
    if (grantType === TOKEN_EXCHANGE_GRANT) return this.handleTokenExchange(request, body)
    return tokenError("invalid_request", "Unsupported grant_type")
  }

  /**
   * RFC 8693 token exchange (`exchangeExternalAuthToken`, oauth/token.ts): the subject token is an
   * access token of the identity provider configured on the client application. It is verified
   * by calling the provider's userinfo endpoint; the user is found by the returned email (or
   * `sub` with `useSubject`) in the client's project, and the first membership is signed in.
   */
  private async handleTokenExchange(request: Request, body: unknown): Promise<Response> {
    const clientId = stringField(body, "client_id")
    const subjectToken = stringField(body, "subject_token")
    if (!clientId) return tokenError("invalid_request", "Invalid client")
    if (!subjectToken) return tokenError("invalid_request", "Invalid subject_token")
    if (stringField(body, "subject_token_type") !== ACCESS_TOKEN_TYPE)
      return tokenError("invalid_request", "Invalid subject_token_type")
    const client = this.readSystem<ClientApplication>({
      reference: `ClientApplication/${clientId}`,
    })
    const idp = client?.identityProvider
    if (!client || !idp) return tokenError("invalid_request", "Invalid client")
    const projectId = client.meta?.project
    if (!idp.userInfoUrl) return tokenError("invalid_request", "Missing user info URL")
    let userInfo: Record<string, unknown>
    try {
      userInfo = await this.externalUserInfo(idp, subjectToken)
    } catch (error) {
      const outcome = normalizeOperationOutcome(error)
      return tokenError("invalid_request", normalizeErrorString(error), getStatus(outcome))
    }
    const email = idp.useSubject ? undefined : (userInfo.email as string | undefined)
    const externalId = idp.useSubject ? (userInfo.sub as string | undefined) : undefined
    if (!externalId && !email)
      throw new OperationOutcomeError(badRequest("Missing email or externalId", "externalId"))
    if (externalId && !projectId)
      throw new OperationOutcomeError(
        badRequest("Project ID is required for external ID", "projectId"),
      )
    const user = externalId
      ? this.userByExternalId(externalId, projectId as string)
      : this.userByEmail(email as string, projectId)
    if (!user) throw new OperationOutcomeError(badRequest("User not found"))
    const scope = stringField(body, "scope") || "openid offline_access"
    const scopes = scope.split(" ")
    const refresh =
      scopes.includes("offline") ||
      scopes.includes("offline_access") ||
      client.grantType?.includes("refresh_token")
    let login: LoginRecord = {
      resourceType: "Login",
      id: this.idSource.uuid(),
      client: createReference(client),
      project: projectId ? { reference: `Project/${projectId}` } : undefined,
      user: createReference(user),
      authMethod: "exchange",
      authTime: new Date(this.now()).toISOString(),
      code: this.idSource.secret(16),
      cookie: this.idSource.secret(16),
      refreshSecret: refresh ? this.idSource.secret(32) : undefined,
      scope,
      nonce: stringField(body, "nonce") || this.idSource.uuid(),
      remoteAddress: remoteAddressOf(request),
      userAgent: request.headers.get("user-agent") ?? undefined,
    }
    const membershipId = stringField(body, "membership_id")
    const memberships = this.membershipsForLogin(login).filter(
      (m) => !membershipId || m.id === membershipId,
    )
    if (memberships.length === 0) throw new OperationOutcomeError(badRequest("User not found"))
    login = this.saveLogin(login)
    login = this.setLoginMembership(login, memberships[0] as WithId<ProjectMembership>)
    return this.issueTokens(login, client)
  }

  /** `getExternalUserInfo` (oauth/utils.ts): the identity provider's userinfo for an access token. */
  private async externalUserInfo(
    idp: IdentityProvider,
    token: string,
  ): Promise<Record<string, unknown>> {
    const failed = () =>
      new OperationOutcomeError(
        badRequest("Failed to verify code - check your identity provider configuration"),
      )
    let url = idp.userInfoUrl as string
    let init: RequestInit
    if (idp.userInfoMode === "gcip") {
      if (!idp.userInfoApiKey) {
        throw new OperationOutcomeError(
          badRequest("Missing user info API key - check your identity provider configuration"),
        )
      }
      const keyed = new URL(url)
      keyed.searchParams.set("key", idp.userInfoApiKey)
      url = keyed.toString()
      init = {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ idToken: token }),
      }
    } else {
      init = {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${token}` },
      }
    }
    let response: Response
    try {
      response = await (this.options.externalFetch ?? ((input, init) => fetch(input, init)))(url, {
        ...init,
        signal: AbortSignal.timeout(10000),
      })
    } catch {
      throw failed()
    }
    if (response.status === 429) throw new OperationOutcomeError(tooManyRequests)
    if (response.status !== 200) {
      await response.body?.cancel()
      throw failed()
    }
    const contentType = response.headers.get("content-type")
    try {
      if (contentType?.includes("application/json")) {
        const payload = (await response.json()) as Record<string, unknown>
        if (idp.userInfoMode !== "gcip") return payload
        const user = Array.isArray(payload.users) ? payload.users[0] : undefined
        if (!isRecord(user)) {
          throw new OperationOutcomeError(
            badRequest("Failed to verify code - invalid user info response"),
          )
        }
        if (!user.localId) {
          throw new OperationOutcomeError(
            badRequest("Failed to verify code - missing localId in user info response"),
          )
        }
        return { ...user, sub: user.localId }
      }
      if (contentType?.includes("application/jwt")) {
        const claims = decodeJwt((await response.text()).trim())
        if (!claims) throw failed()
        return claims.payload
      }
    } catch (error) {
      if (error instanceof OperationOutcomeError) throw error
      throw failed()
    }
    throw new OperationOutcomeError(
      badRequest(`Failed to verify code - unsupported content type: ${contentType}`),
    )
  }

  /** `getUserByExternalId`: a project membership's `externalId`, else the legacy `User.externalId`. */
  private userByExternalId(externalId: string, projectId: string): WithId<User> | undefined {
    const membership = this.store
      .rows("ProjectMembership")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<ProjectMembership>)
      .find((m) => m.externalId === externalId && m.project?.reference === `Project/${projectId}`)
    if (membership) return this.readSystem<User>(membership.user)
    return this.store
      .rows("User")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<User>)
      .find(
        (u) =>
          (u as User & { externalId?: string }).externalId === externalId &&
          u.project?.reference === `Project/${projectId}`,
      )
  }

  // ------------------------------------------------------------------ password reset

  /** `POST /auth/resetpassword` (auth/resetpassword.ts). */
  private async handleResetPassword(body: unknown): Promise<Response> {
    const rawEmail = stringField(body, "email")
    if (!rawEmail || !EMAIL.test(rawEmail) || rawEmail.length < 3 || rawEmail.length > 72) {
      return this.invalidRequest([
        { field: "email", msg: "Valid email address between 3 and 72 characters is required" },
      ])
    }
    const email = rawEmail.toLowerCase()
    const domain = email.split("@")[1] as string
    const external = this.store
      .rows("DomainConfiguration")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as DomainConfiguration)
      .find(
        (config) =>
          config.domain?.toLowerCase() === domain &&
          config.identityProvider?.authorizeUrl &&
          config.identityProvider.clientId,
      )
    if (external) {
      throw new OperationOutcomeError(
        badRequest("Cannot reset password for external auth. Contact your system administrator."),
      )
    }
    const projectId = stringField(body, "projectId")
    const match = this.store
      .rows("User")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<User>)
      .find(
        (u) =>
          u.email === email &&
          (projectId ? u.project?.reference === `Project/${projectId}` : !u.project),
      )
    // Per OWASP guidelines the answer is the same whether or not the account exists.
    if (!match) return sendOutcome(allOk, this.freshIds())
    const record = await this.createSecurityRequest(
      match,
      "reset",
      stringField(body, "redirectUri"),
    )
    const sendEmail = isRecord(body) ? body.sendEmail : undefined
    if (sendEmail !== false) this.options.onSecurityRequest?.(record)
    return sendOutcome(allOk, this.freshIds())
  }

  private freshIds(): RequestIds {
    return { requestId: this.idSource.uuid(), traceId: this.idSource.uuid() }
  }

  /** `resetPassword` (auth/resetpassword.ts): persist a `UserSecurityRequest` for the user. */
  private async createSecurityRequest(
    user: WithId<User>,
    type: NonNullable<UserSecurityRequest["type"]>,
    redirectUri: string | undefined,
  ): Promise<MedplumSecurityRequest> {
    const created = await this.putResourceNow<UserSecurityRequest>(
      {
        resourceType: "UserSecurityRequest",
        id: this.idSource.uuid(),
        type,
        user: createReference(user),
        secret: this.idSource.secret(16),
        redirectUri,
      },
      user.project ? resolveId(user.project) : undefined,
    )
    return this.describeSecurityRequest(created)
  }

  private describeSecurityRequest(request: WithId<UserSecurityRequest>): MedplumSecurityRequest {
    const user = this.readSystem<User>(request.user)
    const base = this.options.appBaseUrl ?? "http://localhost:3000/"
    return {
      id: request.id,
      type: request.type ?? "reset",
      secret: request.secret as string,
      email: user?.email ?? "",
      url: `${base.endsWith("/") ? base : `${base}/`}${request.type === "verify-email" ? "verifyemail" : "setpassword"}/${request.id}/${request.secret}`,
      ...(request.redirectUri ? { redirectUri: request.redirectUri } : {}),
      used: request.used === true,
    }
  }

  /** The `UserSecurityRequest`s created so far, oldest first: what the emails would have carried. */
  async securityRequests(): Promise<MedplumSecurityRequest[]> {
    return (await this.resources<UserSecurityRequest>("UserSecurityRequest")).map((request) =>
      this.describeSecurityRequest(request),
    )
  }

  /** `POST /auth/setpassword` (auth/setpassword.ts). */
  private async handleSetPassword(body: unknown): Promise<Response> {
    const id = stringField(body, "id")
    const secret = stringField(body, "secret")
    const password = stringField(body, "password")
    const issues: { field: string; msg: string }[] = []
    if (!id || !UUID.test(id)) issues.push({ field: "id", msg: "Invalid request ID" })
    if (!secret) issues.push({ field: "secret", msg: "Missing secret" })
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
      issues.push({
        field: "password",
        msg: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
      })
    } else if (new TextEncoder().encode(password).length > MAX_PASSWORD_LENGTH) {
      issues.push({
        field: "password",
        msg: `Password must be no more than ${MAX_PASSWORD_LENGTH} characters`,
      })
    }
    if (issues.length > 0) return this.invalidRequest(issues)
    const request = this.readSystem<UserSecurityRequest>({
      reference: `UserSecurityRequest/${id}`,
    })
    if (!request) throw new OperationOutcomeError(notFound)
    if (request.used) throw new OperationOutcomeError(badRequest("Already used"))
    if (request.type === "verify-email")
      throw new OperationOutcomeError(badRequest("Invalid request type"))
    if (request.secret !== secret) throw new OperationOutcomeError(badRequest("Incorrect secret"))
    const user = this.readSystem<User>(request.user)
    if (!user) throw new OperationOutcomeError(notFound)
    const system = this.systemRepo()
    await system.updateResource<User>({
      ...user,
      emailVerified: true,
      passwordHash: await this.hashPassword(password as string),
    })
    for (const entry of this.logins.list()) {
      if (entry.value.user?.reference === `User/${user.id}` && !entry.value.revoked)
        this.saveLogin({ ...entry.value, revoked: true })
    }
    await system.updateResource<UserSecurityRequest>({ ...request, used: true })
    return sendOutcome(allOk, this.freshIds())
  }

  private handleMe(auth: AuthState): Response {
    const system = this.systemRepo()
    const profile = this.readSystem<Resource>(auth.membership.profile)
    const user = auth.membership.user?.reference?.startsWith("User/")
      ? this.readSystem<User>(auth.membership.user)
      : undefined
    const accessPolicy = getAccessPolicyForMembership(system, auth.project, auth.membership)
    const config = {
      resourceType: "UserConfiguration",
      menu: userConfigurationMenu(auth.project, auth.membership),
    }
    const memberships = user
      ? this.store
          .rows("ProjectMembership")
          .filter((row) => !row.deleted && row.content)
          .map((row) => row.content as WithId<ProjectMembership>)
          .filter(
            (m) =>
              m.user?.reference === getReferenceString(user) &&
              m.project?.reference === getReferenceString(auth.project),
          )
      : []
    return json(200, {
      user: user
        ? { resourceType: "User", id: user.id, email: user.email, identifier: user.identifier }
        : undefined,
      project: {
        resourceType: "Project",
        id: auth.project.id,
        name: auth.project.name,
        features: auth.project.features,
        description: auth.project.description,
        strictMode: auth.project.strictMode,
        superAdmin: auth.project.superAdmin,
      },
      membership: {
        resourceType: "ProjectMembership",
        id: auth.membership.id,
        identifier: auth.membership.identifier,
        user: auth.membership.user,
        profile: auth.membership.profile,
        admin: auth.membership.admin,
      },
      profile,
      config,
      accessPolicy,
      security: user
        ? {
            mfaEnrolled: Boolean(user.mfaEnrolled),
            mfaRequired: false,
            sessions: this.sessionsOf(user),
            memberships: memberships
              .filter((m) => m.active !== false)
              .map((m) => ({
                resourceType: "ProjectMembership",
                id: m.id,
                identifier: m.identifier,
                profile: m.profile,
                admin: m.admin,
              })),
          }
        : undefined,
    })
  }

  /** `getSessions` (auth/me.ts): the user's live logins from the last hour. */
  private sessionsOf(user: WithId<User>) {
    const since = this.now() - 3600 * 1000
    return this.logins
      .list({ order: "newest" })
      .map((entry) => entry.value)
      .filter((login) => login.user?.reference === getReferenceString(user))
      .filter((login) => Date.parse(login.meta?.lastUpdated as string) > since)
      .filter((login) => login.membership && !login.revoked)
      .map((login) => ({
        id: login.id,
        lastUpdated: login.meta?.lastUpdated,
        authMethod: login.authMethod,
        remoteAddress: login.remoteAddress,
        ...userAgentNames(login.userAgent),
        project: login.project,
      }))
  }

  private handleUserInfo(auth: AuthState): Response {
    const user = this.readSystem<User | ClientApplication>(auth.login.user)
    const profile = this.readSystem<
      Resource & {
        name?: { given?: string[]; family?: string }[]
        telecom?: { system?: string; value?: string }[]
      }
    >(auth.membership.profile)
    const scopes = (auth.login.scope ?? "").split(" ")
    const out: Record<string, unknown> = { sub: user?.id }
    if (scopes.includes("profile") && profile) {
      out.profile = getReferenceString(profile)
      const name = profile.name?.[0]
      if (name) {
        out.name = [...(name.given ?? []), name.family].filter(Boolean).join(" ")
        out.given_name = name.given?.[0]
        out.family_name = name.family
      }
    }
    if (scopes.includes("email") && user?.resourceType === "User") {
      out.email = user.email
      out.email_verified = Boolean(user.emailVerified)
    }
    return json(200, out)
  }

  // ------------------------------------------------------------------ admin API

  /** `/admin/projects/*` (admin/project.ts, client.ts, invite.ts), behind `verifyProjectAdmin`. */
  private async handleAdmin(
    auth: AuthState,
    request: Request,
    path: string,
    body: unknown,
  ): Promise<Response | undefined> {
    const match = /^\/admin\/projects\/([^/]+)(\/.*)?$/.exec(path)
    if (!match) return undefined
    if (!auth.project.superAdmin && !auth.membership.admin)
      throw new OperationOutcomeError(forbidden)
    const projectId = decodeURIComponent(match[1] as string)
    const rest = match[2] ?? ""
    const system = this.systemRepo()
    const repo = this.repoFor(auth, request)
    const ids = this.requestIds(request)
    if (request.method === "POST" && rest === "/client") {
      const name = stringField(body, "name")
      if (!name) return this.invalidRequest([{ field: "name", msg: "Client name is required" }])
      const project = auth.project.superAdmin
        ? ({ resourceType: "Project", id: projectId } as WithId<Project>)
        : auth.project
      const {
        project: _ignored,
        accessPolicy,
        ...fields
      } = (isRecord(body) ? body : {}) as Record<string, unknown>
      const client = await system.createResource<ClientApplication>({
        meta: { project: project.id, author: repo.getAuthor() },
        resourceType: "ClientApplication",
        secret: this.idSource.secret(32),
        ...(fields as Partial<ClientApplication>),
      } as ClientApplication)
      await system.createResource<ProjectMembership>({
        meta: { project: project.id },
        resourceType: "ProjectMembership",
        project: createReference(project),
        user: createReference(client),
        profile: createReference(client),
        accessPolicy: accessPolicy as Reference | undefined,
      } as ProjectMembership)
      return json(201, client)
    }
    if (request.method === "POST" && rest === "/invite") {
      const project = auth.project.superAdmin
        ? await system.readResource<Project>("Project", projectId)
        : auth.project
      return this.handleInvite(auth, request, project, body)
    }
    if (request.method === "GET" && rest === "") {
      const project = auth.project
      return json(200, {
        project: {
          id: project.id,
          name: project.name,
          setting: project.setting,
          secret: project.secret,
          site: project.site,
        },
      })
    }
    for (const [suffix, field] of [
      ["/settings", "setting"],
      ["/secrets", "secret"],
      ["/sites", "site"],
    ] as const) {
      if (request.method === "POST" && rest === suffix) {
        const result = await repo.updateResource({ ...auth.project, [field]: body } as Project)
        return json(200, result)
      }
    }
    const member = /^\/members\/([^/]+)$/.exec(rest)
    if (member) {
      const membershipId = decodeURIComponent(member[1] as string)
      const membership = await repo.readResource<ProjectMembership>(
        "ProjectMembership",
        membershipId,
      )
      if (membership.project?.reference !== getReferenceString(auth.project))
        return sendOutcome(forbidden, ids)
      if (request.method === "GET") return json(200, membership)
      if (request.method === "POST") {
        if (
          !isRecord(body) ||
          body.resourceType !== "ProjectMembership" ||
          body.id !== membershipId
        ) {
          return sendOutcome(forbidden, ids)
        }
        return json(200, await repo.updateResource(body as unknown as ProjectMembership))
      }
      if (request.method === "DELETE") {
        if (auth.project.owner?.reference === membership.user?.reference) {
          return sendOutcome(badRequest("Cannot delete the owner of the project"), ids)
        }
        const user = this.readSystem<User>(membership.user)
        if (user && user.project?.reference === getReferenceString(auth.project)) {
          await system.withTransaction(async (tx) => {
            const others = await tx.searchResources<ProjectMembership>({
              resourceType: "ProjectMembership",
              filters: [
                { code: "user", operator: Operator.EQUALS, value: getReferenceString(user) },
              ],
              count: 2,
            })
            await tx.deleteResource("ProjectMembership", membershipId)
            if (others.length === 1 && others[0]?.id === membershipId)
              await tx.deleteResource("User", user.id)
          })
        } else {
          await repo.deleteResource("ProjectMembership", membershipId)
        }
        return sendOutcome(allOk, ids)
      }
    }
    return undefined
  }

  /** `POST /admin/projects/:projectId/invite` (admin/invite.ts `inviteHandler` + `inviteUser`). */
  private async handleInvite(
    auth: AuthState,
    request: Request,
    project: WithId<Project>,
    body: unknown,
  ): Promise<Response> {
    const input = (isRecord(body) ? body : {}) as Record<string, unknown>
    const issues: { field: string; msg: string }[] = []
    const resourceType = stringField(input, "resourceType")
    if (!resourceType || !["Patient", "Practitioner", "RelatedPerson"].includes(resourceType)) {
      issues.push({ field: "resourceType", msg: "Resource type is required" })
    }
    if (!stringField(input, "firstName"))
      issues.push({ field: "firstName", msg: "First name is required" })
    if (!stringField(input, "lastName"))
      issues.push({ field: "lastName", msg: "Last name is required" })
    const rawEmail = stringField(input, "email")
    const externalId = stringField(input, "externalId")
    if (!(rawEmail && EMAIL.test(rawEmail)) && !externalId) {
      // express-validator `oneOf(…, { message })`: one grouped error, no field.
      issues.push({ field: "", msg: "Either email or externalId is required" })
    }
    const patientRef = isRecord(input.patient) ? stringField(input.patient, "reference") : undefined
    if (
      isRecord(input.patient) &&
      patientRef !== undefined &&
      !/^Patient\/[^/]+$/.test(patientRef)
    ) {
      issues.push({
        field: "patient.reference",
        msg: "Patient must be a reference to a Patient resource",
      })
    }
    const password = stringField(input, "password")
    if (input.password !== undefined) {
      if (!password || password.length < 8)
        issues.push({ field: "password", msg: "Password must be at least 8 characters" })
      else if (new TextEncoder().encode(password).length > 72) {
        issues.push({ field: "password", msg: "Password must be no more than 72 characters" })
      }
    }
    if (issues.length > 0) return this.invalidRequest(issues)

    const system = this.systemRepo()
    const email = rawEmail?.toLowerCase()
    const firstName = stringField(input, "firstName") as string
    const lastName = stringField(input, "lastName") as string
    const scope = stringField(input, "scope")
    const membershipInput = (
      isRecord(input.membership) ? input.membership : {}
    ) as Partial<ProjectMembership>
    const projectScoped =
      (resourceType === "Patient" && scope !== "server") ||
      Boolean(externalId) ||
      scope === "project"
    const userResource: User = {
      resourceType: "User",
      meta: projectScoped ? { project: project.id } : undefined,
      firstName,
      lastName,
      email,
      passwordHash: await this.hashPassword(password ?? this.idSource.secret(16)),
      project: projectScoped ? createReference(project) : undefined,
      mfaRequired: input.mfaRequired === true ? true : undefined,
    } as User

    let user: WithId<User>
    if (email) {
      if (input.forceNewMembership !== true) {
        const existing = await system.searchResources<ProjectMembership>({
          resourceType: "ProjectMembership",
          filters: [
            { code: "user:User.email", operator: Operator.EXACT, value: email },
            { code: "project", operator: Operator.EXACT, value: `Project/${project.id}` },
            userResource.project
              ? { code: "user:User.project", operator: Operator.MISSING, value: "true" }
              : {
                  code: "user:User.project",
                  operator: Operator.EXACT,
                  value: `Project/${project.id}`,
                },
          ],
        })
        if (existing.length > 0)
          throw new OperationOutcomeError(conflict("User is already a member of this project"))
      }
      const { resource } = await system.conditionalCreate(userResource, {
        resourceType: "User",
        filters: [
          { code: "email", operator: Operator.EXACT, value: email },
          userResource.project
            ? { code: "project", operator: Operator.EQUALS, value: `Project/${project.id}` }
            : { code: "project", operator: Operator.MISSING, value: "true" },
        ],
      })
      user = resource
    } else {
      user = await system.createResource(userResource)
    }

    let profile: WithId<Resource>
    if (membershipInput.profile) {
      profile = await system.readReference(membershipInput.profile as Reference)
      if (profile.meta?.project !== project.id)
        throw new OperationOutcomeError(badRequest("Profile does not belong to project"))
      if (profile.resourceType !== resourceType) {
        throw new OperationOutcomeError(badRequest("Profile resourceType does not match request"))
      }
    } else {
      const resource = {
        resourceType,
        meta: { project: project.id },
        name: [{ given: [firstName], family: lastName }],
        telecom: email ? [{ system: "email", use: "work", value: email }] : undefined,
      } as Resource & Record<string, unknown>
      if (resourceType === "RelatedPerson" && patientRef) {
        let patient: WithId<Resource>
        try {
          patient = await system.readReference({ reference: patientRef })
        } catch (error) {
          if (error instanceof OperationOutcomeError && error.outcome.id === "not-found") {
            throw new OperationOutcomeError(badRequest(`Patient ${patientRef} does not exist`))
          }
          throw error
        }
        if (patient.meta?.project !== project.id)
          throw new OperationOutcomeError(badRequest("Patient does not belong to project"))
        resource.patient = createReference(patient)
      }
      if (email) {
        const filters = [
          { code: "_project", operator: Operator.EQUALS, value: project.id },
          { code: "email", operator: Operator.EQUALS, value: email },
        ]
        if (resourceType === "RelatedPerson" && !patientRef) {
          const matches = await system.searchResources({
            resourceType: "RelatedPerson",
            filters,
            count: 2,
          })
          if (matches.length > 1) throw new OperationOutcomeError(multipleMatches)
          if (matches.length === 0)
            throw new OperationOutcomeError(
              badRequest("Patient is required to create a RelatedPerson"),
            )
          profile = matches[0] as WithId<Resource>
        } else {
          profile = (
            await system.conditionalCreate(resource, {
              resourceType: resourceType as "Patient",
              filters,
            })
          ).resource
        }
      } else {
        if (resourceType === "RelatedPerson" && !patientRef) {
          throw new OperationOutcomeError(
            badRequest("Patient is required to create a RelatedPerson"),
          )
        }
        profile = await system.createResource(resource)
      }
    }

    const partial: Partial<ProjectMembership> = {
      externalId,
      accessPolicy: input.accessPolicy as Reference | undefined,
      access: input.access as ProjectMembership["access"],
      admin: input.admin as boolean | undefined,
      invitedBy: auth.membership.user,
      ...membershipInput,
    } as Partial<ProjectMembership>
    const policyRefs = [
      ...(partial.accessPolicy ? [partial.accessPolicy] : []),
      ...((partial.access ?? []).map((a) => a.policy).filter(Boolean) as Reference[]),
    ]
    for (const reference of policyRefs) {
      const policy = this.readSystem<Resource>(reference)
      if (!policy)
        throw new OperationOutcomeError(
          badRequest(`Access policy ${reference.reference} does not exist`),
        )
      if (policy.meta?.project && policy.meta.project !== project.id) {
        throw new OperationOutcomeError(
          badRequest(`Access policy ${reference.reference} does not belong to this project`),
        )
      }
    }
    const membershipResource = {
      ...partial,
      resourceType: "ProjectMembership",
      project: createReference(project),
      user: createReference(user),
      profile: createReference(profile),
    } as ProjectMembership
    let membership: WithId<ProjectMembership>
    if (input.forceNewMembership === true) {
      membership = await system.createResource(membershipResource)
    } else {
      const result = await system.conditionalCreate(membershipResource, {
        resourceType: "ProjectMembership",
        filters: [
          { code: "user", operator: Operator.EQUALS, value: getReferenceString(user) },
          { code: "project", operator: Operator.EQUALS, value: getReferenceString(project) },
        ],
      })
      if (result.outcome.id !== "created")
        throw new OperationOutcomeError(conflict("User is already a member of this project"))
      membership = result.resource
    }
    return this.fhirJson(request, membership)
  }

  /** `sendFhirResponse(req, res, allOk, resource)` outside the FHIR router. */
  private fhirJson(request: Request, resource: Resource, status = 200): Response {
    const headers: Record<string, string> = {}
    if (resource.meta?.versionId) headers.etag = `W/"${resource.meta.versionId}"`
    if (resource.meta?.lastUpdated)
      headers["last-modified"] = new Date(resource.meta.lastUpdated).toUTCString()
    void request
    return respond(status, stringify(resource), "application/fhir+json; charset=utf-8", headers)
  }

  // ------------------------------------------------------------------ $update-email

  /** `POST /fhir/R4/User/:id/$update-email` (fhir/operations/update-user-email.ts). */
  private async handleUpdateEmail(
    auth: AuthState,
    request: Request,
    userId: string,
    body: unknown,
  ): Promise<Response> {
    const membership = auth.onBehalfOfMembership ?? auth.membership
    if (!auth.project.superAdmin && !membership.admin) throw new OperationOutcomeError(forbidden)
    const params = updateEmailParameters(body)
    const system = this.systemRepo()
    let user = system.readResourceImpl<User>("User", userId)
    if (!auth.project.superAdmin && user.project?.reference !== getReferenceString(auth.project))
      throw new OperationOutcomeError(forbidden)
    if (params.updateProfileTelecom && !user.project)
      throw new OperationOutcomeError(badRequest("Cannot update profile of server-scoped User"))
    const oldEmail = user.email
    user = await system.updateResource<User>({
      ...user,
      email: params.email,
      emailVerified: false,
    })
    if (!params.skipEmailVerification) {
      const verification = await this.createSecurityRequest(user, "verify-email", undefined)
      this.options.onSecurityRequest?.(verification)
    }
    if (params.updateProfileTelecom && user.project?.reference) {
      const userMembership = this.store
        .rows("ProjectMembership")
        .filter((row) => !row.deleted && row.content)
        .map((row) => row.content as WithId<ProjectMembership>)
        .find(
          (m) =>
            m.user?.reference === getReferenceString(user) &&
            m.project?.reference === user.project?.reference,
        )
      const profile = this.readSystem<Patient | Practitioner | RelatedPerson>(
        userMembership?.profile,
      )
      if (profile && ["Patient", "Practitioner", "RelatedPerson"].includes(profile.resourceType)) {
        let telecom = [...(profile.telecom ?? [])]
        if (!telecom.some((c) => c.system === "email" && c.value === params.email))
          telecom = [...telecom, { use: "work", system: "email", value: params.email }]
        if (oldEmail) {
          telecom = telecom.map((c) =>
            c.system === "email" && c.value === oldEmail ? { ...c, use: "old" } : c,
          )
        }
        await system.updateResource({ ...profile, telecom })
      }
    }
    // The server answers the User as its system repository wrote it: every field, full meta.
    return this.fhirJson(request, user)
  }

  // ------------------------------------------------------------------ bots

  /**
   * `GET|POST /fhir/R4/Bot/[:id/]$execute` (fhir/operations/execute.ts): find the bot as the
   * caller, check it may run, then run the suite's handler once the namespace lock is released.
   */
  private async prepareExecute(
    auth: AuthState,
    repo: MockRepository,
    request: Request,
    url: URL,
    id: string | undefined,
    parsed: ParsedBody,
    ids: RequestIds,
  ): Promise<Response | Unlocked> {
    let found: WithId<Bot> | undefined
    const identifier = url.searchParams.get("identifier")
    if (id) {
      found = await repo.readResource<Bot>("Bot", id)
    } else if (identifier) {
      found = await repo.searchOne<Bot>({
        resourceType: "Bot",
        filters: [{ code: "identifier", operator: Operator.EXACT, value: identifier }],
      })
      if (!found) throw new OperationOutcomeError(notFound)
    }
    if (!found) return sendOutcome(badRequest("Must specify bot ID or identifier."), ids)
    if (request.headers.get("prefer") === "respond-async") {
      return sendOutcome(
        badRequest("Asynchronous bot execution (Prefer: respond-async) is not emulated"),
        ids,
      )
    }
    const bot = this.systemRepo().readResourceImpl<Bot>("Bot", found.id)
    const contentType = request.headers.get("content-type")
    if (!this.botsEnabled(bot))
      return botResponse({ success: false, logResult: "Bots not enabled" }, contentType, ids)
    const handler = this.options.bots
    if (!handler) return sendOutcome(badRequest(BOTS_NOT_EMULATED), ids)
    const membership = auth.onBehalfOfMembership ?? auth.membership
    const runAs = bot.runAsUser
      ? membership
      : (this.botMembership(bot.meta?.project, bot) ?? membership)
    let input: unknown
    if (request.method === "POST") {
      input =
        parsed.kind === "json" || parsed.kind === "form" || parsed.kind === "text"
          ? parsed.value
          : parsed.kind === "raw"
            ? parsed.bytes
            : undefined
    } else {
      const query: Record<string, string | string[]> = {}
      for (const [key, value] of url.searchParams) {
        const existing = query[key]
        if (existing === undefined) query[key] = value
        else query[key] = Array.isArray(existing) ? [...existing, value] : [existing, value]
      }
      input = query
    }
    const headers: Record<string, string> = {}
    request.headers.forEach((value, key) => {
      headers[key] = value
    })
    const context = await this.botContext(bot, runAs, {
      contentType: contentType ?? "",
      requester: membership.profile,
      headers,
      traceId: ids.traceId,
    })
    return async () => {
      const result = await runBotHandler(handler, bot, input, context)
      return botResponse(result, contentType, ids)
    }
  }

  /** `isBotEnabled` (bots/utils.ts): the bot's project has the `bots` feature. */
  private botsEnabled(bot: Bot): boolean {
    const project = this.readSystem<Project>({ reference: `Project/${bot.meta?.project}` })
    return Boolean(project?.features?.includes("bots"))
  }

  /** `findProjectMembership` (workers/utils.ts): the membership of `profile` in a project. */
  private botMembership(
    projectId: string | undefined,
    profile: Resource | Reference | undefined,
  ): WithId<ProjectMembership> | undefined {
    const reference =
      profile && "resourceType" in profile ? getReferenceString(profile) : profile?.reference
    if (!projectId || !reference) return undefined
    return this.store
      .rows("ProjectMembership")
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<ProjectMembership>)
      .find(
        (m) =>
          m.project?.reference === `Project/${projectId}` && m.profile?.reference === reference,
      )
  }

  /** The rest of `BotExecutionContext`: a token for `runAs` (`getBotAccessToken`) and the secrets. */
  private async botContext(
    bot: WithId<Bot>,
    runAs: WithId<ProjectMembership>,
    fields: Omit<MedplumBotContext, "runAs" | "baseUrl" | "accessToken" | "secrets">,
  ): Promise<MedplumBotContext> {
    const login = this.saveLogin({
      resourceType: "Login",
      id: this.idSource.uuid(),
      authMethod: "execute",
      user: runAs.user,
      membership: createReference(runAs),
      authTime: new Date(this.now()).toISOString(),
      scope: "openid",
      granted: true,
    })
    const now = Math.floor(this.now() / 1000)
    const subject = runAs.user?.reference ? resolveId(runAs.user) : undefined
    const accessToken = await signJwt(await this.key(), {
      login_id: login.id,
      sub: subject,
      username: subject,
      profile: runAs.profile?.reference,
      scope: "openid",
      aud: this.baseUrl,
      jti: this.idSource.uuid(),
      iat: now,
      nbf: now,
      iss: this.baseUrl,
      exp: now + 3600,
    })
    // `getBotSecrets`: the bot project's secrets, then the runAs project's (system ones for system bots).
    const secrets: ProjectSetting[] = []
    const botProjectId = bot.meta?.project
    const runAsProjectId = runAs.project?.reference ? resolveId(runAs.project) : undefined
    const projectIds =
      botProjectId && botProjectId !== runAsProjectId
        ? [botProjectId, runAsProjectId]
        : [runAsProjectId]
    for (const projectId of projectIds) {
      const project = this.readSystem<Project>({ reference: `Project/${projectId}` })
      if (bot.system && project?.systemSecret) secrets.push(...project.systemSecret)
      if (project?.secret) secrets.push(...project.secret)
    }
    return {
      ...fields,
      runAs,
      baseUrl: this.baseUrl,
      accessToken,
      secrets: Object.fromEntries(secrets.map((secret) => [secret.name, secret])),
    }
  }

  /**
   * `execBot` (workers/subscription.ts): a subscription whose endpoint is `Bot/<id>`. Errors are
   * the delivery's, never the write's; a bot with no membership in the project does not run.
   */
  private async runSubscriptionBot({
    subscription,
    resource,
    interaction,
    headers,
  }: Delivery & { headers: Record<string, string> }): Promise<void> {
    const handler = this.options.bots
    if (!handler) return
    const prepared = await this.store.exclusively(async () => {
      const bot = this.readSystem<Bot>({ reference: subscription.channel.endpoint as string })
      if (!bot) return undefined
      const requester = resource.meta?.author
      const runAs = this.botMembership(subscription.meta?.project, bot.runAsUser ? requester : bot)
      if (!runAs || !this.botsEnabled(bot)) return undefined
      const context = await this.botContext(bot, runAs, {
        contentType: ContentType.FHIR_JSON,
        requester,
        headers,
        traceId: this.idSource.uuid(),
        subscription: subscription as WithId<Subscription>,
        interaction,
      })
      return { bot, context }
    })
    if (!prepared) return
    const input = interaction === "delete" ? { deletedResource: resource } : resource
    await runBotHandler(handler, prepared.bot, input, prepared.context)
  }

  webhookDeliveries() {
    return this.subscriptions.reports()
  }

  async flushWebhooks(force = false): Promise<void> {
    await this.subscriptions.drain(force)
  }

  // ------------------------------------------------------------------ routing

  async fetch(incoming: Request): Promise<Response> {
    await this.ensureSeeded()
    const { response, deliveries } = await this.store.exclusively(async () => {
      const response = await this.handleRequest(incoming)
      return { response, deliveries: this.subscriptions.take() }
    })
    await this.subscriptions.deliver(deliveries)
    return typeof response === "function" ? response() : response
  }

  private async handleRequest(incoming: Request): Promise<Response | Unlocked> {
    const url = new URL(incoming.url)
    let path = url.pathname
    // `/api/...` is an alias for `/...` on the self-hosted server.
    if (path.startsWith("/api/")) path = path.slice(4)
    const ids = this.requestIds(incoming)
    const bytes = new Uint8Array(await incoming.clone().arrayBuffer())
    try {
      if (incoming.method === "GET" && path === "/")
        return respond(200, "OK", "text/plain; charset=utf-8")
      if (incoming.method === "GET" && path === "/healthcheck") {
        return json(200, {
          ok: true,
          version: MEDPLUM_VERSION,
          platform: "mockingbird",
          runtime: "mockingbird",
          postgres: true,
          redis: true,
          redisInstances: { default: true },
        })
      }
      if (incoming.method === "GET" && path === "/robots.txt") {
        return respond(200, "User-agent: *\nDisallow: /", "text/plain; charset=utf-8")
      }
      if (incoming.method === "GET" && path === "/.well-known/jwks.json") {
        const key = await this.key()
        return json(200, { keys: [{ ...key.publicJwk, alg: "ES384", kid: key.kid, use: "sig" }] })
      }
      if (incoming.method === "GET" && path === "/.well-known/openid-configuration") {
        return json(200, this.openidConfiguration())
      }
      if (
        incoming.method === "GET" &&
        /^(\/fhir\/R4)?\/\.well-known\/smart-configuration$/.test(path)
      ) {
        return json(200, this.smartConfiguration())
      }
      const storage = /^\/storage\/([^/]+)(?:\/([^/]+))?$/.exec(path)
      if (incoming.method === "GET" && storage)
        return await this.handleStorage(url, storage[1] as string)
      if (
        incoming.method === "GET" &&
        /^\/fhir\/R4\/(metadata|\$versions|%24versions)\/?$/.test(path)
      ) {
        return await handleFhir({
          repo: this.systemRepo(),
          ids,
          binaries: this.binaries(),
          url: path.slice("/fhir/R4".length),
          request: incoming,
          body: { kind: "none" },
          bytes: new Uint8Array(),
        })
      }

      let parsed: ParsedBody
      try {
        parsed = await parseBody(
          new Request(incoming.url, {
            method: incoming.method,
            headers: incoming.headers,
            body: bytes.length > 0 ? bytes : null,
          }),
        )
      } catch (error) {
        if (error instanceof BodyParseError) return sendOutcome(contentCouldNotBeParsed(), ids)
        throw error
      }
      const body = parsed.kind === "json" || parsed.kind === "form" ? parsed.value : undefined

      if (incoming.method === "POST" && path === "/auth/login")
        return await this.handleLogin(incoming, body)
      if (incoming.method === "POST" && path === "/auth/profile") return this.handleProfile(body)
      if (incoming.method === "POST" && path === "/auth/resetpassword")
        return await this.handleResetPassword(body)
      if (incoming.method === "POST" && path === "/auth/setpassword")
        return await this.handleSetPassword(body)
      if (incoming.method === "POST" && path === "/auth/google")
        return await this.handleGoogle(incoming, body)
      if (incoming.method === "POST" && path === "/oauth2/token")
        return await this.handleToken(incoming, parsed)

      const needsAuth =
        path === "/auth/me" ||
        path === "/auth/changepassword" ||
        path.startsWith("/fhir/R4") ||
        path.startsWith("/admin/") ||
        path === "/oauth2/userinfo" ||
        path === "/oauth2/logout"
      if (!needsAuth) return expressNotFound(incoming.method, url.pathname)

      const auth = await this.authenticate(incoming)
      if (auth) {
        try {
          await this.addOnBehalfOf(auth, incoming)
        } catch (error) {
          // `attachRequestContext` (context.ts) reports any authentication failure this way.
          const outcome = badRequest("Authentication error")
          ;(outcome.issue[0] as { diagnostics?: string }).diagnostics = String(error)
          return sendOutcome(outcome, ids)
        }
      }
      if (!auth) {
        const scheme = incoming.headers.get("authorization")?.split(" ")[0] || "Bearer"
        const responseScheme = url.searchParams.get("_medplum-prompt-basic-auth") ? "Basic" : scheme
        return sendOutcome(unauthorized, ids, {
          "www-authenticate": `${responseScheme} realm="${this.baseUrl}"`,
        })
      }
      if (incoming.method === "GET" && path === "/auth/me") return this.handleMe(auth)
      if (incoming.method === "POST" && path === "/auth/changepassword")
        return await this.handleChangePassword(auth, body)
      if (
        path === "/oauth2/userinfo" &&
        (incoming.method === "GET" || incoming.method === "POST")
      ) {
        return this.handleUserInfo(auth)
      }
      if (path === "/oauth2/logout" && (incoming.method === "GET" || incoming.method === "POST")) {
        if (auth.login.id && this.readLogin(auth.login.id))
          this.saveLogin({ ...(auth.login as LoginRecord), revoked: true })
        return sendOutcome(allOk, ids)
      }
      if (path.startsWith("/admin/")) {
        const handled = await this.handleAdmin(auth, incoming, path, body)
        return handled ?? expressNotFound(incoming.method, url.pathname)
      }
      if (path.startsWith("/fhir/R4")) {
        const repo = this.repoFor(auth, incoming)
        const rest = url.pathname.slice(url.pathname.indexOf("/fhir/R4") + "/fhir/R4".length)
        const updateEmail = /^\/User\/([^/]+)\/(?:\$|%24)update-email$/.exec(rest)
        if (incoming.method === "POST" && updateEmail)
          return await this.handleUpdateEmail(auth, incoming, updateEmail[1] as string, body)
        const execute = /^\/Bot(?:\/([^/$%]+))?\/(?:\$|%24)execute(?:\/.*)?$/.exec(rest)
        if ((incoming.method === "GET" || incoming.method === "POST") && execute) {
          return await this.prepareExecute(auth, repo, incoming, url, execute[1], parsed, ids)
        }
        return await handleFhir({
          repo,
          ids,
          binaries: this.binaries(),
          url: `${rest}${url.search}`,
          request: new Request(incoming.url, {
            method: incoming.method,
            headers: incoming.headers,
          }),
          body: parsed,
          bytes,
        })
      }
      return expressNotFound(incoming.method, url.pathname)
    } catch (error) {
      return this.errorResponse(error, ids)
    }
  }

  /** The server's global `errorHandler`: outcomes are sent as such, anything else is a 500. */
  private errorResponse(error: unknown, ids: RequestIds): Response {
    if (error instanceof OperationOutcomeError) return sendOutcome(error.outcome, ids)
    if (isRecord(error) && error.resourceType === "OperationOutcome")
      return sendOutcome(error as unknown as OperationOutcome, ids)
    if (error instanceof Error && /^(Invalid|Unable|Unknown|Unterminated)/.test(error.message)) {
      return sendOutcome(normalizeOperationOutcome(error), ids)
    }
    void normalizeErrorString
    return json(500, { msg: "Internal Server Error" })
  }

  /** `GET /storage/:id/:versionId` (storage/routes.ts): download through a presigned URL. */
  private async handleStorage(url: URL, binaryId: string): Promise<Response> {
    const signature = url.searchParams.get("Signature")
    if (!signature) return respond(401, "Unauthorized", "text/plain; charset=utf-8")
    const expires = url.searchParams.get("Expires")
    if (!expires || Math.floor(this.now() / 1000) > Number.parseInt(expires, 10)) {
      return respond(410, "URL has expired", "text/html; charset=utf-8")
    }
    const unsigned = new URL(url)
    unsigned.searchParams.delete("Signature")
    const expected = await this.sign(
      `GET ${unsigned.toString().replace(`${unsigned.origin}/`, this.baseUrl)}`,
    )
    if (expected !== signature) return respond(401, "Invalid signature", "text/html; charset=utf-8")
    let binary: Binary
    try {
      binary = this.systemRepo().readResourceImpl<Binary>("Binary", binaryId)
    } catch (error) {
      return this.errorResponse(error, {
        requestId: this.idSource.uuid(),
        traceId: this.idSource.uuid(),
      })
    }
    const bytes = this.binaries().read(binary)
    if (!bytes) return respond(404, "Not Found", "text/plain; charset=utf-8")
    return respond(200, bytes, binary.contentType ?? "application/octet-stream")
  }

  private openidConfiguration() {
    const base = this.baseUrl
    return {
      issuer: base,
      authorization_endpoint: `${base}oauth2/authorize`,
      token_endpoint: `${base}oauth2/token`,
      userinfo_endpoint: `${base}oauth2/userinfo`,
      jwks_uri: `${base}.well-known/jwks.json`,
      registration_endpoint: `${base}oauth2/register`,
      introspection_endpoint: `${base}oauth2/introspect`,
      id_token_signing_alg_values_supported: ["ES256", "ES384", "HS256", "RS256"],
      request_object_signing_alg_values_supported: ["none"],
      code_challenge_methods_supported: ["S256", "plain"],
      response_types_supported: ["code", "id_token", "token id_token"],
      subject_types_supported: ["pairwise", "public"],
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
        "private_key_jwt",
      ],
      grant_types_supported: [
        "client_credentials",
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:token-exchange",
      ],
      scopes_supported: ["openid", "profile", "email", "phone", "address"],
    }
  }

  private smartConfiguration() {
    const base = this.baseUrl
    return {
      issuer: base,
      jwks_uri: `${base}.well-known/jwks.json`,
      authorization_endpoint: `${base}oauth2/authorize`,
      token_endpoint: `${base}oauth2/token`,
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
        "private_key_jwt",
      ],
      grant_types_supported: [
        "client_credentials",
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:token-exchange",
      ],
      introspection_endpoint: `${base}oauth2/introspect`,
      response_types_supported: ["code"],
      scopes_supported: [
        "patient/*.rs",
        "user/*.cruds",
        "openid",
        "fhirUser",
        "launch",
        "launch/patient",
        "offline_access",
        "online_access",
      ],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_signing_alg_values_supported: ["RS256", "RS384", "ES384"],
      capabilities: [
        "authorize-post",
        "permission-v1",
        "permission-v2",
        "client-confidential-asymmetric",
        "client-confidential-symmetric",
        "client-public",
        "context-banner",
        "context-ehr-patient",
        "context-ehr-encounter",
        "context-standalone-patient",
        "context-style",
        "launch-ehr",
        "launch-standalone",
        "permission-offline",
        "permission-patient",
        "permission-user",
        "sso-openid-connect",
      ],
    }
  }

  // ------------------------------------------------------------------ direct access (tests, admin)

  /** Mint an access token for a client application (default: the default project's client). */
  async accessToken(clientId: string | undefined = undefined): Promise<string> {
    clientId ??= this.defaultClientId()
    await this.ensureSeeded()
    const client = this.readSystem<ClientApplication>({
      reference: `ClientApplication/${clientId}`,
    })
    if (!client?.secret) throw new Error(`medplum: no client application ${clientId}`)
    const response = await this.handleToken(
      new Request(`${this.baseUrl}oauth2/token`, { method: "POST" }),
      {
        kind: "form",
        value: {
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: client.secret,
        },
      },
    )
    const payload = (await response.json()) as { access_token?: string }
    if (!payload.access_token) throw new Error(`medplum: could not mint a token for ${clientId}`)
    return payload.access_token
  }

  /** What a suite needs to sign in to this namespace: the seeded project, client and super admin. */
  describe() {
    const project = this.options.project
    const superAdmin = this.options.superAdmin ?? {}
    return {
      baseUrl: this.baseUrl,
      project:
        project === false
          ? null
          : {
              id: project?.id ?? DEFAULT_PROJECT_ID,
              clientId: project?.clientId ?? DEFAULT_CLIENT_ID,
              clientSecret: project?.clientSecret ?? DEFAULT_CLIENT_SECRET,
            },
      superAdmin: {
        email: (superAdmin.email ?? SUPER_ADMIN_EMAIL).toLowerCase(),
        password: superAdmin.password ?? SUPER_ADMIN_PASSWORD,
        clientId: superAdmin.clientId ?? SUPER_ADMIN_CLIENT_ID,
        clientSecret: superAdmin.clientSecret ?? SUPER_ADMIN_CLIENT_SECRET,
      },
    }
  }

  /**
   * Create or replace a ClientApplication with a chosen id and secret (default: a generated
   * secret) in a project (default: the default project), with its membership.
   */
  async putClient(input: {
    id: string
    secret?: string
    name?: string
    projectId?: string
    admin?: boolean
    /** The external identity provider whose access tokens this client exchanges (RFC 8693). */
    identityProvider?: IdentityProvider
  }): Promise<{ id: string; secret: string; projectId: string }> {
    await this.ensureSeeded()
    const system = this.systemRepo()
    const projectId =
      input.projectId ??
      (this.options.project === false ? undefined : this.options.project?.id) ??
      DEFAULT_PROJECT_ID
    const project = system.readResourceImpl<Project>("Project", projectId)
    const secret = input.secret ?? this.idSource.secret(32)
    const client = await system.updateResource<ClientApplication>({
      meta: { project: project.id },
      resourceType: "ClientApplication",
      id: input.id,
      name: input.name ?? `Client ${input.id}`,
      secret,
      ...(input.identityProvider ? { identityProvider: input.identityProvider } : {}),
    })
    const existing = this.membershipFor({ reference: `ClientApplication/${client.id}` })
    const membership: ProjectMembership = {
      ...(existing ?? {}),
      meta: { project: project.id },
      resourceType: "ProjectMembership",
      project: createReference(project),
      user: createReference(client),
      profile: createReference(client),
      ...(input.admin === false ? { admin: undefined } : { admin: true }),
    }
    if (existing) await system.updateResource({ ...membership, id: existing.id })
    else await system.createResource(membership)
    return { id: client.id, secret, projectId: project.id }
  }

  defaultProjectId(): string {
    const project = this.options.project
    return (project !== false && project?.id) || DEFAULT_PROJECT_ID
  }

  defaultClientId(): string {
    const project = this.options.project
    return (
      (project !== false && project?.clientId) ||
      (project === false ? SUPER_ADMIN_CLIENT_ID : DEFAULT_CLIENT_ID)
    )
  }

  /** Every current, non-deleted resource of a type across all projects. */
  async resources<T extends Resource = Resource>(
    resourceType: T["resourceType"],
  ): Promise<WithId<T>[]> {
    await this.ensureSeeded()
    return this.store
      .rows(resourceType)
      .filter((row) => !row.deleted && row.content)
      .map((row) => row.content as WithId<T>)
  }

  /** Write a resource as the system (keeps a given id; defaults `meta.project` to the default project). */
  async putResource<T extends Resource>(
    resource: T,
    projectId: string | undefined = undefined,
  ): Promise<WithId<T>> {
    projectId ??= this.defaultProjectId()
    await this.ensureSeeded()
    return this.putResourceNow(resource, projectId)
  }

  private putResourceNow<T extends Resource>(
    resource: T,
    projectId: string | undefined,
  ): Promise<WithId<T>> {
    const system = this.systemRepo()
    const withProject = {
      ...resource,
      meta: { ...resource.meta, project: resource.meta?.project ?? projectId },
    } as T
    if (withProject.id) return system.updateResource(withProject)
    return system.createResource(withProject)
  }

  /** Search as the system repository (every project). */
  async systemSearch(query: string): Promise<WithId<Resource>[]> {
    await this.ensureSeeded()
    const { parseSearchRequest } = await import("@medplum/core")
    return this.systemRepo().searchResources(parseSearchRequest(query))
  }

  /** Revoke every login (all issued tokens stop working). */
  revokeAllLogins(): number {
    let count = 0
    for (const entry of this.logins.list()) {
      if (!entry.value.revoked) {
        this.logins.insert(entry.id, { ...entry.value, revoked: true })
        count++
      }
    }
    return count
  }

  /** The operator keys of `@medplum/core`, re-exported for fixture building. */
  static readonly Operator = Operator
}

/**
 * `parseInputParameters` for `$update-email`: a `Parameters` resource or a plain JSON object;
 * `email` is required.
 */
const updateEmailParameters = (
  body: unknown,
): { email: string; updateProfileTelecom?: boolean; skipEmailVerification?: boolean } => {
  const input = isRecord(body) ? body : {}
  let values: Record<string, unknown> = input
  if (input.resourceType === "Parameters") {
    values = {}
    for (const parameter of (input.parameter ?? []) as Record<string, unknown>[]) {
      const name = parameter.name as string
      if (name === "email") values.email = parameter.valueString
      else if (name === "updateProfileTelecom" || name === "skipEmailVerification")
        values[name] = parameter.valueBoolean
    }
  }
  const email = values.email
  if (email === undefined || email === null || email === "") {
    throw new OperationOutcomeError(
      badRequest("Expected at least 1 value(s) for required input parameter 'email'"),
    )
  }
  return {
    email: String(email),
    updateProfileTelecom: values.updateProfileTelecom === true,
    skipEmailVerification: values.skipEmailVerification === true,
  }
}

/**
 * `req.ip` with `trust proxy` 1: the last `X-Forwarded-For` hop, else the socket peer — which
 * an in-process `fetch` does not have, so loopback.
 */
const remoteAddressOf = (request: Request): string => {
  const forwarded = request.headers.get("x-forwarded-for")
  const hops = forwarded
    ?.split(",")
    .map((hop) => hop.trim())
    .filter(Boolean)
  return hops?.at(-1) ?? "127.0.0.1"
}

/** Browser and OS names the way Bowser reports them for the common user agents. */
const userAgentNames = (userAgent: string | undefined): { browser?: string; os?: string } => {
  if (!userAgent) return {}
  const browser = /Edg\//.test(userAgent)
    ? "Microsoft Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : ""
  const os = /Windows/.test(userAgent)
    ? "Windows"
    : /iPhone|iPad/.test(userAgent)
      ? "iOS"
      : /Mac OS X/.test(userAgent)
        ? "macOS"
        : /Android/.test(userAgent)
          ? "Android"
          : /Linux/.test(userAgent)
            ? "Linux"
            : undefined
  return { browser, ...(os ? { os } : {}) }
}

/** `getUserConfigurationMenu` (auth/me.ts): the default menu for a membership. */
const userConfigurationMenu = (project: Project, membership: ProjectMembership) => {
  const favorites = [
    "Patient",
    "Practitioner",
    "Organization",
    "ServiceRequest",
    "DiagnosticReport",
    "Questionnaire",
  ]
  const menu = [
    { title: "Favorites", link: favorites.map((name) => ({ name, target: `/${name}` })) },
  ]
  const link = [
    { name: "Project", target: "/admin/project" },
    { name: "AccessPolicy", target: "/AccessPolicy" },
    { name: "Subscriptions", target: "/Subscription" },
    { name: "Batch", target: "/batch" },
  ]
  if (!project.superAdmin) link.push({ name: "Config", target: "/admin/config" })
  if (membership.admin) menu.push({ title: "Admin", link })
  if (project.superAdmin) {
    menu.push({
      title: "Super Admin",
      link: [
        { name: "Projects", target: "/Project" },
        { name: "Super Config", target: "/admin/super" },
        { name: "Super AsyncJob", target: "/admin/super/asyncjob" },
        { name: "Super DB", target: "/admin/super/db" },
      ],
    })
  }
  return menu
}

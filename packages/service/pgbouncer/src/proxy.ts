/**
 * A PgBouncer-style transaction-pooling proxy (`pool_mode = transaction`,
 * `server_reset_query_always = 0`) listening on TCP in front of an upstream PostgreSQL server,
 * real or `@crvouga/mockingbird-service-postgres`. Node and Bun only (`node:net`).
 *
 * A client authenticates against the proxy's own `users` map. It is given an upstream backend
 * from the pool for `(user, database)` when it sends its first query frame, keeps it until the
 * backend reports ReadyForQuery('I') with no Query/Sync responses still owed, and the backend
 * then goes back to the idle pool as it is: no `DISCARD ALL`, so session state leaks to the next
 * client exactly as it does through a real transaction pooler.
 */
import { connect, createServer, type Server, type Socket } from "node:net"
import { md5Password, randomInt32, randomSalt, ScramClient, ScramServer } from "./auth.ts"
import {
  authenticationCleartext,
  authenticationMd5,
  authenticationOk,
  authenticationSasl,
  authenticationSaslContinue,
  authenticationSaslFinal,
  backendKeyData,
  cancelRequest,
  decodeText,
  errorResponse,
  FrameReader,
  type Message,
  PROTOCOL_VERSION_3,
  parameterStatus,
  parseFields,
  passwordMessage,
  readCString,
  readyForQuery,
  type StartupPacket,
  saslInitialResponse,
  saslResponse,
  startupMessage,
} from "./protocol.ts"

/** How clients authenticate to the proxy (PgBouncer `auth_type`). Default `md5`, as in PgBouncer. */
export type PgBouncerAuthType = "md5" | "plain" | "scram-sha-256" | "trust"

/** Failure modes a test can arm with `proxy.fault(preset)`. */
export type PgBouncerFaultPreset = "query_wait_timeout" | "server_closed_unexpectedly"

export type PgBouncerUpstream = {
  host: string
  port: number
  /**
   * Password the proxy uses to log in upstream. Omitted: the connecting user's password from
   * `users` (PgBouncer reuses the `auth_file` password the same way).
   */
  password?: string
}

export type PgBouncerOptions = {
  /** The PostgreSQL server the pool connects to. */
  upstream: PgBouncerUpstream
  /** Users allowed to log in to the proxy, with their passwords (PgBouncer's `auth_file`). */
  users: Record<string, string>
  /** Client authentication method. Default `md5`. */
  authType?: PgBouncerAuthType
  /** Upstream connections per `(user, database)` pool (`default_pool_size`). Default 5. */
  poolSize?: number
  /**
   * How long a client may wait for a backend before it is disconnected with FATAL 53300
   * `query_wait_timeout`. `0` waits forever. Default 120000 (PgBouncer's 120 s).
   */
  queryWaitTimeoutMs?: number
  /** Extra startup parameters to accept and ignore (`ignore_startup_parameters`). */
  ignoreStartupParameters?: string[]
  /** Interface to bind. Default `127.0.0.1`. */
  host?: string
  /** TCP port; `0` (the default) picks a free one. */
  port?: number
}

export type PgBouncerStats = {
  /** Number of `(user, database)` pools created so far. */
  pools: number
  /** Backends currently linked to a client. */
  activeBackends: number
  /** Backends parked in the idle pool. */
  idleBackends: number
  /** Clients queued for a backend. */
  waitingClients: number
  /** Times a client was given a backend to run queries on. */
  totalCheckouts: number
}

export type PgBouncerProxy = {
  /** Start listening; resolves with the bound address. */
  listen(): Promise<{ host: string; port: number }>
  /** The bound port (0 before `listen`). */
  readonly port: number
  /** The bound host. */
  readonly host: string
  /** `postgres://user:password@host:port/database` for a configured user. */
  connectionString(user: string, database?: string): string
  stats(): PgBouncerStats
  /** Arm a failure for the next `count` (default 1) backend checkouts. */
  fault(preset: PgBouncerFaultPreset, options?: { count?: number }): void
  clearFaults(): void
  /** Stop listening and close every client and backend connection. */
  close(): Promise<void>
}

/** A listening proxy. */
export type PgBouncerEmulator = PgBouncerProxy

/**
 * Startup parameters PgBouncer 1.25 keeps track of (and so accepts) by default. Anything else
 * must be listed in `ignoreStartupParameters`, or the client gets FATAL 08P01.
 */
const TRACKED_STARTUP_PARAMETERS = [
  "user",
  "database",
  "application_name",
  "client_encoding",
  "datestyle",
  "timezone",
  "standard_conforming_strings",
  "intervalstyle",
]

class PgError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type Waiter = {
  client: ClientConnection
  resolve: (backend: Backend) => void
  reject: (error: PgError) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

type Pool = {
  user: string
  database: string
  idle: Backend[]
  /** Backends that exist or are being opened: linked, idle and connecting. */
  total: number
  waiters: Waiter[]
  /** ParameterStatus values from the first backend, replayed to clients at login. */
  params: Map<string, string> | undefined
}

const asBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** One upstream server connection. */
class Backend {
  readonly reader = new FrameReader()
  readonly params = new Map<string, string>()
  pid = 0
  secret = 0
  txStatus = "I"
  client: ClientConnection | undefined
  closed = false

  constructor(
    readonly socket: Socket,
    readonly pool: Pool,
  ) {}

  write(bytes: Uint8Array): void {
    if (!this.closed) this.socket.write(asBuffer(bytes))
  }
}

class PoolerProxy implements PgBouncerProxy {
  private server: Server | undefined
  private boundPort = 0
  private readonly pools = new Map<string, Pool>()
  private readonly clients = new Set<ClientConnection>()
  private readonly backends = new Set<Backend>()
  private readonly faults: { preset: PgBouncerFaultPreset; remaining: number }[] = []
  private nextPid = 10_000
  private checkouts = 0
  readonly poolSize: number
  readonly queryWaitTimeoutMs: number
  readonly authType: PgBouncerAuthType
  readonly allowedParameters: Set<string>

  constructor(readonly options: PgBouncerOptions) {
    this.poolSize = options.poolSize ?? 5
    this.queryWaitTimeoutMs = options.queryWaitTimeoutMs ?? 120_000
    this.authType = options.authType ?? "md5"
    if (!Number.isInteger(this.poolSize) || this.poolSize < 1) {
      throw new Error("poolSize must be a positive integer")
    }
    this.allowedParameters = new Set(
      [...TRACKED_STARTUP_PARAMETERS, ...(options.ignoreStartupParameters ?? [])].map((name) =>
        name.toLowerCase(),
      ),
    )
  }

  get port(): number {
    return this.boundPort
  }

  get host(): string {
    return this.options.host ?? "127.0.0.1"
  }

  listen(): Promise<{ host: string; port: number }> {
    if (this.server !== undefined) return Promise.resolve({ host: this.host, port: this.port })
    const server = createServer((socket) => {
      socket.setNoDelay(true)
      const client = new ClientConnection(this, socket, this.nextPid++, randomInt32())
      this.clients.add(client)
      socket.once("close", () => this.clients.delete(client))
    })
    this.server = server
    return new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(this.options.port ?? 0, this.host, () => {
        server.removeListener("error", reject)
        const address = server.address()
        this.boundPort = typeof address === "object" && address !== null ? address.port : 0
        resolve({ host: this.host, port: this.boundPort })
      })
    })
  }

  connectionString(user: string, database = user): string {
    const password = this.options.users[user]
    const auth =
      password === undefined
        ? encodeURIComponent(user)
        : `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
    return `postgres://${auth}@${this.host}:${this.port}/${encodeURIComponent(database)}`
  }

  stats(): PgBouncerStats {
    let active = 0
    let idle = 0
    let waiting = 0
    for (const pool of this.pools.values()) {
      idle += pool.idle.length
      waiting += pool.waiters.length
    }
    for (const backend of this.backends) if (backend.client !== undefined) active++
    return {
      pools: this.pools.size,
      activeBackends: active,
      idleBackends: idle,
      waitingClients: waiting,
      totalCheckouts: this.checkouts,
    }
  }

  fault(preset: PgBouncerFaultPreset, options: { count?: number } = {}): void {
    if (preset !== "query_wait_timeout" && preset !== "server_closed_unexpectedly") {
      throw new Error(`unknown fault preset: ${String(preset)}`)
    }
    this.faults.push({ preset, remaining: options.count ?? 1 })
  }

  clearFaults(): void {
    this.faults.length = 0
  }

  /** Consume one armed fault, if any. */
  takeFault(): PgBouncerFaultPreset | undefined {
    const fault = this.faults[0]
    if (fault === undefined) return undefined
    fault.remaining--
    if (fault.remaining <= 0) this.faults.shift()
    return fault.preset
  }

  async close(): Promise<void> {
    for (const pool of this.pools.values()) {
      for (const waiter of pool.waiters) if (waiter.timer) clearTimeout(waiter.timer)
      pool.waiters.length = 0
    }
    for (const client of this.clients) client.socket.destroy()
    for (const backend of this.backends) backend.socket.destroy()
    const server = this.server
    if (server === undefined) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  pool(user: string, database: string): Pool {
    const key = `${user}\0${database}`
    let pool = this.pools.get(key)
    if (pool === undefined) {
      pool = { user, database, idle: [], total: 0, waiters: [], params: undefined }
      this.pools.set(key, pool)
    }
    return pool
  }

  /** Give `client` a backend from `pool`: an idle one, a new one, or after waiting in line. */
  acquire(pool: Pool, client: ClientConnection, forQuery: boolean): Promise<Backend> {
    return new Promise<Backend>((resolve, reject) => {
      const waiter: Waiter = {
        client,
        resolve: (backend) => {
          if (forQuery) this.checkouts++
          resolve(backend)
        },
        reject,
        timer: undefined,
      }
      if (pool.idle.length > 0 || pool.total < this.poolSize) {
        this.grant(pool, waiter)
        return
      }
      if (this.queryWaitTimeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = pool.waiters.indexOf(waiter)
          if (index >= 0) pool.waiters.splice(index, 1)
          reject(new PgError("53300", "query_wait_timeout"))
        }, this.queryWaitTimeoutMs)
      }
      pool.waiters.push(waiter)
    })
  }

  /** Forget a queued client (it disconnected). */
  abandon(pool: Pool, client: ClientConnection): void {
    const index = pool.waiters.findIndex((waiter) => waiter.client === client)
    if (index < 0) return
    const [waiter] = pool.waiters.splice(index, 1)
    if (waiter?.timer) clearTimeout(waiter.timer)
  }

  private grant(pool: Pool, waiter: Waiter): void {
    if (waiter.timer) clearTimeout(waiter.timer)
    const idle = pool.idle.pop()
    if (idle !== undefined) {
      waiter.resolve(idle)
      return
    }
    pool.total++
    this.openBackend(pool).then(
      (backend) => waiter.resolve(backend),
      (error: PgError) => {
        pool.total--
        waiter.reject(error)
        this.serveWaiters(pool)
      },
    )
  }

  private serveWaiters(pool: Pool): void {
    while (pool.waiters.length > 0 && (pool.idle.length > 0 || pool.total < this.poolSize)) {
      const waiter = pool.waiters.shift()
      if (waiter !== undefined) this.grant(pool, waiter)
    }
  }

  /** A backend whose client is done with it goes back to the pool as it is (no DISCARD ALL). */
  release(backend: Backend): void {
    backend.client = undefined
    if (backend.closed) return
    backend.pool.idle.push(backend)
    this.serveWaiters(backend.pool)
  }

  /** Close a backend whose session state is unknown (a client left mid-transaction). */
  destroy(backend: Backend): void {
    if (backend.closed) return
    backend.closed = true
    backend.client = undefined
    backend.socket.destroy()
    this.backends.delete(backend)
    const pool = backend.pool
    const index = pool.idle.indexOf(backend)
    if (index >= 0) pool.idle.splice(index, 1)
    pool.total--
    this.serveWaiters(pool)
  }

  /** Forward a CancelRequest for the proxy's key to the linked backend's own key. */
  cancel(pid: number, secret: number): void {
    for (const client of this.clients) {
      if (client.pid !== pid || client.secret !== secret) continue
      const backend = client.backend
      if (backend === undefined) return
      const socket = connect({ host: this.options.upstream.host, port: this.options.upstream.port })
      socket.on("error", () => socket.destroy())
      socket.once("connect", () => socket.end(asBuffer(cancelRequest(backend.pid, backend.secret))))
      return
    }
  }

  /** Open and log in a new upstream connection; resolves once it reports ReadyForQuery. */
  private openBackend(pool: Pool): Promise<Backend> {
    const { host, port } = this.options.upstream
    const password = this.options.upstream.password ?? this.options.users[pool.user]
    const socket = connect({ host, port })
    socket.setNoDelay(true)
    const backend = new Backend(socket, pool)
    this.backends.add(backend)
    return new Promise<Backend>((resolve, reject) => {
      let ready = false
      let scram: ScramClient | undefined
      const fail = (error: PgError) => {
        if (ready) return
        ready = true
        backend.closed = true
        this.backends.delete(backend)
        socket.destroy()
        reject(error)
      }
      const needPassword = (): string => {
        if (password === undefined) {
          throw new PgError(
            "08P01",
            `no password available to log in to the server as "${pool.user}"`,
          )
        }
        return password
      }
      const loginMessage = (msg: Message): void => {
        const view = new DataView(msg.body.buffer, msg.body.byteOffset, msg.body.length)
        switch (msg.type) {
          case "R": {
            const code = view.getInt32(0)
            const data = decodeText(msg.body.subarray(4))
            if (code === 0) return
            if (code === 3) {
              backend.write(passwordMessage(needPassword()))
              return
            }
            if (code === 5) {
              const salt = msg.body.subarray(4, 8)
              backend.write(passwordMessage(md5Password(pool.user, needPassword(), salt)))
              return
            }
            if (code === 10) {
              const mechanisms = data.split("\0").filter(Boolean)
              if (!mechanisms.includes("SCRAM-SHA-256")) {
                throw new PgError(
                  "08P01",
                  `unsupported server SASL mechanisms: ${mechanisms.join(", ")}`,
                )
              }
              scram = new ScramClient(needPassword())
              backend.write(saslInitialResponse("SCRAM-SHA-256", scram.first()))
              return
            }
            if (code === 11 && scram) {
              backend.write(saslResponse(scram.final(data)))
              return
            }
            if (code === 12 && scram) {
              scram.verify(data)
              return
            }
            throw new PgError("08P01", `unsupported server authentication method: ${code}`)
          }
          case "S": {
            const [name, next] = readCString(msg.body, 0)
            const [value] = readCString(msg.body, next)
            backend.params.set(name, value)
            return
          }
          case "K":
            backend.pid = view.getInt32(0)
            backend.secret = view.getInt32(4)
            return
          case "E": {
            const fields = parseFields(msg.body)
            throw new PgError(fields.C ?? "08P01", fields.M ?? "server login failed")
          }
          case "Z":
            ready = true
            backend.txStatus = String.fromCharCode(msg.body[0] ?? 73)
            socket.removeListener("data", onLoginData)
            socket.on("data", (chunk: Buffer) => this.onBackendData(backend, chunk))
            if (backend.reader.buffered > 0) this.onBackendData(backend, new Uint8Array(0))
            resolve(backend)
            return
          default:
            return
        }
      }
      const onLoginData = (chunk: Buffer) => {
        try {
          backend.reader.push(chunk)
          for (let msg = backend.reader.readMessage(); msg; msg = backend.reader.readMessage()) {
            loginMessage(msg)
            if (ready) return
          }
        } catch (error) {
          fail(
            error instanceof PgError
              ? error
              : new PgError("08P01", `server login failed: ${(error as Error).message}`),
          )
        }
      }
      socket.on("data", onLoginData)
      socket.on("error", (error) => {
        fail(new PgError("08P01", `server connection failed: ${error.message}`))
      })
      socket.on("close", () => {
        if (!ready) fail(new PgError("08P01", "server closed the connection during login"))
        else this.onBackendClosed(backend)
      })
      socket.once("connect", () => {
        backend.write(startupMessage({ user: pool.user, database: pool.database }))
      })
    })
  }

  private onBackendData(backend: Backend, chunk: Uint8Array): void {
    if (chunk.length > 0) backend.reader.push(chunk)
    for (let msg = backend.reader.readMessage(); msg; msg = backend.reader.readMessage()) {
      const client = backend.client
      if (msg.type === "S") {
        const [name, next] = readCString(msg.body, 0)
        backend.params.set(name, readCString(msg.body, next)[0])
      }
      if (client === undefined) {
        // An idle backend reporting a fatal error is gone; anything else is dropped.
        if (msg.type === "E" && parseFields(msg.body).S === "FATAL") this.destroy(backend)
        continue
      }
      client.write(msg.raw)
      if (msg.type === "Z") {
        backend.txStatus = String.fromCharCode(msg.body[0] ?? 73)
        client.onReadyForQuery(backend)
      }
    }
  }

  private onBackendClosed(backend: Backend): void {
    const client = backend.client
    const wasClosed = backend.closed
    this.destroy(backend)
    if (!wasClosed && client !== undefined) {
      client.fatal(new PgError("08P01", "server conn crashed?"))
    }
  }
}

type ClientState = "startup" | "auth" | "ready" | "closed"

/** One client connection to the proxy. */
class ClientConnection {
  private readonly reader = new FrameReader()
  private state: ClientState = "startup"
  private pumping = false
  private user = ""
  private pool: Pool | undefined
  private md5Salt: Uint8Array | undefined
  private scram: ScramServer | undefined
  private scramStep = 0
  /** Frames received while no backend is linked, sent when one is. */
  private outbound: Uint8Array[] = []
  private acquiring = false
  /** ReadyForQuery messages still owed for Query/Sync/FunctionCall frames sent upstream. */
  private expected = 0
  backend: Backend | undefined

  constructor(
    private readonly proxy: PoolerProxy,
    readonly socket: Socket,
    readonly pid: number,
    readonly secret: number,
  ) {
    socket.on("data", (chunk: Buffer) => {
      this.reader.push(chunk)
      void this.pump()
    })
    socket.on("error", () => socket.destroy())
    socket.on("close", () => this.onClose())
  }

  write(bytes: Uint8Array): void {
    if (this.state !== "closed" && !this.socket.destroyed) this.socket.write(asBuffer(bytes))
  }

  fatal(error: PgError): void {
    if (this.state === "closed") return
    this.write(errorResponse("FATAL", error.code, error.message))
    this.socket.end()
    this.onClose()
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.state !== "closed") {
        if (this.state === "startup") {
          const packet = this.reader.readStartup()
          if (packet === undefined) break
          await this.onStartup(packet)
        } else {
          const msg = this.reader.readMessage()
          if (msg === undefined) break
          if (this.state === "auth") await this.onAuth(msg)
          else this.onQueryFrame(msg)
        }
      }
    } catch (error) {
      this.fatal(error instanceof PgError ? error : new PgError("08P01", (error as Error).message))
    } finally {
      this.pumping = false
    }
  }

  private async onStartup(packet: StartupPacket): Promise<void> {
    switch (packet.kind) {
      case "ssl":
      case "gssenc":
        this.write(new TextEncoder().encode("N"))
        return
      case "cancel":
        this.proxy.cancel(packet.pid, packet.secret)
        this.state = "closed"
        this.socket.end()
        return
      case "unknown":
        throw new PgError("08P01", "unsupported protocol version")
      case "startup":
        break
    }
    if (packet.version !== PROTOCOL_VERSION_3) {
      throw new PgError("08P01", "unsupported protocol version")
    }
    for (const name of Object.keys(packet.params)) {
      if (!this.proxy.allowedParameters.has(name.toLowerCase())) {
        throw new PgError("08P01", `unsupported startup parameter: ${name}`)
      }
    }
    const user = packet.params.user
    if (user === undefined || user === "") throw new PgError("08P01", "no username supplied")
    this.user = user
    this.pool = this.proxy.pool(user, packet.params.database || user)
    this.state = "auth"
    switch (this.proxy.authType) {
      case "trust":
        if (this.password() === undefined) throw this.authFailed()
        this.state = "ready"
        await this.finishLogin()
        return
      case "plain":
        this.write(authenticationCleartext())
        return
      case "md5":
        this.md5Salt = randomSalt()
        this.write(authenticationMd5(this.md5Salt))
        return
      case "scram-sha-256":
        this.scram = new ScramServer(this.password())
        this.write(authenticationSasl(["SCRAM-SHA-256"]))
        return
    }
  }

  private password(): string | undefined {
    return Object.hasOwn(this.proxy.options.users, this.user)
      ? this.proxy.options.users[this.user]
      : undefined
  }

  private authFailed(): PgError {
    return new PgError("28P01", `password authentication failed for user "${this.user}"`)
  }

  private async onAuth(msg: Message): Promise<void> {
    if (msg.type !== "p") throw new PgError("08P01", "expected password packet")
    const password = this.password()
    if (this.proxy.authType === "scram-sha-256" && this.scram) {
      if (this.scramStep === 0) {
        const [mechanism, offset] = readCString(msg.body, 0)
        if (mechanism !== "SCRAM-SHA-256") throw this.authFailed()
        const length = new DataView(msg.body.buffer, msg.body.byteOffset).getInt32(offset)
        const data = decodeText(msg.body.subarray(offset + 4, offset + 4 + length))
        this.scramStep = 1
        this.write(authenticationSaslContinue(this.scram.first(data)))
        return
      }
      const final = this.scram.final(decodeText(msg.body))
      if (final === undefined || password === undefined) throw this.authFailed()
      this.write(authenticationSaslFinal(final))
    } else {
      const [given] = readCString(msg.body, 0)
      const expected =
        password === undefined
          ? undefined
          : this.proxy.authType === "md5" && this.md5Salt
            ? md5Password(this.user, password, this.md5Salt)
            : password
      if (expected === undefined || given !== expected) throw this.authFailed()
    }
    this.state = "ready"
    await this.finishLogin()
  }

  /** AuthenticationOk, the server's ParameterStatus set, BackendKeyData, ReadyForQuery('I'). */
  private async finishLogin(): Promise<void> {
    const pool = this.pool
    if (pool === undefined) return
    if (pool.params === undefined) {
      // Like PgBouncer, learn the server's parameters from a real backend on first login.
      const backend = await this.proxy.acquire(pool, this, false)
      pool.params ??= new Map(backend.params)
      this.proxy.release(backend)
    }
    if (this.state === "closed") return
    const out = [authenticationOk()]
    for (const [name, value] of pool.params ?? []) out.push(parameterStatus(name, value))
    out.push(backendKeyData(this.pid, this.secret), readyForQuery("I"))
    for (const bytes of out) this.write(bytes)
  }

  private onQueryFrame(msg: Message): void {
    if (msg.type === "X") {
      this.state = "closed"
      this.socket.end()
      this.onClose()
      return
    }
    if (msg.type === "Q" || msg.type === "S" || msg.type === "F") this.expected++
    if (this.backend !== undefined) {
      this.backend.write(msg.raw)
      return
    }
    this.outbound.push(msg.raw)
    if (!this.acquiring) this.requestBackend()
  }

  private requestBackend(): void {
    const pool = this.pool
    if (pool === undefined) return
    const fault = this.proxy.takeFault()
    if (fault === "query_wait_timeout") {
      this.fatal(new PgError("53300", "query_wait_timeout"))
      return
    }
    this.acquiring = true
    this.proxy.acquire(pool, this, true).then(
      (backend) => {
        this.acquiring = false
        if (this.state === "closed") {
          this.proxy.release(backend)
          return
        }
        if (fault === "server_closed_unexpectedly") {
          this.proxy.destroy(backend)
          this.fatal(new PgError("57P01", "server closed the connection unexpectedly"))
          return
        }
        this.backend = backend
        backend.client = this
        const frames = this.outbound
        this.outbound = []
        for (const frame of frames) backend.write(frame)
      },
      (error: PgError) => {
        this.acquiring = false
        this.fatal(error)
      },
    )
  }

  /** The linked backend sent ReadyForQuery: release it once nothing is owed and no tx is open. */
  onReadyForQuery(backend: Backend): void {
    if (this.expected > 0) this.expected--
    if (this.expected === 0 && backend.txStatus === "I") {
      this.backend = undefined
      this.proxy.release(backend)
      if (this.outbound.length > 0 && !this.acquiring) this.requestBackend()
    }
  }

  private onClose(): void {
    if (this.state === "closed" && this.backend === undefined && !this.acquiring) {
      this.state = "closed"
      return
    }
    this.state = "closed"
    const backend = this.backend
    this.backend = undefined
    // A backend still linked has a query or transaction in flight: its state is unknown.
    if (backend !== undefined) this.proxy.destroy(backend)
    if (this.pool !== undefined) this.proxy.abandon(this.pool, this)
  }
}

/** Create a proxy; call `listen()` to bind it. */
export const createPgBouncerProxy = (options: PgBouncerOptions): PgBouncerProxy =>
  new PoolerProxy(options)

/** Create a proxy and resolve once it is listening on loopback (or `options.host`). */
export const startPgBouncerEmulator = async (
  options: PgBouncerOptions,
): Promise<PgBouncerEmulator> => {
  const proxy = createPgBouncerProxy(options)
  await proxy.listen()
  return proxy
}

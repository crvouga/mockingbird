import type { UpstreamOptions } from "@crvouga/mockingbird-service"
import { type Clock, createClock, restoreClock } from "@crvouga/mockingbird-service"
import type { InProcessRuntime } from "./in-process.js"
import { base64ToBytes, bytesToBase64, snapshotParticipant } from "./participants.js"

/** One client of a wire protocol, as byte streams. */
export type FleetConnection = {
  /** Bytes from the client. Its end is the client hanging up. */
  readable: ReadableStream<Uint8Array>
  /** Bytes to the client. */
  writable: WritableStream<Uint8Array>
}

type CreateContext = { fetch: typeof globalThis.fetch; upstream?: UpstreamOptions }
type Emulator = {
  /** The emulator package's version. Archives are only imported into the version that wrote them. */
  version: string
}

/**
 * An HTTP emulator whose code is loaded on first use:
 *
 * ```ts
 * stripe: httpEmulator({
 *   version: "1.4.0",
 *   load: () => import("@crvouga/mockingbird-service-stripe"),
 * })
 * ```
 *
 * Its webhooks go through the fleet's `fetch`, when it has one. Time-travel checkpoints after
 * every write are off, since each keeps a copy of the namespace in memory; turn them on with
 * `options: { adminControls: { checkpointMutations: true } }`.
 */
export function httpEmulator<R extends InProcessRuntime>(
  given: Emulator & {
    load(): Promise<{ createRuntime(options?: never): R }>
    /** More `createRuntime` options. */
    options?: Record<string, unknown> & { adminControls?: Record<string, unknown> }
  },
) {
  return {
    version: given.version,
    async create({ fetch, upstream }: CreateContext): Promise<R> {
      const { createRuntime } = await given.load()
      const runtime = createRuntime({
        ...given.options,
        ...(upstream ? { upstream } : {}),
        adminControls: { checkpointMutations: false, ...given.options?.adminControls },
      } as never)
      const hub = runtime.webhooks as
        | { setTransportPolicy?(send: (request: Request) => Promise<Response>): void }
        | undefined
      if (fetch !== globalThis.fetch) hub?.setTransportPolicy?.((request) => fetch(request))
      return runtime
    },
  }
}

type Admin = { fetch(request: Request): Promise<Response> }
type Encoded = { encode(): Uint8Array }

/** The namespace was resolved to a database already; the engine's admin API must not open another. */
const withoutNamespace = (request: Request): Request => {
  const url = new URL(request.url)
  url.searchParams.delete("namespace")
  const plain = new Request(url, request)
  plain.headers.delete("x-mockingbird-namespace")
  return plain
}
const namespaceOf = (request: Request): string =>
  new URL(request.url).searchParams.get("namespace") ??
  request.headers.get("x-mockingbird-namespace") ??
  "default"

const clockAt = (state?: { now: number; frozen: boolean }): Clock => {
  const clock = createClock()
  if (state) restoreClock(clock, state)
  return clock
}
const isClock = (value: unknown): value is { now: number; frozen: boolean } => {
  const clock = value as { now?: unknown; frozen?: unknown } | undefined
  return (
    typeof clock === "object" && Number.isFinite(clock?.now) && typeof clock?.frozen === "boolean"
  )
}

/** Engines behind the admin API: `/__admin/clock` is the namespace's, the rest is the engine's. */
const answering = <T extends InProcessRuntime>(
  participant: T,
  answer: (request: Request, namespace: string) => Promise<Response>,
): T => {
  const { fetch } = participant
  return Object.assign(participant, {
    namespaceOf,
    async fetch(request: Request): Promise<Response> {
      const namespace = namespaceOf(request)
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(namespace))
        return Response.json({ error: "invalid namespace" }, { status: 400 })
      const { pathname } = new URL(request.url)
      if (pathname === "/__admin/clock") return fetch(request)
      return answer(request, namespace)
    },
  })
}

type PostgresServer = {
  accept(connection: FleetConnection): Promise<void>
  databaseNames(): readonly string[]
  getDatabase(name: string): { close(): void }
  readonly database: object
  snapshotAll(): Map<string, Encoded>
  restoreAll(points: ReadonlyMap<string, never>): void
  faultState(): object
  fault(faults: object): void
  close(): Promise<void>
}

/**
 * PostgreSQL, loaded on first use. SQL over the wire protocol goes through `fleet.connect`, and
 * over HTTP through `POST /__admin/sql/query`. The clock runs; `/__admin/clock` moves it.
 * Resetting or restoring it closes its connections.
 *
 * ```ts
 * postgres: postgresEmulator({
 *   version: "1.4.0",
 *   load: async () => ({
 *     ...(await import("@crvouga/mockingbird-service-postgres")),
 *     ...(await import("@crvouga/mockingbird-service-postgres/transport")),
 *     ...(await import("@crvouga/mockingbird-service-postgres/admin")),
 *   }),
 * })
 * ```
 */
export function postgresEmulator(
  given: Emulator & {
    load(): Promise<{
      Database: new (options: { now: () => Date }) => object
      Snapshot: { decode(bytes: Uint8Array): object }
      openWireServer(options: never): PostgresServer
      createAdmin(options: never): Admin
    }>
    /** More `openWireServer` options, such as `password` or `databaseName`. */
    options?: Record<string, unknown>
  },
) {
  return {
    version: given.version,
    protocol: "postgres" as const,
    async create(): Promise<InProcessRuntime> {
      const module = await given.load()
      const open = (clock: Clock, databases?: ReadonlyMap<string, object>) => {
        const now = () => new Date(clock.now())
        const server = module.openWireServer({
          ...given.options,
          database: new module.Database({ now }),
          allowDatabaseSelection: true,
        } as never)
        if (databases) {
          server.restoreAll(databases as ReadonlyMap<string, never>)
          // A database opened from a snapshot stands still at the instant it was taken.
          for (const name of server.databaseNames())
            Object.assign(server.getDatabase(name), { now })
        }
        return { server, clock, admin: module.createAdmin({ database: server.database } as never) }
      }
      const participant = snapshotParticipant({
        create: () => open(clockAt()),
        snapshot: ({ server, clock }) => ({
          databases: server.snapshotAll() as ReadonlyMap<string, Encoded>,
          clock: clock.state(),
          faults: server.faultState(),
        }),
        encode: (_value, { databases, clock, faults }) => ({
          format: "mockingbird.postgres/v1",
          databases: [...databases].map(([name, point]) => ({
            name,
            bytes: bytesToBase64(point.encode()),
          })),
          clock: { now: clock.now, frozen: clock.frozen },
          faults,
        }),
        decode: (_value, document) => {
          const doc = document as {
            format?: unknown
            databases?: { name?: unknown; bytes?: unknown }[]
            clock?: unknown
            faults?: object
          }
          if (
            doc?.format !== "mockingbird.postgres/v1" ||
            !Array.isArray(doc.databases) ||
            !doc.databases.length ||
            !isClock(doc.clock)
          )
            throw new Error("incompatible Postgres state")
          const databases = new Map<string, Encoded>()
          for (const { name, bytes } of doc.databases) {
            if (typeof name !== "string" || typeof bytes !== "string")
              throw new Error("incompatible Postgres state")
            databases.set(name, module.Snapshot.decode(base64ToBytes(bytes)) as Encoded)
          }
          return { databases, clock: { ...doc.clock, offsetMs: 0 }, faults: doc.faults ?? {} }
        },
        restore: (_value, { databases, clock, faults }) => {
          const value = open(clockAt(clock), databases)
          value.server.fault(faults)
          return value
        },
        clock: ({ clock }) => clock,
        dispose: ({ server }) => {
          void server.close()
          for (const name of server.databaseNames()) server.getDatabase(name).close()
        },
      })
      return Object.assign(
        answering(participant, (request, namespace) =>
          participant.value(namespace).admin.fetch(withoutNamespace(request)),
        ),
        {
          accept: (connection: FleetConnection, namespace: string) =>
            participant.value(namespace).server.accept(connection),
        },
      )
    },
  }
}

/** SQLite, loaded on first use. SQL goes over HTTP, through `POST /__admin/sql/query`. */
export function sqliteEmulator(
  given: Emulator & {
    load(): Promise<{
      Database: new (options: { now: () => Date }) => { snapshot(): Encoded; close(): void }
      Snapshot: {
        decode(bytes: Uint8Array): {
          openWithClock(now: () => Date): { snapshot(): Encoded; close(): void }
        }
      }
      createAdmin(options: never): Admin
    }>
  },
) {
  return {
    version: given.version,
    async create(): Promise<InProcessRuntime> {
      const module = await given.load()
      const around = (clock: Clock, database: { snapshot(): Encoded; close(): void }) => ({
        database,
        clock,
        admin: module.createAdmin({ database } as never),
      })
      const participant = snapshotParticipant({
        create: () => {
          const clock = clockAt()
          return around(clock, new module.Database({ now: () => new Date(clock.now()) }))
        },
        snapshot: ({ database, clock }) => ({ point: database.snapshot(), clock: clock.state() }),
        encode: (_value, { point, clock }) => ({
          format: "mockingbird.sqlite/v1",
          bytes: bytesToBase64(point.encode()),
          clock: { now: clock.now, frozen: clock.frozen },
        }),
        decode: (_value, document) => {
          const doc = document as { format?: unknown; bytes?: unknown; clock?: unknown }
          if (
            doc?.format !== "mockingbird.sqlite/v1" ||
            typeof doc.bytes !== "string" ||
            !isClock(doc.clock)
          )
            throw new Error("incompatible SQLite state")
          const point = module.Snapshot.decode(base64ToBytes(doc.bytes))
          return {
            point: point as typeof point & Encoded,
            clock: { ...doc.clock, offsetMs: 0 },
          }
        },
        restore: (_value, { point, clock: state }) => {
          const clock = clockAt(state)
          const opener = point as unknown as {
            openWithClock(now: () => Date): { snapshot(): Encoded; close(): void }
          }
          return around(
            clock,
            opener.openWithClock(() => new Date(clock.now())),
          )
        },
        clock: ({ clock }) => clock,
        dispose: ({ database }) => database.close(),
      })
      return answering(participant, (request, namespace) =>
        participant.value(namespace).admin.fetch(withoutNamespace(request)),
      )
    },
  }
}

type RedisEngine = {
  clock: Clock
  close(): void
  snapshot(options?: { live?: boolean }): object
  exportSnapshot(point: unknown): unknown
  importSnapshot(document: unknown): object
  restore(point: unknown): void
  client(): { call(name: string, ...args: string[]): Promise<unknown>; quit(): Promise<unknown> }
}

/**
 * Redis, loaded on first use. RESP goes through `fleet.connect`; over HTTP it takes one command as
 * a JSON array, as Upstash's REST API does: `POST /` with `["SET", "key", "value"]`.
 *
 * ```ts
 * redis: redisEmulator({
 *   version: "1.4.0",
 *   load: async () => ({
 *     ...(await import("@crvouga/mockingbird-service-redis")),
 *     ...(await import("@crvouga/mockingbird-service-redis/transport")),
 *   }),
 * })
 * ```
 */
export function redisEmulator(
  given: Emulator & {
    load(): Promise<{
      createRedis(options?: never): RedisEngine
      createRespServer(redis: never): {
        accept(connection: FleetConnection): Promise<void>
        close(): Promise<void>
      }
    }>
    /** `createRedis` options, such as `maxmemory`. */
    options?: Record<string, unknown>
  },
) {
  return {
    version: given.version,
    protocol: "redis" as const,
    async create(): Promise<InProcessRuntime> {
      const module = await given.load()
      const open = () => {
        const redis = module.createRedis({ ...given.options } as never)
        return { redis, server: module.createRespServer(redis as never) }
      }
      const participant = snapshotParticipant({
        create: open,
        snapshot: ({ redis }, options) => redis.snapshot(options),
        encode: ({ redis }, point) => redis.exportSnapshot(point),
        // The engine that decodes a point is the one that can restore it, and a fresh one is
        // never busy with a blocked command.
        decode: (_value, document) => {
          const next = open()
          try {
            return { next, point: next.redis.importSnapshot(document) }
          } catch (error) {
            next.redis.close()
            throw error
          }
        },
        restore: (_value, decoded) => {
          const { next, point } = decoded as { next: ReturnType<typeof open>; point: object }
          next.redis.restore(point)
          return next
        },
        clock: ({ redis }) => redis.clock,
        dispose: ({ server }) => void server.close(),
      })
      const answer = async (request: Request, namespace: string): Promise<Response> => {
        const { pathname } = new URL(request.url)
        if (pathname === "/__admin/health") return Response.json({ status: "ok", service: "redis" })
        if (pathname === "/__admin/reset" && request.method === "POST") {
          await participant.reset(namespace)
          return Response.json({ status: "ok" })
        }
        const command: unknown =
          request.method === "POST" ? await request.json().catch(() => undefined) : undefined
        if (!Array.isArray(command) || command.length === 0)
          return Response.json(
            { error: 'POST one command as a JSON array, such as ["SET", "key", "value"]' },
            { status: 400 },
          )
        const client = participant.value(namespace).redis.client()
        try {
          const [name, ...args] = command.map(String) as [string, ...string[]]
          return Response.json({ result: (await client.call(name, ...args)) ?? null })
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : String(error) },
            { status: 400 },
          )
        } finally {
          await client.quit().catch(() => {})
        }
      }
      return Object.assign(answering(participant, answer), {
        accept: (connection: FleetConnection, namespace: string) =>
          participant.value(namespace).server.accept(connection),
      })
    },
  }
}

type Socket = {
  binaryType?: string
  send(data: Uint8Array<ArrayBuffer>): void
  close(code?: number, reason?: string): void
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void
  addEventListener(type: "close" | "error", listener: () => void): void
}

/** An open WebSocket as a {@link FleetConnection}: how TCP reaches a host that only takes HTTP. */
export function webSocketConnection(socket: Socket): FleetConnection {
  let open = true
  const close = (code: number, reason: string) => {
    try {
      socket.close(code, reason)
    } catch {
      // Already closed.
    }
  }
  try {
    socket.binaryType = "arraybuffer"
  } catch {
    // Some runtimes only ever deliver ArrayBuffers.
  }
  return {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        const end = () => {
          if (open) controller.close()
          open = false
        }
        socket.addEventListener("message", ({ data }) => {
          if (!open) return
          if (typeof data === "string") controller.enqueue(new TextEncoder().encode(data))
          else if (data instanceof ArrayBuffer) controller.enqueue(new Uint8Array(data))
          else close(1003, "send binary messages")
        })
        socket.addEventListener("close", end)
        socket.addEventListener("error", end)
      },
      cancel() {
        open = false
        close(1000, "")
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write: (bytes) => socket.send(bytes as Uint8Array<ArrayBuffer>),
      close: () => close(1000, ""),
      abort: () => close(1011, "the emulator closed the connection"),
    }),
  }
}

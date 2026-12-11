import { webSocketConnection } from "./connection.js"
import { createFleet, type InProcessFleetOptions, type InProcessService } from "./in-process.js"
import type { FleetPersistence, FleetStorage } from "./persistence.js"

/** The part of a SQLite-backed Durable Object's `ctx.storage` used here. */
export type DurableStorage = {
  sql: {
    exec(query: string, ...bindings: (string | number | ArrayBuffer)[]): Iterable<unknown>
  }
  transactionSync<T>(work: () => T): T
  setAlarm(time: number): Promise<void>
  deleteAlarm(): Promise<void>
  deleteAll(): Promise<void>
}
/** The part of a Durable Object's `ctx` used here. */
export type DurableContext = {
  storage: DurableStorage
  waitUntil(work: Promise<unknown>): void
}

/** Well under the largest row SQLite storage takes, and cheap to hold twice while copying. */
const CHUNK_BYTES = 1024 * 1024

/** Fleet storage in a Durable Object's own SQLite database. */
export function durableObjectStorage(storage: Pick<DurableStorage, "sql" | "transactionSync">) {
  // Created when used, not once: `deleteAll` drops it.
  const exec = (query: string, ...bindings: (string | number | ArrayBuffer)[]) => {
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS mockingbird_fleet (name TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (name, part))",
    )
    return [...storage.sql.exec(query, ...bindings)]
  }
  return {
    list: () =>
      (exec("SELECT DISTINCT name FROM mockingbird_fleet") as { name: string }[]).map(
        ({ name }) => name,
      ),
    read(name) {
      const parts = (
        exec("SELECT bytes FROM mockingbird_fleet WHERE name = ? ORDER BY part", name) as {
          bytes: ArrayBuffer
        }[]
      ).map(({ bytes }) => new Uint8Array(bytes))
      if (parts.length === 0) return undefined
      const whole = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
      let offset = 0
      for (const part of parts) {
        whole.set(part, offset)
        offset += part.length
      }
      return whole
    },
    write(name, bytes) {
      storage.transactionSync(() => {
        exec("DELETE FROM mockingbird_fleet WHERE name = ?", name)
        for (let part = 0; part === 0 || part * CHUNK_BYTES < bytes.length; part++)
          exec(
            "INSERT INTO mockingbird_fleet VALUES (?, ?, ?)",
            name,
            part,
            bytes.slice(part * CHUNK_BYTES, (part + 1) * CHUNK_BYTES).buffer as ArrayBuffer,
          )
      })
    },
    delete(name) {
      exec("DELETE FROM mockingbird_fleet WHERE name = ?", name)
    },
  } satisfies FleetStorage
}

/** Set by {@link routeToFleet} on the request a Durable Object receives. */
const SERVICE_HEADER = "x-mockingbird-service"
const KEY_HEADER = "x-mockingbird-key"
const ORIGIN_HEADER = "x-mockingbird-origin"

const problem = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { type: "mockingbird_fleet", message } }, { status, headers })

export type FleetRoute = {
  /** Names the Durable Object: `namespace.getByName(id)`. Derived from a hash of the key. */
  id: string
  /** The emulator asked for; undefined for the fleet's own controls. */
  service: string | undefined
  /** What to pass to the object's `fetch`. */
  request: Request
}

/**
 * Find whose emulator a request is for. Whoever sends the same key reaches the same state, so
 * there is nothing to sign up for: the caller makes one up and treats it like a password.
 *
 * | Header | |
 * | --- | --- |
 * | `x-mockingbird-service` | Which emulator. |
 * | `x-mockingbird-key` | Whose state. |
 * | `x-mockingbird-origin` | Optional: where a proxy is reached, so links an emulator prints point there. |
 *
 * Answers the route, or the error to send back. The key itself goes no further.
 */
export async function routeToFleet(
  request: Request,
  options: {
    /** The emulators on offer. */
    services: Iterable<string>
    /**
     * `"service"` (the default) gives each emulator of a key an object, and a 128 MB isolate, of
     * its own. `"key"` runs all of a key's emulators in one object, which is what makes the fleet
     * controls (`/__admin/fleet/…`: reset, snapshot and clock over all of them) possible.
     */
    objectPer?: "service" | "key"
    /** Other names for the headers. */
    headers?: { service?: string; key?: string; origin?: string }
    /** What a key must look like. Default: 16 to 128 letters, digits, `_`, `.` or `-`. */
    keyPattern?: RegExp
  },
): Promise<FleetRoute | Response> {
  const names = { service: SERVICE_HEADER, key: KEY_HEADER, origin: ORIGIN_HEADER }
  for (const name of ["service", "key", "origin"] as const)
    names[name] = options.headers?.[name] ?? names[name]
  const perKey = options.objectPer === "key"
  const service = request.headers.get(names.service) ?? undefined
  const { pathname } = new URL(request.url)
  if (service === undefined) {
    if (!perKey || !pathname.startsWith("/__admin/"))
      return problem(400, `name an emulator in the ${names.service} header`)
  } else if (![...options.services].includes(service))
    return problem(404, `there is no emulator named ${JSON.stringify(service)}`)
  const key = request.headers.get(names.key) ?? ""
  if (!(options.keyPattern ?? /^[A-Za-z0-9_.-]{16,128}$/).test(key))
    return problem(
      401,
      `send a key nobody could guess in the ${names.key} header: 16 to 128 letters, digits or _.-`,
    )
  const hash = [
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")

  const url = new URL(request.url)
  const headers = new Headers(request.headers)
  const origin = headers.get(names.origin)
  if (origin && URL.canParse(origin)) {
    const { protocol, hostname, port } = new URL(origin)
    if (protocol === "http:" || protocol === "https:") {
      url.protocol = protocol
      url.hostname = hostname
      url.port = port
    }
  }
  // What the host added says where the proxy is, not where the emulator is.
  for (const name of [...headers.keys()])
    if (name.startsWith("cf-") || name.startsWith("x-forwarded-") || name === "x-real-ip")
      headers.delete(name)
  for (const name of [...Object.values(names), SERVICE_HEADER, KEY_HEADER, ORIGIN_HEADER])
    headers.delete(name)
  headers.set("host", url.host)
  if (service !== undefined) headers.set(SERVICE_HEADER, service)
  return {
    id: perKey || service === undefined ? hash : `${hash}/${service}`,
    service,
    request: new Request(url, new Request(request, { headers, redirect: "manual" })),
  }
}

export type DurableFleetOptions<S extends Record<string, InProcessService>> = Omit<
  InProcessFleetOptions<S>,
  "persistence"
> & {
  persistence?: Omit<FleetPersistence, "storage" | "waitUntil">
  /** Delete everything after this long without use. Default 7 days; 0 keeps it for good. */
  idleMs?: number
  /** Longest an emulator may take to start answering, simulated latency included. Default 60 s. */
  answerMs?: number
  /** WebSocket connections at once. Default 64. */
  maxConnections?: number
  /** Close a connection nothing has passed over for this long; an open one is billed. Default 30 min. */
  connectionIdleMs?: number
}

type ServerSocket = Parameters<typeof webSocketConnection>[0] & { accept(): void }
declare const WebSocketPair: new () => { 0: unknown; 1: ServerSocket }

const HOUR_MS = 3_600_000

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * A fleet in a Durable Object: emulators load when first used, their state survives the object
 * being evicted or redeployed, wire protocols arrive over WebSockets, and an object nobody uses
 * deletes itself.
 *
 * ```ts
 * export class Emulators extends DurableObject<Env> {
 *   fleet = createDurableFleet(this.ctx, { services })
 *   fetch(request: Request) { return this.fleet.fetch(request) }
 *   alarm() { return this.fleet.alarm() }
 * }
 * export default {
 *   async fetch(request: Request, env: Env) {
 *     const route = await routeToFleet(request, { services: Object.keys(services) })
 *     return route instanceof Response
 *       ? route
 *       : env.EMULATORS.getByName(route.id).fetch(route.request)
 *   },
 * }
 * ```
 */
export function createDurableFleet<S extends Record<string, InProcessService>>(
  ctx: DurableContext,
  options: DurableFleetOptions<S>,
) {
  const {
    persistence,
    idleMs = 7 * 24 * HOUR_MS,
    answerMs = 60_000,
    maxConnections = 64,
    connectionIdleMs = 30 * 60_000,
    ...fleetOptions
  } = options
  const open = () =>
    createFleet<S>({
      ...(fleetOptions as InProcessFleetOptions<S>),
      persistence: {
        ...persistence,
        storage: durableObjectStorage(ctx.storage),
        waitUntil: (work) => ctx.waitUntil(work),
      },
    })
  let fleet = open()
  let usedAt = 0
  let alarmMovedAt = 0
  let connections = 0
  /** Deletion in progress, which requests wait for. */
  let expiring: Promise<void> | undefined

  /** Put off deletion. Being an hour early is fine, and each write is billed. */
  const used = async () => {
    usedAt = Date.now()
    if (idleMs === 0 || usedAt - alarmMovedAt < Math.min(HOUR_MS, idleMs / 24)) return
    alarmMovedAt = usedAt
    await ctx.storage.setAlarm(usedAt + idleMs)
  }

  const connect = (service: string, namespace: string): Response => {
    const protocol = fleetOptions.services[service]?.protocol ?? "http"
    if (protocol === "http")
      return problem(400, `${service} is an HTTP emulator; it does not take WebSockets`)
    if (connections >= maxConnections)
      return problem(429, `at most ${maxConnections} connections at once`)
    const { 0: theirs, 1: ours } = new WebSocketPair()
    ours.accept()
    connections++
    let idle: ReturnType<typeof setTimeout> | undefined
    const close = (code: number, reason: string) => {
      try {
        ours.close(code, reason)
      } catch {
        // Already closed.
      }
    }
    const active = () => {
      void used().catch(() => {})
      clearTimeout(idle)
      idle = setTimeout(() => close(1001, "idle"), connectionIdleMs)
    }
    active()
    ours.addEventListener("message", active)
    void fleet
      .connect(service, webSocketConnection(ours), { namespace })
      .then(
        () => close(1000, ""),
        (error: unknown) =>
          // A reason is at most 123 bytes.
          close(
            1011,
            reasonOf(error)
              .replace(/[^ -~]/g, "?")
              .slice(0, 100),
          ),
      )
      .finally(() => {
        connections--
        clearTimeout(idle)
      })
    return new Response(null, { status: 101, webSocket: theirs } as ResponseInit)
  }

  const answer = async (service: string, incoming: Request): Promise<Response> => {
    const abandoned = new AbortController()
    const response = fleet.fetch(
      service,
      new Request(incoming, { signal: AbortSignal.any([incoming.signal, abandoned.signal]) }),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), answerMs)
    })
    try {
      const first = await Promise.race([response, late])
      if (first) return first
      abandoned.abort()
      // What it answers later has no reader, and unread would hold up every fleet control.
      void response.then(({ body }) => body?.cancel()).catch(() => {})
      return problem(504, `${service} did not answer within ${answerMs} ms`)
    } catch (error) {
      // In process, this is how an emulator told to drop the connection does it.
      return problem(502, `${service} dropped the connection: ${reasonOf(error)}`)
    } finally {
      // A timer left running would keep the object awake, and billed.
      clearTimeout(timer)
    }
  }

  return {
    /** The fleet itself. A new one after the object expired. */
    get fleet() {
      return fleet
    },
    /** Answer a request from {@link routeToFleet}. */
    async fetch(incoming: Request): Promise<Response> {
      await expiring?.catch(() => {})
      await used()
      const service = incoming.headers.get(SERVICE_HEADER) ?? undefined
      const headers = new Headers(incoming.headers)
      headers.delete(SERVICE_HEADER)
      const request = new Request(incoming, { headers })
      if (service === undefined)
        return fleet
          .control(request)
          .catch((error: unknown) => problem(500, `the fleet failed: ${reasonOf(error)}`))
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket")
        return connect(service, headers.get("x-mockingbird-namespace") ?? "default")
      return answer(service, request)
    },
    /** The object's alarm: delete everything, unless it was used after the alarm was set. */
    async alarm(): Promise<void> {
      if (idleMs === 0) return
      if (connections > 0 || Date.now() - usedAt < idleMs) {
        alarmMovedAt = 0
        return used()
      }
      alarmMovedAt = 0
      expiring = (async () => {
        try {
          await fleet.dispose({ save: false })
          await ctx.storage.deleteAlarm()
          await ctx.storage.deleteAll()
        } finally {
          fleet = open()
        }
      })()
      try {
        await expiring
      } finally {
        expiring = undefined
      }
    },
  }
}

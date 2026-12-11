import { afterEach, expect, test } from "bun:test"
import {
  createFleet,
  type FleetPersistence,
  type FleetStorage,
  httpEmulator,
  type InProcessFleetOptions,
  type InProcessService,
  isPublicHost,
  postgresEmulator,
  redisEmulator,
  restrictFetch,
  sqliteEmulator,
} from "./src/in-process.js"

const services = {
  twilio: httpEmulator({
    version: "test",
    load: () => import("@crvouga/mockingbird-service-twilio"),
  }),
  oauth: httpEmulator({
    version: "test",
    load: () => import("@crvouga/mockingbird-service-oauth"),
  }),
  postgres: postgresEmulator({
    version: "test",
    load: async () => ({
      ...(await import("@crvouga/mockingbird-service-postgres")),
      ...(await import("@crvouga/mockingbird-service-postgres/transport")),
      ...(await import("@crvouga/mockingbird-service-postgres/admin")),
    }),
  }),
  redis: redisEmulator({
    version: "test",
    load: async () => ({
      ...(await import("@crvouga/mockingbird-service-redis")),
      ...(await import("@crvouga/mockingbird-service-redis/transport")),
    }),
  }),
  sqlite: sqliteEmulator({
    version: "test",
    load: async () => ({
      ...(await import("@crvouga/mockingbird-service-sqlite")),
      ...(await import("@crvouga/mockingbird-service-sqlite/admin")),
    }),
  }),
}

const memory = () => {
  const blobs = new Map<string, Uint8Array>()
  const writes: string[] = []
  const storage: FleetStorage = {
    list: () => [...blobs.keys()],
    read: (name) => blobs.get(name),
    write: (name, bytes) => {
      writes.push(name)
      blobs.set(name, bytes)
    },
    delete: (name) => void blobs.delete(name),
  }
  return { blobs, writes, storage }
}

const opened: { dispose(options?: { save?: boolean }): Promise<unknown> }[] = []
afterEach(async () => {
  for (const fleet of opened.splice(0)) await fleet.dispose({ save: false })
})
/** A host process: opening another over the same storage is a restart. */
const host = <S extends Record<string, InProcessService> = typeof services>(
  storage: FleetStorage,
  more: Partial<InProcessFleetOptions<S>> & { saves?: Partial<FleetPersistence> } = {},
) => {
  const { saves, ...options } = more
  const fleet = createFleet<S>({
    services: services as unknown as S,
    ...options,
    persistence: { storage, delayMs: 10_000, onError: () => {}, ...saves },
  })
  opened.push(fleet)
  return fleet
}
type Fleet = Pick<ReturnType<typeof createFleet>, "fetch" | "control">
const call = async (
  fleet: Fleet,
  service: string,
  path: string,
  body?: unknown,
  init: RequestInit = {},
) => {
  const response = await fleet.fetch(
    service,
    new Request(`http://host${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      ...init,
    }),
  )
  const text = await response.text()
  // biome-ignore lint/suspicious/noExplicitAny: arbitrary JSON
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as any }
}
// biome-ignore lint/suspicious/noExplicitAny: arbitrary JSON
const control = async (fleet: Fleet, path: string, body?: unknown): Promise<any> =>
  (
    await fleet.control(
      new Request(`http://host/__admin/fleet${path}`, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  ).json()
const sql = (fleet: Fleet, service: string, query: string) =>
  call(fleet, service, "/__admin/sql/query", { sql: query })
const record = (fleet: Fleet, id: string) =>
  call(fleet, "twilio", "/__admin/state/messages", { id, value: { id } })
const records = async (fleet: Fleet) =>
  ((await call(fleet, "twilio", "/__admin/state/messages")).body.records as { id: string }[]).map(
    ({ id }) => id,
  )
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("every kind of emulator survives a restart, and only what was used is started", async () => {
  const { storage, blobs } = memory()
  const first = host(storage)
  expect((await record(first, "SM1")).status).toBe(201)
  await sql(first, "postgres", "CREATE TABLE fixture (value int); INSERT INTO fixture VALUES (7)")
  await sql(first, "sqlite", "CREATE TABLE fixture (value int); INSERT INTO fixture VALUES (8)")
  expect((await call(first, "redis", "/", ["SET", "fixture", "nine"])).body.result).toBe("OK")
  await first.flush()
  expect([...blobs.keys()].sort()).toEqual(["postgres", "redis", "sqlite", "twilio"])

  const second = host(storage)
  expect(await records(second)).toEqual(["SM1"])
  expect(second.status().postgres?.status).toBe("idle")
  expect((await sql(second, "postgres", "SELECT value FROM fixture")).body.rows).toEqual([
    { value: 7 },
  ])
  expect((await sql(second, "sqlite", "SELECT value FROM fixture")).body.rows).toEqual([
    { value: 8 },
  ])
  expect((await call(second, "redis", "/", ["GET", "fixture"])).body.result).toBe("nine")
  expect(second.status().oauth?.status).toBe("idle")
})

test("saves by itself shortly after a change, and not when nothing changed", async () => {
  const { storage, writes } = memory()
  const kept: Promise<unknown>[] = []
  const fleet = host(storage, { saves: { delayMs: 5, waitUntil: (work) => kept.push(work) } })
  await record(fleet, "SM1")
  await Promise.all(kept)
  expect(writes).toEqual(["twilio"])
  await call(fleet, "twilio", "/__admin/health")
  await Promise.all(kept)
  expect(writes).toEqual(["twilio"])
  await record(fleet, "SM2")
  await Promise.all(kept)
  expect(writes).toEqual(["twilio", "twilio"])
})

test("disposing saves first", async () => {
  const { storage } = memory()
  const fleet = host(storage)
  await record(fleet, "SM1")
  await fleet.dispose()
  expect(await records(host(storage))).toEqual(["SM1"])
})

test("an open stream does not hold up saving", async () => {
  const { storage, blobs } = memory()
  const { createRuntime } = await import("@crvouga/mockingbird-service-twilio")
  const fleet = host(storage, {
    services: {
      stream: {
        version: "test",
        create: () => ({
          ...createRuntime(),
          fetch: async () => new Response(new ReadableStream()),
        }),
      },
    },
  })
  const response = await fleet.fetch("stream", new Request("http://host/"))
  await fleet.flush()
  expect(blobs.has("stream")).toBe(true)
  await response.body?.cancel()
})

test("a running clock keeps running while the host is down; a frozen one stays put", async () => {
  const real = Date.now
  const at = async (fleet: Fleet, service: string) =>
    (await call(fleet, service, "/__admin/clock")).body.now as number
  try {
    const { storage } = memory()
    const first = host(storage)
    for (const name of ["twilio", "postgres", "sqlite"])
      await call(first, name, "/__admin/clock", { advance: 5_000 })
    await call(first, "oauth", "/__admin/clock", { set: 2_000_000_000_000, freeze: true })
    await call(first, "redis", "/", ["SET", "gone", "x", "EX", "60"])
    await first.flush()

    const hour = 3_600_000
    Date.now = () => real() + hour
    const second = host(storage)
    for (const name of ["twilio", "postgres", "sqlite"])
      expect(Math.abs((await at(second, name)) - (Date.now() + 5_000))).toBeLessThan(1_000)
    expect(await at(second, "oauth")).toBe(2_000_000_000_000)
    expect((await call(second, "redis", "/", ["GET", "gone"])).body.result).toBeNull()
    const now = (await sql(second, "postgres", "SELECT now() AS now")).body.rows[0].now
    expect(Math.abs(Date.parse(now) - (Date.now() + 5_000))).toBeLessThan(1_000)
  } finally {
    Date.now = real
  }
})

test("a webhook waiting to be retried is saved, and retried after a restart", async () => {
  const { createWebhookHub, createRuntime, signers } = await import("@crvouga/mockingbird-service")
  const { storage } = memory()
  let up = false
  let received = 0
  const fetch = (async () => {
    received++
    return new Response(null, { status: up ? 200 : 500 })
  }) as unknown as typeof globalThis.fetch
  const options = {
    fetch,
    services: {
      hooks: httpEmulator({
        version: "test",
        load: async () => ({
          createRuntime: () => {
            const hub = createWebhookHub({ signer: signers.none(), retryDelaysMs: [0, 40] })
            return createRuntime({
              name: "hooks",
              webhooks: hub,
              create: ({ publicNamespace: namespace }) => ({
                fetch: async () => {
                  hub.setEndpoints(namespace, [{ url: "https://app.example.com/hook" }])
                  hub.publish({ namespace, type: "changed", body: {} })
                  return Response.json({})
                },
                reset: async () => {},
              }),
            })
          },
        }),
      }),
    },
  }
  const first = host(storage, options)
  await call(first, "hooks", "/", {})
  while (received < 1) await sleep(1)
  await first.flush()
  await first.run("hooks", (runtime) => runtime.webhooks?.clear())
  expect(received).toBe(1)

  up = true
  const second = host(storage, options)
  await call(second, "hooks", "/__admin/health")
  while (received < 2) await sleep(5)
  await sleep(1)
  expect(
    await second.run("hooks", (runtime) => runtime.webhooks?.deliveries().map((d) => d.state)),
  ).toEqual(["delivered"])
})

test("settings, credentials and named snapshots survive a restart; a reset drops settings", async () => {
  const { storage } = memory()
  const first = host(storage)
  const put = (fleet: Fleet, path: string, body: unknown) =>
    call(fleet, "twilio", path, body, { method: "PUT" })
  expect((await put(first, "/__admin/credentials", { credentials: { AC1: "one" } })).status).toBe(
    200,
  )
  await record(first, "SM1")
  await call(first, "twilio", "/__admin/snapshots", { name: "golden" })
  await record(first, "SM2")
  await first.flush()

  const second = host(storage)
  expect(JSON.stringify((await call(second, "twilio", "/__admin/credentials")).body)).toContain(
    '"one"',
  )
  expect((await records(second)).sort()).toEqual(["SM1", "SM2"])
  await call(second, "twilio", "/__admin/snapshots/golden/restore", {})
  expect(await records(second)).toEqual(["SM1"])
})

test("fleet controls leave idle services alone, and a later one joins at the fleet's clock", async () => {
  const { storage } = memory()
  const fleet = host(storage)
  await record(fleet, "SM1")
  const point = await control(fleet, "/namespaces/default/snapshots", {})
  expect(Object.keys(point.services)).toEqual(["twilio"])
  await call(fleet, "redis", "/", ["SET", "fixture", "x"])
  await record(fleet, "SM2")
  await control(fleet, "/clock", { set: 2_000_000_000_000, freeze: true })
  expect((await call(fleet, "oauth", "/__admin/clock")).body).toMatchObject({
    now: 2_000_000_000_000,
    frozen: true,
  })
  await fleet.flush()

  // The fleet's own checkpoint outlives the process, and covers what was started since.
  const second = host(storage)
  await control(second, `/namespaces/default/snapshots/${point.id}/restore`, {})
  expect(await records(second)).toEqual(["SM1"])
  expect((await call(second, "redis", "/", ["GET", "fixture"])).body.result).toBeNull()

  const reset = await control(second, "/namespaces/default/reset", {})
  expect(Object.keys(reset.services).sort()).toEqual(["oauth", "redis", "twilio"])
  expect(await records(second)).toEqual([])
  expect(second.status().postgres?.status).toBe("idle")
})

test("importing an archive replaces what was saved", async () => {
  const empty = await host(memory().storage).export()
  const { storage, blobs } = memory()
  const fleet = host(storage)
  await record(fleet, "SM1")
  await fleet.flush()
  await fleet.import(empty)
  await fleet.flush()
  expect(blobs.has("twilio")).toBe(false)
  expect(await records(host(storage))).toEqual([])
})

test("exporting includes services saved earlier and not yet started", async () => {
  const { storage } = memory()
  const first = host(storage)
  await record(first, "SM1")
  await first.flush()
  expect((await host(storage).export()).services.twilio?.state).toHaveProperty("default")
})

test("state that cannot be read is kept by default, or dropped when asked", async () => {
  const { storage, blobs } = memory()
  const garbage = new TextEncoder().encode("not gzip")
  blobs.set("twilio", garbage)
  const strict = host(storage)
  expect((await call(strict, "twilio", "/__admin/health")).status).toBe(503)
  await strict.flush()
  expect(blobs.get("twilio")).toBe(garbage)
  const errors: string[] = []
  const lenient = host(storage, {
    saves: { onRestoreError: "empty", onError: (_, { phase }) => errors.push(phase) },
  })
  expect(await records(lenient)).toEqual([])
  expect(errors).toEqual(["restore"])
  // A durable host has no one to restart it: what failed is tried again.
  blobs.delete("twilio")
  expect((await call(strict, "twilio", "/__admin/health")).status).toBe(200)
})

test("past its limit an emulator takes nothing but admin requests, until it is reset", async () => {
  const { storage } = memory()
  const fleet = host(storage, { saves: { maxBytes: 2_000 } })
  await record(fleet, "SM1")
  await fleet.flush()
  await call(fleet, "twilio", "/__admin/state/messages", {
    id: "big",
    value: Array.from({ length: 2000 }, () => crypto.randomUUID()),
  })
  await expect(fleet.flush()).rejects.toThrow("limit")
  expect((await call(fleet, "twilio", "/v1/anything")).status).toBe(507)
  expect((await call(fleet, "twilio", "/__admin/reset", {})).status).toBe(200)
  await fleet.flush()
  expect((await call(fleet, "twilio", "/v1/anything")).status).not.toBe(507)
})

test("a reset gives up saved state that cannot be read", async () => {
  const garbage = new TextEncoder().encode("not gzip")
  for (const reset of [
    (fleet: Fleet) => call(fleet, "twilio", "/__admin/reset", {}),
    (fleet: Fleet) => control(fleet, "/namespaces/default/reset", {}),
  ]) {
    const { storage, blobs } = memory()
    blobs.set("twilio", garbage)
    const fleet = host(storage)
    const refused = await call(fleet, "twilio", "/__admin/health")
    expect(refused).toMatchObject({ status: 503 })
    expect(refused.body.error.message).toContain("reset the service")
    await reset(fleet)
    expect((await record(fleet, "SM1")).status).toBe(201)
    await fleet.flush()
    expect(await records(host(storage))).toEqual(["SM1"])
  }
})

test("a fleet record that cannot be read does not stop the emulators", async () => {
  const { storage, blobs } = memory()
  const first = host(storage)
  await record(first, "SM1")
  await first.flush()
  blobs.set(".fleet", new TextEncoder().encode("not gzip"))
  expect(await records(host(storage))).toEqual(["SM1"])
})

test("a failed save is tried again by itself", async () => {
  const { storage, blobs } = memory()
  let failures = 2
  const fleet = host(
    {
      ...storage,
      write: (name, bytes) => {
        if (failures-- > 0) throw new Error("disk full")
        return storage.write(name, bytes)
      },
    },
    { saves: { delayMs: 1 } },
  )
  await record(fleet, "SM1")
  for (let i = 0; i < 100 && !blobs.has("twilio"); i++) await sleep(5)
  expect(await records(host(storage))).toEqual(["SM1"])
})

test("what has not changed is not written again", async () => {
  const { storage, writes } = memory()
  const first = host(storage)
  await call(first, "postgres", "/__admin/clock", { advance: 5_000 })
  await record(first, "SM1")
  await call(first, "redis", "/", ["SET", "fixture", "x"])
  await first.flush()
  const once = writes.length
  for (const name of ["postgres", "redis", "twilio"]) await call(first, name, "/__admin/clock")
  await sleep(5)
  await first.flush()
  expect(writes.length).toBe(once)
  const before = writes.length
  const second = host(storage)
  await records(second)
  await second.flush()
  expect(writes.slice(before)).toEqual([])
})

/** A client's half of a connection, speaking RESP. */
const dial = (fleet: ReturnType<typeof host>, service: string) => {
  const up = new TransformStream<Uint8Array, Uint8Array>()
  const down = new TransformStream<Uint8Array, Uint8Array>()
  const closed = fleet.connect(service, { readable: up.readable, writable: down.writable })
  const writer = up.writable.getWriter()
  const reader = down.readable.getReader()
  return {
    closed,
    send: (text: string) => writer.write(new TextEncoder().encode(text)),
    read: async () => new TextDecoder().decode((await reader.read()).value),
    hangUp: () => writer.close(),
  }
}

test("a wire client is served, saved while blocked, and counted as a connection", async () => {
  const { storage } = memory()
  const fleet = host(storage)
  const client = dial(fleet, "redis")
  void client.send("SET fixture wire\r\n")
  expect(await client.read()).toBe("+OK\r\n")
  void client.send("BRPOP queue 0\r\n")
  await sleep(5)
  const idle = await control(fleet, "/wait-until-idle", {})
  expect(idle.services.redis.activeConnections).toBe(1)
  // A worker blocked on a queue is the usual state of a Redis client, not a reason not to save.
  await fleet.flush()
  expect((await call(host(storage), "redis", "/", ["GET", "fixture"])).body.result).toBe("wire")
  await client.hangUp()
  await client.closed
  await expect(
    fleet.connect("twilio", { readable: new ReadableStream(), writable: new WritableStream() }),
  ).rejects.toThrow("does not take connections")
})

test("resetting an engine closes its connections", async () => {
  const fleet = host(memory().storage)
  const client = dial(fleet, "redis")
  void client.send("SET fixture wire\r\n")
  await client.read()
  // Blocked, as a queue worker is, which is no reason to refuse.
  void client.send("BRPOP queue 0\r\n")
  await sleep(5)
  await control(fleet, "/clock", { advance: 1_000 })
  expect((await control(fleet, "/namespaces/default/reset", {})).status).toBe("ok")
  await client.closed
  expect((await call(fleet, "redis", "/", ["GET", "fixture"])).body.result).toBeNull()
})

test("restricted fetch only calls public https hosts that are allowed", async () => {
  for (const url of [
    "http://example.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://[::1]",
    "https://example.com:8443",
    "https://user:pass@example.com",
    "https://metadata.google.internal",
    "https://0x7f000001",
  ])
    expect([url, isPublicHost(new URL(url))]).toEqual([url, false])
  const called: Request[] = []
  const send = (async (request: Request) => {
    called.push(request)
    return new Response()
  }) as unknown as typeof fetch
  const restricted = restrictFetch(send, {
    allow: ({ hostname }) => hostname === "app.example.com",
    perMinute: 1,
  })
  await expect(restricted("http://169.254.169.254/")).rejects.toThrow("only public https")
  await expect(restricted("https://other.example.com/")).rejects.toThrow("not allowed")
  expect((await restricted("https://app.example.com/")).ok).toBe(true)
  expect(called.map(({ redirect }) => redirect)).toEqual(["manual"])
  await expect(restricted("https://app.example.com/")).rejects.toThrow("too many")
})

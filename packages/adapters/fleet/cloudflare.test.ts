/**
 * A hosted fleet, run for real: the emulators a Worker would import are bundled as separate lazy
 * modules and served from Durable Objects in `workerd` (through Miniflare), with no Node
 * compatibility. Evicting an object, or stopping the whole process, must lose nothing.
 */
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { build, type Metafile } from "esbuild"
import { Miniflare } from "miniflare"
import { fleetCatalog } from "./src/catalog.js"
import {
  createDurableFleet,
  type DurableStorage,
  durableObjectStorage,
  routeToFleet,
} from "./src/cloudflare.js"
import { httpEmulator } from "./src/in-process.js"

const KEY = "test-key-0123456789abcdef"
const SERVICES = ["twilio", "oauth", "postgres", "redis", "sqlite"]

const WORKER = `
import { DurableObject } from "cloudflare:workers"
import { createDurableFleet, routeToFleet } from "@crvouga/mockingbird-fleet/cloudflare"
import { services } from "./services.ts"
class Host extends DurableObject {
  fleet = createDurableFleet(this.ctx, { services, idleMs: 60_000, persistence: { delayMs: 20 } })
  fetch(request) { return this.fleet.fetch(request) }
  alarm() { return this.fleet.alarm() }
}
export class Emulators extends Host {}
export class Fleets extends Host {}
export default {
  async fetch(request, env) {
    const objectPer = request.headers.get("x-test-per") ?? "service"
    const route = await routeToFleet(request, { services: Object.keys(services), objectPer })
    if (route instanceof Response) return route
    const objects = objectPer === "key" ? env.FLEETS : env.EMULATORS
    return objects.getByName(route.id).fetch(route.request)
  },
}
`

let work: string
let modules: Record<string, { type: "esm"; contents: string }>
let bundle: Metafile
let mf: Miniflare
let origin: string

const start = async () => {
  mf = new Miniflare({
    resourcePersistencePath: join(work, "state"),
    workers: [
      {
        config: {
          name: "fleet",
          compatibilityDate: "2026-10-01",
          manifest: { mainModule: "worker.js", modules },
          exports: {
            Emulators: { type: "durable-object", storage: "sqlite" },
            Fleets: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            EMULATORS: { type: "durable-object", worker: "fleet", exportName: "Emulators" },
            FLEETS: { type: "durable-object", worker: "fleet", exportName: "Fleets" },
          },
        },
      },
    ],
  } as ConstructorParameters<typeof Miniflare>[0])
  origin = (await mf.ready).origin
}

beforeAll(async () => {
  work = await mkdtemp(join(import.meta.dir, "node_modules", ".workerd-"))
  await writeFile(
    join(work, "services.ts"),
    fleetCatalog({ projectRoot: import.meta.dir, services: SERVICES }),
  )
  await writeFile(join(work, "worker.ts"), WORKER)
  const result = await build({
    entryPoints: [join(work, "worker.ts")],
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:workers"],
    alias: {
      "@crvouga/mockingbird-fleet/cloudflare": join(import.meta.dir, "src/cloudflare.ts"),
      "@crvouga/mockingbird-fleet/in-process": join(import.meta.dir, "src/in-process.ts"),
    },
    outdir: join(work, "out"),
    write: false,
    metafile: true,
    logLevel: "silent",
  })
  bundle = result.metafile
  modules = Object.fromEntries(
    result.outputFiles.map((file) => [
      relative(join(work, "out"), file.path),
      { type: "esm" as const, contents: file.text },
    ]),
  )
  await start()
}, 120_000)

afterAll(async () => {
  await mf?.dispose()
  await rm(work, { recursive: true, force: true })
})

const call = async (service: string | undefined, path: string, init: RequestInit = {}) => {
  const response = await fetch(origin + path, {
    ...init,
    headers: {
      "x-mockingbird-key": KEY,
      ...(service ? { "x-mockingbird-service": service } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers as Record<string, string>),
    },
  })
  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // keep text
  }
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are arbitrary JSON in tests
  return { status: response.status, body: body as any }
}
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) })
const sql = (service: string, query: string) =>
  call(service, "/__admin/sql/query", post({ sql: query }))
const write = (id: string, headers = {}) =>
  call("twilio", "/__admin/state/messages", { ...post({ id, value: { id } }), headers })
const list = async (headers = {}) =>
  (
    (await call("twilio", "/__admin/state/messages", { headers })).body.records as { id: string }[]
  ).map(({ id }) => id)
const saved = () => new Promise((resolve) => setTimeout(resolve, 600))

/** Enough of a Postgres client to open a session and run queries. */
const postgres = async () => {
  const socket = new WebSocket(origin.replace("http", "ws"), {
    headers: { "x-mockingbird-service": "postgres", "x-mockingbird-key": KEY },
  } as unknown as string[])
  socket.binaryType = "arraybuffer"
  let received = ""
  let wake = () => {}
  socket.onmessage = ({ data }) => {
    received += Buffer.from(data as ArrayBuffer).toString("latin1")
    wake()
  }
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = reject
  })
  const frame = (type: string, text: string) => {
    const body = Buffer.from(text, "latin1")
    const length = Buffer.alloc(4)
    length.writeUInt32BE(body.length + 4)
    return Buffer.concat([Buffer.from(type), length, body])
  }
  const ready = async () => {
    // ReadyForQuery ends an answer: Z, its length, and the transaction status.
    while (received.slice(-6, -1) !== "Z\0\0\0\x05")
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    const answer = received
    received = ""
    return answer
  }
  socket.send(frame("", "\0\x03\0\0user\0postgres\0database\0postgres\0\0"))
  await ready()
  return {
    query: (text: string) => {
      socket.send(frame("Q", `${text}\0`))
      return ready()
    },
    close: () => socket.close(),
    closed: new Promise<void>((resolve) => {
      socket.onclose = () => resolve()
    }),
  }
}

describe("a fleet in Durable Objects", () => {
  test("each emulator is a module of its own, loaded when used", () => {
    const eager = new Set<string>()
    const follow = (path: string) => {
      const output = bundle.outputs[path]
      if (!output || eager.has(path)) return
      eager.add(path)
      for (const { kind, path: next } of output.imports)
        if (kind === "import-statement") follow(next)
    }
    const entry = Object.entries(bundle.outputs).find(([, { entryPoint }]) =>
      entryPoint?.endsWith("worker.ts"),
    )?.[0] as string
    follow(entry)
    const loaded = [...eager].flatMap((path) => Object.keys(bundle.outputs[path]?.inputs ?? {}))
    expect(loaded.filter((path) => /service\/(?!core\/)/.test(path))).toEqual([])
    for (const service of SERVICES)
      expect(
        Object.values(bundle.outputs).some(({ inputs }) =>
          Object.keys(inputs).some((path) => path.includes(`service/${service}/`)),
        ),
      ).toBe(true)
  })

  test("state survives eviction and a restart of the whole process", async () => {
    expect((await write("SM1")).status).toBe(201)
    const client = await postgres()
    await client.query("CREATE TABLE fixture (value int); INSERT INTO fixture VALUES (7)")
    // Not committed, so not saved.
    await client.query("BEGIN")
    await client.query("INSERT INTO fixture VALUES (8)")
    await sql("sqlite", "CREATE TABLE fixture (value int); INSERT INTO fixture VALUES (9)")
    expect((await call("redis", "/", post(["SET", "fixture", "ten"]))).body).toEqual({
      result: "OK",
    })
    await saved()

    const check = async () => {
      expect(await list()).toEqual(["SM1"])
      expect((await sql("postgres", "SELECT value FROM fixture")).body.rows).toEqual([{ value: 7 }])
      expect((await sql("sqlite", "SELECT value FROM fixture")).body.rows).toEqual([{ value: 9 }])
      expect((await call("redis", "/", post(["GET", "fixture"]))).body.result).toBe("ten")
    }
    // Killed, with the transaction still open.
    await mf.dispose()
    await client.closed
    await start()
    await check()
    for (const service of SERVICES.filter((name) => name !== "oauth")) {
      const route = await routeToFleet(
        new Request(origin, {
          headers: { "x-mockingbird-service": service, "x-mockingbird-key": KEY },
        }),
        { services: SERVICES },
      )
      if (route instanceof Response) throw new Error("no route")
      await mf.unsafeEvictDurableObject("fleet", "Emulators", {
        name: route.id,
        webSockets: "close",
      })
    }
    await check()
  }, 60_000)

  test("the Postgres clock is the wall clock, before and after a restart", async () => {
    const now = async () =>
      Date.parse((await sql("postgres", "SELECT now() AS now")).body.rows[0].now)
    expect(Math.abs((await now()) - Date.now())).toBeLessThan(5_000)
  })

  test("one key cannot see another's state, and a key is required", async () => {
    expect(await list({ "x-mockingbird-key": "another-key-0123456789" })).toEqual([])
    expect((await call("twilio", "/", { headers: { "x-mockingbird-key": "short" } })).status).toBe(
      401,
    )
    expect((await call("nothing", "/")).status).toBe(404)
    expect((await call(undefined, "/")).status).toBe(400)
  })

  test("an HTTP emulator takes no WebSocket", async () => {
    const response = await call("twilio", "/", {
      headers: { upgrade: "websocket", connection: "Upgrade" },
    }).catch(() => undefined)
    expect(response?.status ?? 400).not.toBe(101)
  })

  test("one object per key runs a whole fleet, with controls over all of it", async () => {
    const per = { "x-test-per": "key" }
    await write("SM1", per)
    await call("redis", "/", { ...post(["SET", "fixture", "x"]), headers: per })
    const health = await call(undefined, "/__admin/health", { headers: per })
    expect(health.body.services).toMatchObject({
      twilio: { status: "created" },
      redis: { status: "created" },
      postgres: { status: "idle" },
    })
    const reset = await call(undefined, "/__admin/fleet/namespaces/default/reset", {
      method: "POST",
      headers: per,
    })
    expect(Object.keys(reset.body.services).sort()).toEqual(["redis", "twilio"])
    expect(await list(per)).toEqual([])
  })
})

/** `ctx.storage` over bun:sqlite. */
const fakeStorage = () => {
  const database = new Database(":memory:")
  const state = { alarm: undefined as number | undefined }
  const storage: DurableStorage = {
    sql: {
      exec: (query, ...bindings) =>
        database
          .query(query)
          .all(...bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)))
          .map((row) => {
            const { bytes } = row as { bytes?: Uint8Array }
            return bytes ? { ...(row as object), bytes: bytes.slice().buffer } : row
          }),
    },
    transactionSync: (run) => database.transaction(run)(),
    async setAlarm(time) {
      state.alarm = time
    },
    async deleteAlarm() {
      state.alarm = undefined
    },
    async deleteAll() {
      database.run("DROP TABLE IF EXISTS mockingbird_fleet")
    },
  }
  return { storage, state, ctx: { storage, waitUntil: () => {} } }
}

test("a blob larger than a row is stored in parts and read back whole", () => {
  const storage = durableObjectStorage(fakeStorage().storage)
  expect(storage.read("big")).toBeUndefined()
  const big = crypto.getRandomValues(new Uint8Array(65_536)).toHex().repeat(40)
  const bytes = new TextEncoder().encode(big)
  storage.write("big", bytes)
  storage.write("small", new Uint8Array([1]))
  expect(storage.read("big")).toEqual(bytes)
  storage.write("big", new Uint8Array([2, 3]))
  expect(storage.read("big")).toEqual(new Uint8Array([2, 3]))
  expect(storage.list().sort()).toEqual(["big", "small"])
  storage.delete("big")
  expect(storage.list()).toEqual(["small"])
})

test("an unused object deletes itself; one in use does not", async () => {
  const { ctx, state, storage } = fakeStorage()
  const real = Date.now
  try {
    const host = createDurableFleet(ctx, {
      idleMs: 1_000,
      services: {
        twilio: httpEmulator({
          version: "test",
          load: () => import("@crvouga/mockingbird-service-twilio"),
        }),
      },
    })
    const ask = async () => {
      const response = await host.fetch(
        new Request("http://host/__admin/health", {
          headers: { "x-mockingbird-service": "twilio" },
        }),
      )
      await response.body?.cancel()
      return response.status
    }
    expect(await ask()).toBe(200)
    await host.fleet.flush()
    expect(durableObjectStorage(storage).list()).toEqual(["twilio"])
    await host.alarm()
    expect(state.alarm).toBeGreaterThan(real())
    expect(durableObjectStorage(storage).list()).toEqual(["twilio"])
    Date.now = () => real() + 2_000
    await host.alarm()
    expect(state.alarm).toBeUndefined()
    expect(durableObjectStorage(storage).list()).toEqual([])
    expect(await ask()).toBe(200)
    await host.fleet.dispose({ save: false })
  } finally {
    Date.now = real
  }
})

test("a slow answer is a 504 that holds nothing up, and a dropped connection a 502", async () => {
  const { createRuntime } = await import("@crvouga/mockingbird-service-twilio")
  let answer: (request: Request) => Promise<Response> = () => new Promise(() => {})
  const host = createDurableFleet(fakeStorage().ctx, {
    answerMs: 10,
    controlTimeoutMs: 1_000,
    services: {
      twilio: {
        version: "test",
        create: () => {
          const runtime = createRuntime()
          const { fetch } = runtime
          return Object.assign(runtime, {
            fetch: (request: Request) =>
              request.url.includes("/__admin/") ? fetch(request) : answer(request),
          })
        },
      },
    },
  })
  const ask = async (headers: Record<string, string>, path = "/", method = "GET") =>
    (await host.fetch(new Request(`http://host${path}`, { method, headers }))).status
  const twilio = { "x-mockingbird-service": "twilio" }
  let cancelled = false
  let aborted = false
  answer = async (request) => {
    await new Promise<void>((resolve) => {
      request.signal.addEventListener("abort", () => {
        aborted = true
        resolve()
      })
    })
    return new Response(
      new ReadableStream({
        cancel() {
          cancelled = true
        },
      }),
    )
  }
  expect(await ask(twilio)).toBe(504)
  expect(await ask({}, "/__admin/fleet/namespaces/default/reset", "POST")).toBe(200)
  expect({ aborted, cancelled }).toEqual({ aborted: true, cancelled: true })
  answer = () => Promise.reject(new Error("dropped"))
  expect(await ask(twilio)).toBe(502)
})

test("a route hides the key, the proxy and itself from the emulator", async () => {
  const options = {
    services: ["stripe"],
    headers: { service: "x-emulator", key: "x-emulator-key" },
  }
  const route = await routeToFleet(
    new Request("https://emulators.example.com/v1/customers?a=b", {
      headers: {
        "x-emulator": "stripe",
        "x-emulator-key": KEY,
        "x-mockingbird-origin": "http://localhost:4010",
        "cf-connecting-ip": "203.0.113.1",
        "x-forwarded-for": "203.0.113.1",
        authorization: "Bearer sk_test",
      },
    }),
    options,
  )
  if (route instanceof Response) throw new Error("no route")
  expect(route.id).toMatch(/^[0-9a-f]{64}\/stripe$/)
  expect(route.request.url).toBe("http://localhost:4010/v1/customers?a=b")
  expect(Object.fromEntries(route.request.headers)).toEqual({
    authorization: "Bearer sk_test",
    host: "localhost:4010",
    "x-mockingbird-service": "stripe",
  })
  const perKey = await routeToFleet(
    new Request("https://emulators.example.com/__admin/fleet", {
      headers: { "x-emulator-key": KEY },
    }),
    { ...options, objectPer: "key" },
  )
  if (perKey instanceof Response) throw new Error("no route")
  expect(perKey).toMatchObject({ id: route.id.split("/")[0], service: undefined })
})

test("the catalog lists what a project depends on, and names what is missing", async () => {
  const project = await mkdtemp(join(tmpdir(), "mockingbird-catalog-"))
  try {
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ dependencies: { "@crvouga/mockingbird-service-stripe": "1.0.0" } }),
    )
    expect(() => fleetCatalog({ projectRoot: project })).toThrow("stripe is not installed")
    expect(() => fleetCatalog({ projectRoot: project, services: ["s3"] })).toThrow(
      "is not a dependency",
    )
    const module = fleetCatalog({ projectRoot: import.meta.dir })
    expect(module).toContain(`import("@crvouga/mockingbird-service-twilio")`)
    expect(module).toContain(`await import("@crvouga/mockingbird-service-postgres/transport")`)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

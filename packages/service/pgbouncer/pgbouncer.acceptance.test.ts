/**
 * Acceptance criteria from the new-service request (#976), each through a real client:
 * `pg` where it can express the behavior, raw protocol frames (test/raw.ts) where it cannot.
 * The upstream is @crvouga/mockingbird-service-postgres's wire server.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { type PostgresServer, serve } from "@crvouga/mockingbird-service-postgres/wire"
import pg from "pg"
import { type PgBouncerOptions, type PgBouncerProxy, startPgBouncerEmulator } from "./src/proxy.ts"
import {
  cancelRequest,
  login,
  md5Password,
  passwordMessage,
  query,
  RawClient,
  startupMessage,
  terminate,
} from "./test/raw.ts"

const USERS = { app: "app-secret", other: "other-secret" }

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const stack = async (
  options: Partial<PgBouncerOptions> & { upstreamPassword?: string } = {},
  upstreamOptions: Parameters<typeof serve>[0] = {},
): Promise<{ proxy: PgBouncerProxy; upstream: PostgresServer }> => {
  const upstream = await serve({ port: 0, ...(upstreamOptions as object) })
  cleanups.push(() => upstream.close())
  const { upstreamPassword, ...rest } = options
  const proxy = await startPgBouncerEmulator({
    upstream: {
      host: upstream.host,
      port: upstream.port,
      ...(upstreamPassword === undefined ? {} : { password: upstreamPassword }),
    },
    users: USERS,
    ...rest,
  })
  cleanups.push(() => proxy.close())
  return { proxy, upstream }
}

const pgClient = async (proxy: PgBouncerProxy, user = "app"): Promise<pg.Client> => {
  const client = new pg.Client({ connectionString: proxy.connectionString(user, "postgres") })
  client.on("error", () => {})
  await client.connect()
  cleanups.push(() => client.end().catch(() => {}))
  return client
}

const pgError = async (promise: Promise<unknown>): Promise<{ code?: string; message: string }> => {
  try {
    await promise
  } catch (error) {
    return error as { code?: string; message: string }
  }
  throw new Error("expected the operation to fail")
}

describe("startup and authentication", () => {
  test("SSLRequest is answered N and login then proceeds in plaintext", async () => {
    const { proxy } = await stack()
    const client = await RawClient.open(proxy.port)
    cleanups.push(() => client.close())
    const answer = client.readByte()
    client.send(new Uint8Array([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]))
    expect(await answer).toBe("N")
    const db = await pgClient(proxy)
    expect((await db.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }])
  })

  test("login sends AuthenticationOk, ParameterStatus, BackendKeyData and ReadyForQuery('I')", async () => {
    const { proxy } = await stack()
    const client = await login(proxy.port, "app", USERS.app)
    cleanups.push(() => client.close())
    const types = client.received.map((m) => m.type)
    expect(types[0]).toBe("R")
    expect(types).toContain("S")
    expect(types).toContain("K")
    const last = client.received.at(-1)
    expect(last?.type).toBe("Z")
    expect(String.fromCharCode(last?.body[0] ?? 0)).toBe("I")
  })

  // Behavior 2.
  test("a startup `options` parameter is FATAL 08P01", async () => {
    const { proxy } = await stack()
    const client = await RawClient.open(proxy.port)
    cleanups.push(() => client.close())
    client.send(startupMessage({ user: "app", database: "postgres", options: "-c search_path=x" }))
    await client.until(() => client.errors().length > 0)
    expect(client.errors()[0]).toMatchObject({
      S: "FATAL",
      C: "08P01",
      M: "unsupported startup parameter: options",
    })
  })

  test("pg's `options` connection setting is refused the same way", async () => {
    const { proxy } = await stack()
    const client = new pg.Client({
      connectionString: proxy.connectionString("app", "postgres"),
      options: "-c statement_timeout=1000",
    })
    client.on("error", () => {})
    const error = await pgError(client.connect())
    expect(error.code).toBe("08P01")
  })

  test("an unknown protocol version is FATAL 08P01", async () => {
    const { proxy } = await stack()
    const client = await RawClient.open(proxy.port)
    cleanups.push(() => client.close())
    // Protocol 2.0 (131072).
    client.send(new Uint8Array([0, 0, 0, 9, 0, 2, 0, 0, 0]))
    await client.until(() => client.errors().length > 0)
    expect(client.errors()[0]).toMatchObject({ S: "FATAL", C: "08P01" })
  })

  // Behavior 7.
  test("an unknown user or a wrong password is FATAL 28P01", async () => {
    const { proxy } = await stack()
    const unknown = new pg.Client({
      connectionString: `postgres://nobody:pw@127.0.0.1:${proxy.port}/postgres`,
    })
    unknown.on("error", () => {})
    expect((await pgError(unknown.connect())).code).toBe("28P01")
    const wrong = new pg.Client({
      connectionString: `postgres://app:wrong@127.0.0.1:${proxy.port}/postgres`,
    })
    wrong.on("error", () => {})
    const error = await pgError(wrong.connect())
    expect(error.code).toBe("28P01")
    expect(error.message).toBe('password authentication failed for user "app"')
  })

  for (const authType of ["plain", "scram-sha-256", "trust"] as const) {
    test(`client auth_type ${authType}`, async () => {
      const { proxy } = await stack({ authType })
      const db = await pgClient(proxy)
      expect((await db.query("SELECT 2 AS two")).rows).toEqual([{ two: 2 }])
      if (authType !== "trust") {
        const bad = new pg.Client({
          connectionString: `postgres://app:nope@127.0.0.1:${proxy.port}/postgres`,
        })
        bad.on("error", () => {})
        expect((await pgError(bad.connect())).code).toBe("28P01")
      }
    })
  }

  test("logs in upstream with SCRAM-SHA-256 using the user's password", async () => {
    const { proxy } = await stack({}, { password: USERS.app, auth: "scram-sha-256" })
    const db = await pgClient(proxy)
    expect((await db.query("SELECT 3 AS three")).rows).toEqual([{ three: 3 }])
  })

  test("a failed upstream login reaches the client as FATAL with the server's SQLSTATE", async () => {
    const { proxy } = await stack(
      { upstreamPassword: "wrong" },
      { password: "right", auth: "scram-sha-256" },
    )
    const client = new pg.Client({ connectionString: proxy.connectionString("app", "postgres") })
    client.on("error", () => {})
    expect((await pgError(client.connect())).code).toBe("28P01")
  })

  // Behavior 5.
  test("PasswordMessage and the first Query in one TCP segment", async () => {
    const { proxy } = await stack()
    const client = await RawClient.open(proxy.port)
    cleanups.push(() => client.close())
    client.send(startupMessage({ user: "app", database: "postgres" }))
    const [challenge] = await client.until((m) => m.length > 0)
    const salt = challenge?.body.subarray(4, 8) ?? new Uint8Array(4)
    client.send(passwordMessage(md5Password("app", USERS.app, salt)), query("SELECT 41 + 1"))
    await client.untilReady(2)
    expect(client.errors()).toEqual([])
    expect(client.rows()).toEqual(["42"])
  })
})

describe("transaction pooling", () => {
  // Behavior 1.
  test("session GUCs set outside a transaction leak to the next client (no DISCARD ALL)", async () => {
    const { proxy } = await stack({ poolSize: 1 })
    const a = await pgClient(proxy)
    await a.query("SET application_name = 'leaked'")
    const b = await pgClient(proxy)
    expect((await b.query("SHOW application_name")).rows).toEqual([{ application_name: "leaked" }])
    expect(proxy.stats()).toMatchObject({ pools: 1, idleBackends: 1, activeBackends: 0 })
  })

  test("default_transaction_read_only leaks too: the next client's write fails 25006", async () => {
    const { proxy } = await stack({ poolSize: 1 })
    const a = await pgClient(proxy)
    await a.query("CREATE TABLE t (id int)")
    await a.query("SET default_transaction_read_only = on")
    const b = await pgClient(proxy)
    const error = await pgError(b.query("INSERT INTO t VALUES (1)"))
    expect(error.code).toBe("25006")
  })

  // Behavior 3.
  test("a client that disconnects mid-transaction loses its backend; the next client gets a clean one", async () => {
    const { proxy } = await stack({ poolSize: 1 })
    const a = await login(proxy.port, "app", USERS.app)
    a.send(query("BEGIN"), query("SET LOCAL application_name = 'a-tx'"))
    await a.untilReady(3)
    expect(proxy.stats()).toMatchObject({ activeBackends: 1 })
    a.close()
    await Bun.sleep(50)
    expect(proxy.stats()).toMatchObject({ activeBackends: 0, idleBackends: 0 })
    const b = await pgClient(proxy)
    expect((await b.query("SHOW application_name")).rows).toEqual([{ application_name: "" }])
    expect((await b.query("SELECT 'b' AS who")).rows).toEqual([{ who: "b" }])
  })

  test("a client that disconnects mid-query loses its backend and its frames never reach another client", async () => {
    const { proxy } = await stack({ poolSize: 1 })
    const a = await login(proxy.port, "app", USERS.app)
    a.send(query("SELECT 'from-a' FROM generate_series(1, 20000)"))
    a.close()
    const b = await pgClient(proxy)
    const result = await b.query("SELECT 'from-b' AS who")
    expect(result.rows).toEqual([{ who: "from-b" }])
  })

  // Behavior 4.
  test("pipelined Queries keep the backend until every ReadyForQuery has arrived", async () => {
    const { proxy } = await stack({ poolSize: 1 })
    const a = await login(proxy.port, "app", USERS.app)
    cleanups.push(() => a.close())
    const b = await login(proxy.port, "app", USERS.app)
    cleanups.push(() => b.close())
    a.send(query("SELECT 'a1'"), query("SELECT 'a2'"))
    b.send(query("SELECT 'b1'"))
    await a.untilReady(3)
    await b.untilReady(2)
    expect(a.rows()).toEqual(["a1", "a2"])
    expect(b.rows()).toEqual(["b1"])
    expect(proxy.stats().totalCheckouts).toBe(2)
  })

  test("extended protocol (Parse/Bind/Describe/Execute/Sync) runs through the pool", async () => {
    const { proxy } = await stack({ poolSize: 1 })
    const a = await pgClient(proxy)
    const b = await pgClient(proxy)
    const [ra, rb] = await Promise.all([
      a.query("SELECT $1::int + 1 AS n", [1]),
      b.query("SELECT $1::text AS s", ["b"]),
    ])
    expect(ra.rows).toEqual([{ n: 2 }])
    expect(rb.rows).toEqual([{ s: "b" }])
  })

  test("pools are keyed by (user, database)", async () => {
    const { proxy } = await stack({ poolSize: 1 })
    const a = await pgClient(proxy, "app")
    const b = await pgClient(proxy, "other")
    await a.query("BEGIN")
    // `other` has its own pool, so it does not wait for `app`'s open transaction.
    expect((await b.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }])
    await a.query("COMMIT")
    expect(proxy.stats().pools).toBe(2)
  })

  // Behavior 6.
  test("a client waiting past queryWaitTimeoutMs is FATAL 53300 query_wait_timeout", async () => {
    const { proxy } = await stack({ poolSize: 1, queryWaitTimeoutMs: 200 })
    const a = await pgClient(proxy)
    await a.query("BEGIN")
    const b = await pgClient(proxy)
    const started = Date.now()
    const error = await pgError(b.query("SELECT 1"))
    expect(error.code).toBe("53300")
    expect(error.message).toBe("query_wait_timeout")
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
    expect(proxy.stats().waitingClients).toBe(0)
    await a.query("COMMIT")
  })

  test("a waiting client gets the backend as soon as the transaction ends", async () => {
    const { proxy } = await stack({ poolSize: 1, queryWaitTimeoutMs: 5000 })
    const a = await pgClient(proxy)
    await a.query("BEGIN")
    const b = await pgClient(proxy)
    const pending = b.query("SELECT 'b' AS who")
    await Bun.sleep(50)
    expect(proxy.stats()).toMatchObject({ waitingClients: 1, activeBackends: 1 })
    await a.query("COMMIT")
    expect((await pending).rows).toEqual([{ who: "b" }])
  })
})

describe("cancel and faults", () => {
  test("CancelRequest with the proxy's key cancels the upstream backend's query", async () => {
    const { proxy, upstream } = await stack({ poolSize: 1 })
    // A session straight on the upstream holds the lock the proxied query will block on.
    const holder = new pg.Client({
      connectionString: `postgres://app@127.0.0.1:${upstream.port}/postgres`,
    })
    await holder.connect()
    cleanups.push(() => holder.end())
    await holder.query("SELECT pg_advisory_lock(99)")
    const a = await login(proxy.port, "app", USERS.app)
    cleanups.push(() => a.close())
    const key = a.received.find((m) => m.type === "K")
    if (key === undefined) throw new Error("no BackendKeyData")
    const view = new DataView(key.body.buffer, key.body.byteOffset, key.body.length)
    a.send(query("SELECT pg_advisory_lock(99)"))
    await Bun.sleep(100)
    const canceller = await RawClient.open(proxy.port)
    canceller.send(cancelRequest(view.getInt32(0), view.getInt32(4)))
    await a.untilReady(2)
    expect(a.errors()[0]).toMatchObject({ C: "57014" })
    canceller.close()
    // The cancelled query ended its transaction, so the backend went back to the pool.
    expect(proxy.stats()).toMatchObject({ activeBackends: 0, idleBackends: 1 })
    await holder.query("SELECT pg_advisory_unlock(99)")
  })

  test("query_wait_timeout preset", async () => {
    const { proxy } = await stack()
    const db = await pgClient(proxy)
    proxy.fault("query_wait_timeout")
    expect((await pgError(db.query("SELECT 1"))).code).toBe("53300")
  })

  test("server_closed_unexpectedly preset destroys the backend", async () => {
    const { proxy } = await stack()
    const db = await pgClient(proxy)
    await db.query("SELECT 1")
    proxy.fault("server_closed_unexpectedly")
    expect((await pgError(db.query("SELECT 1"))).code).toBe("57P01")
    expect(proxy.stats().idleBackends).toBe(0)
    const next = await pgClient(proxy)
    expect((await next.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }])
  })

  test("Terminate returns an idle client's nothing; stats count checkouts", async () => {
    const { proxy } = await stack()
    const a = await login(proxy.port, "app", USERS.app)
    a.send(query("SELECT 1"), terminate())
    await a.until(() => a.closed)
    expect(proxy.stats()).toMatchObject({ totalCheckouts: 1, activeBackends: 0, idleBackends: 1 })
  })
})

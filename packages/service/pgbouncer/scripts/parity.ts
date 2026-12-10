/**
 * Optional differential check against a real PgBouncer 1.25 in `pool_mode = transaction` with
 * `default_pool_size = 1` for the database in the URL. `PGBOUNCER_URL` is a
 * `postgres://user:password@host:port/database` URL for it (from `.env.local`, or the
 * `PGBOUNCER_URL` repo secret). Without it this exits 2. The URL is never printed.
 *
 * The same scenarios run against the emulator (in front of the in-memory PostgreSQL) and the
 * real pooler; their observable outcomes (values and SQLSTATEs) must match.
 */
import { CredentialError, loadCredentials } from "@crvouga/mockingbird-credentials"
import { serve } from "@crvouga/mockingbird-service-postgres/wire"
import pg from "pg"
import { startPgBouncerEmulator } from "../src/proxy.ts"

const spec = { provider: "pgbouncer", fields: { PGBOUNCER_URL: "PGBOUNCER_URL" } }

let realUrl: URL
try {
  const credentials = await loadCredentials(spec, { env: process.env })
  realUrl = new URL(credentials.values.PGBOUNCER_URL)
} catch (error) {
  if (error instanceof CredentialError) {
    console.error(`pgbouncer parity: ${error.message}`)
    process.exit(2)
  }
  throw error
}

const user = decodeURIComponent(realUrl.username)
const password = decodeURIComponent(realUrl.password)
const database = decodeURIComponent(realUrl.pathname.slice(1)) || user

const outcome = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    return { ok: await run() }
  } catch (error) {
    return { code: (error as { code?: string }).code ?? "no-sqlstate" }
  }
}

const withClient = async <T>(
  config: pg.ClientConfig,
  run: (client: pg.Client) => Promise<T>,
): Promise<T> => {
  const client = new pg.Client(config)
  client.on("error", () => {})
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end().catch(() => {})
  }
}

const scenarios = (url: URL) => {
  const base = {
    host: url.hostname,
    port: Number(url.port),
    user,
    password,
    database,
  }
  return {
    "session GUC leaks to the next client": () =>
      outcome(async () => {
        await withClient(base, (a) => a.query("SET application_name = 'parity-leaked'"))
        const shown = await withClient(base, (b) => b.query("SHOW application_name"))
        // Put it back for the next run.
        await withClient(base, (c) => c.query("RESET application_name"))
        return shown.rows[0]?.application_name
      }),
    "startup options parameter": () =>
      outcome(() =>
        withClient({ ...base, options: "-c statement_timeout=1000" }, async () => "connected"),
      ),
    "wrong password": () =>
      outcome(() =>
        withClient({ ...base, password: `${password}-wrong` }, async () => "connected"),
      ),
    "simple query": () =>
      outcome(() =>
        withClient(base, async (client) => (await client.query("SELECT 1 AS one")).rows),
      ),
  }
}

const upstream = await serve({ port: 0 })
const emulator = await startPgBouncerEmulator({
  upstream: { host: upstream.host, port: upstream.port },
  users: { [user]: password },
  poolSize: 1,
})
const emulatorUrl = new URL(`postgres://127.0.0.1:${emulator.port}/`)

let diverged = false
const real = scenarios(realUrl)
const emulated = scenarios(emulatorUrl)
for (const name of Object.keys(real) as (keyof typeof real)[]) {
  const expected = JSON.stringify(await real[name]())
  const actual = JSON.stringify(await emulated[name]())
  const same = expected === actual
  if (!same) diverged = true
  console.log(
    `${same ? "ok  " : "DIFF"} ${name}${same ? "" : `: real ${expected}, emulator ${actual}`}`,
  )
}

await emulator.close()
await upstream.close()
process.exit(diverged ? 1 : 0)

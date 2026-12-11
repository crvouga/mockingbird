# @crvouga/mockingbird-service-pgbouncer

> **PgBouncer emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/pgbouncer).

A PgBouncer stand-in for tests: a TCP proxy that speaks the PostgreSQL protocol 3.0 and pools
upstream connections the way PgBouncer 1.25 does with `pool_mode = transaction` and
`server_reset_query_always = 0`. Put it in front of a real PostgreSQL or
[`@crvouga/mockingbird-service-postgres`](../postgres) to reproduce, in a unit test, the bugs a
transaction pooler causes in production: session settings that leak from one client to the next,
clients that time out waiting for a backend, and startup parameters the pooler refuses.

It is not an HTTP emulator and has no `createRuntime` or `/__admin` routes. **Work in progress**:
the behavior follows the PgBouncer and PostgreSQL documentation and has not been compared with a
running PgBouncer (see [SUPPORT.md](SUPPORT.md#evidence)).

## Install

```bash
npm install -D @crvouga/mockingbird-service-pgbouncer pg
```

## Usage

```ts
import { serve } from "@crvouga/mockingbird-service-postgres/wire"
import { startPgBouncerEmulator } from "@crvouga/mockingbird-service-pgbouncer/proxy"
import pg from "pg"

// Test setup: an in-memory PostgreSQL, and the pooler in front of it.
const postgres = await serve({ port: 0 })
const pgbouncer = await startPgBouncerEmulator({
  upstream: { host: postgres.host, port: postgres.port },
  users: { app: "app-secret" },
  poolSize: 1,
})

// Application code: an ordinary pg client pointed at the pooler.
const a = new pg.Client({ connectionString: pgbouncer.connectionString("app", "postgres") })
const b = new pg.Client({ connectionString: pgbouncer.connectionString("app", "postgres") })
await a.connect()
await b.connect()
await a.query("SET application_name = 'leaked'")
console.log((await b.query("SHOW application_name")).rows) // [{ application_name: "leaked" }]

await a.end()
await b.end()
await pgbouncer.close()
await postgres.close()
```

`createPgBouncerProxy(options)` builds the same proxy without binding; call `listen()` on it.
Both live in the `./proxy` entry (Node and Bun, it needs `node:net`). The package root exports
the portable wire codec (`FrameReader`, `errorResponse`, …) and the option types.

## Options

| Option | Default | PgBouncer setting |
| --- | --- | --- |
| `upstream: { host, port, password? }` | required | `[databases]` entry. `password` is used for every upstream login; omitted, the client's password from `users` is reused. |
| `users: Record<user, password>` | required | `auth_file` |
| `authType` | `"md5"` | `auth_type`: `md5`, `plain`, `scram-sha-256` or `trust` (the user must still be listed). |
| `poolSize` | `5` | `default_pool_size`, per `(user, database)` |
| `queryWaitTimeoutMs` | `120000` | `query_wait_timeout` (seconds there). `0` waits forever. |
| `ignoreStartupParameters` | `[]` | `ignore_startup_parameters` |
| `host`, `port` | `127.0.0.1`, `0` | `listen_addr`, `listen_port` |

## Behavior

- **Startup.** SSLRequest and GSSENCRequest are answered `N`. A startup packet for a protocol
  other than 3.0 is FATAL `08P01 unsupported protocol version`. A startup parameter PgBouncer 1.25
  does not track (`user`, `database`, `application_name`, `client_encoding`, `DateStyle`,
  `TimeZone`, `standard_conforming_strings`, `IntervalStyle`) and that is not in
  `ignoreStartupParameters` is FATAL `08P01 unsupported startup parameter: <name>`, so
  `pg`'s `options: "-c …"` is refused.
- **Authentication.** Clients authenticate against `users` with `authType`. An unknown user or a
  wrong password is FATAL `28P01 password authentication failed for user "<user>"`. After
  login the client receives AuthenticationOk, the upstream server's ParameterStatus set (learned
  from the pool's first backend), a BackendKeyData that belongs to the proxy, and
  ReadyForQuery `I`. A PasswordMessage and the first Query in the same TCP segment both run.
- **Upstream login.** The proxy logs in upstream as the client's user and database, answering
  trust, cleartext, MD5 and SCRAM-SHA-256 (without channel binding). Any other method (Kerberos,
  GSSAPI, SSPI, SCRAM-SHA-256-PLUS only) and any upstream error is FATAL to the client: the
  upstream ErrorResponse's SQLSTATE and message, or `08P01 unsupported server authentication
  method: <code>`.
- **Transaction pooling.** A client is given a backend from its `(user, database)` pool when it
  sends a query frame (Query, Parse, Bind, Describe, Execute, Sync, FunctionCall, …), and keeps it
  until the backend sends ReadyForQuery `I` with no Query/Sync/FunctionCall response still owed
  (so pipelined queries all reach the same backend and come back in order). The backend then
  returns to the idle pool unchanged: no `DISCARD ALL`, so `SET`, prepared statements and other
  session state are seen by whichever client gets it next.
- **Waiting.** When all `poolSize` backends are busy the client waits in a FIFO queue. After
  `queryWaitTimeoutMs` it gets FATAL `53300 query_wait_timeout` and is disconnected.
- **Disconnects.** A client that disconnects while it holds a backend (mid-query or with a
  transaction open) has that backend closed, never reused, so no other client receives its
  frames or inherits its transaction. A backend that dies under a client gives the client FATAL
  `08P01 server conn crashed?`.
- **CancelRequest** with the proxy's key is forwarded to the upstream with the key of the
  backend the client holds at that moment; it does nothing when the client holds none.

## Test controls

- `proxy.stats()` → `{ pools, activeBackends, idleBackends, waitingClients, totalCheckouts }`.
  `totalCheckouts` counts the times a client was given a backend for queries (the login-time
  parameter fetch is not counted).
- `proxy.fault(preset, { count? })` arms a failure for the next `count` (default 1) checkouts;
  `proxy.clearFaults()` disarms them.
  - `query_wait_timeout`: the client is FATAL `53300 query_wait_timeout` at once.
  - `server_closed_unexpectedly`: the backend it was given is closed and the client is FATAL
    `57P01 server closed the connection unexpectedly`.
- `proxy.connectionString(user, database?)` is a `postgres://` URL with that user's password.

## API

- `/proxy`: `createPgBouncerProxy(options)` returns an unbound `PgBouncerProxy` (`listen`, `port`,
  `host`, `connectionString`, `stats`, `fault`, `clearFaults`, `close`);
  `startPgBouncerEmulator(options)` creates one and resolves once it is listening.
- Root: the portable PostgreSQL v3 codec. `FrameReader` reassembles startup packets
  (`readStartup`) and typed messages (`readMessage`) from socket chunks; `message(type, …parts)`,
  `startupMessage(params)` and `errorResponse(severity, code, text)` encode frames;
  `parseFields(body)` decodes ErrorResponse/NoticeResponse fields; `ProtocolError` is a malformed
  frame. `PROTOCOL_VERSION_3`, `SSL_REQUEST_CODE`, `GSSENC_REQUEST_CODE` and
  `CANCEL_REQUEST_CODE` are the startup codes. The option, stats and fault types are exported too.

## Deliberately not modelled

- Session and statement pool modes (`pool_mode = session | statement`), and with them
  `server_reset_query`.
- TLS termination: SSLRequest is always refused with `N`.
- The `pgbouncer` admin database (`SHOW POOLS`, `SHOW STATS`, `PAUSE`, `RELOAD`, …).
- HBA files (`auth_hba_file`), `auth_query`, `auth_user`, LDAP/PAM/cert auth.
- Client startup parameters are accepted but not replayed onto the backend (PgBouncer's
  `track_extra_parameters` synchronization), and `max_client_conn`, `reserve_pool_size`,
  `server_lifetime`, `server_idle_timeout`, `query_timeout`, `idle_transaction_timeout` and
  protocol-level prepared statement tracking (`max_prepared_statements`) are not implemented.

## Live parity

`bun run --cwd packages/service/pgbouncer parity` (or `bun run parity:service -- pgbouncer`)
compares a few scenarios (GUC leak, `options` refusal, wrong password, a plain query) against a
real PgBouncer given as `PGBOUNCER_URL` (transaction mode, pool size 1). Without it it exits 2.

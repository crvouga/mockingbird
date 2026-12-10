# PgBouncer (Mockingbird subset) — support

Work in progress. Targets PgBouncer 1.25.x with `pool_mode = transaction` and
`server_reset_query_always = 0`, speaking PostgreSQL frontend/backend protocol 3.0.

## Evidence

| Source | Used for |
| --- | --- |
| [PgBouncer configuration](https://www.pgbouncer.org/config.html) and the PgBouncer source/NEWS (via Context7) | `auth_type` default `md5`, `default_pool_size`, `query_wait_timeout` (default 120 s), `ignore_startup_parameters`, tracked startup parameters, `server_reset_query` not run in transaction mode |
| [PostgreSQL protocol](https://www.postgresql.org/docs/current/protocol.html) | message framing, SSLRequest/CancelRequest codes, MD5 and SCRAM-SHA-256 exchanges, ReadyForQuery transaction status |
| New-service request #976 | the SQLSTATEs and messages listed below as "reporter-specified" |

**Not oracle-verified.** No real PgBouncer was run while building this package. The acceptance
tests run the proxy against `@crvouga/mockingbird-service-postgres`, not a real PostgreSQL.
`bun run parity` compares a few scenarios with a real PgBouncer when `PGBOUNCER_URL` is set.

## Surface

| Area | Status | Notes |
| --- | --- | --- |
| SSLRequest / GSSENCRequest | supported | answered `N` |
| StartupMessage 3.0 | supported | other versions: FATAL `08P01 unsupported protocol version` |
| Untracked startup parameter (`options`, `extra_float_digits`, …) | supported | FATAL `08P01 unsupported startup parameter: <name>` unless in `ignoreStartupParameters` |
| Client auth `md5` (default), `plain`, `scram-sha-256`, `trust` | supported | users from the `users` map |
| Unknown user / wrong password | supported | FATAL `28P01 password authentication failed for user "<user>"` |
| AuthenticationOk, ParameterStatus, BackendKeyData, ReadyForQuery `I` | supported | parameters come from the pool's first upstream backend; the key is the proxy's |
| Upstream auth trust, cleartext, MD5, SCRAM-SHA-256 | supported | other methods: FATAL `08P01 unsupported server authentication method: <code>` |
| Simple query (`Q`) | supported | streamed byte-for-byte |
| Extended query (`P`/`B`/`D`/`E`/`S`/`H`/`C`) | supported | streamed byte-for-byte; protocol-level prepared statements are not tracked across backends |
| COPY | passes through | not specifically tested |
| Pipelining | supported | the backend is held until every Query/Sync has its ReadyForQuery |
| Release on ReadyForQuery `I` without `DISCARD ALL` | supported | session state leaks between clients |
| Client disconnect while holding a backend | supported | the backend is closed, not pooled |
| Bounded pool per `(user, database)` | supported | `poolSize`, default 5 |
| Wait queue and `query_wait_timeout` | supported | FATAL `53300 query_wait_timeout` (reporter-specified) |
| CancelRequest | supported | forwarded with the held backend's pid/secret |
| Fault presets | supported | `query_wait_timeout` (53300), `server_closed_unexpectedly` (57P01, reporter-specified) |
| `stats()` | supported | `pools`, `activeBackends`, `idleBackends`, `waitingClients`, `totalCheckouts` |

## Known or possible divergences

- **SQLSTATE for `query_wait_timeout`.** The request specifies `53300`. PgBouncer reports most
  pooler-side disconnects with `08P01`; which code 1.25 sends for this one has not been checked
  against a running PgBouncer.
- **Unknown user.** Real PgBouncer may run a fake MD5/SCRAM exchange before refusing an unknown
  user; the emulator does the same for `md5`, `plain` and `scram-sha-256` (the client is
  challenged, then refused) and refuses at once for `trust`.
- **Startup parameters** the client sends are not applied to the backend it later receives.
- **Server-side protocol details** such as `server_lifetime` recycling, `server_check_query` and
  `max_prepared_statements` are not modelled.

## Deliberately not modelled

Session and statement pool modes, TLS termination, the `pgbouncer` admin database
(`SHOW POOLS`, `SHOW STATS`, …), and HBA files.

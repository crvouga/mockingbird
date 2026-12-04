# Public fleets on Cloudflare

A Worker routes each named fleet to one SQLite-backed Durable Object. The object owns its
configuration, emulator state, request quota, and the authenticated connection to its owner's
localhost services. No container, PostgreSQL database, R2 bucket, or consumer Cloudflare account
is required. Hosting is free to consumers within the service limits. The operator must still
provision a Cloudflare account, DNS and certificates; Cloudflare's free allowances are shared
across that account, not allocated afresh for every fleet.

**Deployment status:** this package is an implementation and local deployment configuration,
not an announcement of an available public endpoint. `fleets.example.com` is a placeholder.
Production infrastructure must be allocated through `crvouga/personal` before consumers can use it.

## One config, one command

Start your local applications normally, then create `mockingbird.expose.yaml`:

```yaml
version: 1
name: my-stack
endpoint: https://fleets.example.com # replace with the deployed control origin
services:
  email: { target: resend }
  billing: { target: stripe }
  storage: { target: s3 }
tunnels:
  web: { port: 3000 }
  api: { port: 8080 }
```

```sh
npx @crvouga/mockingbird-fleet expose --config mockingbird.expose.yaml
```

Until the release containing this command is published, run from this checkout:

```sh
bun packages/adapters/fleet/src/cli.ts expose --config mockingbird.expose.yaml
```

The command claims the name on first use, applies the config, prints the URLs, and stays connected:

- `https://my-stack.fleets.example.com/` — fleet dashboard.
- `https://my-stack.fleets.example.com/email` — hosted emulator API base URL.
- `https://web--my-stack.fleets.example.com/` — localhost port 3000, preserving the root path.
- `https://api--my-stack.fleets.example.com/` — localhost port 8080.

Point vendor SDK base URLs at the printed emulator endpoints. Configure browser API origins,
OAuth callback URLs, allowed hosts and application public URLs with the printed tunnel origins.
The tunnel does not rewrite HTML, JavaScript, cookies, redirects, or application configuration.
A local API may call hosted emulators directly; hosted emulators do not make outbound webhook
requests in this version.

The command creates an ownership credential in `.env.local` with restrictive file permissions
and adds that file to `.gitignore`. Keep it private and backed up. The shared YAML contains no
credential. Reusing the same config and credential reuses the fleet and its state; another person
cannot take its name. Losing the credential loses control of that name. There is no account or
recovery workflow yet. Do not commit `.env.local`, including if your repository already tracks it.

An authenticated `DELETE /api/fleets/<name>` on the control origin deletes the fleet and its
stored state, disconnects tunnels, and releases its name for anyone to claim.

Ctrl-C closes the local tunnels. The hosted emulators and their state remain available. A lost
connection reconnects automatically. Only declared ports on `127.0.0.1` can be reached; request
paths cannot select a different host or port. Every exposed local route is public, including any
admin route your application exposes. Use development data and your app's own authentication.

## Supported scope and limits

This is an **HTTP stack** implementation, not a transparent tunnel for every localhost protocol.

- Hosted catalog: GitHub, Resend, S3, Stripe, AWS Support, Tavily and Twilio.
- Up to 8 combined emulators and local tunnels per fleet.
- Names and aliases use lowercase DNS labels, up to 30 characters. `--` is reserved for routing.
- 10,000 service requests per fleet per UTC day; account-wide Cloudflare free quotas also apply.
- 120 KiB persisted fleet state, including configuration and complete emulator archives.
- 1 MiB request/response bodies; 16 pending tunneled requests per fleet; 30-second tunnel timeout.
- HTTP responses are buffered. WebSocket upgrades (including development HMR), SSE/streaming,
  raw PostgreSQL/Redis/TCP and UDP are not supported by this transport. Keep databases local and
  access them through your tunneled API. This does not yet expose an arbitrary entire local stack.
- The service map can gain aliases without losing existing emulator state. Removing or changing
  existing emulator targets requires `expose --prune` because it deletes those services' stored
  state. Unchanged services retain their state. Tunnel ports can change on the next command run.
- Emulator control headers are stripped and namespaces fixed to `default`. Most admin controls
  are disabled; permitted state/health controls require the owner Bearer credential.
- State is persisted before the response is acknowledged, including after GETs. Failed persistence
  discards the cached runtime so the next request restores the last committed state. Named fleet
  checkpoints and runtime snapshot histories are not offered as durable features.

Requests beyond quotas fail; there is no billing or automatic paid upgrade for consumers.
The deployment uses hibernating incoming WebSockets, but pending HTTP requests keep the object
active until completion or timeout. Free request/row/storage budgets remain finite. Application
limits reduce abuse but do not guarantee availability under a distributed attack.

## Operator deployment

```sh
bun run --cwd packages/adapters/cloudflare typecheck
bun test packages/adapters/cloudflare
bun run --cwd packages/adapters/cloudflare build # Wrangler dry-run, no deployment
```

The Wrangler configuration declares the `Fleet` Durable Object class with a `new_sqlite_classes`
migration, the `FLEETS` namespace, `FLEET_DOMAIN`, and rate limit bindings. Production must set
`FLEET_DOMAIN` to the allocated control hostname and route both that host and `*.FLEET_DOMAIN`
to this Worker. `/health` on the control origin is the readiness endpoint.

**Wildcard DNS is not enough for HTTPS.** Worker Custom Domains do not support wildcards.
Use proxied DNS and Worker routes, with a certificate covering both the control hostname and its
wildcard. Cloudflare Universal SSL covers only the zone apex and its first-level subdomains;
a hostname such as `fleets.example.com` needs additional coverage for `*.fleets.example.com`.
The `alias--fleet` form avoids another level beneath the fleet hostname.

This repository's hosting contract requires a `crvouga/personal` infrastructure issue for the
Worker deployment, namespace, routes, DNS and TLS. Do not deploy directly with a personal token,
modify provider DNS by hand, or reuse the existing container fleet's database credentials. The
operator's deployment credentials belong in GitHub Actions secrets; no consumer needs them.

Official references (consulted for this implementation):

- [Durable Objects free allowances](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [SQLite storage and output gates](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [Hibernating WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [Worker routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)
- [Universal SSL coverage](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)
- [Hosting contract](https://www.chrisvouga.dev/llms-cloud.txt)

Managed production allocation is tracked in [personal#556](https://github.com/crvouga/personal/issues/556).

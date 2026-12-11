# Getting started: your first test against an emulator

Install one emulator, point the vendor's own SDK at it, and run a passing test, with no Docker, no network and no vendor account.

<!-- search: quick start first test install vitest stripe sdk in-process createRuntime fetch serve one emulator fleet mockingbird.json -->

An emulator is an npm package that answers the same HTTP requests as a real service (Stripe,
Twilio, Amazon S3 and [the rest of the catalog](https://mockingbird.codes/services)) from state
it keeps in memory. It is written in isomorphic TypeScript: the same package runs in-process in Node 22+,
Bun 1.2+, browsers, and Workers. This page uses the Stripe emulator; every other HTTP emulator works
the same way with its own SDK.

## 1. Install

Install the emulator, the official SDK it stands in for, and a test runner:

```bash
npm install -D @crvouga/mockingbird-service-stripe stripe vitest
```

## 2. Write a test

Save this as `stripe.test.ts`:

```ts
import Stripe from "stripe"
import { expect, test } from "vitest"
import { createRuntime } from "@crvouga/mockingbird-service-stripe"

// The Stripe emulator, inside the test process: no server, no network, no Stripe account.
const emulator = createRuntime()

// The official Stripe SDK. Only its HTTP client changes: requests go to the emulator.
const stripe = new Stripe("sk_test_mockingbird", {
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})

test("creates a customer and reads it back", async () => {
  const created = await stripe.customers.create({ email: "ada@example.com" })
  const found = await stripe.customers.retrieve(created.id)
  expect(found).toMatchObject({ id: created.id, email: "ada@example.com" })
})
```

`createRuntime()` starts the emulator inside the test process and returns its `fetch`. The SDK's
`httpClient` is the one option that changes: the Stripe SDK sends its requests to that `fetch`
instead of `api.stripe.com`, and the emulator answers with the same JSON, status codes and errors.

## 3. Run it

```bash
npx vitest run
```

```text
 Test Files  1 passed (1)
      Tests  1 passed (1)
```

The customer was created and read back by the Stripe SDK, against state the emulator holds in
memory. Nothing left the process, and the next `createRuntime()` starts from the same boot state.

## Use another emulator

Every HTTP emulator has the same `createRuntime().fetch(request)` entry point. Each one's page in
the [emulator catalog](https://mockingbird.codes/services) leads with its install command and a
usage example with that vendor's own SDK, then lists the operations it supports and the ones it
does not. Database emulators expose their documented SQL or wire protocol instead of `fetch`.

Starting points for common integrations:

- [Stripe emulator](https://mockingbird.codes/services/stripe): payments, billing, and webhooks.
- [PostgreSQL emulator](https://mockingbird.codes/services/postgres): the PostgreSQL SQL dialect, in memory, with an optional wire-protocol server.
- [Amazon S3 emulator](https://mockingbird.codes/services/s3): buckets and object storage.
- [Twilio emulator](https://mockingbird.codes/services/twilio): Verify, Lookup, Messaging and voice.

Read each package README and its coverage notes before relying on an operation: each package
declares the vendor surface it implements and the evidence for its parity.

## Next steps

Once a test passes, these cover the other ways to run emulators and to control them:

- [Serve an emulator on a local port](#serve-an-emulator-on-a-local-port), when your app takes a base URL instead of a `fetch`.
- [Control an emulator](#control-an-emulator): reset, snapshot, move the clock and inject faults between tests.
- [Build a checkout in-process](#run-in-process-in-a-test) with the PostgreSQL and Stripe emulators together.
- [Mount an emulator inside your app](#mount-an-emulator-inside-your-app), under your own origin.
- [Run a fleet](#run-a-fleet): several emulators from one `mockingbird.json`, each on its own port, with one dashboard.

## Serve an emulator on a local port

When the app talks to one vendor, serve that emulator alone. Every service package has a CLI:

```bash
npx mockingbird-stripe serve --port 8787
```

Point your SDK's base URL at the printed endpoint. HTTP emulators share the same
[admin controls](ADMIN_CONTROLS.md) under `/__admin`:

| Route | Purpose |
| --- | --- |
| `GET /__admin/health` | Readiness |
| `GET /__admin` | Every route and control header, with a summary each |
| `GET /__admin/controls` | The namespace's seed, clock, latency, faults and snapshots. [Control document](admin-controls/CONTROL_DOCUMENT.md) |
| `POST /__admin/reset` | Return the namespace to its boot state. [Reset](admin-controls/RESET.md) |
| `POST /__admin/snapshots` | Save the namespace. [Snapshot and restore](admin-controls/SNAPSHOT_AND_RESTORE.md) |
| `POST /__admin/snapshots/<id>/restore` | Put that namespace back. Same page: the admin screen is **Snapshot & restore** |
| `POST /__admin/clock` | Set, freeze or advance time. [Clock](admin-controls/CLOCK.md) |
| `POST /__admin/faults` | Make requests fail. [Faults](admin-controls/FAULTS.md) |
| `GET /__admin/state` | Collections and stored records. [Journal, metrics and state](admin-controls/JOURNAL_AND_STATE.md) |
| `GET /__admin/requests` | Request journal |
| `GET /__admin/ui` | Interactive runtime administration |

## Control an emulator

The same controls apply at boot, over `/__admin`, and in request headers. Start with a frozen
clock and a seed, then let each test isolate, shape and rewind its own state:

```bash
npx mockingbird-stripe serve --port 8787 --seed 7 --clock 2030-01-01T00:00:00Z --freeze
```

```ts
// Each worker gets its own records, clock, faults and ids.
const headers = { "x-mockingbird-namespace": `worker-${workerId}` }

// Fail the next charge, then prove the retry works.
await fetch("http://localhost:8787/__admin/faults", {
  method: "POST",
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify({ preset: "rate_limited", count: 1 }),
})

// Or shape one request from its own headers.
await fetch("http://localhost:8787/v1/customers", {
  headers: { ...headers, authorization: "Bearer sk_test_mockingbird", "x-mockingbird-delay": "2s" },
})

// Between tests: back to exactly the boot state.
await fetch("http://localhost:8787/__admin/reset", { method: "POST", headers })
```

Each control has its own page with its full interface:
[namespaces](admin-controls/NAMESPACES.md), [reset](admin-controls/RESET.md),
[snapshot and restore](admin-controls/SNAPSHOT_AND_RESTORE.md) (`POST /__admin/snapshots/<id>/restore`, or **Restore** on the **Snapshot & restore** screen), [clock](admin-controls/CLOCK.md),
[checkpoints and branches](admin-controls/CHECKPOINTS_AND_BRANCHES.md),
[faults](admin-controls/FAULTS.md), [latency and timeouts](admin-controls/LATENCY_AND_TIMEOUTS.md),
[seed and determinism](admin-controls/SEED_AND_DETERMINISM.md),
[boot](admin-controls/BOOT.md) and [request headers](admin-controls/REQUEST_HEADERS.md).
[Admin controls](ADMIN_CONTROLS.md) is the map, and the
[reference](admin-controls/REFERENCE.md) lists every route and header.

Use `adminPrefix` or `--admin-prefix` to relocate the control routes. Configure an admin
key when you need one; see [Authoring a service](AUTHORING_A_SERVICE.md) for the shared
control interface and [Fleets](FLEETS.md) for coordinating several emulators.

## Run in-process, in a test

Every HTTP emulator is also a Fetch handler: `createRuntime().fetch(request)` answers the SDK
inside the test process. Use it for unit and integration tests that can inject a `fetch`.

### Install the packages

This checkout example uses PostgreSQL for products and orders, and Stripe for payments. Install both emulators alongside your development dependencies:

```bash
npm install -D @crvouga/mockingbird-service-postgres @crvouga/mockingbird-service-stripe
```

The portable entry runs in Node 22+, Bun 1.2+, browsers, and Workers. Listening servers use
the separate `./server` entry or CLI. Follow the service guide for SDK configuration and
synthetic credentials; local emulation needs no vendor account.

Bundling emulators into a browser app or worker: every emulator depends on the same
`@crvouga/mockingbird-runtime`, so a bundle of several carries one runtime. The admin page's
client (about 1.3 MB) ships once, as that package's `dist/admin-ui.js`, and loads with a dynamic
`import()` on the first `/__admin/ui` request. With code splitting (`esbuild --splitting`, Vite, Rollup, webpack) it
stays out of your main chunk. In a single-file bundle that never serves the admin page, leave it
out with `--external:./admin-ui.js`; `/__admin/ui` then answers 503.

### Build a checkout

Save these three files in the same directory. The Data → API → Client flow reads a product, confirms a payment, and stores the order. The PostgreSQL engine, Stripe emulator, and application API all run locally.

#### Data · `data.ts`

Seed a product catalog and an orders table in the PostgreSQL emulator.

```ts
import { Database } from "@crvouga/mockingbird-service-postgres"

export const db = new Database()

db.exec(`
  CREATE TABLE products (id text PRIMARY KEY, name text, price integer);
  CREATE TABLE orders (id text PRIMARY KEY, product_id text, payment_id text);

  INSERT INTO products VALUES ('starter-kit', 'Developer starter kit', 2900);
`)

// Real SQL, in memory. No database server to configure.
console.log(db.query("SELECT name, price FROM products"))
// [{ name: "Developer starter kit", price: 2900 }]
```

#### API · `api.ts`

Read a product, charge it with the Stripe SDK, and persist the order. The emulator answers the SDK in this process.

```ts
import Stripe from "stripe"
import { createRuntime } from "@crvouga/mockingbird-service-stripe"
import { db } from "./data.ts"

// The Stripe SDK your application already uses. Only its HTTP client changes:
// requests reach the emulator in this process instead of api.stripe.com.
const emulator = createRuntime()
export const stripe = new Stripe("sk_test_mockingbird", {
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})

export const api = {
  async fetch(request: Request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/orders") {
      return Response.json({ error: "Not found" }, { status: 404 })
    }
    const { productId } = await request.json()
    const [product] = db.query<{ price: number }>(
      "SELECT price FROM products WHERE id = $1", [productId],
    )
    if (!product) return Response.json({ error: "Product not found" }, { status: 404 })

    const intent = await stripe.paymentIntents.create({
      amount: product.price, currency: "usd",
      payment_method: "pm_card_visa", confirm: true,
    })
    if (intent.status !== "succeeded") {
      return Response.json({ paymentStatus: intent.status }, { status: 402 })
    }

    const orderId = crypto.randomUUID()
    db.prepare("INSERT INTO orders VALUES ($1, $2, $3)").run(orderId, productId, intent.id)
    return Response.json({ orderId, paymentStatus: intent.status }, { status: 201 })
  },
}
```

#### Client · `client.ts`

Place an order through the application's Fetch handler. The whole flow stays local.

```ts
import { api } from "./api.ts"

// The same Request / Response interface your client already uses.
export const response = await api.fetch(new Request("http://app.local/orders", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ productId: "starter-kit" }),
}))

export const order = await response.json()
console.log(response.status)       // 201
console.log(order.paymentStatus)   // "succeeded"

// Product read → payment confirmed → order saved.
// PostgreSQL + Stripe + your API, without a single network request.
```

#### Run the client

```bash
bun client.ts
# Node: npx tsx client.ts
```

The client prints `201` and `succeeded`. The paid order remains in PostgreSQL, and the payment remains in the Stripe emulator. The Stripe SDK builds the same request it sends to `api.stripe.com`; its HTTP client hands that request to the emulator in this process, so the application code calling the SDK does not change. Use fresh emulators or reset their state between independent tests.

When your SDK accepts a Fetch implementation, inject the emulator's handler as documented in the service guide. When the SDK requires a base URL, [run a fleet](#run-a-fleet) or start a single listening server.

## Mount an emulator inside your app

HTTP runtimes expose `mount(prefix)`, which shares the runtime's state and controls while
serving requests beneath your application's origin. It returns `fetch` and the method
handlers needed by [Next.js App Router](https://nextjs.org/docs/app/api-reference/file-conventions/route):

```ts
// app/api/mock/google/[...path]/route.ts
import { createRuntime } from "@crvouga/mockingbird-service-google"

const google = createRuntime({
  fixtures: { users: [{ email: "fixture@example.test", name: "Fixture" }] },
})

export const { GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS } =
  google.mount("/api/mock/google")
```

For another Fetch-based framework, forward its Web `Request` to the mounted `fetch` handler.
In Nuxt/Nitro with [h3 v1](https://v1.h3.dev/utils/request), use
`defineEventHandler(event => handler.fetch(toWebRequest(event)))` with
`handler = google.mount("/api/mock/google")`; import `toWebRequest` from `h3`. With
[h3 v2](https://h3.dev/guide/api/h3event), pass `event.req` directly. Only the selected provider
package is required by Mockingbird. Keep the runtime outside the per-request function.

OIDC discovery advertises the incoming origin and mount path; namespace carrier paths remain
usable underneath the mount. Local OAuth forms, redirects, cookies, pagination links and the
admin UI stay under that path. Absolute OAuth callback URLs keep their configured destination.
Non-HTML binary and streaming responses pass through; HTML pages are rewritten. An explicit `baseUrl` overrides the advertised
origin, for example when a reverse proxy provides the public address. Socket Mode still uses
Slack's Node listener.

## Run a fleet

A fleet is several emulators started together from one `mockingbird.json`: one command starts
each emulator on its own port, with one controller to reset, snapshot and
[namespace](admin-controls/NAMESPACES.md) them together, and one dashboard for their admin UIs
and the notifications your app sends. Use it when your app talks to more than one service, or
when it takes base URLs rather than a `fetch`.

This fleet runs Stripe for payments, Twilio for SMS and WhatsApp, and Resend for email. Swap in
the emulators your app calls: a service is named by its package suffix
(`@crvouga/mockingbird-service-stripe` is `stripe`). Node 22 or newer.

1. **Install** the fleet tool and one package per emulator:

   ```bash
   npm install -D @crvouga/mockingbird-fleet @crvouga/mockingbird-service-stripe @crvouga/mockingbird-service-twilio @crvouga/mockingbird-service-resend
   ```

2. **Declare** the fleet in `mockingbird.json`, next to your `package.json`:

   ```json
   {
     "control": { "port": 9000 },
     "services": {
       "stripe": { "port": 9001 },
       "twilio": { "port": 9002 },
       "resend": { "port": 9003 }
     }
   }
   ```

3. **Start** it. One process runs every emulator, the controller and the dashboard; Ctrl+C stops them all:

   ```bash
   npx mockingbird-fleet serve --config mockingbird.json --dashboard --ready-file ready.json
   # fleet ready: http://127.0.0.1:9000/__admin/fleet
   # dashboard:   http://127.0.0.1:8790
   ```

4. **Point your app at it.** `ready.json` has every emulator's URL as `services.<name>.url`. Set
   each SDK's base URL to it, with any synthetic key; no vendor account is needed:

   ```bash
   STRIPE_API_HOST=127.0.0.1 STRIPE_API_PORT=9001 STRIPE_API_PROTOCOL=http   # new Stripe(key, { host, port, protocol })
   TWILIO_API_BASE_URL=http://127.0.0.1:9002                                 # twilioMockUrl(uri, base)
   RESEND_BASE_URL=http://127.0.0.1:9003                                     # read by the resend SDK itself
   ```

   The variable names are your application's own, except `RESEND_BASE_URL`. Each
   [package README](https://mockingbird.codes/services) shows the SDK option to set.

5. **Open the dashboard** at `http://127.0.0.1:8790`. The **Emulators** tab is every emulator's
   admin UI: state, clock, faults, request journal and snapshots. The **Notifications** tab shows
   every SMS, WhatsApp message, email, push and chat message your app sent, on a phone, a webmail
   inbox and a chat window.

Send a text through the Twilio emulator and watch it arrive in the Notifications tab:

```bash
curl http://127.0.0.1:9002/api/2010-04-01/Accounts/AC00000000000000000000000000000000/Messages.json \
  -u AC00000000000000000000000000000000:fixture-token \
  --data-urlencode "To=+12025550123" --data-urlencode "From=+12025550100" \
  --data-urlencode "Body=Your code is 123456"
```

### What the fleet gives you

- **One config, one process.** `mockingbird.json` is the whole stack: HTTP emulators, PostgreSQL
  and Redis. A failed boot names the service and closes the listeners that already started.
- **A port per emulator.** Each emulator has its own listener. Give it a fixed port, or
  `"port": 0` for a free one so parallel fleets never collide; `ready.json` (`--ready-file`, or
  `--ready-json` on standard output) lists the URLs that were actually bound.
- **One controller.** `http://127.0.0.1:9000/__admin/fleet` resets, snapshots and restores a
  namespace across every emulator in one call, and moves their clocks together.
- **One dashboard.** `--dashboard` serves every emulator's admin UI from one origin, with no
  further install. `--dashboard-port <n>` moves it; `"dashboard": true` in the config turns it on
  without a flag.
- **Notifications, with the same flag.** The Notifications tab reads the Twilio, Resend, FCM, SES,
  SNS, Customer.io, Mailosaur, Slack and Cognito emulators in the fleet. Tests read the same messages from
  the dashboard's JSON API: `GET http://127.0.0.1:8790/api/wait?to=%2B12025550123`. See
  [Notifications](NOTIFICATIONS.md).

### Control the fleet

The controller applies one operation to every emulator. Between tests:

```bash
# Every emulator back to its boot state
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/reset

# Save the whole fleet, then put it back
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/snapshots
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/snapshots/<id>/restore
```

Each emulator also answers its own [admin controls](ADMIN_CONTROLS.md) on its own port
(`http://127.0.0.1:9001/__admin/...`), and a request can pick a
[namespace](admin-controls/NAMESPACES.md) with `x-mockingbird-namespace`, so parallel test workers
share one fleet without sharing state. [Fleets](FLEETS.md) covers the configuration, discovery,
the controller's routes, archives and the dashboard.

## Other ways to run it

Every way to run an emulator, and when to use it:

| Way | Use it when | Where |
| --- | --- | --- |
| A fleet | The app talks to several services, each at a base URL | [Run a fleet](#run-a-fleet) |
| In-process, in a test | The test can hand the SDK a `fetch`; no port, no server | [Run in-process](#run-in-process-in-a-test) |
| One emulator on a port | The app talks to one vendor | [Serve one emulator](#serve-an-emulator-on-a-local-port) |
| Mounted in your app | The emulator should share your app's origin | [Mount an emulator](#mount-an-emulator-inside-your-app) |
| A fleet from code | A test runner's global setup should own the fleet | [`startFleet`](FLEETS.md#dashboard) |
| In a container | The fleet ships as one image | [Single-container reference](../packages/examples/fleet-reference/README.md) |

## Load synthetic provider fixtures

The new provider services and expanded GitHub, Slack, Resend and Twilio services accept their
typed `fixtures` shape from a JSON file in the CLI:

```json
{ "users": [{ "email": "fixture@example.test", "name": "Fixture" }] }
```

```bash
mockingbird-google serve --fixtures google-fixtures.json --port 8901
mockingbird-google serve --fixtures google-fixtures.json --base-url https://preview.example.test/google
```

Fleet entries accept inline `fixtures` and `baseUrl`; see [Fleets](FLEETS.md). Fixtures replay
after reset. Fixture files contain a provider-specific JSON object, while `--seed` continues to
control deterministic random choices. Use synthetic data. OAuth signing identities for Google,
Apple, Microsoft, Okta and Clerk persist in namespace SQLite state, so restoring a snapshot in
another process keeps its JWKS and tokens usable. Reset retains signing identity while clearing records and issued credentials.
Keep persisted fixture state private when it contains authentication material.


GitHub exposes `prepareFixtures` for tests that need generated App signing keys. Prepare once
and reuse the returned fixtures; the generated keys are returned only to your code, and
explicitly supplied keys are excluded:

```ts
import { createRuntime, prepareFixtures } from "@crvouga/mockingbird-service-github"

const prepared = await prepareFixtures({
  apps: [{ app_id: 12345, slug: "fixture-app", name: "Fixture App" }],
})
const github = createRuntime({ fixtures: prepared.fixtures })
// Use prepared.generatedPrivateKeys in your test's JWT signer; keep them private.
```

## Understand coverage and parity

The interactive playground executes the same package in your browser. Supported operations,
verified samples, and parity evidence are separate indicators. Read the package's documented
limits before relying on vendor behavior.

[Testing and parity](TESTING.md) explains reproducibility checks and differential verification
against an oracle. Report missing behavior using the [issue guide](REPORTING_ISSUES.md).

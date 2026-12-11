# @crvouga/mockingbird-service-sinch

> **Sinch emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/sinch).

Emulates the Sinch SMS Verification API, OAuth client credentials, and Number Lookup v2.
Each namespace keeps its own references, bearer tokens, lookup fixtures and SMS outbox.

## Install

```sh
npm install -D @crvouga/mockingbird-service-sinch
npx mockingbird-sinch serve
```

The CLI listens on `http://127.0.0.1:8829` by default. In a fleet, configure an
entry such as `"sinch": { "port": 0 }` and use its ready-manifest URL. Set all
three client base URLs (Verification, Lookup, and Auth) to the same emulator URL.
The original paths are preserved.

## Usage

A raw Fetch client signs the exact JSON bytes it sends. This example uses the
built-in application key `sinch-app` and its emulator-only Base64 secret.

```ts
import { createHash, createHmac } from "node:crypto"
import { createServer } from "@crvouga/mockingbird-service-sinch/server"

const emulator = await createServer()
try {
  const url = new URL("/verification/v1/verifications", emulator.url)
  const body = JSON.stringify({
    identity: { type: "number", endpoint: "+12025550123" },
    method: "sms",
    reference: "signup-test",
    smsOptions: { codeType: "Numeric", expiry: "00:05:00" },
  })
  const timestamp = new Date().toISOString()
  const contentType = "application/json"
  const digest = createHash("md5").update(body).digest("base64")
  const canonical = ["POST", digest, contentType, `x-timestamp:${timestamp}`, url.pathname].join("\n")
  const applicationSecret = Buffer.from("sinch-insecure-test-only", "utf8")
  const signature = createHmac("sha256", applicationSecret).update(canonical).digest("base64")
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": contentType,
      "x-timestamp": timestamp,
      authorization: `Application sinch-app:${signature}`,
    },
    body,
  })
  if (response.status !== 201) throw new Error(`Sinch verification returned ${response.status}`)
} finally {
  await emulator.close()
}
```

Use `settings` on the fleet entry or `--settings '{"callbackUrl":"http://127.0.0.1:3000/sinch"}'`
on the CLI. Programmatic factories take the same `settings` object. Settings can override
`applicationKey`, `applicationSecret` (Base64), `keyId`, `keySecret`, and `callbackUrl`.

| Operation | Behavior |
| --- | --- |
| `POST /verification/v1/verifications` | Requires an Application signature and UTC `x-timestamp` within five minutes of the emulator clock. Starts an SMS verification with an optional unique reference. Reusing a reference returns HTTP 409 with code 40900. |
| `GET /verification/v1/verifications/reference/{reference}` | Requires the same signing scheme with an empty body digest. Returns the verification status, number identity and country ID. An unknown reference returns HTTP 404 with code 40400. |
| `POST /oauth2/token` | Requires form-encoded `grant_type=client_credentials` and Basic credentials. The local defaults are `sinch-key:sinch-test-only`. The response carries a bearer token that expires after 3,600 emulator seconds. Invalid credentials or grant return HTTP 401. |
| `POST /v2/projects/{projectId}/lookups` | Requires an issued, unexpired bearer token and `{"number":"+12025550123","features":["LineType"]}`. Any nonempty project path segment works. Missing, unknown, or expired tokens return HTTP 401. |

### Callbacks and codes

With a callback URL, start sends a synchronous `VerificationRequestEvent` containing the
start payload, its verification ID, and the event type. The callback is signed with the same
Application credentials over its own URL path, timestamp, content type and raw body bytes.
Return `{"action":"allow"}` to issue a seeded six-character code, or
`{"action":"allow","sms":{"code":"123456","codeType":"Numeric","expiry":"00:05:00"}}`
to supply the code and expiry. Without a callback URL, start issues the code immediately.
The default code type is Numeric and default expiry is five minutes. Alpha and Alphanumeric
are also supported.

An explicit callback denial leaves the verification `DENIED` and returns HTTP 403 with
code 40300. A non-2xx response, invalid JSON, invalid SMS override, or delivery failure
leaves it `ERROR` and returns HTTP 500 with code 50000. These callback error mappings
and the HTTP 403 with code 40102 for signature failures are best guesses with no live
oracle verification. The published status enum uses `FAIL` for an expired verification.
The emulator uses `+1` for lookup `countryCode` based on the vendor's description of the
international dialing prefix. Lookup fixtures and OAuth token lifetime are also best guesses
with no live oracle verification.

Evidence comes from the [Verification OpenAPI bundle](https://developers.sinch.com/_bundle/docs/verification/api-reference/verification.yaml),
[callback signing reference](https://developers.sinch.com/docs/verification/api-reference/authentication/callback-signed-request)
and [Number Lookup v2 reference](https://developers.sinch.com/docs/number-lookup-api-v2/api-reference/).
The read-only live probe requires `SINCH_APPLICATION_KEY`, `SINCH_APPLICATION_SECRET`,
`SINCH_KEY_ID` and `SINCH_KEY_SECRET`. It checks token issuance and an unknown verification
reference. It exits 2 when credentials are absent.

### Test controls

| Control | Behavior |
| --- | --- |
| `GET /__admin/outbox?to=%2B12025550123&limit=1` | Reads the last issued SMS for that number. Its `codes` array contains the verification code. `GET /__admin/outbox/{id}` reads a message by verification ID. |
| `PUT /__admin/phones/%2B12025550123` | Accepts `{"lookup":"eligible"}` (Mobile), `{"lookup":"unsupported"}` (Landline), `{"lookup":"unavailable"}` (HTTP 503), or `{"withhold":true}`. Withholding returns 201, keeps the verification pending and suppresses callback and SMS issuance. |
| `GET /__admin/phones/%2B12025550123` | Reads the fixture and `lookups` and `verificationWrites` counters. Valid signed starts count even when they encounter a reference conflict. Authenticated, valid lookups count even when configured unavailable. |
| `POST /__admin/verifications/{reference}/code` | Accepts `{"code":"123456"}` and marks a pending, unexpired verification `SUCCESSFUL` when the code matches. |
| `POST /__admin/clock` | Advances or sets the namespace clock used for signatures, OTP expiry, and token expiry. |
| `POST /__admin/faults` | Supports `verification_rate_limited`, `auth_rate_limited`, `lookup_rate_limited` (429), and the corresponding `*_unavailable` presets (503). |
| `POST /__admin/reset` | Restores the chosen namespace to boot state. Snapshots include fixtures, counters, references, outbox and tokens. |

Select a namespace with `x-mockingbird-namespace`, a path under `/__admin/ns/{namespace}`,
or `PUT /__admin/credentials` mappings for the application key and OAuth key ID.
Bearer tokens follow their issuing key ID. When using a namespace path prefix, sign
the vendor path after the prefix.

## API

- Package root exports `createRuntime(options?)`, `SinchAPI`, `SINCH_NAMESPACE`, `document`,
  `operationIds` and `supportedOperationIds`. `SinchAPI` provides the Fetch-native API.
  `createRuntime` adds standard controls and accepts `settings` and `callbackFetch` for in-process callback delivery.
- The `/server` entry exports `createServer(options?)`, `serveTarget` and `DEFAULT_PORT`.
  The server factory defaults to a free port and returns `url`, `runtime` and `close()`.

## Deliberately not modelled

Flash call, phone call, WhatsApp and data verification, non-`+1` numbers, vendor SMS code
reporting, status by identity or ID, line features beyond LineType, result callbacks, and
delivery receipts. The emulator's code-report control models success without a vendor report
endpoint.

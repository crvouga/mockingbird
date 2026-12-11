# @crvouga/mockingbird-service-posthog

> **PostHog emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/posthog).

Stateful emulator of **PostHog** for test suites: remote feature-flag evaluation (`/flags` v2 and
the legacy `/decide` shape), remote config, event capture (`/batch/`, `/e/`, `/i/v0/e/`),
session-recording intake, the posthog-js asset and survey endpoints, and the slice of the
management API for scheduled jobs and other clients (feature-flag list/create/patch, HogQL). Admin routes configure boolean flags, variants and JSON payloads per test.

- Operation coverage: [SUPPORT.md](https://github.com/crvouga/mockingbird/blob/main/packages/service/posthog/SUPPORT.md)
- The contract (`openapi.yaml`) is hand-authored from the wire shapes of posthog-node 5.52.2,
  `@posthog/core` 1.54.0 (posthog-react-native 4.72.1's base) and posthog-js 1.433.2, and from
  direct HTTP requests. All three SDKs are proven against it (`posthog.sdk.test.ts`).

## Upgrade notes

The documentation uses generic SDK and HTTP client examples. Existing callers can keep their flag import options when upgrading.

## Install

```bash
npm install -D @crvouga/mockingbird-service-posthog
```

ESM only. Node >= 22 or Bun >= 1.2. No native dependencies. Serve it with
`npx mockingbird-posthog serve`, `createServer` from `./server` (Node), or `createRuntime` with
any Fetch server.

## Usage

Configure the SDK host (`host` in posthog-node, `api_host` in posthog-js) to point to the emulator. The default port is 8795.

```bash
npx mockingbird-posthog serve --port 8795 --import-flags dev
```

```ts
import { PostHog } from "posthog-node"
import { createRuntime } from "@crvouga/mockingbird-service-posthog"

// Test setup: the emulator and the flags this worker should see.
const emulator = createRuntime()
const admin = (path: string, body: unknown, method = "PUT") =>
  emulator.fetch(
    new Request(`http://posthog.test/__admin${path}`, { method, body: JSON.stringify(body) }),
  )
// Per-worker namespaces: map each worker's project token (the SDKs cannot add headers)…
await admin("/credentials", { credentials: { phc_worker1: "w1" } })
// …then set flags in that namespace.
await admin("/flags/example-discounts?namespace=w1", { default: true })
await admin("/flags/rx-category-intake?namespace=w1", {
  default: true,
  payload: { categories: ["trt"] },
  overrides: [{ distinct_id: "42", value: false }, { email: "qa@example.test", value: "beta" }],
})
await admin("/flags/example-links?namespace=w1", undefined, "DELETE") // absent again

// The application's posthog-node client. Only its fetch changes: requests reach the
// emulator in this process instead of us.i.posthog.com.
const posthog = new PostHog("phc_worker1", {
  fetch: (url, options) => emulator.fetch(new Request(url, options)),
})
await posthog.getFeatureFlag("example-discounts", "7") // true
await posthog.getFeatureFlag("rx-category-intake", "42") // false
posthog.capture({ distinctId: "7", event: "coupon_applied" })
await posthog.shutdown()
```

### Routes

| Route | Behaviour |
| --- | --- |
| `POST /flags/?v=2` (`&config=true`) | posthog-node, posthog-react-native, posthog-js. Body `{token, distinct_id, person_properties?, groups?, flag_keys_to_evaluate?, …}`. Answers `{flags: {<key>: {key, enabled, variant, reason, metadata: {id, version, description, payload?}}}, errorsWhileComputingFlags, requestId, evaluatedAt}`; `payload` is the JSON **string** and only accompanies an enabled flag. `config=true` adds the remote-config fields. |
| `POST /flags?v=2` | Same route without the trailing slash: a direct HTTP request, body `{api_key, distinct_id, person_properties?}`. |
| `POST /flags/` (no `v`, or `v=1`), `POST /decide/?v=3` | The legacy shape `{featureFlags: {k: bool \| variant}, featureFlagPayloads: {k: "<json>"}, errorsWhileComputingFlags, config, …}` (the Python client). `/decide/?v=4` answers the v2 shape. |
| `GET /array/{token}/config`, `…/config.js` | Remote config: `{supportedCompression: ["gzip","gzip-js"], hasFeatureFlags: true, analytics: {endpoint: "/i/v0/e/"}, sessionRecording: false \| {endpoint: "/s/"}, surveys: false, …}`; the `.js` form sets `window._POSTHOG_REMOTE_CONFIG[token]`. `hasFeatureFlags` is always true (false makes posthog-react-native skip flag loading). |
| `POST /batch/` | `{api_key, batch: [{event, distinct_id, properties, timestamp, uuid}], sent_at}`, usually `Content-Encoding: gzip`. |
| `POST /e/`, `POST /i/v0/e/` | One event, an array of events, or `{api_key, batch}`; bodies may be raw gzip (`gzip-js`), base64 `data=` forms (`compression=base64`), or JSON. Events with a known `uuid` are deduplicated. |
| `POST /s/` | Session recordings: counted (`GET /__admin/recordings`), never stored. |
| `GET /static/recorder.js`, `/static/{ver}/recorder.js` | An inert script. |
| `GET /api/surveys/?token=`, `/api/web_experiments/?token=` | `{surveys: []}`, `{experiments: []}`. |
| `GET/POST /api/projects/{id}/feature_flags/`, `GET/PATCH …/{flagId}/` | Bearer personal key required. List pages `{count, next, previous, results}` (`limit`/`offset`, what a management client follows); flags carry `filters.groups` / `multivariate` / `payloads` derived from the flag model; experiment flags retain their full variant configuration, and create/patch parse `filters` back (see below). `flagId` is the numeric id or the key. |
| `GET/POST /api/projects/{id}/experiments/`, `GET/PATCH …/{experimentId}/` | Personal-key management of project experiments: name, parameters, metrics, dates, archive state, and a live linked flag. New draft flags have control/test variants and are inactive; setting `start_date` activates them. Setting `end_date` or `archived` preserves flag activity. Lists are newest-first with terminating limit/offset links (including namespace prefixes). Draft legacy variant/rollout/payload parameters update the shared flag; running flag changes use the feature-flag API. |
| `POST /api/projects/{id}/query/` | HogQL `{query: {kind: "HogQLQuery", query}}` → `{results, columns}` from canned answers (`PUT /__admin/settings {"queryResults": […]}`), `{results: []}` otherwise. |

Every route answers with and without its trailing slash. Errors use PostHog's
`{type, code, detail, attr}` body: 401 `invalid_api_key` without a project token, 400
`missing_distinct_id`, 400 `invalid_payload` for an undecodable body, 404 `not_found`.

### Flag semantics

- **Absent vs `false`.** A flag whose `default` is omitted (or `null`) is not returned at all
  unless an override matches; `default: false` returns `enabled: false`. Inactive or deleted
  flags are never returned (as in PostHog).
- **Targeting:** overrides in order, by exact `distinct_id` or by `person_properties.email`
  (case-insensitive), then the default.
- **Variants:** a string value is a variant (`enabled: true, variant: "<key>"`).
- **Payloads:** any JSON; stored and sent as the JSON string PostHog uses.
- **Release conditions.** Admin and management writes accept PostHog's `filters` shape.
  Explicit overrides take precedence. Properties in a condition are ANDed and conditions are tried
  in order until both the properties and rollout match. The resulting flag is disabled when no
  condition wins. `flag_keys_to_evaluate` limits the flags returned.
- **Person properties.** Send properties in `person_properties`. The emulator supports
  `exact`, `is_not`, `icontains`, `not_icontains`, `regex`, `not_regex`, `gt`, `gte`, `lt`,
  `lte`, `is_set`, and `is_not_set`. Exact and substring comparisons ignore case. Ordered comparisons
  use numbers when both values are numeric and compare strings otherwise. Missing properties match
  `is_not_set`. Conditions with unsupported operators or property types do not match.
- **Rollout and variants.** PostHog's SDK uses the first 15 hexadecimal digits of
  SHA-1 of `<flag key>.<distinct id>`, divided by `0xfffffffffffffff`. Variant bucketing appends
  the `variant` salt and walks the configured weights in order. A condition's variant pins the
  assignment. Per-value `filters.payloads` entries take precedence over the flag's payload, and
  detailed responses include the payload only when enabled. The acceptance tests allow ±4
  percentage points for the sample of 1,000 IDs.
- **Evidence.** Bucketing is tested against the public [PostHog SDK implementation](https://github.com/PostHog/posthog-js/blob/main/packages/core/src/featureFlagLocalEvaluation.ts).
  Release-condition behavior is a **best guess, not oracle-verified**.
  Create/patch reject array/scalar `filters.payloads` with 400 before changing flag or linked
  experiment state. The dictionary requirement is verified against
  [PostHog's serializer regression](https://github.com/PostHog/posthog/blob/282f536aa98f6de6f03d92ec719ba2e25cab0239/products/feature_flags/backend/api/test/test_filters_schema.py#L219)
  and the local contract; seed `172181039` passes self-parity, not live management parity.

### Admin (beyond the standard contract)

| Route | Effect |
| --- | --- |
| `PUT /__admin/flags/:key` | `{default?: bool \| "variant" \| null, payload?: any, overrides?: [{distinct_id? \| email?, value?, payload?}], active?, name?, filters?}`. Omitting both `default` and `filters` makes the flag absent for everyone no override names. Bumps `metadata.version`. |
| `DELETE /__admin/flags/:key` | Remove the flag (absent). |
| `PUT /__admin/flags` | Bulk: `{flags: {<key>: spec}, replace?: true}` or `[{key, …spec}]`. |
| `GET /__admin/flags`, `GET /__admin/flags/:key` | The namespace's flags. |
| `GET /__admin/flags/evaluate?distinct_id=&email=` | What `/flags` answers for that subject, as `{flags: {key: value}}`. Pass `person_properties` as JSON or add one `prop.<key>=<value>` parameter per property. Add `v=2` for detailed flag entries. |
| `POST /__admin/flags/import` | Import `{state: {flags: {<key>: {enabled, rolloutPercentage?, payload?, filters?}}}, replace?}`. Also accepts a direct flag map or a management API page as `state`. |
| `GET /__admin/flags/export` | Export a flag map that can be posted back as `state`. |
| `POST /__admin/flags/bump` | Changes nothing server-side; returns a `generation` counter. Clients can use it to invalidate cached evaluations. |
| `GET /__admin/events?distinct_id=&event=&since=` | Captured events, oldest first (`since`: epoch ms or ISO, emulator clock). `$exception` keeps only `$lib`, `$lib_version`, `$exception_level`, `$session_id`; properties named like message/body/text/content/prompt/stack/trace/html/comment/note are dropped from every event (and from `$set`). |
| `GET /__admin/recordings` | `{count}` of `/s/` posts. |
| `GET/PUT /__admin/settings` | `{sessionRecording?: bool, flagEvaluationReasons?: bool, queryResults?: [{match?, columns?, results}]}`. |

`createRuntime({ flags: { <key>: FlagSpec } })` boots every namespace with the same shape as the
admin route, except `payload` (flag and override) is already the JSON **string**
(`payloadString(value)`). `default`, `payload` and `overrides` are optional (`null`, `null`, `[]`).
Invalid specs, such as non-list `overrides` or an override without `distinct_id`/`email`, throw a
`TypeError` naming the flag key when `createRuntime` is called.

Set `flagEvaluationReasons: true` to include release-condition diagnostics in detailed flag
responses. The `reason` includes a zero-based condition index for `condition_match` or a null
index for `out_of_rollout_bound` and `no_condition_match`.

Snapshot imports validate the entire input before applying it. Inactive entries are retained for
management reads and omitted from evaluation. A top-level percentage supplies a release condition
when no groups are supplied. The report counts `imported` flags and `replaced` existing flags
(overwritten or removed with `replace: true`). Its `unmodelled` array lists each unsupported filter
reason by flag key. The original filters are preserved for readback.

The legacy `{from: "state.json", env: "dev" | "prod", project?, replace?}` import and inline
`state: {flags: […]}` still accept the bundled lifecycle format. `live` imports as true or the
largest variant, `rollout 0` / `targeted` / `ramping` as false, and `inactive` / `missing` are
omitted. Use `--import-flags dev|prod` for the bundled state or `--import-flags-file <path>` to
seed from a JSON file before serving. The configured file can be imported again with
`{from: "<path>"}`. Programmatic runtimes can supply a `readFlagSnapshot` resolver for named
snapshots.

Fault presets (`POST /__admin/faults {"preset": "<name>", "count"?: n}`; `GET /__admin/faults/presets`),
each on `/flags` and `/decide`: `flags_5xx`, `flags_429` (`retry-after: 1`), `flags_hang`
(1.5 s), `errors_while_computing`
(`errorsWhileComputingFlags: true`, flags still present), `quota_limited`
(`quotaLimited: ["feature_flags"]`, no flags). Plus `capture_5xx` on the capture endpoints.
Each preset adds one rule per route, so `count` applies per route.

### Namespaces

PostHog SDKs cannot add headers. Choose a namespace by:

- **host prefix** (primary): `POSTHOG_HOST=http://127.0.0.1:8795/__admin/ns/w1`. Every SDK builds
  `${host}/path`, so `/__admin/ns/w1/flags/?v=2` selects `w1`.
- **project token**: `PUT /__admin/credentials {"credentials": {"phc_…": "w1"}}`. The token is
  read from `/array/{token}/…`, `?token=`, the body (`token`, `api_key`, or a batch's first
  event's `properties.token`, after decoding gzip/base64), or a personal key's
  `Authorization: Bearer` on the management API.
- `x-mockingbird-namespace`, for raw clients.

The management API's `next` page URL preserves the configured admin prefix and namespace.
Send the personal key in the Authorization header on each page request.

### Deliberately not modelled

- Cohorts, group targeting and local evaluation (`/api/feature_flag/local_evaluation`).
- Experiment statistics, exposure cohorts, metric execution, special launch/archive/ship endpoints, approval policies, advanced experiment filters, and `feature_flag` configuration writes through experiments. Management flags use the existing namespace-wide project alias model; experiment records additionally filter by project id.
- Session-recording content, heatmaps, surveys and web experiments (the endpoints answer empty).
- HogQL execution: queries answer canned results.
- Person profiles: `$identify` / `$set` events are stored for assertions but do not feed
  targeting; send `person_properties` on `/flags` as the SDKs do.
- Project isolation by project id on the management API: one flag set per namespace.
- Real remote-config fields beyond what the SDKs read.

## API

| Export | Kind | Description |
| --- | --- | --- |
| `PostHogAPI` | class | The in-process emulator: `fetch(request)`, `reset()`, `evaluate(subject, keys?)`, `events(query?)`, `flagList()`, `state`. Options: `sqlite`, `now`, `namespace`, `flags`, `settings`. |
| `createRuntime` | function | The emulator with the full service contract (health, admin, namespaces by prefix/token/header, presets, journal). Options: `flags`, `settings`, `clock`, `seed`, `adminKey`, `onLog`, `sqlite`. |
| `POSTHOG_PRESETS` | object | Every named fault preset. |
| `POSTHOG_NAMESPACE` | string | The service name, `"posthog"`. |
| `evaluateFlag` | function | Evaluate one flag record for `{distinct_id, person_properties}` (`undefined` = absent). |
| `parseFlagSpec` | function | Validate an admin flag body into a `FlagSpec`. |
| `normalizeFlagSpec`, `normalizeFlagSpecs` | functions | Validate boot `flags` specs eagerly and fill omitted `default`, `payload` and `overrides` (throws a `TypeError` naming the flag on a bad shape). |
| `payloadString` | function | A payload as PostHog stores it (JSON string, or `null`). |
| `specsFromState`, `valueForState` | functions | Map a `state.json` file (or one flag state) to flag specs. |
| `ACME_FLAG_STATE` | object | The synthetic flag state used by the default import. |
| `decodePostHogBody`, `tokenFromBody` | functions | Undo PostHog body envelopes (gzip, gzip-js, base64 `data=`); find the project token in a body. |
| `scrubProperties` | function | The event-property scrubbing applied before storage. |
| `document`, `operationIds`, `supportedOperationIds` | values | The vendored OpenAPI contract and its operation ids. |
| `createServer`, `serveTarget`, `DEFAULT_PORT` (`./server`) | Node | Serve over `node:http`; the `serve` CLI target (`--import-flags dev\|prod`, `--import-flags-file <path>`, `--session-recording`); port 8795. |

Part of [mockingbird](https://github.com/crvouga/mockingbird).

# GitHub HTTP and issue compatibility

The profile below targets REST API **2026-03-10**. It is a **best guess, not
oracle-verified** for issues #1006–#1011. Official sources support the main behavior;
local tests establish this emulator's contract. No live credential, account-specific
permission check or live mutation was used to verify these fixes.

## Credential fixtures (#1006)

- Omit both `tokens` and `fixtures.tokens` to retain compatibility: an unknown nonempty
  bearer/token value selects the existing synthetic fallback user. This default does
  **not** identify bad real GitHub credentials.
- Presence of either map, even `{}`, enables strict validation. Fixture token entries
  name a user in `fixtures.users` (or the default synthetic `admin`); unknown fixture
  users are configuration errors. Top-level `tokens` retain their existing
  `{ login, id, scopes }` form. Known dynamically issued local App/OAuth tokens and
  verified local App JWTs continue through the existing synthetic mechanisms.
- An unregistered token returns `401` with `message: "Bad credentials"`, string
  `status: "401"`, and GitHub's documentation URL. Malformed authorization headers
  are rejected too. An absent header permits supported public reads.
- Private repositories invisible to an anonymous user, another seeded user, or an
  installation outside its repository selection return `404 Not Found`. Seeded
  ownership, organization membership, collaborators and installation selection control
  visibility. Visible repositories may still return `403` for insufficient modeled
  operation permissions.
- Both route sets use the same credential middleware. Strict native writes require
  authentication. Legacy unauthenticated native writes remain available when no
  explicit token map is configured. Full PAT scopes, enterprise policies, SSO, failed
  login lockouts and all native-operation write permissions are not modeled.
- Fixture credential policy is reapplied on reset and for each namespace. Use inert
  local fixture strings, never actual credentials, in tests and recorded fixtures.

## Conditional requests and quotas (#1007)

Supported successful GET/HEAD responses have opaque weak ETags based on their final
body representation. `If-None-Match` supports a matching weak or strong validator,
a comma-separated validator list, and `*`. An unchanged resource returns an empty
304 with its ETag and quota headers. Changed or deleted resources return their usual
200/404; invalid credentials and private-resource concealment take precedence over
cache validation. Last-Modified/If-Modified-Since are not implemented.

The deterministic quota profile tracks `core` and `search` independently per fixture
user (App identity where available), with a separate anonymous bucket per namespace.
Two registered credentials for one user share quota. Core limits are 5000/hour for
authenticated requests and 60/hour for anonymous requests; search uses 30/minute and
10/minute respectively. Windows begin at first observation and use the injected clock.
`X-RateLimit-Limit`, `Remaining`, `Used`, `Reset` and `Resource` reflect the request's
bucket. `GET /rate_limit` and authenticated 304s do not consume primary quota; other
responses, including invalid-credential responses in the anonymous bucket, do.

These are observable synthetic counters, not enforcement of GitHub's actual quotas.
Enterprise/App scaling, IP sharing across namespaces, regional counter variation,
secondary limits and other quota families are not modeled. `GET /rate_limit` exposes
only the modeled `core`/`search` families and the legacy `rate` alias. Use existing fault
presets for exhaustion/Retry-After. Counters restore with Timeline and reset with the
namespace. Quota headers are observations, not part of an ETag.

## Error envelopes (#1008)

Provider errors use string `status` and an official GitHub `documentation_url`.
Structured `ApiError.errors` details survive serialization. Missing issue title uses
the reported `Invalid request.\n\n"title" wasn't supplied.` profile; an empty title
uses `Validation Failed` with `Issue/title/missing_field`, and a non-string title
uses `Issue/title/invalid`. Missing/blank search `q` uses `Search/q/missing`. Missing
issue reads use the get-an-issue documentation URL. These exact messages and precedence
are chosen, tested fallbacks, not a claim of live verification. Emulator-only unsupported
errors retain their explicit emulator code. No error is changed to a fabricated success.

## Mixed work queues and time (#1009, #1010)

Repository issue lists merge ordinary issues and synthetic PR issue records before
applying state/label/assignee/creator/milestone/since filters, sorting and pagination.
Only PR entries carry `pull_request: { url, html_url, diff_url, patch_url, merged_at }`.
Numbers share a sequence; issue IDs remain issue IDs. PR creation/update timestamps
survive synchronization, so polling does not create false edits. Equal sort values
use issue number as a deterministic tie breaker, not a guaranteed vendor ordering.

Generated repository, issue, PR, comment/event and App-token timestamps use UTC second
precision (`YYYY-MM-DDTHH:MM:SSZ`). Fractional clock milliseconds are truncated.
Caller-provided text is never rewritten; explicit Git commit author timestamps retain
their input semantics. `since` compares instants and includes only strictly newer
records, including fractional/offset query timestamps. Timestamp examples in the
official schema support this profile but do not prove universal vendor precision.

## Issue search (#1011)

Title/body search splits text into Unicode letter/mark/number/underscore word tokens,
case-insensitively; punctuation separates words. All independent free-text terms must
match somewhere in the selected fields. A quoted phrase requires contiguous word
tokens in one field and cannot bridge title/body. `in:title` and `in:body` select fields;
existing repository/state/label/author qualifiers and paging still apply. Thus `t5`
does not match `t50`, while `"alpha beta"` does not match `alpha middle beta`.

GitHub's complete language analyzers, stemming, punctuation-sensitive phrase behavior,
comment indexing, relevance scoring, Boolean grammar and indexing delays are outside
this profile. These lexical choices are a best guess from official syntax examples
and the report, not an independently observed search-engine implementation.

The multi-step regressions in `github.protocol.test.ts` are also the local business
scenario corpus for #1086: validate credentials then write, poll/cache then edit/delete,
create an issue and PR then page/close, and create search candidates then close/filter.

# Scheduled live business parity

`bun run parity:service -- <service…>` runs the existing package OpenAPI walks and the named
business corpus in `scripts/parity-scenarios/`. The Parity workflow runs warm services weekly
(Monday 06:17 UTC). Release runs affected hot services on merges to main. This is advisory live
verification, not an onboarding requirement or a release gate.

| Service | Tier | Scheduled evidence | Credentials |
| --- | --- | --- | --- |
| Stripe | warm | OpenAPI walk; test-clock billing, Checkout, authentication and validation scenarios | `STRIPE_SECRET_KEY`, test mode only |
| Paddle | warm | OpenAPI walk; trial-price catalog lifecycle, filters, pagination and malformed authentication | `PADDLE_API_KEY`, sandbox only |
| GitHub | warm | Public repository conditional GET, required search query and authentication/not-found errors, REST `2026-03-10` | None |
| OAuth | hot | Existing Google, Apple and Microsoft discovery/JWKS subset checks and unauthenticated GitHub profile check | None |
| OpenAI | cold, explicitly excluded from live inference | Deterministic local official-SDK/business contract tests | None; no billed API integration |

The subscription-only policy in [AGENTS.md](../AGENTS.md) takes precedence over issue #1086's
request to schedule live OpenAI inference. No OpenAI billing credential is requested, mapped or
used. A manual OpenAI live selection reports `excluded` and exits 2. Its existing local tests
cover `response_format`; they do not claim live inference parity.

## Running and replaying

```sh
# On GitHub, using the existing repository secrets and the pushed branch:
bun run parity:remote -- stripe paddle github oauth

# Locally, with sandbox credentials already in .env.local:
bun run parity:service -- stripe paddle

# One named scenario, without the randomized OpenAPI walk:
bun scripts/parity-scenarios.ts stripe --scenario=renewal-draft-then-payment

# No network or credentials: run the corpus against two isolated local emulators:
bun scripts/parity-scenarios.ts stripe paddle github --local
bun test scripts/parity-scenarios.test.ts scripts/parity-issues.test.ts
```

The named corpus is deterministic: replay uses the scenario ID and the fixed Stripe clock,
not `FC_SEED`. `FC_SEED` still replays the existing randomized OpenAPI walks. `--local` explicitly
labels its evidence local; equal emulators do not prove vendor compatibility. Mutation tests
also alter a payment amount and duplicate a billing webhook to prove the comparator catches
those failures.

`PARITY_SCENARIO_REPORT=/path/report.json` writes a sanitized report. Exit 0 means all selected
checks passed; 1 means a scenario diverged or a package walk failed; 2 means evidence was
unavailable or deliberately excluded. Missing keys are reported by name. Missing credentials,
rejected sandbox permissions, network/rate-limit failures, clock polling timeouts, and failed
cleanup cannot become a live pass or an automatically filed parity mismatch. Other selected
services continue. Legacy package walks do not distinguish transport failures from divergences;
their nonzero statuses remain failures but are not reclassified as business-scenario issues.

## Corpus and comparison contract

Stripe API calls pin `2024-06-20`, the version of the pinned stripe-node 16 client. Three billing
walks create an isolated test clock, customer, test card and daily prices:

- A mid-period upgrade with `always_invoice` compares the credit and debit proration lines and
  immediate invoice payment.
- Renewal compares a draft invoice just after the boundary and payment after a further hour.
- Trial signup compares a zero-amount invoice, conversion to active, and the first paid invoice.

The runner polls the vendor test clock until ready, with a bounded deadline. It also compares
Checkout at 0/49/50 USD cents, Basic and Bearer access to the same customer, invalid list limits,
an unknown parameter and bad credentials. Test-mode keys are mandatory; production keys and
nonvendor destinations are refused. Redirects are disabled and individual requests time out.

Stripe billing events come from the existing `stripe listen` receiver on the live side and the
emulator's event publisher on the local side. Only invoice/subscription events for the customer
created by the walk participate. The receiver deduplicates retries by event ID; the comparison
retains event multiplicity and checks that billing events were actually observed. Delivery order
and generated IDs are canonicalized. Amounts, statuses, invoice lines, periods and relationships
remain compared. API-request IDs isolate the live events; asynchronous clock events are additionally
scoped by customer. A bounded quiet period allows deliveries to settle. Delivery delays beyond
that window can still fail a run; this is not a proof of indefinite webhook delivery or signature
verification.

The CLI uses the account's configured event API version. Event projections normalize the
[documented Basil parent/pricing changes](https://docs.stripe.com/api/invoices/object?api-version=2025-03-31.basil)
and subscription item period bounds; HTTP responses remain pinned to `2024-06-20`. The comparison
covers the fields declared in the corpus, not every possible vendor response attribute.

Paddle API calls pin Billing v1 and use `sandbox-api.paddle.com`. The positive sequence creates a
product and monthly price with a fourteen-day trial, changes that **catalog price** to annual,
retrieves it, and archives both resources. This does not start a subscription. Negative sequences
compare complete error bodies for invalid transaction/subscription filters, nonpositive or
fractional page sizes, and malformed authentication. Request IDs are removed. Overflow is a
positive case: [Paddle documents that values above the maximum are capped](https://developer.paddle.com/api-reference/products/list-products),
so `per_page=201` must return `meta.pagination.per_page=200`, not an invented error.

GitHub uses an explicit empty token allowlist in the emulator. Its permissive compatibility
default is not a revoked-token oracle. Public cache checks seed the public vendor example
`octocat/Hello-World` locally, compare its declared identity fields, then compare `If-None-Match`
behavior and retained ETag/version headers. All live requests are reads; no repository, issue,
branch, pull request or token is created. No private-repository topology is assumed.

The comparison binds IDs only from resources created/observed by that walk and removes only the
named request ID/log URL fields from negative responses. Error codes, messages and validation
details remain compared. Reports contain scenario identities, outcomes and mismatch locations,
never raw request bodies, response bodies, headers, credentials or customer/account data.

## Side effects and limits

Stripe and Paddle scenarios create synthetic sandbox resources. Cleanup runs even after a
mismatch: Stripe clocks/customers are deleted, Checkout sessions are expired, and named catalog
products/prices are archived; Paddle catalog entries are archived.
Cleanup is registered for acknowledged creations before expected-status checks, including a
successful Checkout creation where the scenario expected an error.
Vendor billing/event history, archived catalog objects and Stripe Checkout's inline catalog objects
can remain. An unacknowledged
write or interrupted runner can leave test resources; no destructive account-wide cleanup or
automatic write retry is attempted. Use dedicated test/sandbox accounts. The existing OpenAPI
walk retains its own safety policy and does not gain `--include-unsafe` through this change.

Paddle's webhook simulator generates example deliveries; it does not pay a hosted checkout,
create a genuine paid subscription, or advance a subscription billing clock. Consequently trial
signup/expiry, monthly-to-annual **subscription** changes, renewal payments and their signed
webhooks remain documentation-backed local acceptance tests in the Paddle package. This is an
explicit limitation, not live business parity. No hosted checkout browser automation or fabricated
simulation endpoint is claimed.

OAuth discovery/JWKS checks compare the provider-specific supported subset against each provider's
real metadata and signing-key endpoint. A provider's JWKS may be on a different origin from its
issuer (notably Google); this uses the existing provider-aware implementation. Interactive logins,
consent, authorization codes and claims/token behavior remain local contract tests. GitHub private
resource hiding likewise requires an explicitly owned private fixture and is not claimed by the
public corpus. OpenAI live inference is excluded by policy.

## Automatic issue reporting

The workflow uploads `parity-scenario-results` even if a completed scenario fails. A separate,
serialized reporter job on **main only** uses `scripts/parity-issues.ts` with narrowly scoped issue
permissions. It follows the release-check reporter's hidden-marker lifecycle: one
`<!-- parity-scenario: service/scenario -->` issue, labelled `agent-reported` and `parity`, receives
subsequent failure comments, reopens on recurrence, and closes only after that exact scenario
passes live. Duplicate issues close together. Run-attempt markers prevent duplicate comments;
older reports cannot overwrite evidence from newer reported runs. Issue titles can be edited
without defeating deduplication.

A single closed `[parity] Scenario reporting state` issue stores the latest processed live run
identifier for each scenario, including passes before any failure issue exists. Keep this
automation record: it prevents a late older failure from creating or reopening a stale issue.
The record contains only scenario names and run identifiers; malformed or duplicate records stop
reporting without changing scenario issues. Passes also leave evidence on already closed scenario
issues. State advances only after issue reconciliation succeeds.

Branch dispatches and local runs never mutate issues. Missing/excluded evidence and infrastructure
failures neither open nor close scenario issues. Existing package-only checks, including OAuth's
metadata check, retain their workflow/log reporting rather than inventing a structured mismatch
from an arbitrary process failure. The new automatic scenario reporter covers Stripe, Paddle and
GitHub's named corpus.

`PARITY_SCENARIO_REPORT=/path/report.json bun scripts/parity-issues.ts --dry-run` previews proposed
issue creation without credentials or GitHub requests. The implementation tests reporter planning;
no issue mutation is required to validate it.

## Evidence used for this implementation

Context7 was unavailable in the implementation session, so the public official documentation and
Stripe CLI source were consulted directly:

- [Stripe test clocks](https://docs.stripe.com/billing/testing/test-clocks),
  [advance clock, API 2024-06-20](https://docs.stripe.com/api/test_clocks/advance?api-version=2024-06-20),
  [subscription update, API 2024-06-20](https://docs.stripe.com/api/subscriptions/update?api-version=2024-06-20).
- [Paddle Billing transaction filters](https://developer.paddle.com/api-reference/transactions/list-transactions),
  [price creation](https://developer.paddle.com/api-reference/prices/create-price),
  [price update](https://developer.paddle.com/api-reference/prices/update-price),
  [webhook simulations](https://developer.paddle.com/webhooks/test-webhooks).
- [GitHub REST troubleshooting, API 2026-03-10](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api?apiVersion=2026-03-10).

Public GitHub scenarios and OAuth discovery/JWKS were observed live successfully. Stripe/Paddle
business scenarios passed locally against isolated emulators, but their sandbox credentials were
absent locally; the existing GitHub repository secret names are mapped for a subsequent remote
run. Those local results are **not oracle-verified** billing behavior. The package acceptance tests
and their compatibility documents retain the exact best-guess/unsupported contracts for gaps.

# @crvouga/mockingbird-service-stripe

> **Stripe emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/stripe).

Stateful, in-process emulator of the [Stripe API](https://docs.stripe.com/api) for test suites: accounts
chosen by API key, customers and balances, payment methods, payment and setup intents, charges,
refunds, disputes, checkout (with a hosted page and a Stripe.js stand-in), the customer portal
(configurations, sessions and the hosted portal page), invoices, subscriptions that renew, pause,
resume and cancel as the clock moves, subscription schedules, coupons, promotion codes, products,
prices, test clocks, webhook endpoints, the balance ledger and the event log — with signed webhooks
fanned out to every matching endpoint. Responses are rendered at the caller's `Stripe-Version`
(`2024-06-20`, `2025-02-24.acacia`, or the vendored latest), and the whole surface is verified by
differential property tests against Stripe test mode.

- Operation coverage (119 of 123 operations in the vendored spec, with reasons for each gap):
  [SUPPORT.md](https://github.com/crvouga/mockingbird/blob/main/packages/service/stripe/SUPPORT.md)
- Stripe API reference: https://docs.stripe.com/api · Upstream OpenAPI: https://github.com/stripe/openapi

## Upgrade notes

Accounts that need product or price IDs from an earlier catalog must supply that catalog explicitly when upgrading. The legacy `ACME_CORPUS` export now points to the synthetic default.

## Install

```bash
npm install -D @crvouga/mockingbird-service-stripe
```

ESM only. Requires Node >= 22 or Bun >= 1.2. No native dependencies: state lives in an in-memory
SQLite engine (pure TypeScript, bundled in).

## Usage

```bash
npx mockingbird-stripe serve                  # http://127.0.0.1:12111
npx mockingbird-stripe serve --accounts accounts.json --admin-key local-admin
npx mockingbird-stripe serve --config mockingbird.json   # every service in one process
```

```ts
import Stripe from "stripe"
import { createRuntime } from "@crvouga/mockingbird-service-stripe"

// The emulator, inside this process: no server, no network, no Stripe account.
const emulator = createRuntime()

// The Stripe SDK your application already uses. Only its HTTP client changes:
// requests reach the emulator in this process instead of api.stripe.com.
const stripe = new Stripe("sk_test_mockingbird", {
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})
const customer = await stripe.customers.create({ email: "ada@example.com" })
console.log(customer.id) // cus_…
```

Several accounts, each chosen by the API key a request carries:

```ts
import Stripe from "stripe"
import { createRuntime } from "@crvouga/mockingbird-service-stripe"

// Test setup: the emulator, with one account per API key the app uses.
const emulator = createRuntime({
  accounts: [
    // Several keys can share one account and its state.
    { id: "acct_mso", keys: ["sk_test_legacy", "sk_test_mso", "sk_test_emr", "pk_test_mso"], corpus: true },
    { id: "acct_pc", keys: ["sk_test_pc"] },
    { id: "acct_pp", keys: ["sk_test_pp"], apiVersion: "2025-02-24.acacia" },
  ],
})

// The Stripe SDK your application already uses. Only its HTTP client changes:
// requests reach the emulator in this process instead of api.stripe.com.
const stripe = new Stripe("sk_test_mso", {
  apiVersion: "2024-06-20",
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})
const customer = await stripe.customers.create({ email: "qa@example.com" })
await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id }) // a new pm_ id
```

Or against a listening server, when the application runs in its own process:

```ts
import Stripe from "stripe"
import { createServer } from "@crvouga/mockingbird-service-stripe/server"

const server = await createServer()
const url = new URL(server.url)
const stripe = new Stripe("sk_test_mso", {
  apiVersion: "2024-06-20",
  host: url.hostname,
  port: Number(url.port),
  protocol: "http",
})
const customer = await stripe.customers.create({ email: "qa@example.com" })
// customer.id === "cus_…", customer.email === "qa@example.com"
await server.close()
```

### Pointing the app at it

stripe-node accepts `host`, `port` and `protocol`; route every `new Stripe(...)` through one options
factory reading `STRIPE_API_HOST` / `STRIPE_API_PORT` / `STRIPE_API_PROTOCOL` (the catalog's G-S1),
and give raw `fetch('https://api.stripe.com…')` call sites the same base URL. Keys must look like
test keys (`sk_test_…`, `rk_test_…`; `pk_test_…` for the Stripe.js stand-in). Point the browser at
the emulator's `GET /v3` instead of `https://js.stripe.com/v3` (G-S3); `session.url` already points at
the emulator's hosted page.

### Accounts and namespaces

State is partitioned by **account**, and the account is chosen by API key:

- `PUT /__admin/accounts {"accounts": [{id, keys, apiVersion?, webhookSecrets?, corpus?, displayName?, billing?}]}`
  (also `createRuntime({accounts})` / `serve --accounts <json|file>`). Every key listed on an
  account acts as it. Any other test key is an account of its own (`accountOfKey(key)`), so an MSO
  key reading a PC object gets Stripe's exact `404 resource_missing` (`No such payment_intent: 'pi_…'`).
- `apiVersion` is the account's default version (requests without `Stripe-Version`) and the version
  its webhook payloads render at (default `2024-06-20`, what every backend receiver of ours pins).
- `webhookSecrets: {"<receiver url>": "whsec_…"}` delivers every event of the account there.
- `corpus: true` seeds the configured catalog (below).
- `billing: {retries: {scheduleDays?, afterAllFail?}}` sets the account's failed-renewal retries
  (see Lifecycles and the clock); unset fields use `createRuntime({lifecycle: {paymentRetries}})`.

**Namespaces** isolate parallel workers; each namespace has its own copy of every account. Carriers:
the `x-mockingbird-namespace` header, the `/__admin/ns/<namespace>/…` path prefix, or **by API key**:
`PUT /__admin/credentials {"credentials": {"sk_test_worker1": "w1"}}` (stripe-node cannot add
headers). Hosted-page URLs carry the `/__admin/ns/<namespace>` prefix so the browser lands in the same one.

### API versions

`Stripe-Version` picks the shape. `2024-06-20` (and anything before 2024-09-30) returns
`invoice.discount` (with the coupon embedded), `invoice.charge` / `payment_intent` / `subscription` /
`paid` / `subscription_details`, `subscription.current_period_*` and `subscription.discount`, and
invoice lines with `price` objects; `2025-02-24.acacia` adds `total_pretax_credit_amounts`;
2025-03-31.basil and later (the vendored latest) drop those and use `parent`, `pricing`,
`discount.source` and item-level periods; at basil `charge.invoice` and `payment_intent.invoice` are gone
too, and an invoice's payments are `invoice_payment` objects (`inpay_…`): `expand[]=payments` on an
invoice (or `latest_invoice.payments` on a subscription), `GET /v1/invoice_payments` (filter by
`invoice`, `payment[type]=payment_intent&payment[payment_intent]`, `status`, `created`) and
`GET /v1/invoice_payments/{id}`. One default payment per invoice that has a PaymentIntent, derived from
the invoice; a $0 invoice has none, and payment records are not modelled. `charge.refunds` appears only with `expand[]=refunds` at
every one of these versions. `GET /v1/invoices/upcoming` answers at the older versions and returns
Stripe's "deprecated" 404 at basil and later. Expansion is generic (any path through ids the emulator
holds, ancestors included); Stripe's own rules are enforced: a non-expandable first segment is
`This property cannot be expanded (metadata).` and more than four levels is
`property_expansion_max_depth` (verified against test mode at all three versions).
So `expand[]=total_details.breakdown` on a Checkout Session works (each discount's `amount` and the
discount object; `taxes: []`), while `total_details.breakdown.discounts.discount.coupon` is five levels
and refused — at 2024-06-20 the discount already embeds its coupon. A breakdown discount of a session
that created no subscription is synthesised with a stable `di_` id derived from the session (best
guess, not oracle-verified).

Request parameters Stripe removed are answered by version too (`REQUEST_CHANGES` in
`src/version.ts`; the contract declares the old ones, the handler refuses them from the removal on
with `parameter_unknown`, as for a parameter that never existed):

- Before 2025-03-31.basil ([changelog](https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-singular-coupon-promotion-code)),
  the singular `coupon` / `promotion_code` on `POST /v1/subscriptions`, `POST /v1/subscriptions/:id`,
  `POST /v1/customers`, `POST /v1/customers/:id`, and `phases[n][coupon]` on subscription schedules,
  apply one discount (`""` removes it). With `discounts` in the same request they are refused
  (`You may only specify one of these parameters: coupon, discounts.`, best guess). A customer-level
  discount renders as `customer.discount` and applies to the customer's subscription invoices that
  carry no discount of their own. A schedule phase stores only `discounts` (the legacy
  `phases[].coupon` response field is not rendered).
- Before 2026-03-25.dahlia ([changelog](https://docs.stripe.com/changelog/dahlia/2026-03-25/updates-available-checkout-session-ui-modes)),
  Checkout `ui_mode` is `hosted` / `embedded` (plus `custom` from basil), rendered back under those
  names; from dahlia it is `hosted_page` / `embedded_page` / `elements`. The other version's names
  are an invalid enum value. An embedded session has a `client_secret`, `url: null` and needs
  `return_url` (`success_url` / `cancel_url` refused, and `return_url` refused on a hosted session —
  wording a best guess); it completes through `POST /__admin/checkout/sessions/:id/complete`, since
  `initEmbeddedCheckout` is not part of the Stripe.js stand-in. `custom` / `elements` (Checkout with
  Elements) answers an explicit "not modelled by this mock" 400.

### Invoice previews

`POST /v1/invoices/create_preview` (every version), and `GET /v1/invoices/upcoming` plus
`GET /v1/invoices/upcoming/lines` (before basil), preview the next invoice without writing anything:
no invoice, item or discount records, no coupon redemptions, no events. They take `customer`,
`subscription`, `subscription_details[items|proration_behavior|proration_date]` (the upcoming routes
also take the 2024-06-20 flat `subscription_items`, `subscription_proration_behavior` and
`subscription_proration_date`), `discounts` (or the legacy `coupon`), `invoice_items`
(`price`/`quantity` or `amount`/`currency`, `description`) and `customer_details[tax_exempt]`.
Following https://docs.stripe.com/api/invoices/create_preview and
https://docs.stripe.com/billing/subscriptions/prorations:

- Items without a `subscription` preview a new subscription's first period; `subscription` with
  changed items previews "Unused time on … after DD Mon YYYY" credits and "Remaining time on …"
  charges at `proration_date` (default now, must fall in the current period and cannot be combined
  with `proration_behavior=none`), then the next period at the new prices. Proration lines are not
  discountable. A `subscription` alone previews its renewal, with pending proration items.
- Best guess, not oracle-verified: the two lines of a changed item sum to exactly what the update
  path bills (`round((new - old) × time left)`); `always_invoice` previews only the invoice the change
  bills at once (`billing_reason: subscription_update`); a price on a different billing period previews
  the immediate new-period invoice less the unused time; a trial prorates nothing; subscription previews
  report `billing_reason: upcoming` (a customer without subscriptions: `manual`, its pending items, or
  404 `invoice_upcoming_none` on the upcoming routes when there is nothing); the id is
  `upcoming_in_<subscription or customer id suffix>` (none at the upcoming routes); requested coupons
  appear as `di_tmp_…` discounts; `customer_details` without `customer` previews for no customer
  (`customer: null`), and `tax_exempt` changes nothing since tax is not modelled; error wordings for
  the preview-only checks are the emulator's own.
- Refused with an explicit 400 ("Previewing with `…` is not modelled by this emulator."), never
  ignored: `automatic_tax[enabled]=true`, `currency`, `customer_account`, `customer_details` other
  than `tax_exempt`, `issuer`, `on_behalf_of`, `preview_mode` other than `next`, `schedule`,
  `schedule_details`, `subscription_details` other than the three above, the other flat
  `subscription_*` parameters, item fields other than `id|price|quantity|deleted|metadata`
  (`price_data`, `discounts`, `tax_rates`, …), invoice item fields other than those listed, and
  `ending_before` on the lines route.

`POST /v1/invoices/:id/mark_uncollectible` moves an `open` invoice to `uncollectible`
(`invoice.marked_uncollectible`, then `invoice.updated` — the latter a best guess); any other status
is refused with "You can only mark open invoices as uncollectible.".

### Webhooks

Every state change records an event in the account's log (`GET /v1/events`, filterable by
`types[]` and `created`) and publishes it through the shared webhook hub, signed
`Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "t.body")>` over the exact bytes —
`stripe.webhooks.constructEvent` verifies them.

- Endpoints: `PUT /__admin/webhook-endpoints [{account, url, secret, enabledEvents: ["*"|…]}]`
  (`account` is an account id or any of its keys; omit it to receive every account),
  `serve --webhook-url/--webhook-secret`, accounts' `webhookSecrets`, and endpoints created through
  `POST /v1/webhook_endpoints` (signed with the `whsec_` returned at creation). One event fans out to
  every matching endpoint, as on Stripe. Retries follow the hub's schedule.
- `t` is the wall clock, unless the runtime's `clock` is injected (`createRuntime({ clock })`):
  then `t`, retries and the attempt timeout run on that clock, so a virtual-time suite verifies with
  `constructEventAsync(body, sig, secret, tolerance, undefined, clock.now())` and sees a retry when it
  advances the clock (`runtime.clock.advance`, or `runtime.tick()` after moving its own clock).
  `webhooks: { now, schedule, cancel, id }` override the hub's sources directly.
- `GET /__admin/webhooks`, `/webhooks/events`, `POST /__admin/webhooks/:id/replay`, `/webhooks/flush`.
- Delivery faults: presets `webhook_duplicate` (same event id twice — our receiver's in-flight
  dedupe answers 500), `webhook_reorder` (the next two swapped), `webhook_drop` (never delivered,
  still in `GET /v1/events` for the replay worker).
- Payment holds, per customer and namespace, for delayed-payment flows:
  `PUT /__admin/payment-holds/:customer {"webhooks"?: true, "lookups"?: true}` (both default on).
  While `webhooks` is on, events whose `data.object.customer` is that customer are not delivered but
  queued (the in-process `onWebhook` still sees them, and they are in `GET /v1/events`). While
  `lookups` is on, secret-key `GET`s filtered by `?customer=` that customer, and the retrieve of a
  PaymentIntent it owns, answer 503 `api_error`; publishable-key calls (Stripe.js) are unaffected.
  `POST /__admin/payment-holds/:customer/release` ends the hold and delivers the queue oldest first,
  each event signed with the `Stripe-Signature` timestamp it was held at (so a receiver's tolerance
  check sees the age; retries are signed afresh). `DELETE` ends the hold and drops the queue.
  `GET /__admin/payment-holds` lists holds with their queued event ids. A reset clears them; snapshots
  do not include them.
- Metadata is copied verbatim, so the PC route's quarantine rule (`metadata.intent ∈ {pc_order,
  kb_membership, shop_purchase, stripe_membership}` or `source=supplement` + `billingInvoiceId`)
  only fires for sessions that would trip it on Stripe.

Events emitted: `customer.*`, `payment_method.attached|detached|updated`,
`payment_intent.created|succeeded|payment_failed|canceled|requires_action|amount_capturable_updated`,
`charge.succeeded|failed|captured|refunded|updated`,
`charge.dispute.created|updated|closed|funds_withdrawn|funds_reinstated`, `setup_intent.created|succeeded|setup_failed|canceled|requires_action`,
`checkout.session.completed|expired|async_payment_succeeded`,
`invoice.created|finalized|updated|paid|payment_succeeded|payment_failed|voided|deleted|upcoming`,
`invoiceitem.created`, `customer.subscription.created|updated|deleted` (with
`data.previous_attributes`), `subscription_schedule.*`, `refund.created|updated|failed`,
`product.*`, `price.*` (with `previous_attributes`), `coupon.*`, `promotion_code.*`,
`test_helpers.test_clock.*`.

### Lifecycles and the clock

`POST /__admin/clock {"advance": "32d"}` (or `set`) moves the emulator clock and immediately runs every
clock-driven lifecycle, so their webhooks fire at once; the served emulator also ticks every second.

- **`add_invoice_items`** on `POST /v1/subscriptions` and `POST /v1/subscriptions/:id` (`price` —
  one-time and active — or `price_data` with a possibly negative `unit_amount`, `quantity`,
  `metadata`, `discountable`) become real pending invoice items (`ii_…`, `invoiceitem.created`) of
  the subscription; the next invoice it produces bills and claims them: the first invoice on
  create, the `always_invoice` invoice on update (which is created even with nothing to prorate —
  best guess), otherwise the next renewal. A negative item is not discountable unless asked.
  `discounts`, `period` and `tax_rates` on an item are refused as not modelled.
- **`proration_date`** on `POST /v1/subscriptions/:id` (and the `/v1/subscription_items` writes)
  prorates from that time; outside the current period it is refused (`proration_date`, wording a
  best guess).
- **Discount events**: discounts added to or removed from a subscription or customer (`discounts`,
  the legacy `coupon` / `promotion_code`, schedule phases, `DELETE /v1/subscriptions/:id/discount`,
  `DELETE /v1/customers/:id/discount`) emit `customer.discount.created` / `.deleted` with the
  discount as `data.object`; a legacy singular coupon swapping one discount for another is a single
  `customer.discount.updated` (best guess, not oracle-verified). The `DELETE …/discount` routes
  remove every subscription-level discount and answer the first as a deleted discount; with none
  they 404 (best guesses). Discounts that run out at a renewal emit nothing.
- **Schedule phase discounts**: `phases[n][discounts]` (coupon, promotion code, or an existing
  discount by id) are checked when the schedule is written, stored on the phase, and become the
  subscription's discounts while the phase is current (a schedule made `from_subscription` carries
  the subscription's discounts over by id).
- **Event order on create**: `customer.subscription.created` (the subscription as first saved) comes
  before the `customer.subscription.updated` that collecting its first invoice causes, in the API and
  in hosted Checkout.
- **Renewals**: past `current_period_end` a subscription cycles — a `subscription_cycle` invoice is
  created as a draft at the exact period boundary. One simulated hour later it is finalized and
  charged off-session to the default payment method, then `invoice.paid` +
  `customer.subscription.updated` (`previous_attributes.current_period_end`), or
  `invoice.payment_failed` and `past_due`. Trials end into a cycle; `cancel_at_period_end` cancels
  (`customer.subscription.deleted`). `invoice.upcoming` fires 3 days before renewal and
  `customer.subscription.trial_will_end` 3 days before a trial ends (once per trial).
- **Trials without a card**: `trial_settings[end_behavior][missing_payment_method]` decides what a
  trial ending with no default payment method does — `create_invoice` (the default) invoices and
  goes `past_due`, `cancel` cancels at the trial's end, `pause` sets status `paused`
  (`customer.subscription.paused`) until `POST /v1/subscriptions/:id/resume`:
  `billing_cycle_anchor=now` (default) starts a new period with a `subscription_update` invoice
  (paid → `active`, failed → `past_due`); `unchanged` keeps the anchor and prorates the rest of the
  period per `proration_behavior` (and `proration_date`). Both emit `customer.subscription.resumed`.
- **Paused collection**: `pause_collection[behavior]` keeps periods moving while renewal invoices are
  voided (`void`), marked `uncollectible` (`mark_uncollectible`, `invoice.marked_uncollectible`) or
  left as drafts (`keep_as_draft`), never charged; the status holds. `pause_collection[resumes_at]`
  lifts the pause on its own before the renewal it precedes; `pause_collection=""` lifts it now.
- **Payment retries**: a declined renewal (`charge_automatically`) leaves the invoice `open` with
  `attempt_count: 1` and `next_payment_attempt`, and the subscription `past_due`. Each retry
  `scheduleDays` after the first failure (default `[3, 5, 7]`, Stripe's classic "3 retries over
  1 week") charges again when the clock reaches it: a decline bumps `attempt_count`, emits
  `invoice.payment_failed` and moves `next_payment_attempt`; a working default payment method pays
  the invoice (`invoice.paid`) and the subscription is `active` again
  (`customer.subscription.updated`). After the last retry `next_payment_attempt` is `null` and
  `afterAllFail` applies: `cancel` (the default: `canceled`, `cancellation_details.reason:
  payment_failed`, `customer.subscription.deleted`), `unpaid` (`customer.subscription.updated`) or
  `past_due` (nothing changes). An empty schedule applies it at the first failure. The schedule is
  fixed, not Stripe's ML-timed Smart Retries; set it per account (`billing.retries`, also
  `PUT /__admin/accounts`) or for the runtime (`lifecycle.paymentRetries`). Dunning emails are not sent.
- `incomplete` subscriptions become `incomplete_expired` after 23 h (their invoice is voided).
- Checkout Sessions expire at `expires_at` (`checkout.session.expired`).
- Schedule phases advance; the last one releases or cancels per `end_behavior`.
- **Test clocks**: customers created with `test_clock` live on the clock's time;
  `POST /v1/test_helpers/test_clocks/:id/advance` runs their lifecycles and the clock reads `ready`
  on the next retrieve.
- `POST /__admin/tick` runs the lifecycle without moving the clock.

Payment behaviour: `payment_behavior` omitted (`allow_incomplete`) charges the default payment method
now and returns `incomplete` on a decline; `error_if_incomplete` fails the call with the 402;
`default_incomplete` leaves the first invoice's PaymentIntent (with its `client_secret`) for the
customer, and paying it through Stripe.js activates the subscription. `trial_end`,
`backdate_start_date` + `billing_cycle_anchor` + `proration_behavior=none` (a $0 first invoice),
item updates with `always_invoice` (billed now) or `create_prorations` (next invoice), and
discounts with stable `di_` ids (`discounts=""` clears) are modelled. An item update to a price with
a different billing period (say monthly → yearly, through the API or the portal's **Update plan**)
resets `billing_cycle_anchor` to now, starts a new period and invoices it at once (less a
proration credit for the unused time unless `proration_behavior=none`); a trialing subscription
keeps its trial end instead. Items must be active recurring prices sharing one currency and
interval. `DELETE /v1/subscriptions/:id` takes
`cancellation_details[comment|feedback]`, `prorate` (a credit for the unused time as a pending
proration) and `invoice_now` (a final invoice; a net credit lands on the customer balance), in the
query string (as stripe-node sends them) or the body. A $0 invoice is `paid` on
finalize; a customer credit balance is applied at finalize; `void` works only on open invoices
(`You can only pass in open invoices. This invoice isn't open.`).

### Hosted Checkout page and Stripe.js

- `GET /c/pay/:sessionId` — the page `session.url` points to, laid out like Stripe's hosted
  Checkout (order summary beside the payment form, stacked on narrow screens): card number,
  expiry, CVC, ZIP and Pay/Cancel with `data-testid`s `stripe-mock-card`, `stripe-mock-exp`,
  `stripe-mock-cvc`, `stripe-mock-zip`, `stripe-mock-pay`, `stripe-mock-cancel` (a decline shows
  `stripe-mock-error`), plus optional email, cardholder name and country. A **Test cards** panel
  has one button per test card number (`stripe-mock-test-card`, `data-test-card="<number>"`):
  succeeding brands, declines (generic, insufficient funds, expired, attach-then-fail), 3D Secure
  and dispute. Each button fills every field, and with “Pay immediately after filling” ticked it
  submits the form too. Pay completes the session (creating the customer, the PaymentIntent with
  `payment_intent_data.metadata`, the Subscription with `subscription_data` — metadata,
  description, trial and `trial_settings` — or the SetupIntent), emits `checkout.session.completed`
  and 302s to `success_url` with `{CHECKOUT_SESSION_ID}` substituted raw and `%7B…%7D`-encoded;
  Cancel 302s to `cancel_url`. With `payment_intent_data[capture_method]=manual` the PaymentIntent
  is only authorized (`requires_capture`, the charge uncaptured) and the session completes with
  `payment_status: "unpaid"` until it is captured (best guess, not oracle-verified). The page authenticates 3-D Secure cards in place in every mode, and
  checks what was typed the way the Payment Element does (expiry in the past, incomplete CVC,
  invalid email); a decline leaves the session open (in subscription and setup mode it creates no
  customer; in payment mode it records the failed PaymentIntent and charge, as Stripe does). The email and name
  typed become the new customer's and `customer_details`; `customer_email` pre-fills the email.
- Subscription mode bills one-time lines once, on the first invoice, and `price_data` lines (with
  or without `recurring`) create inline prices (and `product_data` products), so every line — and
  the subscription — references a real price id. With `payment_method_collection=if_required` a
  free trial shows no card fields (`stripe-mock-no-card`) and starts without a payment method.
- `allow_promotion_codes=true` adds a promotion code field to the summary
  (`stripe-mock-promotion-code`, `-apply`, `-remove`; a refusal shows
  `stripe-mock-promotion-error` with Checkout's "This code is invalid."). Codes are
  case-insensitive and checked for being active, unexpired, under their limits, for this customer,
  first-time and minimum-amount restrictions, and applicable products; the session re-prices.
- Creation is validated like Stripe: `customer` with `customer_email`, a recurring price in
  `payment` mode, `allow_promotion_codes` with `discounts`, `subscription_data` outside
  subscription mode, `payment_intent_data` outside payment mode, `customer_creation` outside
  payment mode, inactive prices, mixed currencies, quantities below 1, `trial_end` under 48 h.
- `POST /__admin/checkout/sessions/:id/complete {"card": "4242…"}` does the same without a browser;
  `…/expire` and `…/async_payment_succeeded` too.
- `GET /v3` — the Stripe.js stand-in: `Stripe(pk)`, `elements()` → combined `create("payment"|"card")`
  or split `create("cardNumber"|"cardExpiry"|"cardCvc")` inputs. Split inputs share card data
  within their `Elements` group, add no visible labels, and the combined card honors
  `hidePostalCode`. Card inputs format number/expiry/CVC values, report field-level `empty`,
  `complete`, `brand`, and validation errors through change events, and refuse tokenization until
  all required split or combined values are valid. It also provides
  `confirmPayment`, `confirmSetup`, `confirmCardPayment`, `confirmCardSetup`,
  `retrievePaymentIntent`, `retrieveSetupIntent`, `createPaymentMethod`, `handleCardAction`. It calls
  `POST /v1/{payment,setup}_intents/:id/confirm` with the publishable key and `client_secret` (the
  requests UI suites already wait for); 3-D Secure cards are authenticated in place.
- Elements look and type like Stripe's. Card Elements take `style` (`base` / `complete` / `empty` /
  `invalid`, with `::placeholder`, `:focus`, `:hover`, `iconColor`…), `classes`, `hideIcon` /
  `showIcon` and `placeholder`, and put `StripeElement--focus|complete|empty|invalid` on the mount
  container. The Payment Element (card number with brand icons, expiry, CVC, country, postal code)
  follows the Appearance API — `theme` (`stripe`, `night`, `flat`, `none`), `variables`, `rules`
  (`.Input`, `.Input--invalid`, `.Label`, `.Error`…), `labels: "floating"`, `inputs: "condensed"`
  — plus `elements({ fonts })`, `fields.billingDetails` and `defaultValues`. It shows an error
  under a field once you leave it; `elements.submit()` and `confirmPayment` show every error,
  focus the first invalid field and resolve `{ error }` instead of confirming.
- Every card form here — Elements, the hosted Checkout page, the portal — shares one field
  script: numbers grouped per brand, `MM / YY` masking (`4` → `04 / `), brand-sized CVC, caret kept
  in place while reformatting, focus moving on once a field is complete, Backspace in an empty
  field returning to the previous one, and Stripe's validation messages before anything is posted.

A publishable key may only confirm or read an intent whose `client_secret` it presents, and create
payment methods; anything else is Stripe's 401.

### Customer portal

`POST /v1/billing_portal/sessions` returns a `url` on the emulator (`/p/session/:id`, in place of
billing.stripe.com) where the customer manages their billing, as the session's configuration allows:

- **Configurations**: `POST|GET /v1/billing_portal/configurations[/:id]`
  (`billing_portal.configuration.created|updated`). Each account has a default configuration, as if
  saved in the dashboard: every feature on, cancellation at period end with a reason, plan and
  quantity changes with `create_prorations` across every active product with active recurring
  prices. API-created configurations start with every feature off; `products[].prices` must be
  recurring prices of that product; the default cannot be deactivated.
- **Sessions** check the customer, an active configuration, and `flow_data`: the subscription must
  be the customer's and manageable, the feature enabled, `subscription_update_confirm` prices
  offered, a retention coupon real (`billing_portal.session.created`). `return_url` falls back to
  `default_return_url`.
- **The page** (`data-testid="stripe-mock-portal"`, `data-view`): current subscriptions with their
  status (trial end, cancels on, past due, paused, payments paused); **Cancel plan** (reason and
  comment → `cancellation_details`; at period end, or immediately with the configured proration);
  **Renew plan** for a subscription set to cancel; **Update plan** (price and quantity within the
  configured bounds, a confirmation step showing the proration, then the configured
  `proration_behavior`; `trial_update_behavior=end_trial` ends a trial); payment methods (**Add**
  through a SetupIntent, which becomes the customer's and each subscription's default; **Make
  default**; **Delete** a non-default card); billing information (the configured `allowed_updates`,
  `customer.updated` with `previous_attributes`); invoice history with **Pay** for open invoices.
  Repeated choices carry a per-option `data-testid` on the wrapping `<label class="option">`
  (tapping it checks the radio), so a test-id-only driver can pick one: each plan is
  `stripe-mock-portal-price-option-<price lookup_key, else price id>` and each cancellation reason
  is `stripe-mock-portal-reason-<reason>` (e.g. `…-too_expensive`). The generic
  `stripe-mock-portal-price-option` and `stripe-mock-portal-reason` ids stay on the radios.
- **Deep links** open on the flow's page — cancel (with a retention offer to accept), update, update
  confirmation, payment method, billing details — and on completion honour `after_completion`:
  `redirect` (302), `hosted_confirmation` (its `custom_message`) or the homepage. Every action
  runs the same code as the API call it stands for, so the webhooks match.

Like Stripe's portal, it has no pause control: pausing is `pause_collection` or
`trial_settings` + `/resume` through the API, and the portal shows a paused subscription as such.

### Test values

- Payment methods: `pm_card_visa`, `pm_card_mastercard`, `pm_card_amex`, `pm_card_discover`,
  `pm_card_visa_debit`, `pm_card_chargeDeclined`, `pm_card_chargeDeclinedInsufficientFunds`,
  `pm_card_chargeDeclinedExpiredCard`, `pm_card_chargeCustomerFail`,
  `pm_card_authenticationRequired`, `pm_card_threeDSecure2Required`, `pm_card_createDispute` —
  each use clones a new `pm_`.
- Tokens: `tok_visa`, `tok_chargeCustomerFail` (attaches, then every charge declines),
  `tok_chargeDeclinedInsufficientFunds`, `tok_chargeDeclinedExpiredCard`, `tok_createDispute`, …
- Card numbers (page, Stripe.js): `4242424242424242` succeeds, `4000000000000002` declines,
  `4000000000009995` insufficient funds, `4000002500003155` 3-D Secure, `4000051230000072` the HSA
  card (`funding: prepaid`, `issuer: OPTUM BANK`, what our HSA/FSA detection matches).
- Off-session declines answer 402 `card_error` with `charge`, `decline_code`, `advice_code`,
  `payment_method` and the failed `payment_intent` embedded, as Stripe does.
- Client secrets are `pi_<id>_secret_<x>` / `seti_<id>_secret_<x>`.

### Draft invoice line edits

`POST /v1/invoices/{invoice}/lines/{line_item_id}` updates amount, description, metadata, quantity,
discountability, period and inline `price_data` using an existing product. A linked invoice item
is updated too. Invoice totals are recomputed, including negative totals with zero due. Finalized
invoices refuse edits with 400; an unknown invoice or line returns 404 `resource_missing`. Line
discounts, decimal quantities, changing an existing Price by ID, inline product creation, and
line-level tax options return an explicit error. Exact validation and error details are a best
guess, not oracle-verified. [Stripe's invoice line update API](https://docs.stripe.com/api/invoice-line-item/update)

### Currency, pagination and authentication contracts

Prices and PaymentIntents accept the same currency codes advertised by currency validation,
including CHF, INR, BRL, MXN, SEK, KWD, BHD, TWD, ISK, UGX and XCG. Inline Checkout prices and
price `currency_options` use that same list. Unknown codes are refused. The list includes legacy
codes retained for compatibility; accepting them uniformly is a **best guess, not oracle-verified**
for every account, API version or payment method. Country-specific eligibility, currency conversion,
and currency-specific amount precision beyond existing integer/decimal validation are not modelled.
See [Stripe currencies](https://docs.stripe.com/currencies) and the
[2024-06-20 price API](https://docs.stripe.com/api/prices/create?api-version=2024-06-20).

Every paginated list requires integer `limit` values from 1 through 100. Values outside that
range return 400 `invalid_request_error` with `param: "limit"`; they are never clamped.
The exact error code/text is a **best guess, not oracle-verified** from
[Stripe's pagination reference](https://docs.stripe.com/api/pagination?api-version=2024-06-20).
HTTP Basic authentication takes the API key as its username (empty password), and resolves
accounts and credential namespaces identically to Bearer authentication. Invalid encodings are
refused. See [Stripe authentication](https://docs.stripe.com/api/authentication?api-version=2024-06-20).

### Proration and deferred renewal invoices

A price or quantity change keeps distinct negative "Unused time" and positive "Remaining time"
proration lines, with the original and replacement prices, quantities and period. `create_prorations`
stores them as pending invoice items owned by that subscription; `always_invoice` collects them
on one invoice immediately. Equal-value price swaps still keep both lines. Line descriptions and
rounding match the emulator's invoice preview (the debit absorbs the rounding remainder so the
pair sums to the rounded net change). Exact rounding/description details are a **best guess, not
oracle-verified**. See [Stripe prorations](https://docs.stripe.com/billing/subscriptions/prorations)
and [2024-06-20 subscription updates](https://docs.stripe.com/api/subscriptions/update?api-version=2024-06-20).

Renewals and trial-end cycles create editable draft invoices at `current_period_end`, even when
a clock jumps past the boundary. Automatic finalization and payment run at boundary + 3600
seconds. Changing `auto_advance` to false keeps the draft editable; explicit finalize/pay calls
remain available. Catch-up processes each cycle once and timestamps its creation and payment at
the scheduled times. Initial subscription invoices and `always_invoice` changes remain immediate.
Canceling a subscription disables automatic finalization and retries for its outstanding invoices;
later clock advances leave the subscription canceled. This follows the documented
[cancellation collection policy](https://docs.stripe.com/api/subscriptions/cancel?api-version=2024-06-20).
This one-hour schedule is a **best guess, not oracle-verified**: the runtime assumes successful
`invoice.created` delivery and does not implement Stripe's webhook-acknowledgement-relative delay,
72-hour failed-delivery fallback, or custom finalization grace periods. See
[Stripe subscription webhooks](https://docs.stripe.com/billing/subscriptions/webhooks).

### Subscription state fixtures

`PUT /__admin/subscriptions` (also `POST`) accepts JSON with required `account` (an account id or
key), `customer`, exactly one of `price` or `lookup_key` (a recurring price), `status`,
`current_period_start`, and `current_period_end`. Optional fields are `id`, `quantity` (default 1),
`cancel_at_period_end`, `canceled_at`, `ended_at`, `trial_start`, `trial_end`, `metadata`, and `emit`.
All eight Stripe subscription statuses are accepted. Periods and quantities must be valid integers;
unknown fields and invalid values return 400 without creating records.

The control creates a missing customer, replaces an existing subscription with the same id and
its item, and returns the normal subscription representation selected by `Stripe-Version` (or the
account's configured version). Default metadata and lifecycle settings replace previous values;
existing invoices are not deleted. It creates no invoice and emits no events unless `emit: true`,
which emits `customer.subscription.created` or `customer.subscription.updated`. Normal account
and namespace isolation applies. Subsequent clock advances drive active/trialing/past_due states,
including cancellation at period end. This is an emulator-only test control, not a vendor endpoint;
[Stripe's 2024-06-20 subscription object](https://docs.stripe.com/api/subscriptions/object?api-version=2024-06-20)
defines the response fields.

### Additional documented card fixtures

The [Stripe testing tables](https://docs.stripe.com/testing) supply `pm_card_jcb`, `pm_card_diners`,
`pm_card_unionpay`, `pm_card_mastercard_prepaid`, `pm_card_mastercard_debit`, every country-table
PaymentMethod (including GB/AE Mastercard and GB/TH debit variants), and their token/card-number
forms. Each magic PaymentMethod use produces a fresh object with the table's brand, country and
funding. `pm_card_bypassPending` and `pm_card_bypassPendingInternational` put captured charge funds
in the available balance immediately.

`pm_card_refundFail` payments succeed, and refunds initially return `succeeded`. After 120 simulated
seconds on the charge customer's clock, each refund changes once to `failed`, `failure_reason:
"declined"`, restores the charge's refundable amount and reverses the refund ledger debit. Events
`refund.failed` and `charge.refund.updated` use the normal signed webhook pipeline. The exact delay,
failure reason, ancillary card fields and fee/ledger modelling are **best guesses, not
oracle-verified**; Stripe only documents an asynchronous failure "after a few minutes".

### Minimum charge amounts

PaymentIntent creation, amount edits, charge attempts, and payment-mode Checkout Session creation
(after discounts) enforce Stripe's published card minimum
in the charge currency. The boundary is inclusive, and subminimum amounts return 400
`invalid_request_error` with `amount_too_small` and the minimum. Zero-due invoices and trials still
settle without a charge. Applying the table in the charge currency and the exact error message
are a best guess, not oracle-verified. Settlement conversion and payment-method exceptions are
outside this model. [Stripe's currency minimums](https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts)

### Authentication test cards

- `pm_card_authenticationRequiredOnSetup` challenges on-session. For off-session payments it
  requires a completed off-session SetupIntent or payment with `setup_future_usage=off_session` for
  the same customer and card.
- `pm_card_authenticationRequiredSetupForOffSession` challenges on-session and is ready for
  off-session payments immediately. `pm_card_authenticationRequired` and
  `pm_card_threeDSecure2Required` require authentication even after setup.
- `pm_card_authenticationRequiredChargeDeclinedInsufficientFunds` challenges an on-session payment
  and declines with `decline_code=insufficient_funds` after authentication or on off-session payment.
- `pm_card_threeDSecureRequiredChargeDeclined` declines after authentication.
  `pm_card_threeDSecureRequiredProcessingError` declines during lookup.
- `pm_card_threeDSecureOptional` and `pm_card_threeDSecureOptionalProcessingError` skip
  authentication by default. `payment_method_options[card][request_three_d_secure]=any` or
  `challenge` requests authentication. The processing-error card declines during lookup.
  `pm_card_amex_threeDSecureNotSupported` proceeds without authentication.
- The corresponding `tok_*` values create cards through `card[token]`. Raw card-number fixtures
  keep their existing behavior, including the 3155 card's off-session behavior after attachment.

Challenge transitions, lookup and error details are a best guess, not oracle-verified. The
emulator uses its built-in challenge completion endpoint and existing intent webhooks.
[Stripe's testing cards](https://docs.stripe.com/testing#authentication-and-setup)

### Decline and fraud test cards

- Issuer declines: `pm_card_chargeDeclinedIncorrectCvc` (`incorrect_cvc`, `param: cvc`),
  `pm_card_chargeDeclinedProcessingError` (`processing_error`),
  `pm_card_visa_chargeDeclinedLostCard` (`card_declined` / `lost_card`),
  `pm_card_visa_chargeDeclinedStolenCard` (`stolen_card`) and
  `pm_card_visa_chargeDeclinedVelocityLimitExceeded` (`card_velocity_exceeded`), with their
  `tok_*` tokens and card numbers (`4000000000000127`, `…0119`, `…9987`, `…9979`, `…6975`). The
  `pm_card_chargeDeclined{LostCard,StolenCard,VelocityLimitExceeded}` spellings are accepted too.
  `POST /v1/payment_methods/{id}/attach` answers 402 `card_error` with the card's decline and
  stores nothing; a SetupIntent cannot save them; a payment with them declines the same way.
- Radar blocks: `pm_card_chargeDeclinedFraudulent`, `pm_card_radarBlock` (`4100000000000019`) and
  `pm_card_riskLevelHighest` (`4000000000004954`, as if Radar's default highest-risk block rule is
  on) attach normally. Every payment then declines 402 `card_declined` / `fraudulent`, and the
  charge has `outcome.type: "blocked"`, `risk_level: "highest"`.
- The older generic decline cards (`pm_card_chargeDeclined`, `…InsufficientFunds`,
  `…ExpiredCard`) still attach and decline on payment, as before.

The codes and attach refusal follow Stripe's testing docs and were not verified live by us. The
docs list no decline code for `incorrect_cvc` and `processing_error`; the emulator repeats the
error code there, as it already does for `expired_card`. Messages other than "Your card was
declined." and the blocked charge's `outcome` fields are a best guess.
[Stripe's declined-payment cards](https://docs.stripe.com/testing#declined-payments),
[Radar test cards](https://docs.stripe.com/radar/testing)

### Idempotency

POSTs with `Idempotency-Key` go through the shared `IdempotencyStore`, scoped per account: a
replay returns the stored response byte for byte (with `idempotent-replayed: true`); the same key
with different parameters is 400 `idempotency_error`; a concurrent request on an in-flight key is
409 `idempotency_key_in_use`, with Stripe's wording. As Stripe does, a request whose parameters fail validation
(any `parameter_*` error, such as an unknown or missing parameter) is not saved, so the corrected
request can be retried under the same key; an error raised once the endpoint ran (a decline,
`resource_missing`) is saved and replayed.
A key is pruned once it is 24 hours old on the mock clock (Stripe keeps keys "at least 24
hours"), so reusing it after `POST /__admin/clock {"advance": "24h"}` runs a new request.
As Stripe does, every response the endpoint produced is saved, a 500 included. A fault injected
with `POST /__admin/faults` (such as the `api_error` preset) answers before the API runs, like a
failure at Stripe's edge, so it is not saved: once the fault clears, a retry under the same key runs.

### Fault presets

`POST /__admin/faults {"preset": "<name>", "count"?: n}`: `card_declined`, `insufficient_funds`,
`expired_card`, `authentication_required` (the next charge attempt declines), `rate_limited` (429
`rate_limit`), `api_error` (500 `api_error`), `permission_error` (403), `connection_drop`,
`idempotency_in_flight` (500 ms processing, so a concurrent retry gets 409), `search_lag` (search
hides objects younger than 60 s — search is consistent otherwise), `webhook_duplicate`,
`webhook_reorder`, `webhook_drop`.

### Disputes and charge updates

A dispute opens through `POST /__admin/disputes`, `pm_card_createDispute` or `tok_createDispute`.
`POST /v1/disputes/:id` merges `metadata` and `evidence[…]` (an empty string clears a field);
evidence is submitted unless `submit=false`, and `submit=true` alone submits staged evidence:
`needs_response` → `under_review` (`warning_needs_response` → `warning_under_review`),
`evidence_details.submission_count` + 1, `has_evidence` set, `past_due` when submitted after
`due_by`; emits `charge.dispute.updated`. Evidence after submission or on a closed dispute is
refused (400). `POST /v1/disputes/:id/close` accepts it: `lost` (an inquiry: `warning_closed`),
emitting `charge.dispute.closed`; only a `*needs_response` dispute closes.
`PUT /__admin/disputes/:id {status}` moves to any of Stripe's eight statuses: `won`, `lost` and
`warning_closed` emit `charge.dispute.closed`, others `charge.dispute.updated`.
`POST /v1/charges/:id` updates `description`, `metadata`, `receipt_email` and `customer` (only on
a charge without one) and emits `charge.updated`; `fraud_details`, `shipping` and `transfer_group`
are refused with a 400 naming the parameter, never ignored. `data.previous_attributes` lists a
changed hash's changed keys only (added keys as `null`).

Best guesses, not oracle-verified (from [the dispute API](https://docs.stripe.com/api/disputes),
[responding to disputes](https://docs.stripe.com/disputes/responding) and the upstream OpenAPI):
`evidence_details.due_by` is 23:59:59 UTC on the 7th day after opening (Stripe documents a 7–21
day network window); a chargeback withdraws the amount plus a 15.00 dispute fee as one
`adjustment` ledger line (`reporting_category: dispute`, settled at once, `charge.dispute.funds_withdrawn`)
and winning adds a `dispute_reversal` line for the amount only (`charge.dispute.funds_reinstated`);
inquiries (`warning_*`) move no money; `is_charge_refundable` is `true` only for inquiries;
`payment_method_details.card.case_type` is `inquiry` or `chargeback`, `network_reason_code` `null`;
`enhanced_eligibility_types` is always empty and `evidence[enhanced_evidence]` is refused; the
error wording for refused updates and closes is the emulator's own.

### Admin routes (beyond the standard contract)

`GET|PUT /__admin/accounts`, `PUT /__admin/webhook-endpoints`, `PUT /__admin/refunds/:id
{status, failure_reason}` (emits `refund.failed` / `refund.updated`), `POST /__admin/disputes
{payment_intent|charge, reason?, amount?, status?}` (emits `charge.dispute.created`), `PUT
/__admin/disputes/:id {status}` (the network's decision; see [Disputes](#disputes-and-charge-updates)),
`POST /__admin/checkout/sessions/:id/complete|expire|async_payment_succeeded`,
`POST /__admin/setup_intents/:id/succeed`, `GET /__admin/charges/:id`, `POST /__admin/tick`,
`PUT /__admin/subscriptions` (also `POST`),
`GET /__admin/payment-holds`, `PUT|DELETE /__admin/payment-holds/:customer`,
`POST /__admin/payment-holds/:customer/release`. The
standard ones (`/__admin/health`, reset, snapshots, clock, faults, metrics, `GET /__admin/requests`,
credentials, webhooks) come from the shared runtime. The journal records operation, status and ids
only — never bodies, card numbers or emails.

### Corpus

Accounts with `corpus: true` use the synthetic stationery catalog in `DEFAULT_CORPUS`. Pass a custom catalog with `createRuntime({ corpus })`, `serve --corpus <file>`, or the fleet target’s `corpus` file option.

### Promotion-code lookup

`GET /v1/promotion_codes?code=...` matches the complete code case-insensitively, as documented
by [Stripe](https://docs.stripe.com/api/promotion_codes/list), and preserves its stored spelling.
The filter composes with `active`, `coupon`, customer, created-time and pagination filters.

## Forwarding to a Stripe test-mode account

`createRuntime({ upstream: { baseUrl, fetch, rewriteAuth?, mode? } })` opts into the shared
forwarding controls. Mode starts as `emulated`; `PUT /__admin/upstream {"mode":"forward"}` (per
namespace) sends API calls to `baseUrl` + path + query through `fetch`. Only `/v1/*` forwards:
hosted Checkout (`/c/...`), the customer portal (`/p/...`) and the Stripe.js stand-in (`/v3`)
answer 501 in forward mode, and `/__admin/*` always stays local. Without `upstream`,
`PUT /__admin/upstream {"mode":"forward"}` answers 409.

Authentication rewriting happens on a separate outgoing Request and is never kept in the journal
or snapshots. Redirects come back unfollowed; the transport must honor the Request's abort
signal, and a transport failure behaves like a dropped connection. Forwarded responses are
relayed as-is and **not mirrored into emulator state** (there is no forwarded-response journal
hook for this service), so switching back to emulated resumes the emulator's own records. Tested
with injected transports only; this is not live-vendor parity evidence. In a browser preview,
`createDevResources(...).upstream("stripe")` from `@crvouga/mockingbird-preview` supplies the transport
and the dev proxy attaches the real test-mode credentials server side, refusing live keys.

## API

`StripeAPI` is the engine; `createRuntime` wraps it in the service contract. From
`@crvouga/mockingbird-service-stripe`:

| Export | Description |
| --- | --- |
| `createRuntime` | `(options?) => StripeRuntime` — the emulator with the full contract. Options: `accounts`, `webhooks {endpoints, retryDelaysMs, fetch}`, `corpus`, `publicUrl`, `webhookApiVersion`, `lifecycle`, `tickMs`, `sqlite`, `clock`, `seed`, `adminKey`, `onLog`, `onWebhook`. The runtime adds `webhooks`, `accounts`, `tick()`, `stop()`. |
| `StripeAPI` | Class; `new StripeAPI(options?)` implements `fetch(request)`. Members: `reset()`, `tick(force?)`, `webhookEvents(account?)`, `webhookDeliveryAttempts(account?)`, `apiWebhookEndpoints()`, `accountIds()`, `scopeFor(account)`, `importStateFrom(source)`, `accounts`, `app`, `sqlite`. |
| `STRIPE_PRESETS` | The named fault presets above. |
| `PaymentHolds` | Per-customer holds behind `/__admin/payment-holds` (`set`, `list`, `has`, `release`, `discard`, `clear`); `StripeAPI.holds` is the registry. |
| `AccountDirectory` | Keys → accounts (`configure`, `accountFor`, `config`, `list`, `resolve`). |
| `DEFAULT_WEBHOOK_API_VERSION` | `"2024-06-20"`. |
| `accountOfKey` | `(key) => string` — the account id of an unconfigured key. |
| `accountOf` | `(request) => string` — the same, from a request's bearer key. |
| `STRIPE_API_VERSION` | The vendored latest version (`2026-08-26.dahlia`). |
| `LEGACY_API_VERSION` | `"2024-06-20"`. |
| `ACACIA_API_VERSION` | `"2025-02-24.acacia"`. |
| `DEFAULT_CORPUS` | The synthetic stationery catalog used by default. |
| `ACME_CORPUS` | Compatibility alias for the synthetic default catalog. |
| `TEST_TOKENS` | Every modelled `tok_…`. |
| `TEST_PAYMENT_METHOD_IDS` | Every modelled magic `pm_card_…`. |
| `TEST_CARD_NUMBERS` | Every modelled test card number. |
| `STRIPE_NAMESPACE` | `"stripe"` — SQLite namespace of every record. |
| `document` | The vendored OpenAPI document (Mockingbird subset). |
| `operationIds` | Every `operationId` in `document`. |
| `supportedOperationIds` | The ones the emulator implements. |
| `QA_SURFACE_OPS` | Operations the parity walks cover (supported, minus the browser pages). |
| `QA_METADATA` | Pinned metadata values the parity walks send. |
| `QA_AMOUNTS` | Pinned amounts in cents. |
| `QA_CUSTOMER` | Pinned customer `email`, `name`, `phone`. |
| `QA_TEST_PAYMENT_METHODS` | Test payment methods the walks use. |
| `QA_TEST_CARD_TOKENS` | Test card tokens the walks use. |
| `QA_SEARCH_QUERIES` | Search queries the walks issue. |
| `QA_COUPON_CODES` | Promotion codes the walks use. |
| `reshapeQaCommand` | Parity-walk hook pinning sampled commands onto those values. |

From `@crvouga/mockingbird-service-stripe/server` (Node): `createServer(options?)` (runtime options
plus `port`, `host`; resolves `{url, port, runtime, close}`), `serveTarget` (the `serve` wiring:
`--accounts`, `--webhook-url`, `--webhook-secret`, `--public-url`) and `DEFAULT_PORT` (`12111`).

## Deliberately not modelled

- **Stripe.js internals**: the stand-in covers the calls our UI makes; Payment Element wallets,
  Link, `paymentRequest` (it reports no wallet), and Payment Element methods other than card are
  not modelled; Elements render in the page rather than in an iframe. Native
  PaymentSheet cannot be redirected (member-app native keeps its fake provider).
- **Connect** (`Stripe-Account`, application fees, transfers), tax, shipping, Radar, mandates,
  meters, quotes, credit notes (their routes answer the unsupported error below), payouts, and
  non-card payment methods (bank debits, wallets).
- **Billing cycle anchor resets** other than a price change to a different billing period through
  `POST /v1/subscriptions/:id`: an explicit `billing_cycle_anchor=now|unchanged` on update is ignored,
  and the `/v1/subscription_items` endpoints change prices without resetting the period.
- **Proration arithmetic** is day-fraction approximate (Stripe prorates to the second).
  Automatic one-hour finalization models renewal and trial-end invoices; standalone
  `auto_advance` drafts do not use that schedule.
- **Customer portal extras**: the login page (`login_page.url` is not served), `schedule_at_period_end`
  downgrades, multi-item subscription updates, locales,
  and payment method configurations. Portal sessions do not expire.
- **Multi-currency prices** store, merge (on update) and return `currency_options` when expanded,
  and a Checkout Session `currency` charges a payment-mode line in that option. Per-option
  `tiers` and `custom_unit_amount`, and subscription-mode sessions in a non-default currency, are
  refused with a 400; subscriptions and invoices always bill in the price's own currency.
- **Webhook endpoint `api_version`**: payloads render at the account's version, not per endpoint.
- **Live keys** (`sk_live_…`) are refused with Stripe's 401: the emulator is test mode only.
- Operations marked unsupported in SUPPORT.md (charge create, checkout session update, credit
  notes) answer 400 `invalid_request_error` with `code: "mockingbird_unsupported"` and the reason —
  an emulator limitation, not a Stripe error.
- Rate-limit, 5xx and permission bodies come from presets, worded as Stripe words them but not
  recorded from traffic.

## Development

For contributors to the mockingbird repo only; these scripts are not shipped in the npm package.

```bash
bun test                   # self-parity, acceptance (via test/consumer.ts), stripe-node drop-in, contract
bun run parity             # live differential parity against Stripe test mode (safe operations)
bun run parity -- --include-unsafe --only PostCustomers,GetCustomers
bun run client-parity      # stripe-node smoke proof with webhook signature verification
bun run vendor             # re-vendor openapi.yaml from the pinned upstream spec
```

Live parity loads `STRIPE_SECRET_KEY` (a `sk_test_` key) from the environment (`.env.local`,
or the repo secret via `bun run parity:remote -- stripe`) and exits 2 without one. By default it walks only safe operations and
leaves out account-global ones (account profile, lifetime balance, lingering test clocks and
webhook endpoints).

Part of [mockingbird](https://github.com/crvouga/mockingbird) — agent integration guide: [README](https://github.com/crvouga/mockingbird#readme) · [llms.txt](https://github.com/crvouga/mockingbird/blob/main/llms.txt) · [report an issue or request a feature](https://github.com/crvouga/mockingbird/blob/main/docs/REPORTING_ISSUES.md).

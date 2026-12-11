import { afterEach, describe, expect, test } from "bun:test"
import Stripe from "stripe"
import { SUPPORTED_CURRENCIES } from "./src/params.js"
import { createRuntime } from "./src/runtime.js"

const runtimes: ReturnType<typeof createRuntime>[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.stop()
})
const harness = () => {
  const runtime = createRuntime({ accounts: [{ id: "acct_audit", keys: ["sk_test_audit"] }] })
  runtimes.push(runtime)
  const stripe = new Stripe("sk_test_audit", {
    apiVersion: "2024-06-20",
    httpClient: Stripe.createFetchHttpClient((url: string, init?: RequestInit) =>
      runtime.fetch(new Request(url, init)),
    ),
  })
  const raw = (path: string, init?: RequestInit) =>
    runtime.fetch(
      new Request(`http://stripe${path}`, {
        ...init,
        headers: {
          authorization: "Bearer sk_test_audit",
          "stripe-version": "2024-06-20",
          ...init?.headers,
        },
      }),
    )
  const seed = (body: Record<string, unknown>) =>
    raw("/__admin/subscriptions", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: "acct_audit", ...body }),
    })
  return { runtime, stripe, raw, seed }
}
const setup = async (stripe: Stripe, trial = false) => {
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: 1_800_000_000 })
  const customer = await stripe.customers.create({ test_clock: clock.id })
  const method = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id })
  await stripe.customers.update(customer.id, {
    invoice_settings: { default_payment_method: method.id },
  })
  const price = await stripe.prices.create({
    product_data: { name: "Plan" },
    unit_amount: 700,
    currency: "usd",
    recurring: { interval: "month" },
  })
  const subscription = await stripe.subscriptions.create({
    customer: customer.id,
    items: [{ price: price.id }],
    ...(trial ? { trial_period_days: 7 } : {}),
  })
  const advance = (time: number) =>
    stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: time })
  return { customer, price, subscription, advance }
}

describe("reported Stripe audit regressions", () => {
  test("#1025 cancellation during the draft grace period disables collection permanently", async () => {
    const { stripe } = harness()
    const { subscription, advance } = await setup(stripe)
    await advance(subscription.current_period_end + 60)
    const renewed = await stripe.subscriptions.retrieve(subscription.id)
    const invoiceId = renewed.latest_invoice as string
    expect((await stripe.invoices.retrieve(invoiceId)).status).toBe("draft")
    const canceled = await stripe.subscriptions.cancel(subscription.id)
    expect(canceled.status).toBe("canceled")
    expect((await stripe.invoices.retrieve(invoiceId)).auto_advance).toBe(false)
    for (const time of [
      subscription.current_period_end + 3600,
      renewed.current_period_end + 3600,
    ]) {
      await advance(time)
      const final = await stripe.subscriptions.retrieve(subscription.id)
      expect(final.status).toBe("canceled")
      expect(final.ended_at).toBe(canceled.ended_at)
      expect(final.latest_invoice).toBe(invoiceId)
      expect(await stripe.invoices.retrieve(invoiceId)).toMatchObject({
        status: "draft",
        amount_paid: 0,
        auto_advance: false,
      })
    }
  })

  test("#1019 every advertised currency works for prices and payment intents; typos fail", async () => {
    const { stripe } = harness()
    const product = await stripe.products.create({ name: "International" })
    for (const currency of SUPPORTED_CURRENCIES) {
      expect(
        (await stripe.prices.create({ product: product.id, currency, unit_amount: 100_000 }))
          .currency,
      ).toBe(currency)
      expect((await stripe.paymentIntents.create({ amount: 100_000, currency })).currency).toBe(
        currency,
      )
    }
    await expect(
      stripe.prices.create({ product: product.id, currency: "xyz", unit_amount: 1000 }),
    ).rejects.toMatchObject({ statusCode: 400, param: "currency" })
  })
  test("#1025 scheduled cancellation before deferred collection prevents a later payment", async () => {
    const { stripe } = harness()
    const { subscription, advance } = await setup(stripe)
    await advance(subscription.current_period_end + 60)
    const renewed = await stripe.subscriptions.retrieve(subscription.id)
    await stripe.subscriptions.update(subscription.id, {
      cancel_at: subscription.current_period_end + 120,
    })
    await advance(subscription.current_period_end + 3600)
    expect((await stripe.subscriptions.retrieve(subscription.id)).status).toBe("canceled")
    expect(await stripe.invoices.retrieve(renewed.latest_invoice as string)).toMatchObject({
      status: "draft",
      auto_advance: false,
      amount_paid: 0,
    })
  })
  test("#1031 Basic and Bearer select the same account; malformed auth fails", async () => {
    const { stripe, raw } = harness()
    const customer = await stripe.customers.create({ name: "Basic customer" })
    for (const scheme of ["Basic", "basic"]) {
      const response = await raw(`/v1/customers/${customer.id}`, {
        headers: { authorization: `${scheme} ${btoa("sk_test_audit:")}` },
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ id: customer.id })
    }
    for (const value of ["Basic ???", `Basic ${btoa("sk_test_audit")}`, `Basic ${btoa(":")}`]) {
      expect((await raw("/v1/customers", { headers: { authorization: value } })).status).toBe(401)
    }
  })
  test("#1028 list limits reject invalid ranges across resources", async () => {
    const { raw } = harness()
    for (const path of [
      "customers",
      "events",
      "prices",
      "subscriptions",
      "checkout/sessions",
      "invoices",
    ]) {
      for (const limit of ["0", "-1", "101", "1000", "1.5", "nope"]) {
        const response = await raw(`/v1/${path}?limit=${limit}`)
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({
          error: { type: "invalid_request_error", param: "limit" },
        })
      }
      for (const limit of [1, 100])
        expect((await raw(`/v1/${path}?limit=${limit}`)).status).toBe(200)
    }
  })
  test("#1026 Checkout rejects discounted subminimum totals and keeps zero and boundary totals", async () => {
    const { stripe } = harness()
    const make = (amount: number, discounts?: Stripe.Checkout.SessionCreateParams.Discount[]) =>
      stripe.checkout.sessions.create({
        mode: "payment",
        success_url: "https://example.com/ok",
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "usd",
              unit_amount: amount,
              product_data: { name: "Small purchase" },
            },
          },
        ],
        ...(discounts === undefined ? {} : { discounts }),
      })
    await expect(make(49)).rejects.toMatchObject({ statusCode: 400, code: "amount_too_small" })
    expect((await make(50)).amount_total).toBe(50)
    expect((await make(0)).amount_total).toBe(0)
    const coupon = await stripe.coupons.create({ duration: "once", percent_off: 90 })
    await expect(make(100, [{ coupon: coupon.id }])).rejects.toMatchObject({
      statusCode: 400,
      code: "amount_too_small",
    })
    expect((await stripe.checkout.sessions.list()).data).toHaveLength(2)
  })
  for (const behavior of ["create_prorations", "always_invoice"] as const)
    test(`#1022 ${behavior} preserves the preview's credit and debit`, async () => {
      const { stripe } = harness()
      const { customer, price, subscription, advance } = await setup(stripe)
      const next = await stripe.prices.create({
        product: price.product as string,
        unit_amount: 1500,
        currency: "usd",
        recurring: { interval: "month" },
      })
      const at = subscription.current_period_start + 15 * 86400
      await advance(at)
      const items = [{ id: subscription.items.data[0]?.id as string, price: next.id }]
      const preview = await stripe.invoices.createPreview({
        customer: customer.id,
        subscription: subscription.id,
        subscription_details: { items, proration_date: at },
      })
      const expected = preview.lines.data
        .filter((line) => line.proration)
        .map((line) => ({
          amount: line.amount,
          description: line.description,
          price: line.price?.id,
          period: line.period,
        }))
        .sort((a, b) => a.amount - b.amount)
      const updated = await stripe.subscriptions.update(subscription.id, {
        items,
        proration_behavior: behavior,
        proration_date: at,
      })
      const lines =
        behavior === "always_invoice"
          ? (await stripe.invoices.retrieve(updated.latest_invoice as string)).lines.data
          : (await stripe.invoiceItems.list({ customer: customer.id, pending: true })).data
      expect(
        lines
          .filter((line) => line.proration)
          .map((line) => ({
            amount: line.amount,
            description: line.description,
            price: line.price?.id,
            period: line.period,
          }))
          .sort((a, b) => a.amount - b.amount),
      ).toEqual(expected)
      expect(expected).toHaveLength(2)
      expect(expected[0]?.amount).toBeLessThan(0)
      expect(expected[1]?.amount).toBeGreaterThan(0)
    })
  for (const trial of [false, true])
    test(`#1025/#1086 ${trial ? "trial end" : "renewal"} stays editable then charges once`, async () => {
      const { stripe } = harness()
      const { subscription, advance } = await setup(stripe, trial)
      expect(
        (await stripe.invoices.retrieve(subscription.latest_invoice as string)).amount_paid,
      ).toBe(trial ? 0 : 700)
      const boundary = subscription.current_period_end
      await advance(boundary + 60)
      const invoice = (await stripe.invoices.list({ subscription: subscription.id })).data[0]
      if (!invoice) throw new Error("Expected renewal invoice")
      expect(invoice).toMatchObject({
        billing_reason: "subscription_cycle",
        status: "draft",
        created: boundary,
        status_transitions: { finalized_at: null, paid_at: null },
      })
      await stripe.invoices.update(invoice.id, { metadata: { edited: "before finalization" } })
      await advance(boundary + 3600)
      const paid = await stripe.invoices.retrieve(invoice.id)
      expect(paid).toMatchObject({
        status: "paid",
        amount_paid: 700,
        metadata: { edited: "before finalization" },
      })
      await advance(boundary + 3660)
      expect((await stripe.invoices.retrieve(invoice.id)).attempt_count).toBe(1)
    })
  test("#1029 brand/country fixtures and immediate balance availability", async () => {
    const { stripe } = harness()
    const customer = await stripe.customers.create()
    for (const [id, brand, country, funding] of [
      ["jcb", "jcb", "JP", "credit"],
      ["diners", "diners", "US", "credit"],
      ["unionpay", "unionpay", "CN", "credit"],
      ["mastercard_prepaid", "mastercard", "US", "prepaid"],
      ["us", "visa", "US", "credit"],
      ["ca", "visa", "CA", "credit"],
      ["gb", "visa", "GB", "credit"],
    ]) {
      const method = await stripe.paymentMethods.attach(`pm_card_${id}`, { customer: customer.id })
      expect(method.id).not.toBe(`pm_card_${id}`)
      expect(method.card).toMatchObject({ brand, country, funding })
      expect(
        (
          await stripe.paymentIntents.create({
            amount: 1000,
            currency: "usd",
            payment_method: method.id,
            confirm: true,
          })
        ).status,
      ).toBe("succeeded")
    }
    const intent = await stripe.paymentIntents.create({
      amount: 1000,
      currency: "usd",
      payment_method: "pm_card_bypassPending",
      confirm: true,
    })
    const charge = await stripe.charges.retrieve(intent.latest_charge as string)
    expect(
      (await stripe.balanceTransactions.retrieve(charge.balance_transaction as string)).status,
    ).toBe("available")
  })
  test("#1029 refund failure is deferred, reverses charge totals and emits both events", async () => {
    const { stripe, runtime } = harness()
    const intent = await stripe.paymentIntents.create({
      amount: 1000,
      currency: "usd",
      payment_method: "pm_card_refundFail",
      confirm: true,
    })
    const refund = await stripe.refunds.create({ payment_intent: intent.id })
    expect(refund.status).toBe("succeeded")
    runtime.clock.advance(120_000)
    expect(await stripe.refunds.retrieve(refund.id)).toMatchObject({
      status: "failed",
      failure_reason: "declined",
    })
    expect(await stripe.charges.retrieve(intent.latest_charge as string)).toMatchObject({
      amount_refunded: 0,
      refunded: false,
    })
    const types: string[] = (await stripe.events.list({ limit: 100 })).data.map(
      (event) => event.type,
    )
    expect(types).toContain("refund.failed")
    expect(types).toContain("charge.refund.updated")
  })
  test("#1030 subscription seed upserts, renders versions, emits optionally, and renews", async () => {
    const { stripe, seed, raw } = harness()
    const { customer, price, subscription, advance } = await setup(stripe)
    const input = {
      id: "sub_seeded",
      customer: "cus_seeded",
      price: price.id,
      status: "past_due",
      current_period_start: subscription.current_period_start,
      current_period_end: subscription.current_period_end,
    }
    const before = (await stripe.events.list({ limit: 100 })).data.length
    const response = await seed(input)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      id: input.id,
      status: "past_due",
      current_period_end: input.current_period_end,
    })
    expect((await stripe.customers.retrieve(input.customer)).id).toBe(input.customer)
    expect((await stripe.subscriptions.list({ customer: input.customer })).data).toHaveLength(1)
    expect((await stripe.events.list({ limit: 100 })).data).toHaveLength(before)
    const basil = await raw(`/v1/subscriptions/${input.id}`, {
      headers: { "stripe-version": "2025-03-31.basil" },
    })
    expect(await basil.json()).toMatchObject({
      items: { data: [{ current_period_end: input.current_period_end }] },
    })
    expect((await seed({ ...input, status: "invalid" })).status).toBe(400)
    expect((await stripe.subscriptions.retrieve(input.id)).status).toBe("past_due")
    expect(
      (await seed({ ...input, customer: customer.id, status: "active", emit: true })).status,
    ).toBe(200)
    expect((await stripe.subscriptions.retrieve(input.id)).items.data).toHaveLength(1)
    expect(
      (await stripe.events.list({ type: "customer.subscription.updated" })).data.some(
        (event) => (event.data.object as Stripe.Subscription).id === input.id,
      ),
    ).toBe(true)
    await advance(input.current_period_end + 3600)
    expect((await stripe.subscriptions.retrieve(input.id)).current_period_start).toBe(
      input.current_period_end,
    )
  })
})

describe("billing audit edge cases", () => {
  test("#1029 every country-table PaymentMethod attaches and can pay", async () => {
    const { stripe } = harness()
    const customer = await stripe.customers.create()
    const countries =
      "us ar br ca cl co cr ec mx pa py pe uy ae at be bg by hr cy cz dk ee fi fr de gi gr hu ie it lv li lt lu mt nl no pl pt ro si sk es se ch gb au cn hk in jp my nz sg tw".split(
        " ",
      )
    for (const country of countries) {
      const method = await stripe.paymentMethods.attach(`pm_card_${country}`, {
        customer: customer.id,
      })
      expect(method.card).toMatchObject({ brand: "visa", country: country.toUpperCase() })
      expect(
        (
          await stripe.paymentIntents.create({
            amount: 1000,
            currency: "usd",
            payment_method: method.id,
            confirm: true,
          })
        ).status,
      ).toBe("succeeded")
    }
    for (const [alias, brand, country, funding] of [
      ["ae_mastercard", "mastercard", "AE", "credit"],
      ["gb_mastercard", "mastercard", "GB", "credit"],
      ["gb_debit", "visa", "GB", "debit"],
      ["th_credit", "visa", "TH", "credit"],
      ["th_debit", "visa", "TH", "debit"],
    ]) {
      const method = await stripe.paymentMethods.attach(`pm_card_${alias}`, {
        customer: customer.id,
      })
      expect(method.card).toMatchObject({ brand, country, funding })
    }
  })
  test("#1026 currency boundaries and rejected inline catalogs are atomic", async () => {
    const { stripe } = harness()
    for (const [currency, minimum] of [
      ["usd", 50],
      ["gbp", 30],
      ["jpy", 50],
      ["sek", 300],
    ] as const) {
      const create = (amount: number) =>
        stripe.checkout.sessions.create({
          mode: "payment",
          success_url: "https://example.com/ok",
          line_items: [
            {
              quantity: 1,
              price_data: { currency, unit_amount: amount, product_data: { name: "Boundary" } },
            },
          ],
        })
      const before = (await stripe.products.list({ limit: 100 })).data.length
      await expect(create(minimum - 1)).rejects.toMatchObject({ code: "amount_too_small" })
      expect((await stripe.products.list({ limit: 100 })).data).toHaveLength(before)
      expect((await create(minimum)).amount_total).toBe(minimum)
    }
  })
  test("#1022 a zero-net price swap still preserves two lines and owns its pending items", async () => {
    const { stripe } = harness()
    const { customer, subscription, price } = await setup(stripe)
    const other = await stripe.subscriptions.create({
      customer: customer.id,
      items: [{ price: price.id }],
    })
    const sameAmount = await stripe.prices.create({
      product: price.product as string,
      currency: "usd",
      unit_amount: 700,
      recurring: { interval: "month" },
    })
    await stripe.subscriptions.update(subscription.id, {
      items: [{ id: subscription.items.data[0]?.id as string, price: sameAmount.id }],
    })
    const pending = (await stripe.invoiceItems.list({ customer: customer.id, pending: true })).data
    expect(pending.map((item) => item.amount).sort((a, b) => a - b)).toEqual([-700, 700])
    const preview = await stripe.invoices.createPreview({ subscription: other.id })
    expect(preview.lines.data.filter((line) => line.proration)).toHaveLength(0)
  })
  test("#1025 disabling auto_advance keeps the renewal editable until explicitly finalized", async () => {
    const { stripe } = harness()
    const { subscription, advance } = await setup(stripe)
    await advance(subscription.current_period_end + 60)
    const [draft] = (await stripe.invoices.list({ subscription: subscription.id })).data
    if (!draft) throw new Error("Missing renewal")
    await stripe.invoices.update(draft.id, { auto_advance: false })
    await advance(subscription.current_period_end + 7200)
    expect((await stripe.invoices.retrieve(draft.id)).status).toBe("draft")
    await stripe.invoices.finalizeInvoice(draft.id)
    expect((await stripe.invoices.pay(draft.id)).status).toBe("paid")
  })
  test("#1025 catch-up creates and pays each renewal once at its scheduled time", async () => {
    const { stripe, runtime } = harness()
    runtime.clock.set(1_800_000_000_000)
    const customer = await stripe.customers.create()
    const method = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id })
    await stripe.customers.update(customer.id, {
      invoice_settings: { default_payment_method: method.id },
    })
    const price = await stripe.prices.create({
      product_data: { name: "Daily" },
      currency: "usd",
      unit_amount: 700,
      recurring: { interval: "day" },
    })
    const subscription = await stripe.subscriptions.create({
      customer: customer.id,
      items: [{ price: price.id }],
    })
    runtime.clock.advance((2 * 86400 + 3600) * 1000)
    const invoices = (await stripe.invoices.list({ subscription: subscription.id })).data
      .filter((invoice) => invoice.billing_reason === "subscription_cycle")
      .sort((a, b) => a.created - b.created)
    expect(
      invoices.map((invoice) => ({
        created: invoice.created,
        paid_at: invoice.status_transitions.paid_at,
        amount: invoice.amount_paid,
        attempts: invoice.attempt_count,
      })),
    ).toEqual(
      [0, 1].map((index) => ({
        created: subscription.current_period_end + index * 86400,
        paid_at: subscription.current_period_end + index * 86400 + 3600,
        amount: 700,
        attempts: 1,
      })),
    )
    const events = (await stripe.events.list({ type: "invoice.created", limit: 100 })).data
    for (const invoice of invoices)
      expect(
        events.find((event) => (event.data.object as Stripe.Invoice).id === invoice.id)?.created,
      ).toBe(invoice.created)
    runtime.tick()
    expect((await stripe.charges.list({ customer: customer.id })).data).toHaveLength(3)
  })
  test("#1030 accepts all states and lookup keys, isolates accounts, and rejects invalid input atomically", async () => {
    const { stripe, seed, raw } = harness()
    const price = await stripe.prices.create({
      product_data: { name: "Seed plan" },
      currency: "usd",
      unit_amount: 700,
      recurring: { interval: "month" },
      lookup_key: "seed-plan",
    })
    const base = {
      customer: "cus_fixture",
      lookup_key: "seed-plan",
      current_period_start: 1_800_000_000,
      current_period_end: 1_802_678_400,
      quantity: 3,
      metadata: { fixture: "true" },
    }
    for (const status of [
      "incomplete",
      "incomplete_expired",
      "trialing",
      "active",
      "past_due",
      "canceled",
      "unpaid",
      "paused",
    ]) {
      const response = await seed({
        ...base,
        id: `sub_fixture_${status}`,
        status,
        ...(status === "canceled" ? { ended_at: 1_800_000_000, canceled_at: 1_800_000_000 } : {}),
      })
      expect(response.status).toBe(200)
      const rendered = await stripe.subscriptions.retrieve(`sub_fixture_${status}`)
      expect(String(rendered.status)).toBe(status)
      expect(rendered.items.data[0]?.quantity).toBe(3)
      expect(rendered.items.data[0]?.price.id).toBe(price.id)
      for (const version of ["2024-06-20", "2025-02-24.acacia", "2025-03-31.basil"])
        expect(
          (
            await raw(`/v1/subscriptions/${rendered.id}`, {
              headers: { "stripe-version": version },
            })
          ).status,
        ).toBe(200)
      expect(
        (
          await raw(`/v1/subscriptions/${rendered.id}`, {
            headers: { authorization: "Bearer sk_test_other" },
          })
        ).status,
      ).toBe(404)
    }
    for (const extra of [
      { status: "nonsense" },
      { quantity: 0 },
      { current_period_end: 1 },
      { metadata: { nested: {} } },
      { price: "price_missing" },
      { emit: "true" },
    ])
      expect((await seed({ ...base, id: "sub_invalid", status: "active", ...extra })).status).toBe(
        400,
      )
    await expect(stripe.subscriptions.retrieve("sub_invalid")).rejects.toMatchObject({
      statusCode: 404,
    })
    const created = await seed({
      ...base,
      id: "sub_emit",
      status: "active",
      emit: true,
      cancel_at_period_end: true,
    })
    expect(created.status).toBe(200)
    expect(
      (await stripe.events.list({ type: "customer.subscription.created", limit: 100 })).data.filter(
        (event) => (event.data.object as Stripe.Subscription).id === "sub_emit",
      ),
    ).toHaveLength(1)
    expect((await stripe.subscriptions.retrieve("sub_emit")).cancel_at).toBe(
      base.current_period_end,
    )
  })
})

test("#1018 Stripe accepts an externally driven clock and retains lifecycle ticks", async () => {
  let now = 1_800_000_000_000
  const runtime = createRuntime({ clock: { now: () => now } })
  runtimes.push(runtime)
  const stripe = new Stripe("sk_test_external", {
    apiVersion: "2024-06-20",
    httpClient: Stripe.createFetchHttpClient((url: string, init?: RequestInit) =>
      runtime.fetch(new Request(url, init)),
    ),
  })
  expect((await stripe.customers.create()).created).toBe(now / 1000)
  now += 120_000
  runtime.tick()
  expect((await stripe.customers.create()).created).toBe(now / 1000)
  expect(() => runtime.clock.advance(1000)).toThrow("externally driven")
})

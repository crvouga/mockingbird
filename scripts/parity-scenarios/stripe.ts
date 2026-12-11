import {
  array,
  type Json,
  object,
  pick,
  type Scenario,
  type ScenarioClient,
  Unavailable,
} from "./core.ts"

// Exact API version used by the pinned stripe-node 16 client and this corpus.
export const STRIPE_VERSION = "2024-06-20"
export const START = 1_767_225_600 // Fixed clock: 2026-01-01T00:00:00Z. No wall-clock proration drift.
const DAY = 86_400
const project = (keys: string[]) => (value: Json) => pick(value, keys)
const subscription = (value: Json): Json => ({
  ...pick(value, [
    "id",
    "status",
    "customer",
    "current_period_start",
    "current_period_end",
    "trial_end",
    "latest_invoice",
  ]),
  items: array(object(object(value).items).data).map((item) => ({
    ...pick(item, ["id", "quantity"]),
    price: pick(object(item).price ?? null, ["id", "unit_amount", "currency", "recurring"]),
  })),
})
const line = (value: Json): Json => ({
  ...pick(value, ["amount", "currency", "type", "proration", "quantity", "period"]),
  price: pick(object(value).price ?? null, ["id", "unit_amount", "currency", "recurring"]),
})
const invoice = (value: Json): Json => ({
  ...pick(value, [
    "id",
    "customer",
    "subscription",
    "status",
    "billing_reason",
    "amount_due",
    "amount_paid",
    "amount_remaining",
    "total",
    "subtotal",
    "currency",
    "paid",
  ]),
  lines: array(object(object(value).lines).data)
    .map(line)
    .sort((a, b) => Number(object(a).amount) - Number(object(b).amount)),
})

// stripe listen uses the account's event API version. Normalize the documented Basil moves
// (parent/pricing and item period bounds), retaining the same business values across versions.
function eventInvoice(value: Json): Json {
  const resource = object(value)
  return {
    ...pick(value, [
      "id",
      "customer",
      "status",
      "billing_reason",
      "amount_due",
      "amount_paid",
      "amount_remaining",
      "total",
      "subtotal",
      "currency",
    ]),
    subscription:
      resource.subscription ??
      object(object(resource.parent).subscription_details).subscription ??
      null,
    lines: array(object(resource.lines).data)
      .map((value) => {
        const item = object(value)
        const parent = object(item.parent)
        const details = object(parent.subscription_item_details)
        return {
          ...pick(value, ["amount", "currency", "quantity", "period"]),
          proration:
            item.proration ??
            details.proration ??
            object(parent.invoice_item_details).proration ??
            null,
          type:
            item.type ??
            (parent.type === "subscription_item_details"
              ? "subscription"
              : parent.type === "invoice_item_details"
                ? "invoiceitem"
                : null),
          price: object(item.price).id ?? object(object(item.pricing).price_details).price ?? null,
        }
      })
      .sort((a, b) => Number(object(a).amount) - Number(object(b).amount)),
  }
}
function eventSubscription(value: Json): Json {
  const resource = object(value)
  const items = array(object(resource.items).data)
  return {
    ...pick(value, ["id", "status", "customer", "trial_end", "latest_invoice"]),
    items: items.map((item) => ({
      ...pick(item, ["id", "quantity"]),
      price: object(object(item).price).id ?? null,
      current_period_start:
        object(item).current_period_start ?? resource.current_period_start ?? null,
      current_period_end: object(item).current_period_end ?? resource.current_period_end ?? null,
    })),
  }
}

/** Match only this walk's customer and billing event types; keep event multiplicity. */
export function stripeEvents(events: Json[], customerIds: ReadonlySet<string>): Json[] {
  return events.flatMap((event) => {
    const payload = object(event)
    const resource = object(object(payload.data).object)
    if (typeof resource.customer !== "string" || !customerIds.has(resource.customer)) return []
    if (typeof payload.type !== "string") return []
    if (payload.type.startsWith("invoice."))
      return [{ type: payload.type, object: eventInvoice(resource) }]
    if (payload.type.startsWith("customer.subscription."))
      return [{ type: payload.type, object: eventSubscription(resource) }]
    return []
  })
}

async function seed(client: ScenarioClient, trial = false) {
  const clock = await client.call(
    "create-clock",
    "/v1/test_helpers/test_clocks",
    { method: "POST", form: { frozen_time: START, name: "mockingbird business parity" } },
    project(["id", "status", "frozen_time"]),
    [200],
    (created) => {
      const id = client.bind("clock", created.id)
      client.cleanup.push(async () => {
        if (
          (await client.raw(`/v1/test_helpers/test_clocks/${id}`, { method: "DELETE" })).status !==
          200
        )
          throw new Unavailable("clock cleanup failed")
      })
    },
  )
  const clockId = client.bind("clock", clock.id)
  const customer = await client.call(
    "create-customer",
    "/v1/customers",
    { method: "POST", form: { test_clock: clockId } },
    project(["id", "test_clock"]),
  )
  const customerId = client.bind("customer", customer.id)
  const product = await client.call(
    "create-product",
    "/v1/products",
    { method: "POST", form: { name: "Mockingbird synthetic parity" } },
    project(["id", "name", "active"]),
    [200],
    (created) => {
      const id = client.bind("product", created.id)
      client.cleanup.push(async () => {
        if (
          (await client.raw(`/v1/products/${id}`, { method: "POST", form: { active: "false" } }))
            .status !== 200
        )
          throw new Unavailable("product archive failed")
      })
    },
  )
  const productId = client.bind("product", product.id)
  const prices: string[] = []
  for (const [alias, amount] of [
    ["base-price", 1000],
    ["upgrade-price", 2000],
  ] as const) {
    const price = await client.call(
      `create-${alias}`,
      "/v1/prices",
      {
        method: "POST",
        form: {
          product: productId,
          currency: "usd",
          unit_amount: amount,
          "recurring[interval]": "day",
        },
      },
      project(["id", "unit_amount", "currency", "recurring"]),
      [200],
      (created) => {
        const id = client.bind(alias, created.id)
        client.cleanup.push(async () => {
          if (
            (await client.raw(`/v1/prices/${id}`, { method: "POST", form: { active: "false" } }))
              .status !== 200
          )
            throw new Unavailable("price archive failed")
        })
      },
    )
    const id = client.bind(alias, price.id)
    prices.push(id)
  }
  const payment = await client.call(
    "attach-test-card",
    "/v1/payment_methods/pm_card_visa/attach",
    { method: "POST", form: { customer: customerId } },
    project(["id", "type", "customer"]),
  )
  const paymentId = client.bind("payment-method", payment.id)
  await client.call(
    "default-card",
    `/v1/customers/${customerId}`,
    { method: "POST", form: { "invoice_settings[default_payment_method]": paymentId } },
    project(["id", "invoice_settings"]),
  )
  const created = await client.call(
    "subscribe",
    "/v1/subscriptions",
    {
      method: "POST",
      form: {
        customer: customerId,
        "items[0][price]": prices[0] as string,
        ...(trial ? { trial_end: START + DAY } : {}),
      },
    },
    subscription,
  )
  const subscriptionId = client.bind("subscription", created.id)
  const itemId = client.bind("subscription-item", object(array(object(created.items).data)[0]).id)
  client.bind("signup-invoice", created.latest_invoice)
  return { clockId, customerId, subscriptionId, itemId, upgradePrice: prices[1] as string, created }
}

async function advance(client: ScenarioClient, clock: string, time: number, label: string) {
  await client.call(
    `${label}-advance`,
    `/v1/test_helpers/test_clocks/${clock}/advance`,
    { method: "POST", form: { frozen_time: time } },
    project(["id"]),
  )
  await client.waitFor(
    `${label}-ready`,
    `/v1/test_helpers/test_clocks/${clock}`,
    (value) => value.status === "ready",
    project(["id", "status", "frozen_time"]),
  )
}

async function latest(client: ScenarioClient, id: string, label: string) {
  const sub = await client.call(
    `${label}-subscription`,
    `/v1/subscriptions/${id}`,
    {},
    subscription,
  )
  const invoiceId = client.bind(`${label}-invoice`, sub.latest_invoice)
  const bill = await client.call(`${label}-invoice`, `/v1/invoices/${invoiceId}`, {}, invoice)
  return { sub, bill }
}

export const stripeScenarios: Scenario[] = [
  {
    service: "stripe",
    id: "midperiod-upgrade-always-invoice",
    writes: true,
    webhooks: true,
    async run(client) {
      const state = await seed(client)
      await advance(client, state.clockId, START + DAY / 2, "midperiod")
      const updated = await client.call(
        "upgrade",
        `/v1/subscriptions/${state.subscriptionId}`,
        {
          method: "POST",
          form: {
            "items[0][id]": state.itemId,
            "items[0][price]": state.upgradePrice,
            proration_behavior: "always_invoice",
          },
        },
        subscription,
      )
      client.bind("upgrade-invoice", updated.latest_invoice)
      const bill = await client.call(
        "upgrade-invoice",
        `/v1/invoices/${updated.latest_invoice}`,
        {},
        invoice,
      )
      const prorations = array(object(bill.lines).data)
        .map(object)
        .filter((item) => item.proration === true)
      client.check(
        "proration-credit-and-debit",
        prorations.some((item) => Number(item.amount) < 0) &&
          prorations.some((item) => Number(item.amount) > 0),
      )
      client.check("upgrade-invoice-paid", bill.status === "paid" && bill.amount_paid === 500)
    },
  },
  {
    service: "stripe",
    id: "renewal-draft-then-payment",
    writes: true,
    webhooks: true,
    async run(client) {
      const state = await seed(client)
      await advance(client, state.clockId, START + DAY + 60, "renewal")
      const draft = await latest(client, state.subscriptionId, "renewal")
      client.check("renewal-invoice-draft", draft.bill.status === "draft")
      await advance(client, state.clockId, START + DAY + 3660, "payment")
      // Preserve the same invoice binding across its draft -> paid transition.
      const paid = await client.call("paid-invoice", `/v1/invoices/${draft.bill.id}`, {}, invoice)
      client.check("renewal-invoice-paid", paid.status === "paid" && paid.amount_paid === 1000)
    },
  },
  {
    service: "stripe",
    id: "trial-end-then-payment",
    writes: true,
    webhooks: true,
    async run(client) {
      const state = await seed(client, true)
      client.check("subscription-trialing", state.created.status === "trialing")
      const signup = await client.call(
        "trial-signup-invoice",
        `/v1/invoices/${state.created.latest_invoice}`,
        {},
        invoice,
      )
      client.check("trial-not-charged", signup.amount_paid === 0 && signup.total === 0)
      await advance(client, state.clockId, START + DAY + 60, "trial-end")
      const ended = await latest(client, state.subscriptionId, "trial-end")
      client.check("trial-converted-active", ended.sub.status === "active")
      await advance(client, state.clockId, START + DAY + 3660, "trial-payment")
      const paid = await client.call(
        "trial-paid-invoice",
        `/v1/invoices/${ended.bill.id}`,
        {},
        invoice,
      )
      client.check("trial-billed-once", paid.status === "paid" && paid.amount_paid === 1000)
    },
  },
  {
    service: "stripe",
    id: "basic-and-bearer-customer",
    writes: true,
    async run(client) {
      const customer = await client.call(
        "create",
        "/v1/customers",
        { method: "POST", form: { description: "Mockingbird synthetic parity" } },
        project(["id", "description"]),
        [200],
        (created) => {
          const id = client.bind("customer", created.id)
          client.cleanup.push(async () => {
            if ((await client.raw(`/v1/customers/${id}`, { method: "DELETE" })).status !== 200)
              throw new Unavailable("customer cleanup failed")
          })
        },
      )
      const id = client.bind("customer", customer.id)
      for (const auth of [undefined, "basic"] as const)
        await client.call(
          auth ?? "bearer",
          `/v1/customers/${id}`,
          auth ? { auth } : {},
          project(["id", "description"]),
        )
    },
  },
  ...[0, -1, 101, 1000].map(
    (limit): Scenario => ({
      service: "stripe",
      id: `invalid-list-limit-${String(limit).replace("-", "minus-")}`,
      async run(client) {
        await client.call("list", `/v1/customers?limit=${limit}`, {}, undefined, [400])
      },
    }),
  ),
  {
    service: "stripe",
    id: "unknown-list-parameter",
    async run(client) {
      await client.call("list", "/v1/customers?mockingbird_unknown=value", {}, undefined, [400])
    },
  },
  {
    service: "stripe",
    id: "invalid-credentials",
    async run(client) {
      await client.call("authenticate", "/v1/customers", { auth: "invalid" }, undefined, [401])
    },
  },
  ...[0, 49, 50].map(
    (amount): Scenario => ({
      service: "stripe",
      id: `checkout-minimum-${amount}`,
      writes: true,
      async run(client) {
        await client.call(
          "checkout",
          "/v1/checkout/sessions",
          {
            method: "POST",
            form: {
              mode: "payment",
              success_url: "https://example.com/success",
              cancel_url: "https://example.com/cancel",
              "line_items[0][price_data][currency]": "usd",
              "line_items[0][price_data][unit_amount]": amount,
              "line_items[0][price_data][product_data][name]": "Synthetic parity",
              "line_items[0][quantity]": 1,
            },
          },
          project(["mode", "status", "amount_total", "currency", "payment_status"]),
          [amount === 49 ? 400 : 200],
          (session) => {
            if (typeof session.id === "string")
              client.cleanup.push(async () => {
                if (
                  (
                    await client.raw(`/v1/checkout/sessions/${session.id}/expire`, {
                      method: "POST",
                    })
                  ).status !== 200
                )
                  throw new Unavailable("checkout expiration failed")
              })
          },
        )
      },
    }),
  ),
]

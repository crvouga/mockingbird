import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import type { SubscriptionRecord, TransactionRecord } from "./src/entities.js"
import { createRuntime } from "./src/index.js"

type Envelope<T> = {
  data: T
  meta: { request_id: string; pagination: { per_page: number; next: string; has_more: boolean } }
}
type Adjustment = {
  id: string
  action: string
  status: string
  transaction_id: string
  totals: { total: string }
}
type AdjustedTransaction = TransactionRecord & {
  adjustments: Adjustment[]
  adjustments_totals: { total: string }
}
const START = "2026-01-01T00:00:00.000Z"

const harness = () => {
  const deliveries: { body: string; headers: Headers; url: string }[] = []
  const runtime = createRuntime({
    adminControls: { clock: { now: Date.parse(START), frozen: true } },
    webhooks: {
      url: "http://receiver.test/events",
      secret: "pdl_ntfset_test_only",
      fetch: async (request) => {
        deliveries.push({ body: await request.text(), headers: request.headers, url: request.url })
        return new Response(null, { status: 200 })
      },
    },
  })
  const call = (path: string, method = "GET", body?: unknown, namespace?: string) =>
    runtime.fetch(
      new Request(`http://paddle.test${path}`, {
        method,
        headers: {
          authorization: "Bearer pdl_sdbx_apikey_test",
          "content-type": "application/json",
          ...(namespace ? { "x-mockingbird-namespace": namespace } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const json = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const res = await call(path, method, body)
    expect(res.status).toBeLessThan(300)
    return (await res.json()) as T
  }
  const seed = runtime.instance("default").seedFixtures()
  const checkout = (priceId = seed.prices.monthly.id, extra: { price_id: string }[] = []) =>
    json<{ transaction: TransactionRecord; subscription: SubscriptionRecord }>(
      "/__admin/checkout",
      "POST",
      {
        customer_id: seed.customer.id,
        address_id: seed.address.id,
        items: [{ price_id: priceId }, ...extra],
      },
    )
  const refund = (transaction: TransactionRecord, body: Record<string, unknown> = {}) =>
    json<Envelope<Adjustment>>("/adjustments", "POST", {
      action: "refund",
      transaction_id: transaction.id,
      reason: "Test refund",
      type: "full",
      ...body,
    })
  return { runtime, call, json, seed, deliveries, checkout, refund }
}

describe("Paddle issue acceptance and business scenarios", () => {
  test("#1020/#1027 trial cycle changes reject billing modes before changing state", async () => {
    const { checkout, seed, call, json, runtime } = harness()
    const signup = await checkout(seed.prices.starter.id)
    const path = `/subscriptions/${signup.subscription.id}`
    const before = (await json<Envelope<SubscriptionRecord>>(path)).data
    const transactions = (await json<Envelope<TransactionRecord[]>>("/transactions")).data
    const events = runtime.instance("default").events()
    for (const mode of [
      "full_immediately",
      "prorated_immediately",
      "full_next_billing_period",
      "prorated_next_billing_period",
    ]) {
      const response = await call(path, "PATCH", {
        items: [{ price_id: seed.prices.yearly.id, quantity: 1 }],
        proration_billing_mode: mode,
      })
      expect(response.status).toBe(400)
      expect((await json<Envelope<SubscriptionRecord>>(path)).data).toEqual(before)
      expect((await json<Envelope<TransactionRecord[]>>("/transactions")).data).toEqual(
        transactions,
      )
      expect(runtime.instance("default").events()).toEqual(events)
    }
    const updated = await json<Envelope<SubscriptionRecord>>(path, "PATCH", {
      items: [{ price_id: seed.prices.yearly.id, quantity: 1 }],
      proration_billing_mode: "do_not_bill",
    })
    expect(updated.data.status).toBe("trialing")
    expect(updated.data.next_billed_at).toBe(before.next_billed_at)
    expect((await json<Envelope<TransactionRecord[]>>("/transactions")).data).toEqual(transactions)
    await json("/__admin/clock", "POST", {
      now: Date.parse(before.next_billed_at as string),
      frozen: true,
    })
    const renewed = await json<typeof signup>(`/__admin/subscriptions/${before.id}/renew`, "POST")
    expect(renewed.subscription.status).toBe("active")
    expect(renewed.transaction.payments.map((payment) => payment.amount)).toEqual(["29000"])
  })

  test("#1020/#1086 trial signup → trial end → renewal captures only paid periods", async () => {
    const { checkout, seed, json, runtime, deliveries } = harness()
    const signup = await checkout(seed.prices.starter.id)
    expect(signup.subscription.status).toBe("trialing")
    expect(signup.subscription.first_billed_at).toBeNull()
    expect(signup.transaction.details.totals.grand_total).toBe("0")
    expect(signup.transaction.payments).toEqual([])
    expect(signup.transaction.details.line_items[0]?.totals.total).toBe("0")
    for (const date of ["2026-01-15T00:00:00.000Z", "2026-02-15T00:00:00.000Z"]) {
      await json("/__admin/clock", "POST", { now: Date.parse(date), frozen: true })
      const renewal = await json<typeof signup>(
        `/__admin/subscriptions/${signup.subscription.id}/renew`,
        "POST",
      )
      expect(renewal.subscription.status).toBe("active")
      expect(renewal.subscription.first_billed_at).toBe("2026-01-15T00:00:00.000Z")
      expect(renewal.transaction.payments.map((p) => p.amount)).toEqual(["1900"])
      expect(renewal.transaction.billing_period?.starts_at).toBe(date)
    }
    const history = await json<Envelope<TransactionRecord[]>>(
      `/transactions?subscription_id=${signup.subscription.id}`,
    )
    expect(history.data.map((t) => t.details.totals.grand_total)).toEqual(["1900", "1900", "0"])
    await runtime.webhooks.idle()
    const completions = deliveries
      .map((d) => JSON.parse(d.body))
      .filter(
        (e) =>
          e.event_type === "transaction.completed" &&
          e.data.subscription_id === signup.subscription.id,
      )
    expect(completions.map((e) => e.data.details.totals.grand_total)).toEqual(["0", "1900", "1900"])
  })

  test("#1020 trial items are free while one-time signup items are charged", async () => {
    const { checkout, seed } = harness()
    const signup = await checkout(seed.prices.starter.id, [{ price_id: seed.prices.setup.id }])
    expect(signup.transaction.details.line_items.map((l) => l.totals.total)).toEqual(["0", "9900"])
    expect(signup.transaction.payments.map((p) => p.amount)).toEqual(["9900"])
  })

  for (const mode of ["prorated_immediately", "full_immediately", "do_not_bill"]) {
    test(`#1027/#1086 monthly → annual (${mode}) → annual renewal`, async () => {
      const { checkout, seed, json } = harness()
      const { subscription } = await checkout()
      await json("/__admin/clock", "POST", {
        now: Date.parse("2026-01-16T00:00:00.000Z"),
        frozen: true,
      })
      const updated = await json<Envelope<SubscriptionRecord>>(
        `/subscriptions/${subscription.id}`,
        "PATCH",
        {
          items: [{ price_id: seed.prices.yearly.id, quantity: 1 }],
          proration_billing_mode: mode,
        },
      )
      expect(updated.data.billing_cycle).toEqual({ interval: "year", frequency: 1 })
      expect(updated.data.current_billing_period).toEqual({
        starts_at: "2026-01-16T00:00:00.000Z",
        ends_at: "2027-01-16T00:00:00.000Z",
      })
      expect(updated.data.next_billed_at).toBe("2027-01-16T00:00:00.000Z")
      expect(updated.data.items[0]?.next_billed_at).toBe(updated.data.next_billed_at)
      const changes = await json<Envelope<TransactionRecord[]>>(
        `/transactions?subscription_id=${subscription.id}&origin=subscription_update`,
      )
      expect(changes.data.length).toBe(mode === "do_not_bill" ? 0 : 1)
      // The package's documented non-prorating fallback bills added prices in full.
      if (mode !== "do_not_bill") expect(changes.data[0]?.details.totals.grand_total).toBe("29000")
      const renewal = await json<{ transaction: TransactionRecord }>(
        `/__admin/subscriptions/${subscription.id}/renew`,
        "POST",
      )
      expect(renewal.transaction.items[0]?.price_id).toBe(seed.prices.yearly.id)
      expect(renewal.transaction.details.totals.grand_total).toBe("29000")
      expect(renewal.transaction.billing_period?.ends_at).toBe("2028-01-16T00:00:00.000Z")
    })
  }

  test("#1027 mixed cycles and deferred interval changes reject atomically", async () => {
    const { checkout, seed, call, json, runtime } = harness()
    const { subscription } = await checkout()
    for (const body of [
      {
        items: [
          { price_id: seed.prices.yearly.id, quantity: 1 },
          { price_id: seed.prices.monthly.id, quantity: 1 },
        ],
        proration_billing_mode: "do_not_bill",
      },
      {
        items: [{ price_id: seed.prices.yearly.id, quantity: 1 }],
        proration_billing_mode: "full_next_billing_period",
      },
    ]) {
      const before = runtime.instance("default").events().length
      expect((await call(`/subscriptions/${subscription.id}`, "PATCH", body)).status).toBe(400)
      expect(runtime.instance("default").events()).toHaveLength(before)
      expect(
        (await json<Envelope<SubscriptionRecord>>(`/subscriptions/${subscription.id}`)).data
          .items[0]?.price.id,
      ).toBe(seed.prices.monthly.id)
    }
  })

  test("#1032 all status tokens are validated on both billing lists", async () => {
    const { call } = harness()
    for (const [path, valid] of [
      ["transactions", "completed,draft"],
      ["subscriptions", "active,trialing"],
    ]) {
      expect((await call(`/${path}?status=${valid}`)).status).toBe(200)
      for (const status of ["bogus", `${valid},bogus`]) {
        const res = await call(`/${path}?status=${status}`)
        expect(res.status).toBe(400)
        expect(await res.json()).toMatchObject({
          error: { code: "invalid_field", errors: [{ field: "status" }] },
        })
      }
    }
  })

  test("#1033 request ids are unique across namespaces, runtimes, errors and reset", async () => {
    const ids: string[] = []
    for (let run = 0; run < 2; run++) {
      const { call, runtime } = harness()
      for (const ns of ["one", "two"]) {
        for (const path of ["/customers", "/transactions?status=bogus", "/missing"]) {
          const body = (await (await call(path, "GET", undefined, ns)).json()) as Envelope<unknown>
          expect(body.meta.request_id).toMatch(
            /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
          )
          ids.push(body.meta.request_id)
        }
      }
      runtime.applyPreset("invalid_token", "default", { count: 2 })
      for (let i = 0; i < 2; i++)
        ids.push(((await (await call("/customers")).json()) as Envelope<unknown>).meta.request_id)
      await call("/__admin/reset", "POST")
      ids.push(((await (await call("/customers")).json()) as Envelope<unknown>).meta.request_id)
    }
    expect(new Set(ids).size).toBe(ids.length)
  })

  test("#1034 admin checkout/pay links are valid; subscription events omit temporary links", async () => {
    const { seed, checkout, json, runtime, deliveries } = harness()
    const { subscription } = await checkout()
    const get = await json<Envelope<SubscriptionRecord>>(`/subscriptions/${subscription.id}`)
    expect(subscription.management_urls).toEqual(get.data.management_urls)
    expect(new URL(subscription.management_urls.cancel).origin).toBe("http://paddle.test")
    expect(new URL(subscription.management_urls.update_payment_method as string).origin).toBe(
      "http://paddle.test",
    )
    const tx = await json<Envelope<TransactionRecord>>("/transactions", "POST", {
      customer_id: seed.customer.id,
      address_id: seed.address.id,
      items: [{ price_id: seed.prices.monthly.id, quantity: 1 }],
    })
    const paid = await json<{ subscription: SubscriptionRecord }>(
      `/__admin/transactions/${tx.data.id}/pay`,
      "POST",
    )
    expect(paid.subscription.management_urls.cancel).toContain(
      `/subscription/${paid.subscription.id}/cancel`,
    )
    await runtime.webhooks.idle()
    const subscriptionEvents = deliveries
      .map((d) => JSON.parse(d.body))
      .filter((e) => e.event_type.startsWith("subscription."))
    expect(subscriptionEvents.length).toBeGreaterThan(0)
    for (const event of subscriptionEvents) expect(event.data).not.toHaveProperty("management_urls")
    for (const event of runtime
      .instance("default")
      .events()
      .filter((e) => e.event_type.startsWith("subscription.")))
      expect(event.data).not.toHaveProperty("management_urls")
  })

  test("#1024 destination URLs accept ports, queries, escapes, http and 2048 characters; validate by type", async () => {
    const { call, json } = harness()
    const settings = {
      description: "Local callback",
      type: "url",
      subscribed_events: ["customer.created"],
    }
    for (const destination of [
      "https://example.com:8443/events",
      "https://example.com/events?source=billing",
      "https://example.com/events%20v2",
      "http://localhost:3000/events",
      `https://example.com/${"a".repeat(2028)}`,
    ]) {
      const created = await json<Envelope<{ id: string }>>("/notification-settings", "POST", {
        ...settings,
        destination,
      })
      expect(
        (await call(`/notification-settings/${created.data.id}`, "PATCH", { destination })).status,
      ).toBe(200)
    }
    for (const [type, destination] of [
      ["url", "bad url"],
      ["url", "ftp://example.com/a"],
      ["url", "receiver@example.com"],
      ["email", "https://example.com"],
      ["url", `https://example.com/${"a".repeat(2030)}`],
    ]) {
      expect(
        (await call("/notification-settings", "POST", { ...settings, type, destination })).status,
      ).toBe(400)
    }
    const created = await json<Envelope<{ id: string }>>("/notification-settings", "POST", {
      ...settings,
      destination: "https://example.com",
    })
    expect(
      (await call(`/notification-settings/${created.data.id}`, "PATCH", { type: "email" })).status,
    ).toBe(400)
  })

  test("#1023 notification secrets on reads verify delivery; delete stops future delivery", async () => {
    const { call, json, runtime, deliveries } = harness()
    const created = await json<Envelope<{ id: string; endpoint_secret_key: string }>>(
      "/notification-settings",
      "POST",
      {
        description: "Receiver",
        destination: "https://vendor.test/events",
        type: "url",
        subscribed_events: ["customer.created"],
      },
    )
    const read = await json<typeof created>(`/notification-settings/${created.data.id}`)
    const list = await json<Envelope<(typeof created.data)[]>>("/notification-settings")
    expect(read.data.endpoint_secret_key).toBe(created.data.endpoint_secret_key)
    expect(list.data[0]?.endpoint_secret_key).toBe(created.data.endpoint_secret_key)
    await json("/customers", "POST", { email: "before-delete@example.com" })
    await runtime.webhooks.idle()
    const delivered = deliveries.find((d) => d.url === "https://vendor.test/events")
    expect(delivered).toBeDefined()
    const signature = delivered?.headers.get("paddle-signature") ?? ""
    const ts = /ts=(\d+)/.exec(signature)?.[1]
    expect(signature).toContain(
      `h1=${createHmac("sha256", read.data.endpoint_secret_key).update(`${ts}:${delivered?.body}`).digest("hex")}`,
    )
    const deleted = await call(`/notification-settings/${created.data.id}`, "DELETE")
    expect(deleted.status).toBe(204)
    expect(await deleted.text()).toBe("")
    expect((await call(`/notification-settings/${created.data.id}`)).status).toBe(404)
    expect((await call(`/notification-settings/${created.data.id}`, "DELETE")).status).toBe(404)
    expect((await json<Envelope<unknown[]>>("/notification-settings")).data).toEqual([])
    deliveries.length = 0
    await json("/customers", "POST", { email: "after-delete@example.com" })
    await runtime.webhooks.idle()
    expect(deliveries.some((d) => d.url === "https://vendor.test/events")).toBe(false)
    expect(deliveries.some((d) => d.url === "http://receiver.test/events")).toBe(true)
  })

  test("#1021/#1086 refund → approval updates aggregates and signed events, preserving original totals", async () => {
    const { checkout, refund, json, runtime, deliveries } = harness()
    const { transaction } = await checkout()
    const adjustment = await refund(transaction)
    expect(adjustment.data).toMatchObject({
      action: "refund",
      status: "pending_approval",
      transaction_id: transaction.id,
      totals: { total: "2900" },
    })
    expect(adjustment.data.id).toMatch(/^adj_[a-z0-9]{26}$/)
    const path = `/transactions/${transaction.id}?include=adjustments,adjustments_totals`
    expect((await json<Envelope<AdjustedTransaction>>(path)).data.adjustments_totals.total).toBe(
      "0",
    )
    await json(`/__admin/adjustments/${adjustment.data.id}/approve`, "POST")
    const updated = (await json<Envelope<AdjustedTransaction>>(path)).data
    expect(updated.adjustments[0]?.status).toBe("approved")
    expect(updated.adjustments_totals.total).toBe("2900")
    expect(updated.details.adjusted_totals.grand_total).toBe("0")
    expect(updated.details.totals.grand_total).toBe("2900")
    expect(updated.status).toBe("completed")
    await runtime.webhooks.idle()
    const events = deliveries.filter((d) => JSON.parse(d.body).event_type.startsWith("adjustment."))
    expect(events.map((d) => JSON.parse(d.body).event_type)).toEqual([
      "adjustment.created",
      "adjustment.updated",
    ])
    for (const delivery of events) {
      const signature = delivery.headers.get("paddle-signature") ?? ""
      const ts = /ts=(\d+)/.exec(signature)?.[1]
      expect(signature).toContain(
        `h1=${createHmac("sha256", "pdl_ntfset_test_only").update(`${ts}:${delivery.body}`).digest("hex")}`,
      )
    }
  })

  test("#1021 rejection releases reservation; approved partial refund bounds remaining amount", async () => {
    const { checkout, refund, json, call, runtime } = harness()
    const { transaction } = await checkout()
    const partial = {
      type: "partial",
      items: [{ item_id: transaction.details.line_items[0]?.id, type: "partial", amount: "1000" }],
    }
    const pending = await refund(transaction, partial)
    const body = { action: "refund", transaction_id: transaction.id, reason: "Retry", type: "full" }
    expect((await call("/adjustments", "POST", body)).status).toBe(400)
    await json(`/__admin/adjustments/${pending.data.id}/reject`, "POST")
    expect((await call(`/__admin/adjustments/${pending.data.id}/approve`, "POST")).status).toBe(400)
    const approved = await refund(transaction, partial)
    await json(`/__admin/adjustments/${approved.data.id}/approve`, "POST")
    const before = runtime.instance("default").events().length
    const invalid = await call("/adjustments", "POST", {
      ...body,
      ...partial,
      items: [{ ...partial.items[0], amount: "1901" }],
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ error: { code: "invalid_field" } })
    expect(runtime.instance("default").events()).toHaveLength(before)
    const remainder = await refund(transaction)
    expect(remainder.data.totals.total).toBe("1900")
    await json(`/__admin/adjustments/${remainder.data.id}/approve`, "POST")
    expect((await call("/adjustments", "POST", body)).status).toBe(400)
  })

  test("#1021 rejects invalid states/items without effects; credits reduce manual invoice balance", async () => {
    const { seed, call, json, runtime, checkout } = harness()
    for (const transaction of [seed.transactions.ready, seed.transactions.invoice]) {
      expect(
        (
          await call("/adjustments", "POST", {
            action: "refund",
            transaction_id: transaction.id,
            reason: "Invalid state",
            type: "full",
          })
        ).status,
      ).toBe(400)
    }
    const { transaction } = await checkout()
    for (const items of [
      [],
      [{ item_id: "txnitm_00000000000000000000000000", type: "full" }],
      [{ item_id: transaction.details.line_items[0]?.id, type: "partial", amount: "-1" }],
      [0, 1].map(() => ({ item_id: transaction.details.line_items[0]?.id, type: "full" })),
    ]) {
      expect(
        (
          await call("/adjustments", "POST", {
            action: "refund",
            transaction_id: transaction.id,
            reason: "Invalid items",
            type: "partial",
            items,
          })
        ).status,
      ).toBe(400)
    }
    expect(
      runtime
        .instance("default")
        .events()
        .filter((e) => e.event_type.startsWith("adjustment.")),
    ).toHaveLength(0)
    const credit = await json<Envelope<Adjustment>>("/adjustments", "POST", {
      action: "credit",
      transaction_id: seed.transactions.invoice.id,
      reason: "Invoice credit",
      type: "partial",
      items: [
        {
          item_id: seed.transactions.invoice.details.line_items[0]?.id,
          type: "partial",
          amount: "1000",
        },
      ],
    })
    expect(credit.data.status).toBe("approved")
    const invoice = (
      await json<Envelope<TransactionRecord>>(`/transactions/${seed.transactions.invoice.id}`)
    ).data
    expect(invoice.details.totals.credit).toBe("1000")
    expect(invoice.details.totals.balance).toBe("57000")
    const paid = await json<{ transaction: TransactionRecord }>(
      `/__admin/transactions/${invoice.id}/pay`,
      "POST",
    )
    expect(paid.transaction.payments.map((p) => p.amount)).toEqual(["57000"])
  })

  test("#1021 adjustment filters, cap, cursors, namespace isolation and reset", async () => {
    const { checkout, refund, json, call } = harness()
    const { transaction, subscription } = await checkout()
    const first = await refund(transaction)
    await json(`/__admin/adjustments/${first.data.id}/reject`, "POST")
    const second = await refund(transaction)
    const filter = `transaction_id=${transaction.id}&subscription_id=${subscription.id}&customer_id=${transaction.customer_id}&action=refund&status=rejected,pending_approval`
    const page = await json<Envelope<Adjustment[]>>(`/adjustments?${filter}&per_page=1`)
    expect(page.data.map((a) => a.id)).toEqual([second.data.id])
    expect(page.meta.pagination.has_more).toBe(true)
    const next = new URL(page.meta.pagination.next)
    expect(
      (await json<Envelope<Adjustment[]>>(`${next.pathname}${next.search}`)).data.map((a) => a.id),
    ).toEqual([first.data.id])
    expect(
      (await json<Envelope<Adjustment[]>>("/adjustments?per_page=1000")).meta.pagination.per_page,
    ).toBe(50)
    expect((await json<Envelope<Adjustment[]>>("/adjustments")).meta.pagination.per_page).toBe(10)
    expect((await call("/adjustments?status=bad")).status).toBe(400)
    expect((await call("/adjustments?action=bad")).status).toBe(400)
    expect(
      (
        (await (await call("/adjustments", "GET", undefined, "other")).json()) as Envelope<
          unknown[]
        >
      ).data,
    ).toEqual([])
    await call("/__admin/reset", "POST")
    expect((await json<Envelope<Adjustment[]>>("/adjustments")).data).toEqual([])
  })
})

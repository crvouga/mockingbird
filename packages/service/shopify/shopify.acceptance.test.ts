import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { createClock } from "@crvouga/mockingbird-service"
import { createRuntime, DEFAULT_SETTINGS, SHOPIFY_PRESETS } from "./src/index.js"
import { createServer } from "./src/server.js"
import {
  createShopifyClient,
  ShopifyHttpError,
  ShopifyThrottledError,
  ShopifyUserError,
  verifyShopifyWebhook,
} from "./test/consumer.js"

const SHOP = "https://mockingbird-test.myshopify.com"
const TOKEN = "shpat_mockingbird_test"
const NOW = Date.UTC(2026, 0, 4, 12)
const RECEIVER = "https://receiver.example.test/webhooks/shopify"
const TEE_S = "gid://shopify/ProductVariant/41000000001"
const MUG = "gid://shopify/ProductVariant/41000000003"

type Delivery = { url: string; headers: Headers; body: string }

const harness = () => {
  const deliveries: Delivery[] = []
  const runtime = createRuntime({
    clock: createClock(() => NOW),
    webhooks: {
      fetch: async (request) => {
        deliveries.push({ url: request.url, headers: request.headers, body: await request.text() })
        return new Response("ok")
      },
    },
  })
  const fetchImpl = (input: string, init?: RequestInit) => runtime.fetch(new Request(input, init))
  const client = createShopifyClient({ shopUrl: SHOP, accessToken: TOKEN, fetchImpl })
  const admin = (path: string, body?: unknown) =>
    runtime.fetch(
      new Request(`${SHOP}/__admin${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      }),
    )
  return { runtime, client, fetchImpl, admin, deliveries }
}

describe("Shopify acceptance (issue #763)", () => {
  test("1. the Admin GraphQL endpoint requires X-Shopify-Access-Token", async () => {
    const { fetchImpl, runtime } = harness()
    const anonymous = createShopifyClient({ shopUrl: SHOP, accessToken: "", fetchImpl })
    await expect(anonymous.graphql("{ shop { name } }")).rejects.toMatchObject({ status: 401 })
    const client = createShopifyClient({ shopUrl: SHOP, accessToken: TOKEN, fetchImpl })
    expect(await client.graphql<unknown>("{ shop { name myshopifyDomain } }")).toEqual({
      shop: { name: DEFAULT_SETTINGS.shopName, myshopifyDomain: DEFAULT_SETTINGS.shopDomain },
    })
    await runtime.fetch(
      new Request(`${SHOP}/__admin/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessTokens: ["shpat_only_this_one"] }),
      }),
    )
    await expect(client.graphql("{ shop { name } }")).rejects.toBeInstanceOf(ShopifyHttpError)
  })

  test("2. productVariants finds a variant by SKU search", async () => {
    const { client } = harness()
    expect(await client.findVariantBySku("MB-TEE-S")).toEqual({
      id: TEE_S,
      sku: "MB-TEE-S",
      price: "25.00",
    })
    expect(await client.findVariantBySku("NO-SUCH-SKU")).toBeUndefined()
    const page = await client.graphql<{
      productVariants: {
        nodes: Array<{ sku: string }>
        pageInfo: { hasNextPage: boolean; endCursor: string }
      }
    }>("{ productVariants(first: 2) { nodes { sku } pageInfo { hasNextPage endCursor } } }")
    expect(page.productVariants.nodes.map((node) => node.sku)).toEqual(["MB-TEE-S", "MB-TEE-M"])
    expect(page.productVariants.pageInfo.hasNextPage).toBe(true)
    const next = await client.graphql<{ productVariants: { nodes: Array<{ sku: string }> } }>(
      "query($after: String) { productVariants(first: 2, after: $after) { nodes { sku } } }",
      { after: page.productVariants.pageInfo.endCursor },
    )
    expect(next.productVariants.nodes.map((node) => node.sku)).toEqual(["MB-MUG"])
  })

  test("3. orderCreate creates an unfulfilled order and reports invalid lines as userErrors", async () => {
    const { client } = harness()
    const order = await client.createOrder({
      email: "buyer@example.test",
      lines: [
        { variantId: TEE_S, quantity: 2 },
        { variantId: MUG, quantity: 1 },
      ],
    })
    expect(order).toEqual({
      id: "gid://shopify/Order/5000000001",
      name: "#1001",
      displayFulfillmentStatus: "UNFULFILLED",
    })
    const totals = await client.graphql<{
      order: {
        totalPriceSet: { shopMoney: { amount: string } }
        lineItems: { nodes: Array<{ sku: string; quantity: number }> }
      }
    }>(
      `query($id: ID!) { order(id: $id) { totalPriceSet { shopMoney { amount } } lineItems(first: 5) { nodes { sku quantity } } } }`,
      { id: order.id },
    )
    expect(totals.order.totalPriceSet.shopMoney.amount).toBe("62.50")
    expect(totals.order.lineItems.nodes).toEqual([
      { sku: "MB-TEE-S", quantity: 2 },
      { sku: "MB-MUG", quantity: 1 },
    ])
    const rejected = client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 1 }],
    })
    await expect(rejected).rejects.toBeInstanceOf(ShopifyUserError)
    await expect(rejected).rejects.toMatchObject({
      userErrors: [{ field: ["order", "lineItems", "0", "variantId"], code: "NOT_FOUND" }],
    })
  })

  test("4. draftOrderCreate + draftOrderComplete produce a paid order once", async () => {
    const { client } = harness()
    const { draft, completed } = await client.createDraftAndComplete([
      { variantId: MUG, quantity: 3 },
    ])
    expect(draft.status).toBe("OPEN")
    expect(completed).toMatchObject({
      status: "COMPLETED",
      order: {
        id: "gid://shopify/Order/5000000001",
        name: "#1001",
        displayFinancialStatus: "PAID",
      },
    })
    const again = await client.graphql<{
      draftOrderComplete: { userErrors: Array<{ message: string }> }
    }>("mutation($id: ID!) { draftOrderComplete(id: $id) { userErrors { field message } } }", {
      id: draft.id,
    })
    expect(again.draftOrderComplete.userErrors).toHaveLength(1)
  })

  test("5. order(id) reports displayFulfillmentStatus and fulfillments { trackingInfo }", async () => {
    const { client, admin } = harness()
    const order = await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: TEE_S, quantity: 1 }],
    })
    expect(await client.orderStatus(order.id)).toMatchObject({
      displayFulfillmentStatus: "UNFULFILLED",
      fulfillments: [],
    })
    const fulfilled = await admin("/orders/5000000001/fulfill", {
      trackingCompany: "UPS",
      trackingNumber: "1Z0000000000000001",
      trackingUrl: "https://tracking.example.test/1Z0000000000000001",
    })
    expect(fulfilled.status).toBe(200)
    expect(await client.orderStatus(order.id)).toEqual({
      id: order.id,
      displayFulfillmentStatus: "FULFILLED",
      cancelledAt: null,
      fulfillments: [
        {
          status: "SUCCESS",
          trackingInfo: [
            {
              company: "UPS",
              number: "1Z0000000000000001",
              url: "https://tracking.example.test/1Z0000000000000001",
            },
          ],
        },
      ],
    })
    expect(await client.orderStatus("gid://shopify/Order/9")).toBeNull()
    await expect(client.orderStatus("5000000001")).rejects.toThrow("Invalid global id")
  })

  test("6. metafieldsSet upserts metafields and validates types atomically", async () => {
    const { client } = harness()
    const order = await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: TEE_S, quantity: 1 }],
    })
    const field = { ownerId: order.id, namespace: "custom", key: "external_ref" }
    expect(
      await client.setMetafields([{ ...field, type: "single_line_text_field", value: "ref-1" }]),
    ).toEqual([
      { namespace: "custom", key: "external_ref", type: "single_line_text_field", value: "ref-1" },
    ])
    await client.setMetafields([{ ...field, type: "single_line_text_field", value: "ref-2" }])
    const read = await client.graphql<{ order: { metafield: { value: string } } }>(
      `query($id: ID!) { order(id: $id) { metafield(namespace: "custom", key: "external_ref") { value } } }`,
      { id: order.id },
    )
    expect(read.order.metafield.value).toBe("ref-2")
    const invalid = client.setMetafields([
      {
        ownerId: order.id,
        namespace: "custom",
        key: "quantity",
        type: "number_integer",
        value: "7",
      },
      { ownerId: order.id, namespace: "custom", key: "count", type: "number_integer", value: "x" },
    ])
    await expect(invalid).rejects.toMatchObject({
      userErrors: [{ field: ["metafields", "1", "value"], code: "INVALID_VALUE", elementIndex: 1 }],
    })
    const quantity = await client.graphql<{ order: { metafield: null } }>(
      `query($id: ID!) { order(id: $id) { metafield(namespace: "custom", key: "quantity") { value } } }`,
      { id: order.id },
    )
    expect(quantity.order.metafield).toBeNull()
    await expect(
      client.setMetafields([
        {
          ownerId: "gid://shopify/Order/1",
          namespace: "custom",
          key: "x1",
          type: "boolean",
          value: "true",
        },
      ]),
    ).rejects.toMatchObject({ userErrors: [{ field: ["metafields", "0", "ownerId"] }] })
  })

  test("7. webhookSubscriptionCreate and webhookSubscriptions manage subscriptions", async () => {
    const { client } = harness()
    const created = await client.subscribe("ORDERS_FULFILLED", RECEIVER)
    expect(created).toEqual({
      id: "gid://shopify/WebhookSubscription/1100000001",
      topic: "ORDERS_FULFILLED",
      callbackUrl: RECEIVER,
    })
    await client.subscribe("ORDERS_CANCELLED", RECEIVER)
    await expect(client.subscribe("ORDERS_FULFILLED", RECEIVER)).rejects.toMatchObject({
      userErrors: [{ message: "Address for this topic has already been taken" }],
    })
    await expect(client.subscribe("ORDERS_FULFILLED", "not a url")).rejects.toBeInstanceOf(
      ShopifyUserError,
    )
    expect((await client.subscriptions()).map((sub) => sub.topic)).toEqual([
      "ORDERS_FULFILLED",
      "ORDERS_CANCELLED",
    ])
    const deleted = await client.graphql<{
      webhookSubscriptionDelete: { deletedWebhookSubscriptionId: string }
    }>(
      "mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { message } } }",
      {
        id: created.id,
      },
    )
    expect(deleted.webhookSubscriptionDelete.deletedWebhookSubscriptionId).toBe(created.id)
    expect((await client.subscriptions()).map((sub) => sub.topic)).toEqual(["ORDERS_CANCELLED"])
  })

  test("8. webhooks are signed with X-Shopify-Hmac-Sha256 for every requested topic", async () => {
    const { runtime, client, admin, deliveries } = harness()
    for (const topic of [
      "ORDERS_FULFILLED",
      "ORDERS_CANCELLED",
      "FULFILLMENTS_CREATE",
      "FULFILLMENTS_UPDATE",
    ]) {
      await client.subscribe(topic, RECEIVER)
    }
    const shipped = await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: TEE_S, quantity: 1 }],
    })
    const cancelled = await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: MUG, quantity: 1 }],
    })
    const fulfil = (await (
      await admin(`/orders/${encodeURIComponent(shipped.id)}/fulfill`, {
        trackingCompany: "USPS",
        trackingNumber: "9400100000000000000001",
      })
    ).json()) as { fulfillment: { id: number } }
    await admin(`/fulfillments/${fulfil.fulfillment.id}/update`, { displayStatus: "DELIVERED" })
    await admin("/orders/5000000002/cancel", { reason: "CUSTOMER" })
    await runtime.webhooks.idle()
    expect(deliveries.map((d) => d.headers.get("x-shopify-topic"))).toEqual([
      "fulfillments/create",
      "orders/fulfilled",
      "fulfillments/update",
      "orders/cancelled",
    ])
    for (const delivery of deliveries) {
      expect(delivery.url).toBe(RECEIVER)
      expect(
        verifyShopifyWebhook(
          delivery.body,
          delivery.headers.get("x-shopify-hmac-sha256"),
          DEFAULT_SETTINGS.apiSecret,
        ),
      ).toBe(true)
      // An independent HMAC over the exact bytes received.
      expect(delivery.headers.get("x-shopify-hmac-sha256")).toBe(
        createHmac("sha256", DEFAULT_SETTINGS.apiSecret).update(delivery.body).digest("base64"),
      )
      expect(delivery.headers.get("x-shopify-shop-domain")).toBe(DEFAULT_SETTINGS.shopDomain)
      expect(delivery.headers.get("x-shopify-api-version")).toBe("2026-10")
      expect(delivery.headers.get("x-shopify-webhook-id")).toBeTruthy()
    }
    expect(
      verifyShopifyWebhook(deliveries[0]?.body ?? "", "AAAA", DEFAULT_SETTINGS.apiSecret),
    ).toBe(false)
    const [created, fulfilledOrder, updated, cancelledOrder] = deliveries.map(
      (d) => JSON.parse(d.body) as Record<string, unknown>,
    )
    expect(created).toMatchObject({
      order_id: 5000000001,
      status: "success",
      tracking_company: "USPS",
      tracking_number: "9400100000000000000001",
    })
    expect(fulfilledOrder).toMatchObject({
      admin_graphql_api_id: shipped.id,
      fulfillment_status: "fulfilled",
    })
    expect(updated).toMatchObject({ shipment_status: "delivered" })
    expect(cancelledOrder).toMatchObject({
      admin_graphql_api_id: cancelled.id,
      cancel_reason: "customer",
      cancelled_at: "2026-01-04T12:00:00Z",
    })
  })

  test("9. admin controls mark an order fulfilled or cancelled", async () => {
    const { client, admin } = harness()
    const order = await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: TEE_S, quantity: 1 }],
    })
    expect((await admin("/orders/5000000001/cancel", { reason: "INVENTORY" })).status).toBe(200)
    expect(await client.orderStatus(order.id)).toMatchObject({
      cancelledAt: "2026-01-04T12:00:00Z",
      displayFulfillmentStatus: "UNFULFILLED",
    })
    expect((await admin("/orders/5000000001/fulfill")).status).toBe(409)
    expect((await admin("/orders/5000000001/cancel")).status).toBe(409)
    expect((await admin("/orders/42/fulfill")).status).toBe(404)
    expect((await admin("/orders/5000000001/cancel", { reason: "BORED" })).status).toBe(400)
  })

  test("10. the next mutation can fail with userErrors or THROTTLED; queries are unaffected", async () => {
    const { client, admin } = harness()
    expect(
      (
        await admin("/fail-next-mutation", {
          kind: "userErrors",
          message: "Inventory is unavailable",
          field: ["order", "lineItems"],
          code: "INVALID",
        })
      ).status,
    ).toBe(201)
    expect(await client.findVariantBySku("MB-MUG")).toBeDefined()
    const failed = client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: MUG, quantity: 1 }],
    })
    await expect(failed).rejects.toMatchObject({
      userErrors: [
        { field: ["order", "lineItems"], message: "Inventory is unavailable", code: "INVALID" },
      ],
    })
    await admin("/fail-next-mutation", { kind: "throttled" })
    await expect(
      client.createOrder({ email: "buyer@example.test", lines: [{ variantId: MUG, quantity: 1 }] }),
    ).rejects.toBeInstanceOf(ShopifyThrottledError)
    const order = await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: MUG, quantity: 1 }],
    })
    // Neither failed mutation created anything.
    expect(order.name).toBe("#1001")
  })
})

describe("Shopify runtime contract", () => {
  test("the throttled preset, namespaces by header and token, and a journal without bodies", async () => {
    const { runtime, client, fetchImpl } = harness()
    expect(Object.keys(SHOPIFY_PRESETS)).toEqual(
      expect.arrayContaining(["throttled", "invalid_access_token", "server_error"]),
    )
    runtime.applyPreset("throttled", "default", { count: 1 })
    const raw = await fetchImpl(`${SHOP}/admin/api/2026-10/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": TOKEN },
      body: JSON.stringify({ query: "{ shop { name } }" }),
    })
    expect(raw.status).toBe(200)
    expect(await raw.json()).toMatchObject({
      errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
      extensions: { cost: { actualQueryCost: null, throttleStatus: { maximumAvailable: 2000 } } },
    })
    await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: MUG, quantity: 1 }],
    })
    const other = createShopifyClient({
      shopUrl: SHOP,
      accessToken: TOKEN,
      fetchImpl: (input, init) =>
        runtime.fetch(
          new Request(input, {
            ...init,
            headers: {
              ...(init?.headers as Record<string, string>),
              "x-mockingbird-namespace": "b",
            },
          }),
        ),
    })
    expect(await other.orderStatus("gid://shopify/Order/5000000001")).toBeNull()
    await runtime.fetch(
      new Request(`${SHOP}/__admin/credentials`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentials: { shpat_tenant_c: "c" } }),
      }),
    )
    const tenant = createShopifyClient({ shopUrl: SHOP, accessToken: "shpat_tenant_c", fetchImpl })
    expect(await tenant.orderStatus("gid://shopify/Order/5000000001")).toBeNull()
    expect(runtime.instance("c").state.orders.count()).toBe(0)
    const journal = await (await runtime.fetch(new Request(`${SHOP}/__admin/requests`))).text()
    expect(journal).not.toContain("buyer@example.test")
  })

  test("served over HTTP: plain fetch, and a webhook to a Bun.serve receiver", async () => {
    const received: Array<{ topic: string | null; valid: boolean }> = []
    const sink = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const body = await request.text()
        received.push({
          topic: request.headers.get("x-shopify-topic"),
          valid: verifyShopifyWebhook(
            body,
            request.headers.get("x-shopify-hmac-sha256"),
            "shpss_receiver",
          ),
        })
        return new Response("ok")
      },
    })
    const server = await createServer({ settings: { apiSecret: "shpss_receiver" } })
    try {
      expect((await fetch(`${server.url}/__admin/health`)).headers.get("x-mockingbird")).toMatch(
        /^shopify@/,
      )
      const client = createShopifyClient({
        shopUrl: server.url,
        accessToken: TOKEN,
        fetchImpl: fetch,
      })
      await client.subscribe("ORDERS_FULFILLED", `http://127.0.0.1:${sink.port}/webhooks`)
      const order = await client.createOrder({
        email: "buyer@example.test",
        lines: [{ variantId: TEE_S, quantity: 1 }],
      })
      await fetch(`${server.url}/__admin/orders/${encodeURIComponent(order.id)}/fulfill`, {
        method: "POST",
      })
      await server.runtime.webhooks.idle()
      expect(received).toEqual([{ topic: "orders/fulfilled", valid: true }])
    } finally {
      await server.close()
      sink.stop(true)
    }
  })
})

const ORDER_BY_CUSTOM_ID = `
  query($identifier: OrderIdentifierInput!) {
    orderByIdentifier(identifier: $identifier) {
      id name cancelledAt test displayFinancialStatus displayFulfillmentStatus requiresShipping
      metafield(namespace: "integration", key: "reference") { value }
      fulfillmentOrders(first: 10) { nodes { id status requestStatus assignedLocation { name } } }
    }
  }
`
const customId = { namespace: "integration", key: "reference", value: "order-ref-1" }
const CREATE_IDENTIFIED_ORDER = `
  mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
    orderCreate(order: $order, options: $options) {
      order { id name test metafield(namespace: "integration", key: "reference") { value } }
      userErrors { field message code }
    }
  }
`
const createIdentifiedOrder = async (
  client: ReturnType<typeof createShopifyClient>,
  fields: Record<string, unknown> = {},
) => {
  const data = await client.graphql<{
    orderCreate: { order: { id: string; name: string; test: boolean }; userErrors: unknown[] }
  }>(CREATE_IDENTIFIED_ORDER, {
    order: {
      lineItems: [{ variantId: TEE_S, quantity: 1 }],
      metafields: [{ ...customId, type: "id" }],
      ...fields,
    },
  })
  expect(data.orderCreate.userErrors).toEqual([])
  expect(data.orderCreate.order).toMatchObject({ metafield: { value: customId.value } })
  return data.orderCreate.order
}

describe("Shopify order identifiers (issue #933)", () => {
  test("an unknown custom ID returns null without GraphQL errors", async () => {
    const { client } = harness()
    expect(
      await client.graphql<Record<string, unknown>>(ORDER_BY_CUSTOM_ID, {
        identifier: { customId },
      }),
    ).toEqual({
      orderByIdentifier: null,
    })
  })

  test("an order can be recovered by its exact custom ID after creation", async () => {
    const { client } = harness()
    const order = await createIdentifiedOrder(client)
    for (const identifier of [{ customId }, { id: order.id }]) {
      expect(
        await client.graphql<Record<string, unknown>>(ORDER_BY_CUSTOM_ID, { identifier }),
      ).toMatchObject({
        orderByIdentifier: { id: order.id, name: order.name, metafield: { value: customId.value } },
      })
    }
    for (const mismatch of [{ value: "other" }, { key: "other" }, { namespace: "other" }]) {
      expect(
        await client.graphql<Record<string, unknown>>(ORDER_BY_CUSTOM_ID, {
          identifier: { customId: { ...customId, ...mismatch } },
        }),
      ).toEqual({ orderByIdentifier: null })
    }
  })

  test("creates and filters ORDER definitions while preserving the unique-values capability", async () => {
    const { client } = harness()
    const definition = {
      namespace: customId.namespace,
      key: customId.key,
      name: "Integration reference",
      description: "External order identifier",
      ownerType: "ORDER",
      type: "id",
      capabilities: { uniqueValues: { enabled: true } },
    }
    const mutation = `mutation($definition: MetafieldDefinitionInput!) {
      metafieldDefinitionCreate(definition: $definition) {
        createdDefinition { id }
        userErrors { field message code }
      }
    }`
    const result = await client.graphql<{
      metafieldDefinitionCreate: { createdDefinition: { id: string }; userErrors: unknown[] }
    }>(mutation, { definition })
    expect(result.metafieldDefinitionCreate.userErrors).toEqual([])
    const { id } = result.metafieldDefinitionCreate.createdDefinition
    expect(id).toStartWith("gid://shopify/MetafieldDefinition/")
    const list = `query($namespace: String, $ownerType: MetafieldOwnerType!) {
      metafieldDefinitions(first: 50, ownerType: $ownerType, namespace: $namespace) {
        nodes { id namespace key type { name } capabilities { uniqueValues { enabled } } }
      }
    }`
    expect(
      await client.graphql<Record<string, unknown>>(list, {
        namespace: definition.namespace,
        ownerType: "ORDER",
      }),
    ).toEqual({
      metafieldDefinitions: {
        nodes: [
          {
            id,
            namespace: definition.namespace,
            key: definition.key,
            type: { name: "id" },
            capabilities: definition.capabilities,
          },
        ],
      },
    })
    for (const filter of [
      { namespace: "other", ownerType: "ORDER" },
      { namespace: definition.namespace, ownerType: "PRODUCT" },
    ]) {
      expect(await client.graphql<Record<string, unknown>>(list, filter)).toEqual({
        metafieldDefinitions: { nodes: [] },
      })
    }
    expect(await client.graphql<Record<string, unknown>>(mutation, { definition })).toMatchObject({
      metafieldDefinitionCreate: { createdDefinition: null, userErrors: [{ code: "TAKEN" }] },
    })
    const first = await createIdentifiedOrder(client)
    const second = await createIdentifiedOrder(client)
    expect(second.id).not.toBe(first.id)
    expect(
      await client.graphql<Record<string, unknown>>(ORDER_BY_CUSTOM_ID, {
        identifier: { customId },
      }),
    ).toMatchObject({
      orderByIdentifier: { id: first.id },
    })
  })

  test("recovers a custom ID after a create response is lost, but leaves no match on userErrors", async () => {
    const { admin, client, fetchImpl } = harness()
    const order = {
      lineItems: [{ variantId: TEE_S, quantity: 1 }],
      metafields: [{ ...customId, type: "id" }],
    }
    const identifier = { customId }
    expect(
      (
        await admin("/fail-next-mutation", {
          kind: "userErrors",
          message: "Try again",
          code: "INVALID",
        })
      ).status,
    ).toBe(201)
    expect(
      await client.graphql<Record<string, unknown>>(CREATE_IDENTIFIED_ORDER, { order }),
    ).toMatchObject({
      orderCreate: { order: null, userErrors: [{ message: "Try again", code: "INVALID" }] },
    })
    expect(
      await client.graphql<Record<string, unknown>>(ORDER_BY_CUSTOM_ID, { identifier }),
    ).toEqual({
      orderByIdentifier: null,
    })
    const disconnected = createShopifyClient({
      shopUrl: SHOP,
      accessToken: TOKEN,
      fetchImpl: async (url, init) => {
        await fetchImpl(url, init)
        throw new Error("Connection lost")
      },
    })
    await expect(disconnected.graphql(CREATE_IDENTIFIED_ORDER, { order })).rejects.toThrow(
      "Connection lost",
    )
    expect(
      await client.graphql<Record<string, unknown>>(ORDER_BY_CUSTOM_ID, { identifier }),
    ).toMatchObject({
      orderByIdentifier: {
        id: "gid://shopify/Order/5000000001",
        metafield: { value: customId.value },
      },
    })
  })

  test("persists sourceIdentifier and test on the order", async () => {
    const { client } = harness()
    const order = await createIdentifiedOrder(client, { sourceIdentifier: "abc", test: true })
    expect(order.test).toBe(true)
    expect(
      await client.graphql<Record<string, unknown>>(
        "query($id: ID!) { order(id: $id) { sourceIdentifier test } }",
        {
          id: order.id,
        },
      ),
    ).toEqual({ order: { sourceIdentifier: "abc", test: true } })
  })

  test("returns a read-only fulfillment order for shippable lines via either lookup", async () => {
    const { client, admin } = harness()
    const order = await createIdentifiedOrder(client)
    const query = `query($id: ID!) { order(id: $id) {
      requiresShipping fulfillmentOrders(first: 10) {
        nodes { id status requestStatus assignedLocation { name } }
      }
    } }`
    const expected = {
      requiresShipping: true,
      fulfillmentOrders: {
        nodes: [
          {
            id: order.id.replace("/Order/", "/FulfillmentOrder/"),
            status: "OPEN",
            requestStatus: "UNSUBMITTED",
            assignedLocation: { name: DEFAULT_SETTINGS.shopName },
          },
        ],
      },
    }
    expect(await client.graphql<Record<string, unknown>>(query, { id: order.id })).toEqual({
      order: expected,
    })
    expect(
      await client.graphql<Record<string, unknown>>(ORDER_BY_CUSTOM_ID, {
        identifier: { customId },
      }),
    ).toMatchObject({
      orderByIdentifier: expected,
    })
    expect((await admin(`/orders/${encodeURIComponent(order.id)}/fulfill`)).status).toBe(200)
    expect(await client.graphql<Record<string, unknown>>(query, { id: order.id })).toMatchObject({
      order: {
        fulfillmentOrders: {
          nodes: [{ status: "CLOSED", id: expected.fulfillmentOrders.nodes[0]?.id }],
        },
      },
    })
    const digital = await createIdentifiedOrder(client, {
      lineItems: [{ variantId: TEE_S, quantity: 1, requiresShipping: false }],
    })
    expect(await client.graphql<Record<string, unknown>>(query, { id: digital.id })).toEqual({
      order: { requiresShipping: false, fulfillmentOrders: { nodes: [] } },
    })
  })

  test("exposes deliveredAt and sets it through the fulfillment update control", async () => {
    const { client, admin } = harness()
    const order = await client.createOrder({
      email: "buyer@example.test",
      lines: [{ variantId: TEE_S, quantity: 1 }],
    })
    expect(
      (
        await admin(`/orders/${encodeURIComponent(order.id)}/fulfill`, {
          trackingCompany: "Mockingbird",
          trackingNumber: "TEST-1",
        })
      ).status,
    ).toBe(200)
    const query = `query($id: ID!) { order(id: $id) {
      cancelReason fulfillments(first: 10) {
        id status displayStatus createdAt deliveredAt trackingInfo(first: 5) { company number url }
      }
    } }`
    const variables = { id: order.id }
    const before = await client.graphql<{
      order: { fulfillments: [{ id: string; deliveredAt: null }] }
    }>(query, variables)
    const [fulfillment] = before.order.fulfillments
    expect(fulfillment.deliveredAt).toBeNull()
    expect(
      (
        await admin(`/fulfillments/${encodeURIComponent(fulfillment.id)}/update`, {
          displayStatus: "DELIVERED",
        })
      ).status,
    ).toBe(200)
    expect(await client.graphql<Record<string, unknown>>(query, variables)).toMatchObject({
      order: {
        cancelReason: null,
        fulfillments: [
          {
            id: fulfillment.id,
            status: "SUCCESS",
            displayStatus: "DELIVERED",
            createdAt: "2026-01-04T12:00:00Z",
            deliveredAt: "2026-01-04T12:00:00Z",
            trackingInfo: [{ company: "Mockingbird", number: "TEST-1", url: null }],
          },
        ],
      },
    })
  })
})

const TOKEN_URL = `${SHOP}/admin/oauth/access_token`
const GRAPHQL_URL = `${SHOP}/admin/api/2026-10/graphql.json`

/** POST the token endpoint form-encoded (as Shopify's docs show) or as JSON. */
const requestToken = (
  runtime: ReturnType<typeof createRuntime>,
  fields: Record<string, string>,
  as: "form" | "json" = "form",
) =>
  runtime.fetch(
    new Request(TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": as === "form" ? "application/x-www-form-urlencoded" : "application/json",
        accept: "application/json",
      },
      body: as === "form" ? new URLSearchParams(fields).toString() : JSON.stringify(fields),
    }),
  )

const graphqlWith = (
  runtime: ReturnType<typeof createRuntime>,
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
) =>
  runtime.fetch(
    new Request(GRAPHQL_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    }),
  )

const putSettings = (runtime: ReturnType<typeof createRuntime>, body: unknown) =>
  runtime.fetch(
    new Request(`${SHOP}/__admin/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  )

const GRANT = { grant_type: "client_credentials", client_id: "app-id", client_secret: "app-secret" }

describe("Shopify client credentials grant (issue #973)", () => {
  test("1. configured credentials get a token that authenticates Admin GraphQL", async () => {
    const runtime = createRuntime({
      clock: createClock(() => NOW),
      settings: {
        accessTokens: ["shpat_fixed_only"],
        clientId: "app-id",
        clientSecret: "app-secret",
        scopes: ["read_products", "read_orders"],
      },
    })
    for (const as of ["form", "json"] as const) {
      const response = await requestToken(runtime, GRANT, as)
      expect(response.status).toBe(200)
      const body = (await response.json()) as Record<string, unknown>
      expect(body).toEqual({
        access_token: expect.stringMatching(/^shpat_[0-9a-f]{32}$/),
        scope: "read_products,read_orders",
        expires_in: 86399,
      })
      // Accepted even though settings.accessTokens is an allow-list without it.
      const graphql = await graphqlWith(runtime, body.access_token as string, "{ shop { name } }")
      expect(graphql.status).toBe(200)
      expect(await graphql.json()).toMatchObject({
        data: { shop: { name: DEFAULT_SETTINGS.shopName } },
      })
    }
    // Existing fixed tokens keep working; unknown ones still fail.
    expect((await graphqlWith(runtime, "shpat_fixed_only", "{ shop { name } }")).status).toBe(200)
    expect((await graphqlWith(runtime, "shpat_unknown", "{ shop { name } }")).status).toBe(401)
  })

  test("1b. with no credentials configured any non-empty pair is accepted", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW) })
    const response = await requestToken(runtime, {
      grant_type: "client_credentials",
      client_id: "anything",
      client_secret: "goes",
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      scope: DEFAULT_SETTINGS.scopes.join(","),
      expires_in: 86399,
    })
    const empty = await requestToken(runtime, { grant_type: "client_credentials", client_id: "x" })
    expect(empty.status).toBe(401)
    expect(await empty.json()).toMatchObject({ error: "invalid_client" })
  })

  test("2. a missing or other grant_type is unsupported_grant_type", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW) })
    for (const grant_type of [undefined, "authorization_code", "refresh_token"]) {
      const { grant_type: _, ...rest } = GRANT
      const response = await requestToken(runtime, grant_type ? { ...rest, grant_type } : rest)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: "unsupported_grant_type" })
    }
    const assertion = await requestToken(runtime, {
      grant_type: "client_credentials",
      client_id: "app-id",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "a.b.c",
    })
    expect(assertion.status).toBe(400)
    expect(await assertion.json()).toMatchObject({ error: "invalid_request" })
    expect(runtime.instance("default").state.accessTokenGrants.count()).toBe(0)
  })

  test("3. a client_id or client_secret mismatch is invalid_client", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW) })
    expect(
      (
        await putSettings(runtime, {
          clientId: "app-id",
          clientSecret: "app-secret",
          tokenTtlSeconds: 60,
        })
      ).status,
    ).toBe(200)
    for (const mismatch of [{ client_id: "other" }, { client_secret: "wrong" }]) {
      const response = await requestToken(runtime, { ...GRANT, ...mismatch })
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ error: "invalid_client" })
    }
    expect(runtime.instance("default").state.accessTokenGrants.count()).toBe(0)
    expect((await putSettings(runtime, { tokenTtlSeconds: 0 })).status).toBe(400)
    expect((await putSettings(runtime, { clientSecret: "" })).status).toBe(400)
  })

  test("4. the token expires after expires_in on the namespace clock", async () => {
    const runtime = createRuntime({
      clock: createClock(() => NOW),
      settings: { tokenTtlSeconds: 60 },
    })
    const issued = (await (await requestToken(runtime, GRANT)).json()) as {
      access_token: string
      expires_in: number
    }
    expect(issued.expires_in).toBe(60)
    const advance = (by: string) =>
      runtime.fetch(
        new Request(`${SHOP}/__admin/clock`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ advance: by }),
        }),
      )
    await advance("59s")
    expect((await graphqlWith(runtime, issued.access_token, "{ shop { name } }")).status).toBe(200)
    await advance("1s")
    const expired = await graphqlWith(runtime, issued.access_token, "{ shop { name } }")
    expect(expired.status).toBe(401)
    expect(await expired.json()).toEqual({
      errors: "[API] Invalid API key or access token (unrecognized login or wrong password)",
    })
  })

  test("a token issued inside a namespace routes there by itself", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW) })
    const response = await runtime.fetch(
      new Request(TOKEN_URL, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-mockingbird-namespace": "tenant-a",
        },
        body: new URLSearchParams(GRANT).toString(),
      }),
    )
    const { access_token } = (await response.json()) as { access_token: string }
    expect(runtime.instance("tenant-a").state.accessTokenGrants.has(access_token)).toBe(true)
    expect((await graphqlWith(runtime, access_token, "{ shop { name } }")).status).toBe(200)
  })
})

const PRODUCTS_QUERY = `query Products($first: Int, $after: String, $query: String, $sortKey: ProductSortKeys, $reverse: Boolean) {
  products(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
    nodes { id title status handle variants(first: 10) { nodes { id title sku price inventoryQuantity } } }
    edges { cursor node { id } }
    pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
  }
}`

type ProductsPage = {
  data?: {
    products: {
      nodes: Array<{
        id: string
        title: string
        status: string
        handle: string
        variants: { nodes: Array<Record<string, unknown>> }
      }>
      edges: Array<{ cursor: string; node: { id: string } }>
      pageInfo: {
        hasNextPage: boolean
        hasPreviousPage: boolean
        startCursor: string | null
        endCursor: string | null
      }
    }
  }
  errors?: Array<{ message: string; extensions?: { code?: string } }>
}

const SEEDED = [
  {
    title: "Seeded Hoodie",
    status: "DRAFT" as const,
    variants: [
      { title: "Large", sku: "SEED-HOOD-L", price: "55.00", inventoryQuantity: 3 },
      { title: "X-Large", sku: "SEED-HOOD-XL", price: "57.00", inventoryQuantity: 0 },
    ],
  },
]

describe("Shopify products connection (issue #974)", () => {
  const products = async (
    runtime: ReturnType<typeof createRuntime>,
    variables: Record<string, unknown>,
  ) => (await (await graphqlWith(runtime, TOKEN, PRODUCTS_QUERY, variables)).json()) as ProductsPage

  test("1. products(first: 1) returns one product with nested variants and pageInfo", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW), products: SEEDED })
    const page = await products(runtime, { first: 1 })
    expect(page.errors).toBeUndefined()
    expect(page.data?.products.nodes).toEqual([
      {
        id: "gid://shopify/Product/7000000001",
        title: "Mockingbird Tee",
        status: "ACTIVE",
        handle: "mockingbird-tee",
        variants: {
          nodes: [
            {
              id: TEE_S,
              title: "Small",
              sku: "MB-TEE-S",
              price: "25.00",
              inventoryQuantity: 40,
            },
            {
              id: "gid://shopify/ProductVariant/41000000002",
              title: "Medium",
              sku: "MB-TEE-M",
              price: "25.00",
              inventoryQuantity: 25,
            },
          ],
        },
      },
    ])
    const { pageInfo, edges } = page.data?.products ?? { pageInfo: undefined, edges: [] }
    expect(pageInfo).toMatchObject({ hasNextPage: true, hasPreviousPage: false })
    expect(pageInfo?.endCursor).toBe(edges[0]?.cursor)
  })

  test("2. after: endCursor pages to the end; an unrecognized cursor is BAD_REQUEST", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW), products: SEEDED })
    const seen: string[] = []
    let after: string | null = null
    for (let guard = 0; guard < 10; guard++) {
      const page: ProductsPage = await products(runtime, { first: 1, ...(after ? { after } : {}) })
      const connection = page.data?.products
      seen.push(...(connection?.nodes.map((node) => node.title) ?? []))
      expect(connection?.pageInfo.hasPreviousPage).toBe(after !== null)
      if (!connection?.pageInfo.hasNextPage) break
      after = connection.pageInfo.endCursor
    }
    expect(seen).toEqual(["Mockingbird Tee", "Mockingbird Mug", "Seeded Hoodie"])
    const seeded = await products(runtime, { first: 5, query: "title:hoodie" })
    expect(seeded.data?.products.nodes[0]?.variants.nodes).toMatchObject([
      { title: "Large", sku: "SEED-HOOD-L", price: "55.00", inventoryQuantity: 3 },
      { title: "X-Large", sku: "SEED-HOOD-XL", price: "57.00", inventoryQuantity: 0 },
    ])
    for (const cursor of ["not-a-cursor", btoa("{}")]) {
      const bad = await products(runtime, { first: 1, after: cursor })
      expect(bad.data).toBeNull()
      expect(bad.errors?.[0]?.extensions?.code).toBe("BAD_REQUEST")
    }
    // A cursor from an id-sorted page cannot continue a TITLE-sorted one.
    const byId = await products(runtime, { first: 1 })
    const mixed = await products(runtime, {
      first: 1,
      sortKey: "TITLE",
      after: byId.data?.products.pageInfo.endCursor,
    })
    expect(mixed.errors?.[0]?.extensions?.code).toBe("BAD_REQUEST")
  })

  test("3. status: and title filters return only matches; unsupported syntax errors", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW), products: SEEDED })
    const titles = async (query: string) =>
      (await products(runtime, { first: 10, query })).data?.products.nodes.map((n) => n.title)
    expect(await titles("status:active")).toEqual(["Mockingbird Tee", "Mockingbird Mug"])
    expect(await titles("status:draft")).toEqual(["Seeded Hoodie"])
    expect(await titles("status:active,draft")).toHaveLength(3)
    expect(await titles("mug")).toEqual(["Mockingbird Mug"])
    expect(await titles('title:"Mockingbird Tee"')).toEqual(["Mockingbird Tee"])
    expect(await titles("sku:SEED-HOOD-XL")).toEqual(["Seeded Hoodie"])
    expect(await titles("mockingbird AND status:active")).toEqual([
      "Mockingbird Tee",
      "Mockingbird Mug",
    ])
    for (const query of ["tee OR mug", "-status:draft", "tag:sale", "updated_at:>2020"]) {
      const page = await products(runtime, { first: 10, query })
      expect(page.data).toBeNull()
      expect(page.errors?.[0]?.extensions?.code).toBe("MOCKINGBIRD_UNSUPPORTED")
    }
  })

  test("sortKey TITLE and reverse page consistently; unsupported sort keys error", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW), products: SEEDED })
    const first = await products(runtime, { first: 2, sortKey: "TITLE", reverse: true })
    expect(first.data?.products.nodes.map((n) => n.title)).toEqual([
      "Seeded Hoodie",
      "Mockingbird Tee",
    ])
    const rest = await products(runtime, {
      first: 2,
      sortKey: "TITLE",
      reverse: true,
      after: first.data?.products.pageInfo.endCursor,
    })
    expect(rest.data?.products.nodes.map((n) => n.title)).toEqual(["Mockingbird Mug"])
    expect(rest.data?.products.pageInfo.hasNextPage).toBe(false)
    const created = await products(runtime, { first: 1, sortKey: "CREATED_AT" })
    expect(created.errors?.[0]?.extensions?.code).toBe("MOCKINGBIRD_UNSUPPORTED")
  })

  test("POST /__admin/products seeds a product with nested variants", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW) })
    const seed = (body: unknown) =>
      runtime.fetch(
        new Request(`${SHOP}/__admin/products`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    const created = await seed({
      title: "Admin Cap",
      vendor: "Caps Co",
      variants: [{ sku: "CAP-1", price: "9.99", inventoryQuantity: 7 }],
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      product: { id: "7000000003", title: "Admin Cap", handle: "admin-cap", status: "ACTIVE" },
      variants: [{ id: "41000000004", title: "Default Title", sku: "CAP-1", price: "9.99" }],
    })
    const page = await products(runtime, { first: 5, query: "vendor:'Caps Co'" })
    expect(page.data?.products.nodes).toMatchObject([
      { title: "Admin Cap", variants: { nodes: [{ sku: "CAP-1", inventoryQuantity: 7 }] } },
    ])
    expect((await seed({ id: "7000000001", title: "Dup" })).status).toBe(409)
    expect((await seed({ title: "" })).status).toBe(400)
    expect((await seed({ title: "Bad", status: "LIVE" })).status).toBe(400)
  })
})

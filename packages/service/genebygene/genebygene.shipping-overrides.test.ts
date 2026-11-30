import { expect, test } from "bun:test"
import { DEFAULT_CORPUS } from "./src/corpus.js"
import { createRuntime, type ShippingOverrides } from "./src/index.js"
import { placeCheck, quoteMenu } from "./src/shipping.js"

const address = {
  recipientName: "Example Recipient",
  addressLine1: "750 Example Ave",
  city: "Austin",
  stateOrRegion: "TX",
  postalCode: "78701",
  countryCode: "US",
}
const days = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i + 2, 1]))
const shipping = {
  couriers: [
    {
      courierName: "DHL",
      courierServiceCode: "DHL_PARCEL_EXPEDITED",
      courierServiceDisplayName: "Example parcel",
      anchorPrice: 10,
      isOneRate: false,
      transitDaysByZone: days,
    },
    {
      courierName: "FedEx",
      courierServiceCode: "FEDEX_PRIORITY_OVERNIGHT",
      courierServiceDisplayName: "Example overnight",
      anchorPrice: 23,
      isOneRate: false,
      transitDaysByZone: days,
    },
  ],
  zoneFactors: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i + 2, 1])),
  anchorZip: "78701",
  residentialDhlSurcharge: 2,
  addresses: [{ ...address, kind: "quote-ok-place-not-found", note: "Synthetic refusal" }],
} satisfies ShippingOverrides
const corpus = { ...DEFAULT_CORPUS, shipping }
const productId = DEFAULT_CORPUS.defaultProductId as string

const client = async (runtime: ReturnType<typeof createRuntime>, namespace = "default") => {
  const token = await runtime.fetch(
    new Request("http://mock/connect/token", {
      method: "POST",
      headers: { "x-mockingbird-namespace": namespace },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "example",
        client_secret: "example",
      }),
    }),
  )
  const auth = (await token.json()).access_token
  return (path: string, body?: unknown) =>
    runtime.fetch(
      new Request(`http://mock${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${auth}`,
          "content-type": "application/json",
          "x-mockingbird-namespace": namespace,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
}
const quoteBody = (shippingAddress = address) => ({ productId, quantity: 1, shippingAddress })
const orderBody = (shippingAddress = address) => ({
  items: [
    {
      productId,
      shipments: [
        { quantity: 1, address: shippingAddress, courierServiceCode: "FEDEX_PRIORITY_OVERNIGHT" },
      ],
    },
  ],
})

test("serialized overrides apply to quotes, anchor surcharges and transit days without changing defaults", () => {
  const decoded: ShippingOverrides = JSON.parse(JSON.stringify(shipping))
  const before = quoteMenu(address, 1_700_000_000_000)
  const menu = quoteMenu(address, 1_700_000_000_000, decoded)
  expect(menu?.options.map((o) => o.estimatedPrice)).toEqual([10, 23])
  expect(
    quoteMenu({ ...address, postalCode: "78702" }, 1_700_000_000_000, decoded)?.options[0]
      ?.estimatedPrice,
  ).toBe(12)
  expect(menu?.options[0]?.estimatedDeliveryDate).toBe(menu?.options[1]?.estimatedDeliveryDate)
  expect(menu?.options[0]?.estimatedDeliveryDate).not.toBeNull()
  expect(quoteMenu(address, 1_700_000_000_000)).toEqual(before)
  expect(placeCheck(address, [], decoded).ok).toBe(false)
  expect(placeCheck(address).ok).toBe(true)
  expect(
    placeCheck(
      address,
      [
        {
          ...(shipping.addresses[0] as NonNullable<ShippingOverrides["addresses"]>[number]),
          kind: "quote-ok-place-ok",
        },
      ],
      decoded,
    ).ok,
  ).toBe(true)
})

test("HTTP quotes, order placement, namespace rows, reset and snapshot restore use the same corpus", async () => {
  const runtime = createRuntime({ corpus: JSON.parse(JSON.stringify(corpus)) })
  const request = await client(runtime)
  const quoted = await request("/api/v2/fulfillments/actions/getShippingOptions", quoteBody())
  expect(quoted.status).toBe(200)
  expect(
    (await quoted.json()).shippingOptions.map((o: { estimatedPrice: number }) => o.estimatedPrice),
  ).toEqual([10, 23])
  expect((await request("/api/v2/orders", orderBody())).status).toBe(400)
  const added = await runtime.fetch(
    new Request("http://mock/__admin/addresses/corpus", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...shipping.addresses[0], kind: "quote-ok-place-ok" }),
    }),
  )
  expect(added.status).toBe(200)
  const created = await request("/api/v2/orders", orderBody())
  expect(created.status).toBe(200)
  const order = await created.json()
  const outbound = order.orderLines
    .flatMap(
      (line: { fulfillments?: { shipments: { isReturnShipment: boolean; price: number }[] }[] }) =>
        (line.fulfillments ?? []).flatMap((f) => f.shipments),
    )
    .filter((s: { isReturnShipment: boolean }) => !s.isReturnShipment)
  expect(outbound.length).toBeGreaterThan(0)
  expect(outbound.every((s: { price: number }) => s.price === 23)).toBe(true)
  const shipment = outbound[0] as { id: string }
  const rejectedEdit = await request("/api/v2/fulfillments/actions/updateShipmentAddress", {
    id: shipment.id,
    isReturnShipment: false,
    address: { ...address, postalCode: "78702" },
  })
  expect(rejectedEdit.status).toBe(400)
  const acceptedEdit = await request("/api/v2/fulfillments/actions/updateShipmentAddress", {
    id: shipment.id,
    isReturnShipment: false,
    address: { ...address, addressLine1: "752 Example Ave" },
  })
  expect(acceptedEdit.status).toBe(200)
  const other = await client(runtime, "other")
  expect((await other("/api/v2/orders", orderBody())).status).toBe(400)
  const snapshot = JSON.parse(JSON.stringify(runtime.snapshot()))
  const restored = createRuntime({ corpus })
  restored.restore(snapshot)
  const restoredRequest = await client(restored)
  expect((await restoredRequest(`/api/v2/orders/${order.id}`)).status).toBe(200)
  expect((await restoredRequest("/api/v2/orders", orderBody())).status).toBe(200)
  runtime.reset()
  const fresh = await client(runtime)
  expect((await fresh("/api/v2/orders", orderBody())).status).toBe(400)
  expect(
    (await (await fresh("/api/v2/fulfillments/actions/getShippingOptions", quoteBody())).json())
      .shippingOptions[1].estimatedPrice,
  ).toBe(23)
})

test.each([
  null,
  { couriers: [] },
  { zoneFactors: { 6: 0 } },
  { zoneFactors: { 5: Number.NaN } },
  { residentialDhlSurcharge: -1 },
  { anchorZip: "invalid" },
  { couriers: [{ ...shipping.couriers[0], transitDaysByZone: {} }] },
  { couriers: [{ ...shipping.couriers[0], anchorPrice: Number.POSITIVE_INFINITY }] },
  { couriers: [shipping.couriers[0], shipping.couriers[0]] },
  { addresses: [{ ...shipping.addresses[0], kind: "unknown" }] },
])("invalid shipping JSON is refused at runtime construction (%j)", (invalid) => {
  expect(() =>
    createRuntime({ corpus: { ...DEFAULT_CORPUS, shipping: invalid as ShippingOverrides } }),
  ).toThrow("Invalid shipping override")
})

test("international overrides stay separate from the domestic menu", () => {
  const international = {
    ...shipping,
    internationalCouriers: [
      {
        ...(shipping.couriers[0] as NonNullable<ShippingOverrides["couriers"]>[number]),
        courierServiceCode: "EXAMPLE_INTERNATIONAL",
      },
    ],
  }
  const menu = quoteMenu(
    { ...address, countryCode: "CA", stateOrRegion: "ON", postalCode: "M5V 1A1" },
    1_700_000_000_000,
    international,
  )
  expect(menu?.options.map((o) => o.courierServiceCode)).toEqual(["EXAMPLE_INTERNATIONAL"])
  expect(quoteMenu(address, 1_700_000_000_000, international)?.options).toHaveLength(2)
  expect(
    quoteMenu(
      { ...address, addressLine1: "PO Box 42" },
      1_700_000_000_000,
      international,
    )?.options.map((o) => o.courierServiceCode),
  ).toEqual(["DHL_PARCEL_EXPEDITED"])
})

test("Node serve and fleet targets read shipping JSON beside the catalog", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { serveTarget, createServer } = await import("./src/server.js")
  const dir = await mkdtemp(join(tmpdir(), "gxg-overrides-"))
  try {
    const file = join(dir, "shipping.json")
    await writeFile(file, JSON.stringify(shipping))
    const runtime = await serveTarget.create(
      { shipping: file },
      {
        adminKey: undefined,
        seed: undefined,
        onLog: undefined,
      },
    )
    const request = await client(runtime as ReturnType<typeof createRuntime>)
    const response = await request("/api/v2/fulfillments/actions/getShippingOptions", quoteBody())
    expect(response.status).toBe(200)
    expect((await response.json()).shippingOptions[1].estimatedPrice).toBe(23)
    const server = await createServer({ corpus })
    try {
      const token = await fetch(`${server.url}/connect/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: "example",
          client_secret: "example",
        }),
      })
      const result = await fetch(`${server.url}/api/v2/fulfillments/actions/getShippingOptions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${(await token.json()).access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(quoteBody()),
      })
      expect(result.status).toBe(200)
      expect((await result.json()).shippingOptions[1].estimatedPrice).toBe(23)
    } finally {
      await server.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

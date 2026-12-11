import { type Json, object, pick, type Scenario, Unavailable } from "./core.ts"

const priceFields = (value: Json): Json =>
  pick(object(value).data ?? null, [
    "id",
    "product_id",
    "description",
    "status",
    "unit_price",
    "billing_cycle",
    "trial_period",
  ])

/** Paddle's webhook simulator does not mutate subscriptions or advance a billing clock. */
export const paddleScenarios: Scenario[] = [
  {
    service: "paddle",
    id: "trial-catalog-monthly-to-annual",
    writes: true,
    async run(client) {
      const product = await client.call(
        "create-product",
        "/products",
        { method: "POST", json: { name: "Mockingbird synthetic parity", tax_category: "saas" } },
        (value) => pick(object(value).data ?? null, ["id", "name", "status", "tax_category"]),
        [201],
        (created) => {
          const id = client.bind("product", object(created.data).id)
          client.cleanup.push(async () => {
            if (
              (
                await client.raw(`/products/${id}`, {
                  method: "PATCH",
                  json: { status: "archived" },
                })
              ).status !== 200
            )
              throw new Unavailable("product archive failed")
          })
        },
      )
      const productId = client.bind("product", object(product.data).id)
      const price = await client.call(
        "create-trial-monthly-price",
        "/prices",
        {
          method: "POST",
          json: {
            product_id: productId,
            description: "Synthetic monthly trial",
            unit_price: { amount: "1000", currency_code: "USD" },
            billing_cycle: { interval: "month", frequency: 1 },
            trial_period: { interval: "day", frequency: 14 },
          },
        },
        priceFields,
        [201],
        (created) => {
          const id = client.bind("price", object(created.data).id)
          client.cleanup.push(async () => {
            if (
              (await client.raw(`/prices/${id}`, { method: "PATCH", json: { status: "archived" } }))
                .status !== 200
            )
              throw new Unavailable("price archive failed")
          })
        },
      )
      const priceId = client.bind("price", object(price.data).id)
      await client.call(
        "change-price-interval",
        `/prices/${priceId}`,
        {
          method: "PATCH",
          json: {
            billing_cycle: { interval: "year", frequency: 1 },
            unit_price: { amount: "10000", currency_code: "USD" },
          },
        },
        priceFields,
      )
      const final = await client.call(
        "retrieve-updated-price",
        `/prices/${priceId}`,
        {},
        priceFields,
      )
      client.check(
        "annual-catalog-price",
        object(object(final.data).billing_cycle).interval === "year",
      )
      client.check(
        "catalog-trial-retained",
        object(object(final.data).trial_period).frequency === 14,
      )
    },
  },
  ...["transactions", "subscriptions"].flatMap((resource) =>
    ["bogus", resource === "transactions" ? "completed,bogus" : "active,bogus"].map(
      (status): Scenario => ({
        service: "paddle",
        id: `invalid-${resource}-filter-${status.includes(",") ? "mixed" : "single"}`,
        async run(client) {
          await client.call(
            "filter",
            `/${resource}?status=${encodeURIComponent(status)}`,
            {},
            undefined,
            [400],
          )
        },
      }),
    ),
  ),
  ...[0, -1, 1.5].map(
    (limit): Scenario => ({
      service: "paddle",
      id: `invalid-page-size-${String(limit).replace("-", "minus-").replace(".", "point-")}`,
      async run(client) {
        await client.call("list", `/customers?per_page=${limit}`, {}, undefined, [400])
      },
    }),
  ),
  {
    service: "paddle",
    id: "page-size-capped-at-maximum",
    async run(client) {
      const result = await client.call("list", "/products?per_page=201", {}, (value) => ({
        per_page: object(object(object(value).meta).pagination).per_page ?? null,
      }))
      client.check("page-size-capped", object(object(result.meta).pagination).per_page === 200)
    },
  },
  {
    service: "paddle",
    id: "malformed-authentication",
    async run(client) {
      await client.call("authenticate", "/customers", { auth: "malformed" }, undefined, [403])
    },
  },
]

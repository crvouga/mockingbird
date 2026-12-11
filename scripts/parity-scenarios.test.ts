import { describe, expect, test } from "bun:test"
import {
  canonicalize,
  compareScenario,
  type Json,
  object,
  type Scenario,
  type Target,
} from "./parity-scenarios/core.ts"
import { stripeEvents } from "./parity-scenarios/stripe.ts"
import { credentialProblem, mockTarget, requestFor } from "./parity-scenarios/targets.ts"
import { resultExitCode, scenarios } from "./parity-scenarios.ts"
import { resolveSelector, servicesInTier } from "./parity-tiers.ts"

const fixture: Scenario = {
  service: "github",
  id: "test-sequence",
  async run(client) {
    await client.call("read", "/user")
  },
}
const target = (body: Json, status = 200): Target => ({
  request: async () => Response.json(body, { status }),
})

describe("business corpus against isolated local emulators (not live evidence)", () => {
  for (const scenario of scenarios)
    test(`${scenario.service}/${scenario.id}`, async () => {
      const result = await compareScenario(
        scenario,
        await mockTarget(scenario),
        await mockTarget(scenario),
        "local",
      )
      expect(result).toMatchObject({ outcome: "passed", evidence: "local" })
    })
})

test("canonicalization binds only known IDs and named volatile fields", () => {
  expect(
    canonicalize(
      {
        id: "cus_live",
        amount: 100,
        request_id: "req_a",
        nested: { request_log_url: "private-url", id: "unbound" },
      },
      new Map([["cus_live", "customer"]]),
    ),
  ).toEqual({ amount: 100, id: "customer", nested: { id: "unbound" } })
})

test("different statuses and full error bodies remain observable without leaking payloads", async () => {
  const scenario: Scenario = {
    ...fixture,
    async run(client) {
      await client.call("read", "/user", {}, undefined, [401])
    },
  }
  const same = await compareScenario(
    scenario,
    target({ message: "Bad credentials", request_id: "one" }, 401),
    target({ message: "Bad credentials", request_id: "two" }, 401),
  )
  expect(same.outcome).toBe("passed")
  const result = await compareScenario(
    scenario,
    target({ message: "private_account_information" }, 401),
    target({ message: "different_private_information" }, 401),
  )
  expect(result.outcome).toBe("diverged")
  expect(JSON.stringify(result)).not.toContain("private_information")
  expect(JSON.stringify(result)).not.toContain("private_account_information")
  expect((await compareScenario(scenario, target({}, 401), target({}, 200))).outcome).toBe(
    "diverged",
  )
})

test("server/network/credential failures cannot count as a live pass or create false mismatches", async () => {
  expect((await compareScenario(fixture, target({}, 503), target({}))).outcome).toBe("unavailable")
  expect((await compareScenario(fixture, target({}), target({}, 500))).outcome).toBe("diverged")
  const failed: Target = {
    request: async () => {
      throw new Error("SECRET_VALUE")
    },
  }
  const result = await compareScenario(fixture, failed, target({}))
  expect(result.outcome).toBe("unavailable")
  expect(JSON.stringify(result)).not.toContain("SECRET_VALUE")
  expect(resultExitCode([result])).toBe(2)
})

test("unexpected matching responses are not mistaken for completed scenarios", async () => {
  expect((await compareScenario(fixture, target({}, 404), target({}, 404))).outcome).toBe(
    "unavailable",
  )
})

test("cleanup runs after divergence and teardown; its failure remains visible", async () => {
  let cleanups = 0
  let closes = 0
  const scenario: Scenario = {
    ...fixture,
    async run(client) {
      client.cleanup.push(async () => {
        cleanups++
      })
      await client.call("read", "/user")
    },
  }
  const result = await compareScenario(
    scenario,
    {
      ...target({ value: 1 }),
      close: async () => {
        closes++
      },
    },
    {
      ...target({ value: 2 }),
      close: async () => {
        closes++
      },
    },
  )
  expect(result.outcome).toBe("diverged")
  expect(cleanups).toBe(2)
  expect(closes).toBe(2)
  const failing: Scenario = {
    ...fixture,
    async run(client) {
      client.cleanup.push(async () => {
        throw new Error("private details")
      })
      await client.call("read", "/user")
    },
  }
  expect((await compareScenario(failing, target({}), target({}))).detail).toContain(
    "cleanup failed",
  )
})

test("unexpected successful Checkout creation is expired while retaining the divergence", async () => {
  const scenario = scenarios.find((entry) => entry.id === "checkout-minimum-49")
  if (!scenario) throw new Error("missing checkout scenario")
  const real = await mockTarget(scenario)
  const mock = await mockTarget(scenario)
  let created: string | undefined
  let expired = 0
  const result = await compareScenario(
    scenario,
    {
      async request(path, spec) {
        if (path.endsWith("/expire")) expired++
        if (path === "/v1/checkout/sessions" && spec.method === "POST") {
          const response = await real.request(path, {
            ...spec,
            form: { ...spec.form, "line_items[0][price_data][unit_amount]": 50 },
          })
          created = (await response.clone().json()).id
          return response
        }
        return real.request(path, spec)
      },
    },
    mock,
    "local",
  )
  expect(result.outcome).toBe("diverged")
  expect(created).toBeDefined()
  expect(expired).toBe(1)
  const remaining = await (await real.request(`/v1/checkout/sessions/${created}`, {})).json()
  expect(remaining.status).toBe("expired")
})

test("catalog creations register cleanup before an unexpected successful status stops a walk", async () => {
  for (const service of ["stripe", "paddle"] as const) {
    const scenario = scenarios.find((entry) => entry.service === service && entry.writes)
    if (!scenario) throw new Error("missing catalog scenario")
    const real = await mockTarget(scenario)
    const mock = await mockTarget(scenario)
    const path = service === "stripe" ? "/v1/products" : "/products"
    let created: string | undefined
    const result = await compareScenario(
      scenario,
      {
        async request(url, spec) {
          const response = await real.request(url, spec)
          if (url !== path || spec.method !== "POST") return response
          const body = await response.json()
          created = service === "stripe" ? body.id : body.data.id
          return Response.json(body, { status: service === "stripe" ? 201 : 200 })
        },
      },
      mock,
      "local",
    )
    expect(result.outcome).toBe("diverged")
    expect(created).toBeDefined()
    const final = await (await real.request(`${path}/${created}`, {})).json()
    expect(service === "stripe" ? final.active : final.data.status).toBe(
      service === "stripe" ? false : "archived",
    )
  }
})

test("absent and empty webhook oracles never prove business parity", async () => {
  const scenario: Scenario = { ...fixture, webhooks: true }
  expect((await compareScenario(scenario, target({}), target({}))).outcome).toBe("unavailable")
  const empty = { ...target({}), events: async () => [] }
  expect((await compareScenario(scenario, empty, empty)).outcome).toBe("unavailable")
})

test("an extra billing event and a changed payment amount both fail the real scenario comparator", async () => {
  const scenario = scenarios.find((entry) => entry.id === "renewal-draft-then-payment")
  if (!scenario) throw new Error("missing renewal scenario")
  for (const mutation of ["duplicate", "amount"]) {
    const real = await mockTarget(scenario)
    const mock = await mockTarget(scenario)
    const events = mock.events
    if (!events) throw new Error("missing local event publisher")
    mock.events = async () => {
      const values = await events()
      expect(values.length).toBeGreaterThan(0)
      if (mutation === "duplicate") return [...values, values[0] as Json]
      return values.map((value) => {
        const row = object(value)
        return row.type === "invoice.paid"
          ? { ...row, object: { ...object(row.object), amount_paid: 999999 } }
          : value
      })
    }
    expect((await compareScenario(scenario, real, mock, "local")).outcome).toBe("diverged")
  }
})

test("Stripe event canonicalisation follows the Basil field moves, retaining amounts and multiplicity", () => {
  const shared = { id: "in_1", customer: "cus_1", status: "paid", amount_paid: 1000 }
  const legacy = {
    type: "invoice.paid",
    data: {
      object: {
        ...shared,
        subscription: "sub_1",
        lines: {
          data: [
            {
              amount: 1000,
              quantity: 1,
              type: "subscription",
              proration: false,
              price: { id: "price_1" },
            },
          ],
        },
      },
    },
  }
  const basil = {
    type: "invoice.paid",
    data: {
      object: {
        ...shared,
        parent: { subscription_details: { subscription: "sub_1" } },
        lines: {
          data: [
            {
              amount: 1000,
              quantity: 1,
              parent: {
                type: "subscription_item_details",
                subscription_item_details: { proration: false },
              },
              pricing: { price_details: { price: "price_1" } },
            },
          ],
        },
      },
    },
  }
  const customers = new Set(["cus_1"])
  expect(stripeEvents([legacy], customers)).toEqual(stripeEvents([basil], customers))
  expect(stripeEvents([legacy, legacy], customers)).toHaveLength(2)
  expect(stripeEvents([legacy], new Set(["other_customer"]))).toEqual([])
})

test("sandbox host/credential gates reject production and redirected destinations", () => {
  expect(credentialProblem("stripe", {})).toBe("missing STRIPE_SECRET_KEY")
  expect(credentialProblem("paddle", {})).toBe("missing PADDLE_API_KEY")
  expect(credentialProblem("stripe", { STRIPE_SECRET_KEY: "sk_live_fixture" })).toContain(
    "test key",
  )
  expect(credentialProblem("paddle", { PADDLE_API_KEY: "pdl_live_fixture" })).toContain("test key")
  expect(credentialProblem("github", {})).toBeUndefined()
  expect(() => requestFor("stripe", "local-fixture", "//evil.example/path", {})).toThrow(
    "allowlist",
  )
  expect(() => requestFor("github", "", "/user", { method: "POST" })).toThrow("writes")
  expect(requestFor("paddle", "local-fixture", "/products", {}).redirect).toBe("error")
})

test("the GitHub corpus is read-only and registered; tier promotion excludes billed AI", () => {
  expect(resolveSelector(["github"])).toEqual(["github"])
  expect(servicesInTier("warm")).toEqual(expect.arrayContaining(["stripe", "paddle", "github"]))
  expect(servicesInTier("hot")).toContain("oauth")
  expect(servicesInTier("warm")).not.toContain("openai")
  expect(
    scenarios.filter((entry) => entry.service === "github").every((entry) => !entry.writes),
  ).toBe(true)
  expect(
    resultExitCode([
      {
        service: "openai",
        scenario: "live-inference",
        evidence: "none",
        outcome: "excluded",
        detail: "policy",
      },
    ]),
  ).toBe(2)
})

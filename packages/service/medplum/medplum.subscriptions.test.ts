import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import type { Subscription } from "@medplum/fhirtypes"
import { createRuntime } from "./src/runtime.js"
import { mockTarget, type Project, provisionProject, type Target } from "./test/harness/target.js"

const oracleUrl = process.env.MOCKINGBIRD_MEDPLUM_ORACLE_URL
let target: Target
let project: Project
let listener: ReturnType<typeof Bun.serve>
let onDelivery: ((body: string) => Promise<void>) | undefined
let receiverStatus: number
let received: { headers: Headers; body: string }[]
const deliveryAt = (index: number) => {
  const delivery = received[index]
  if (!delivery) throw new Error(`Missing delivery ${index}`)
  return delivery
}
const send = async (method: string, path: string, body?: unknown, token = project.token) => {
  const response = await target.fetch(
    new Request(new URL(path, target.baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/fhir+json",
        "x-medplum": "extended",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
  return { status: response.status, body: await response.json() }
}
const subscribe = async (overrides: Partial<Subscription> = {}) => {
  const result = await send("POST", "fhir/R4/Subscription", {
    resourceType: "Subscription",
    status: "active",
    reason: "Synthetic webhook regression",
    criteria: "Patient",
    channel: {
      type: "rest-hook",
      endpoint: `${listener.url}hook`,
      payload: "application/fhir+json",
    },
    ...overrides,
  })
  expect(result.status).toBe(201)
  return result.body
}
const waitFor = async (count: number) => {
  const deadline = Date.now() + (oracleUrl ? 15000 : 1000)
  while (received.length < count && Date.now() < deadline) await Bun.sleep(10)
  expect(received).toHaveLength(count)
}

beforeEach(async () => {
  received = []
  receiverStatus = 200
  onDelivery = undefined
  listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const body = await request.text()
      received.push({ headers: request.headers, body })
      await onDelivery?.(body)
      return new Response("ok", { status: receiverStatus })
    },
  })
  target = oracleUrl
    ? { name: "oracle", baseUrl: oracleUrl, fetch: (req) => fetch(req) }
    : mockTarget()
  project = await provisionProject(target, "Subscription regression")
})
afterEach(() => listener.stop(true))

describe("rest-hook delivery (#355)", () => {
  test("create and update send FHIR resources, custom headers and HMAC signatures", async () => {
    const subscription = await subscribe({
      extension: [
        {
          url: "https://www.medplum.com/fhir/StructureDefinition/subscription-secret",
          valueString: "synthetic-hook-signing-secret",
        },
      ],
      channel: {
        type: "rest-hook",
        endpoint: `${listener.url}hook`,
        payload: "application/fhir+json",
        header: ["X-Example: synthetic"],
      },
    })
    const created = await send("POST", "fhir/R4/Patient", { resourceType: "Patient", active: true })
    expect(created.status).toBe(201)
    await waitFor(1)
    expect(JSON.parse(deliveryAt(0).body)).toEqual(created.body)
    const updated = await send("PUT", `fhir/R4/Patient/${created.body.id}`, {
      ...created.body,
      active: false,
    })
    expect(updated.status).toBe(200)
    await waitFor(2)
    expect(JSON.parse(deliveryAt(1).body)).toEqual(updated.body)
    for (const [index, interaction] of ["create", "update"].entries()) {
      const delivery = deliveryAt(index)
      expect(delivery.headers.get("content-type")).toBe("application/fhir+json")
      expect(delivery.headers.get("x-medplum-subscription")).toBe(subscription.id)
      expect(delivery.headers.get("x-medplum-interaction")).toBe(interaction)
      expect(delivery.headers.get("x-example")).toBe("synthetic")
      expect(delivery.headers.get("x-signature")).toBe(
        createHmac("sha256", "synthetic-hook-signing-secret").update(delivery.body).digest("hex"),
      )
    }
  }, 30000)

  test("criteria, status and project restrict delivery", async () => {
    await subscribe({ criteria: "Patient?active=true" })
    await subscribe({ status: "off" })
    const other = await provisionProject(target, "Other subscription project")
    await send(
      "POST",
      "fhir/R4/Subscription",
      {
        resourceType: "Subscription",
        status: "active",
        reason: "Isolation",
        criteria: "Patient",
        channel: { type: "rest-hook", endpoint: `${listener.url}hook` },
      },
      other.token,
    )
    await send("POST", "fhir/R4/Patient", { resourceType: "Patient", active: false })
    const created = await send("POST", "fhir/R4/Patient", { resourceType: "Patient", active: true })
    await waitFor(1)
    expect(JSON.parse(deliveryAt(0).body).id).toBe(created.body.id)
    await Bun.sleep(oracleUrl ? 1500 : 30)
    expect(received).toHaveLength(1)
  }, 30000)

  test("failed transactions send no notifications; successful ones deliver after commit", async () => {
    await subscribe()
    const p = await send(
      "GET",
      `fhir/R4/Project/${project.projectId}`,
      undefined,
      project.superToken,
    )
    expect(
      (
        await send(
          "PUT",
          `fhir/R4/Project/${project.projectId}`,
          { ...p.body, features: ["transaction-bundles"] },
          project.superToken,
        )
      ).status,
    ).toBe(200)
    const result = await send("POST", "fhir/R4", {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        { request: { method: "POST", url: "Patient" }, resource: { resourceType: "Patient" } },
        {
          request: { method: "POST", url: "Observation" },
          resource: { resourceType: "Observation" },
        },
      ],
    })
    expect(result.status).toBe(400)
    const created = await send("POST", "fhir/R4", {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "POST", url: "Patient" },
          resource: { resourceType: "Patient", active: true },
        },
      ],
    })
    expect(created.status).toBe(200)
    await waitFor(1)
    expect(JSON.parse(deliveryAt(0).body).id).toBe(created.body.entry[0].resource.id)
    await Bun.sleep(oracleUrl ? 1500 : 30)
    expect(received).toHaveLength(1)
  }, 30000)

  test("delete sends an empty object and identifies the deleted resource, even without channel.payload", async () => {
    await subscribe({ channel: { type: "rest-hook", endpoint: `${listener.url}hook` } })
    const created = await send("POST", "fhir/R4/Patient", { resourceType: "Patient" })
    await waitFor(1)
    expect(JSON.parse(deliveryAt(0).body)).toEqual(created.body)
    expect((await send("DELETE", `fhir/R4/Patient/${created.body.id}`)).status).toBe(200)
    await waitFor(2)
    expect(deliveryAt(1).body).toBe("{}")
    expect(deliveryAt(1).headers.get("x-medplum-interaction")).toBe("delete")
    expect(deliveryAt(1).headers.get("x-medplum-deleted-resource")).toBe(
      `Patient/${created.body.id}`,
    )
  }, 30000)

  test("a receiver can read the committed resource back during delivery", async () => {
    let observed: unknown
    onDelivery = async (body) => {
      const resource = JSON.parse(body)
      observed = (await send("GET", `fhir/R4/Patient/${resource.id}`)).body
    }
    await subscribe()
    const created = await send("POST", "fhir/R4/Patient", { resourceType: "Patient", active: true })
    await waitFor(1)
    const deadline = Date.now() + 1000
    while (!observed && Date.now() < deadline) await Bun.sleep(10)
    expect(observed).toEqual(created.body)
  }, 30000)

  test("a failed hook does not fail the FHIR write and other subscribers still receive it", async () => {
    await subscribe({ channel: { type: "rest-hook", endpoint: "http://127.0.0.1:1/unreachable" } })
    await subscribe()
    const created = await send("POST", "fhir/R4/Patient", { resourceType: "Patient" })
    expect(created.status).toBe(201)
    await waitFor(1)
  }, 30000)
})

const extensionUrl = (name: string) =>
  `https://medplum.com/fhir/StructureDefinition/subscription-${name}`

describe.skipIf(Boolean(oracleUrl))("rest-hook redelivery (#936)", () => {
  const restartRetryTarget = async () => {
    const runtime = createRuntime({ seed: 936 })
    target = { name: "mock", baseUrl: runtime.instance().baseUrl, fetch: runtime.fetch }
    const clock = await target.fetch(
      new Request(new URL("__admin/clock", target.baseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ now: "2026-01-01T00:00:00Z", frozen: true }),
      }),
    )
    expect(clock.status).toBe(200)
    project = await provisionProject(target, "Synthetic retry project")
    receiverStatus = 500
  }
  beforeEach(restartRetryTarget)

  test("flush exhausts four attempts for each original version", async () => {
    await subscribe({
      extension: [
        {
          url: "https://www.medplum.com/fhir/StructureDefinition/subscription-secret",
          valueString: "synthetic-retry-signing-secret",
        },
      ],
    })
    const created = await send("POST", "fhir/R4/Patient", { resourceType: "Patient", active: true })
    await send("PUT", `fhir/R4/Patient/${created.body.id}`, { ...created.body, active: false })
    expect(received).toHaveLength(2)
    expect((await send("POST", "__admin/webhooks/flush")).status).toBe(200)
    const originals = received.filter((delivery) => delivery.body === deliveryAt(0).body)
    expect(originals).toHaveLength(4)
    expect(originals.map(({ headers }) => headers.get("x-medplum-interaction"))).toEqual(
      Array(4).fill("create"),
    )
    expect(originals.map(({ headers }) => headers.get("x-signature"))).toEqual(
      Array(4).fill(deliveryAt(0).headers.get("x-signature")),
    )
    expect(received).toHaveLength(8)
    const { body } = await send("GET", "__admin/webhooks")
    expect(body.deliveries).toHaveLength(2)
    for (const { attempts } of body.deliveries) {
      expect(attempts.map((attempt: { status: number }) => attempt.status)).toEqual([
        500, 500, 500, 500,
      ])
    }
  })
  test.each([0, 19])("rejects max-attempts=%i on create and update", async (valueInteger) => {
    const subscription = await subscribe()
    const invalid = {
      ...subscription,
      extension: [{ url: extensionUrl("max-attempts"), valueInteger }],
    }
    const created = await send("POST", "fhir/R4/Subscription", invalid)
    expect(created.status).toBe(400)
    expect(created.body.resourceType).toBe("OperationOutcome")
    const path = `fhir/R4/Subscription/${subscription.id}`
    expect((await send("PUT", path, invalid)).status).toBe(400)
    expect((await send("GET", path)).body).toEqual(subscription)
  })

  test.each([200, 500])(
    "stops after the second attempt with receiver status %i",
    async (status) => {
      await subscribe({
        extension: [{ url: extensionUrl("max-attempts"), valueInteger: status === 500 ? 2 : 4 }],
      })
      await send("POST", "fhir/R4/Patient", { resourceType: "Patient" })
      receiverStatus = status
      await send("POST", "__admin/webhooks/flush")
      expect(received).toHaveLength(2)
      const { body } = await send("GET", "__admin/webhooks")
      expect(body.deliveries[0].attempts).toMatchObject([
        { status: 500, success: false },
        { status, success: status === 200 },
      ])
    },
  )

  test.each([302, 404, 500])(
    "classifies HTTP %i using the configured status codes",
    async (status) => {
      const subscription = await subscribe({
        extension: [{ url: extensionUrl("success-codes"), valueString: "200-399,404" }],
      })
      await subscribe()
      receiverStatus = status
      await send("POST", "fhir/R4/Patient", { resourceType: "Patient" })
      await send("POST", "__admin/webhooks/flush")
      const { body } = await send("GET", "__admin/webhooks")
      const custom = body.deliveries.find(
        (delivery: { subscriptionId: string }) => delivery.subscriptionId === subscription.id,
      )
      expect(custom.attempts).toHaveLength(status === 500 ? 4 : 1)
      expect(received).toHaveLength(status === 500 ? 8 : 5)
    },
  )

  test.each(["delete", "off"])("cancels retries after Subscription %s", async (change) => {
    const subscription = await subscribe()
    await send("POST", "fhir/R4/Patient", { resourceType: "Patient" })
    const path = `fhir/R4/Subscription/${subscription.id}`
    if (change === "delete") {
      expect((await send("DELETE", path)).status).toBe(200)
    } else {
      expect((await send("PUT", path, { ...subscription, status: "off" })).status).toBe(200)
    }
    await send("POST", "__admin/webhooks/flush")
    expect(received).toHaveLength(1)
    const { body } = await send("GET", "__admin/webhooks")
    expect(body.deliveries[0]).toMatchObject({ nextAttemptAt: null, attempts: [{ status: 500 }] })
  })

  test("clock advance dispatches due retries with seeded jitter and an eight-hour cap", async () => {
    const advance = async (milliseconds: number) => {
      expect((await send("POST", "__admin/clock", { advance: milliseconds })).status).toBe(200)
    }
    const exercise = async (): Promise<number[]> => {
      await subscribe({ extension: [{ url: extensionUrl("max-attempts"), valueInteger: 18 }] })
      await send("POST", "fhir/R4/Patient", { resourceType: "Patient" })
      const delays = []
      for (let attempt = 1; attempt < 18; attempt++) {
        const { body } = await send("GET", "__admin/webhooks")
        const delivery = body.deliveries[0]
        const delay = delivery.nextAttemptAt - delivery.attempts.at(-1).at
        const nominal = 20_000 * 2 ** (attempt - 1)
        expect(delay).toBeGreaterThanOrEqual(Math.min(nominal * 0.9, 28_800_000))
        expect(delay).toBeLessThanOrEqual(Math.min(nominal * 1.1, 28_800_000))
        delays.push(delay)
        await advance(delay - 1)
        expect(received).toHaveLength(attempt)
        await advance(1)
        await waitFor(attempt + 1)
        // Wait for the attempt outcome to be recorded after the receiver responds.
        const deadline = Date.now() + 1000
        while (
          (await send("GET", "__admin/webhooks")).body.deliveries[0].attempts.length <= attempt
        ) {
          if (Date.now() > deadline) throw new Error("Retry outcome was not recorded")
          await Bun.sleep(5)
        }
      }
      await send("POST", "__admin/webhooks/flush")
      expect(received).toHaveLength(18)
      return delays
    }
    // The clock moves beyond token expiry, but the admin endpoints do not require a FHIR token.
    const first = await exercise()
    await restartRetryTarget()
    received = []
    expect(await exercise()).toEqual(first)
  })
})

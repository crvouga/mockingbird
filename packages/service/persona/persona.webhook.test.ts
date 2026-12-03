import { expect, spyOn, test } from "bun:test"
import { createHmac } from "node:crypto"
import { createRuntime } from "./src/index.js"

const base = "http://persona.mock"
const configured = "wbhsec_configured_test"
const oldSecret = "wbhsec_old_test"
const newSecret = "wbhsec_new_test"

function harness(statuses: number[], retryDelaysMs?: number[]) {
  const signatures: { header: string; body: string }[] = []
  const runtime = createRuntime({
    webhooks: {
      url: "http://receiver.example.test",
      secret: configured,
      ...(retryDelaysMs === undefined ? {} : { retryDelaysMs }),
      fetch: async (request) => {
        signatures.push({
          header: request.headers.get("Persona-Signature") ?? "",
          body: await request.text(),
        })
        return new Response(null, { status: statuses.shift() ?? 200 })
      },
    },
  })
  const request = (method: string, path: string, body?: unknown, namespace = "default") =>
    runtime.fetch(
      new Request(base + path, {
        method,
        headers: {
          authorization: "Bearer persona_sandbox_test",
          "content-type": "application/json",
          "x-mockingbird-namespace": namespace,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const create = async (namespace?: string) => {
    const response = await request(
      "POST",
      "/inquiries",
      {
        data: { type: "inquiry", attributes: { "inquiry-template-id": "itmpl_identity" } },
      },
      namespace,
    )
    expect(response.status).toBe(201)
    await runtime.webhooks.idle()
  }
  const path = "/__admin/webhook-secrets"
  const put = (body: unknown) => request("PUT", path, body)
  return { runtime, request, create, put, path, signatures }
}

function expectSignatures(
  delivery: { header: string; body: string } | undefined,
  secrets: string[],
) {
  const timestamp = /^t=(\d+),/.exec(delivery?.header ?? "")?.[1]
  expect(timestamp).toBeDefined()
  const signature = (secret: string) =>
    `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${delivery?.body}`).digest("hex")}`
  const sets = delivery?.header.split(" ")
  expect(sets).toEqual(secrets.map(signature))
  for (const secret of secrets) expect(sets).toContain(signature(secret))
  expect(sets).not.toContain(signature("wbhsec_unrelated_test"))
}

test("namespace secret rotation signs each attempt and replay with the currently active secrets", async () => {
  const { runtime, request, create, put, path, signatures } = harness([206])
  await create()
  expectSignatures(signatures[0], [configured])
  const [delivery] = runtime.webhooks.deliveries()
  if (!delivery) throw new Error("Expected an initial delivery")

  const rotated = await put({ secrets: [oldSecret, newSecret] })
  expect(rotated.status).toBe(200)
  expect(await rotated.json()).toEqual({ secrets: ["(set)", "(set)"], order: "forward" })
  expect((await put({ secrets: [oldSecret, oldSecret] })).status).toBe(400)
  await runtime.webhooks.flush()
  expectSignatures(signatures[1], [oldSecret, newSecret])

  expect((await put({ secrets: [oldSecret, newSecret], order: "reverse" })).status).toBe(200)
  await runtime.webhooks.replay(delivery.id)
  expectSignatures(signatures[2], [newSecret, oldSecret])
  await create("other")
  expectSignatures(signatures[3], [configured])

  expect((await put({ secrets: [newSecret] })).status).toBe(200)
  await create()
  expectSignatures(signatures[4], [newSecret])
  expect((await request("DELETE", path)).status).toBe(200)
  await create()
  expectSignatures(signatures[5], [configured])
})

test("206 exhausts all seven retries and only documented statuses deliver", async () => {
  const { runtime, create } = harness([...Array<number>(8).fill(206), 200, 201, 202, 204])
  const timers = spyOn(globalThis, "setTimeout")
  try {
    await create()
    await runtime.webhooks.flush()
    expect(timers.mock.calls.map(([, delay]) => delay).filter((delay) => delay !== 5_000)).toEqual([
      3_000, 64_000, 729_000, 4_096_000, 15_625_000, 46_656_000, 117_649_000,
    ])
  } finally {
    timers.mockRestore()
  }
  for (let i = 0; i < 4; i++) await create()
  const deliveries = runtime.webhooks.deliveries()
  expect(deliveries[0]?.state).toBe("failed")
  expect(deliveries[0]?.attempts.map(({ status }) => status)).toEqual(Array<number>(8).fill(206))
  expect(deliveries.slice(1).map(({ state, attempts }) => [state, attempts.length])).toEqual(
    Array.from({ length: 4 }, () => ["delivered", 1]),
  )
})

test("an empty retry override still sends once", async () => {
  const { runtime, create } = harness([206, 200], [])
  await create()
  await runtime.webhooks.flush()
  expect(runtime.webhooks.deliveries()[0]).toMatchObject({
    state: "failed",
    attempts: [expect.objectContaining({ status: 206 })],
  })
})

test("the five-second deadline retries a receiver that never responds", async () => {
  let attempts = 0
  let firstSignal: AbortSignal | undefined
  const runtime = createRuntime({
    webhooks: {
      url: "http://receiver.example.test",
      retryDelaysMs: [0, 0],
      fetch: (request) => {
        attempts++
        if (attempts === 1) {
          firstSignal = request.signal
          return new Promise<Response>(() => {})
        }
        return Promise.resolve(new Response(null, { status: 204 }))
      },
    },
  })
  runtime.webhooks.publish({ namespace: "default", type: "inquiry.created", body: "{}" })
  await runtime.webhooks.idle()
  expect(firstSignal?.aborted).toBe(true)
  expect(runtime.webhooks.deliveries()[0]).toMatchObject({
    state: "delivered",
    attempts: [
      expect.objectContaining({ status: null, error: "timed out after 5000ms" }),
      expect.objectContaining({ status: 204 }),
    ],
  })
}, 8_000)

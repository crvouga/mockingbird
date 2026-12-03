import { expect, test } from "bun:test"
import { createRuntime, createWebhookHub, signers } from "./src/index.js"

const runtime = (hub: ReturnType<typeof createWebhookHub>) =>
  createRuntime({
    name: "synthetic",
    webhooks: hub,
    create: () => ({ fetch: async () => new Response("ok"), reset: async () => {} }),
  })

test("pending delivery is counted once and only in its namespace (#361)", async () => {
  let release = () => {}
  let entered = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  const started = new Promise<void>((r) => {
    entered = r
  })
  const hub = createWebhookHub({
    signer: signers.none(),
    endpoints: [{ url: "http://receiver.example.test/synthetic" }],
    fetch: async () => {
      entered()
      await gate
      return new Response("ok")
    },
  })
  const app = runtime(hub)
  hub.publish({ namespace: "beta", type: "synthetic", body: {} })
  try {
    await started
    expect(hub.pending("alpha")).toBe(0)
    expect(hub.pending("beta")).toBe(1)
    expect(() => app.snapshots.create({ namespace: "alpha", name: "base" })).not.toThrow()
    await app.reset("alpha")
    expect(hub.pending("beta")).toBe(1)
  } finally {
    release()
    await hub.idle()
  }
})

test("portable webhook restore restores endpoints/history in this and a fresh runtime (#360)", async () => {
  const hub = createWebhookHub({ signer: signers.none() })
  const app = runtime(hub)
  hub.setEndpoints("alpha", [{ url: "http://receiver.example.test/first" }])
  app.snapshots.create({ namespace: "alpha", name: "base" })
  const doc = JSON.parse(JSON.stringify(app.snapshots.export("base", "alpha")))
  hub.setEndpoints("alpha", [{ url: "http://receiver.example.test/second" }])
  for (const current of [app, runtime(createWebhookHub({ signer: signers.none() }))]) {
    current.snapshots.import(doc, { name: "copy", namespace: "alpha" })
    current.snapshots.restore("copy", "alpha")
    expect(current.webhooks?.endpoints("alpha").map((e) => e.url)).toEqual([
      "http://receiver.example.test/first",
    ])
    const empty = { ...doc, webhooks: { ...doc.webhooks, endpoints: [] } }
    current.snapshots.import(empty, { name: "empty", namespace: "alpha" })
    current.snapshots.restore("empty", "alpha")
    expect(current.webhooks?.endpoints("alpha")).toEqual([])
  }
})

test("delivery observations include explicit replays and flushed retries without payloads (#416)", async () => {
  let succeed = false
  const events: unknown[] = []
  const hub = createWebhookHub({
    signer: signers.none(),
    endpoints: [{ url: "http://receiver.example.test/synthetic" }],
    retryDelaysMs: [0, 100000],
    fetch: async () => new Response("synthetic-body", { status: succeed ? 200 : 500 }),
  })
  const unsubscribe = hub.observeDeliveries((event) => events.push(event))
  try {
    hub.publish({
      namespace: "alpha",
      type: "synthetic",
      body: { private: "synthetic-private-record" },
    })
    await hub.idle("alpha")
    succeed = true
    await hub.flush()
    expect(events).toMatchObject([{ namespace: "alpha", state: "delivered" }])
    const delivery = hub.deliveries("alpha")[0]
    expect(delivery).toBeDefined()
    succeed = false
    await hub.replay(delivery?.id ?? "")
    expect(events).toMatchObject([{ state: "delivered" }, { state: "failed" }])
    expect(JSON.stringify(events)).not.toContain("synthetic-private-record")
    expect(JSON.stringify(events)).not.toContain("receiver.example.test")
  } finally {
    unsubscribe()
    hub.clear()
    await hub.idle()
  }
})

test("an empty retry schedule still makes one immediate attempt (#755)", async () => {
  let calls = 0
  const hub = createWebhookHub({
    signer: signers.none(),
    retryDelaysMs: [],
    endpoints: [{ url: "http://receiver.example.test/synthetic" }],
    fetch: async () => {
      calls++
      return new Response("nope", { status: 500 })
    },
  })
  hub.publish({ namespace: "default", type: "synthetic", body: {} })
  await hub.idle()
  expect(calls).toBe(1)
  expect(hub.deliveries().map((d) => [d.state, d.attempts.length])).toEqual([["failed", 1]])
})

test("a message endpoint survives reordering and portable replay without appearing in messages", async () => {
  const callback = "http://receiver.example.test/callback"
  const global = "http://receiver.example.test/global"
  const received: [string, string | null][] = []
  const createHub = () =>
    createWebhookHub({
      signer: signers.custom(({ secret }) => ({ "x-test-signature": secret ?? "" })),
      endpoints: [{ url: global }],
      fetch: async (request) => {
        received.push([request.url, request.headers.get("x-test-signature")])
        return new Response(null, { status: 204 })
      },
    })
  const hub = createHub()
  hub.fault("alpha", { mode: "reorder" })
  const first = hub.publish({
    namespace: "alpha",
    type: "first",
    body: {},
    endpoint: { url: callback, secret: "synthetic-example-secret" },
  })
  hub.publish({ namespace: "alpha", type: "second", body: {} })
  await hub.idle()
  expect(received).toEqual([
    [global, ""],
    [global, ""],
    [callback, "synthetic-example-secret"],
  ])
  expect(JSON.stringify(hub.messages())).not.toContain("synthetic-example-secret")
  expect(hub.endpoints("alpha").map((endpoint) => endpoint.url)).toEqual([global])
  const replayed = createHub()
  replayed.restore(
    "copy",
    replayed.importSnapshot("copy", hub.exportSnapshot(hub.snapshot("alpha"))),
  )
  const delivery = replayed.deliveries("copy").find((entry) => entry.url === callback)
  expect(delivery?.messageId).toBe(first.id)
  expect((await replayed.replay(delivery?.id ?? ""))?.state).toBe("delivered")
  expect(received.at(-1)).toEqual([callback, "synthetic-example-secret"])
})

test("an endpoint can opt out of automatic retries and still be replayed", async () => {
  const hub = createWebhookHub({
    signer: signers.none(),
    retryDelaysMs: [0, 0],
    fetch: async () => new Response(null, { status: 503 }),
  })
  hub.publish({
    namespace: "alpha",
    type: "synthetic",
    body: {},
    endpoint: { url: "https://receiver.example.test/callback", retry: false },
  })
  await hub.idle()
  const [delivery] = hub.deliveries("alpha")
  expect(delivery?.state).toBe("failed")
  expect(delivery?.attempts).toHaveLength(1)
  const replayed = await hub.replay(delivery?.id ?? "")
  expect(replayed?.attempts).toHaveLength(2)
})

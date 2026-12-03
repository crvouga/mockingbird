import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"
import { createServer } from "./src/server.js"
import {
  basic,
  consumer,
  LOOKUP,
  NOW,
  NUMBER,
  START,
  signedHeaders,
  startBody,
  TOKEN,
} from "./test/consumer.js"

const bases = {
  verification: "https://verification.api.sinch.com",
  lookup: "https://lookup.api.sinch.com",
  auth: "https://auth.sinch.com",
}
const startRuntime = (options: Parameters<typeof createRuntime>[0] = {}) =>
  createRuntime({ adminControls: { clock: { now: NOW, frozen: true } }, ...options })

const admin = (
  runtime: ReturnType<typeof createRuntime>,
  path: string,
  method = "GET",
  body?: unknown,
  namespace?: string,
) =>
  runtime.fetch(
    new Request(`${bases.verification}/__admin${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(namespace && { "x-mockingbird-namespace": namespace }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )

const phonePath = `/phones/${encodeURIComponent(NUMBER)}`
const outboxPath = `/outbox?to=${encodeURIComponent(NUMBER)}&limit=1`

test("signed start creates a verification, rejects duplicates and reads status by reference", async () => {
  const runtime = startRuntime()
  const client = consumer(bases, runtime.fetch)
  const response = await client.start("start / reference")
  expect(response.status).toBe(201)
  const start = await response.json()
  expect(start).toEqual({ method: "sms", id: expect.any(String) })
  const duplicate = await client.start("start / reference")
  expect(duplicate.status).toBe(409)
  expect(await duplicate.json()).toEqual({ errorCode: 40900, message: "Reference already defined" })
  const status = await client.status("start / reference")
  expect(await status.json()).toEqual({
    ...start,
    reference: "start / reference",
    status: "PENDING",
    countryId: "US",
    identity: { type: "number", endpoint: NUMBER },
  })
  const unknown = await client.status("unknown")
  expect(unknown.status).toBe(404)
  expect(await unknown.json()).toMatchObject({ errorCode: 40400 })
})

test("missing, wrong, stale, future and body-mismatched signatures refuse writes", async () => {
  const runtime = startRuntime()
  const url = bases.verification + START
  const contentType = "application/json"
  const body = JSON.stringify(startBody("bad"))
  const correct = signedHeaders("POST", url, new Date(NOW).toISOString(), contentType, body)
  for (const headers of [
    {},
    { ...correct, authorization: "Application sinch-app:abc" },
    { ...correct, "x-timestamp": "invalid" },
    ...[-300_001, 300_001].map((offset) =>
      signedHeaders("POST", url, new Date(NOW + offset).toISOString(), contentType, body),
    ),
    signedHeaders("POST", url, new Date(NOW).toISOString(), contentType, ` ${body}`),
  ]) {
    const response = await runtime.fetch(
      new Request(url, {
        method: "POST",
        headers: { "content-type": contentType, ...headers },
        body,
      }),
    )
    expect(response.status).toBe(403)
  }
  expect((await consumer(bases, runtime.fetch).status("bad")).status).toBe(404)
  expect(await (await admin(runtime, phonePath)).json()).toMatchObject({ verificationWrites: 0 })
})

test("served verification synchronously sends an independently verified callback and records its code", async () => {
  let callback: unknown
  let authorization: string | null = null
  let expected: string | undefined
  const sink = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const body = await request.text()
      callback = JSON.parse(body)
      authorization = request.headers.get("authorization")
      expected = signedHeaders(
        request.method,
        request.url,
        request.headers.get("x-timestamp") ?? "",
        request.headers.get("content-type") ?? "",
        body,
      ).authorization
      return Response.json({
        action: "allow",
        sms: { code: "123456", codeType: "Numeric", expiry: "00:00:30" },
      })
    },
  })
  const server = await createServer({
    settings: { callbackUrl: new URL("/webhook/sinch", sink.url).href },
    adminControls: { clock: { now: NOW, frozen: true } },
  })
  try {
    const client = consumer({ auth: server.url, lookup: server.url, verification: server.url })
    const response = await client.start("callback")
    expect(response.status).toBe(201)
    const { id } = await response.json()
    expect(callback).toEqual({ ...startBody("callback"), id, event: "VerificationRequestEvent" })
    expect(authorization ?? "").toBe(expected ?? "")
    const outbox = await (await fetch(`${server.url}/__admin${outboxPath}`)).json()
    expect(outbox.messages).toEqual([
      expect.objectContaining({ id, codes: ["123456"], body: expect.stringContaining("123456") }),
    ])
    expect(await (await client.status("callback")).json()).toMatchObject({ status: "PENDING" })
    const report = await admin(server.runtime, "/verifications/callback/code", "POST", {
      code: "123456",
    })
    expect(report.status).toBe(200)
    expect(await (await client.status("callback")).json()).toMatchObject({ status: "SUCCESSFUL" })
    expect((await client.lookup()).status).toBe(200)
  } finally {
    await server.close()
    await sink.stop(true)
  }
})

for (const { label, answer, status, state } of [
  {
    label: "denied",
    answer: () => Response.json({ action: "deny" }),
    status: 403,
    state: "DENIED",
  },
  {
    label: "non-2xx",
    answer: () => new Response(null, { status: 503 }),
    status: 500,
    state: "ERROR",
  },
  { label: "malformed JSON", answer: () => new Response("{"), status: 500, state: "ERROR" },
  {
    label: "invalid SMS override",
    answer: () => Response.json({ action: "allow", sms: { expiry: "bad" } }),
    status: 500,
    state: "ERROR",
  },
]) {
  test(`${label} callback refuses issuance`, async () => {
    const runtime = startRuntime({
      settings: { callbackUrl: "http://127.0.0.1/callback" },
      callbackFetch: async () => answer(),
    })
    const client = consumer(bases, runtime.fetch)
    expect((await client.start(label)).status).toBe(status)
    expect(await (await client.status(label)).json()).toMatchObject({ status: state })
    expect(await (await admin(runtime, outboxPath)).json()).toEqual({ messages: [] })
  })
}

test("concurrent duplicates reserve the reference before sending the callback", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<Response>()
  const runtime = startRuntime({
    settings: { callbackUrl: "http://127.0.0.1/callback" },
    callbackFetch: async () => {
      entered.resolve()
      return release.promise
    },
  })
  const client = consumer(bases, runtime.fetch)
  const pending = client.start("race")
  await entered.promise
  expect((await client.start("race")).status).toBe(409)
  release.resolve(Response.json({ action: "allow" }))
  expect((await pending).status).toBe(201)
  expect(await (await admin(runtime, outboxPath)).json()).toMatchObject({
    messages: [expect.any(Object)],
  })
})

test("withholding yields a successful start without a callback or code", async () => {
  let callbacks = 0
  const runtime = startRuntime({
    settings: { callbackUrl: "http://127.0.0.1/callback" },
    callbackFetch: async () => {
      callbacks++
      return Response.json({ action: "allow" })
    },
  })
  await admin(runtime, phonePath, "PUT", { withhold: true })
  expect((await consumer(bases, runtime.fetch).start("withhold")).status).toBe(201)
  expect(callbacks).toBe(0)
  expect(await (await admin(runtime, outboxPath)).json()).toEqual({ messages: [] })
  expect(await (await admin(runtime, phonePath)).json()).toMatchObject({ verificationWrites: 1 })
})

test("OAuth checks Basic credentials and client_credentials grant", async () => {
  const runtime = startRuntime()
  const response = await consumer(bases, runtime.fetch).authenticate()
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    access_token: expect.any(String),
    token_type: "Bearer",
    expires_in: 3600,
  })
  for (const [auth, grant] of [
    ["Basic d3Jvbmc6d3Jvbmc=", "client_credentials"],
    [basic(), "password"],
  ]) {
    const invalid = await runtime.fetch(
      new Request(bases.auth + TOKEN, {
        method: "POST",
        headers: { authorization: auth ?? "" },
        body: new URLSearchParams({ grant_type: grant ?? "" }),
      }),
    )
    expect(invalid.status).toBe(401)
  }
})

test("lookup requires a known token, supports line fixtures and counts each accepted call", async () => {
  const runtime = startRuntime()
  const client = consumer(bases, runtime.fetch)
  for (const headers of [{}, { authorization: "Bearer unknown" }]) {
    const response = await runtime.fetch(
      new Request(bases.lookup + LOOKUP, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ number: NUMBER, features: ["LineType"] }),
      }),
    )
    expect(response.status).toBe(401)
  }
  expect(await (await client.lookup()).json()).toEqual({
    number: NUMBER,
    countryCode: "+1",
    line: { type: "Mobile" },
  })
  await admin(runtime, phonePath, "PUT", { lookup: "unsupported" })
  expect(await (await client.lookup()).json()).toMatchObject({ line: { type: "Landline" } })
  await admin(runtime, phonePath, "PUT", { lookup: "unavailable" })
  expect((await client.lookup()).status).toBe(503)
  expect(await (await admin(runtime, phonePath)).json()).toMatchObject({
    lookups: 3,
    verificationWrites: 0,
  })
})

test("clock expires codes and cached tokens, client fetches a fresh token after 401", async () => {
  const runtime = startRuntime()
  let now = NOW
  const requests: number[] = []
  const client = consumer(
    bases,
    async (request) => {
      const response = await runtime.fetch(request)
      requests.push(response.status)
      return response
    },
    () => now,
  )
  await client.start("expiry")
  const { messages } = await (await admin(runtime, outboxPath)).json()
  expect((await client.lookup()).status).toBe(200)
  await admin(runtime, "/clock", "POST", { advance: "1h" })
  now += 3_600_000
  expect(await (await client.status("expiry")).json()).toMatchObject({ status: "FAIL" })
  expect(
    (await admin(runtime, "/verifications/expiry/code", "POST", { code: messages[0].codes[0] }))
      .status,
  ).toBe(400)
  expect((await client.lookup()).status).toBe(200)
  expect(requests.slice(-3)).toEqual([401, 200, 200])
})

test("namespace carriers, snapshots, health and reset preserve isolation", async () => {
  const runtime = startRuntime()
  const alpha = consumer(bases, runtime.fetch, () => NOW, { "x-mockingbird-namespace": "alpha" })
  const regular = consumer(bases, runtime.fetch)
  expect((await admin(runtime, "/health")).status).toBe(200)
  expect((await alpha.start("isolated")).status).toBe(201)
  expect((await regular.status("isolated")).status).toBe(404)
  const { id } = runtime.snapshots.create({ namespace: "alpha" })
  const snapshot = runtime.snapshots.export(id, "alpha")
  expect(await (await admin(runtime, outboxPath, "GET", undefined, "alpha")).json()).toMatchObject({
    messages: [expect.any(Object)],
  })
  await admin(runtime, "/credentials", "PUT", {
    credentials: { "sinch-app": "alpha", "sinch-key": "alpha" },
  })
  expect((await regular.status("isolated")).status).toBe(200)
  expect((await regular.lookup()).status).toBe(200)
  const prefixed = await runtime.fetch(
    new Request(`${bases.verification}/__admin/ns/alpha${START}/reference/isolated`, {
      headers: signedHeaders(
        "GET",
        `${bases.verification}${START}/reference/isolated`,
        new Date(NOW).toISOString(),
      ),
    }),
  )
  expect(prefixed.status).toBe(200)
  await runtime.reset("alpha")
  expect((await alpha.status("isolated")).status).toBe(404)
  const restored = runtime.snapshots.import(snapshot, { namespace: "alpha" })
  runtime.snapshots.restore(restored.id, "alpha")
  expect((await alpha.status("isolated")).status).toBe(200)
  const journal = await (await admin(runtime, "/requests", "GET", undefined, "alpha")).text()
  expect(journal).not.toContain("smsOptions")
  expect(journal).not.toContain("x-timestamp")
})

for (const profile of ["verification", "auth", "lookup"]) {
  for (const [name, status] of [
    ["rate_limited", 429],
    ["unavailable", 503],
  ] as const) {
    test(`${profile}_${name} only affects its vendor surface`, async () => {
      const runtime = startRuntime()
      const client = consumer(bases, runtime.fetch)
      expect((await client.authenticate()).status).toBe(200)
      expect(
        (await admin(runtime, "/faults", "POST", { preset: `${profile}_${name}`, count: 1 })).ok,
      ).toBe(true)
      if (profile !== "verification") expect((await client.start("other")).status).toBe(201)
      const response = await (profile === "verification"
        ? client.start("faulted")
        : profile === "auth"
          ? client.authenticate()
          : client.lookup())
      expect(response.status).toBe(status)
      expect((await client.start("healthy")).status).toBe(201)
    })
  }
}

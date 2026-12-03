import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { createRuntime } from "./src/index.js"
import { FetchRequestClient } from "./test/consumer.js"

type ReconciliationSdk = typeof import("./node_modules/twilio-reconciliation/lib/index.js")
const twilio = createRequire(import.meta.url)("twilio-reconciliation") as ReconciliationSdk

const origin = "http://twilio.mock"
const account = "AC44444444444444444444444444444444"
const token = "mock-token"
const recipient = "+12025550123"
const sender = "+12025550124"
const other = "+12025550125"
const service = "MG0123456789abcdef0123456789abcdef"
const messages = `/api/2010-04-01/Accounts/${account}/Messages`
const hook = "http://app.test/hook?tenant=1"

const harness = () => {
  const callbacks: Request[] = []
  const runtime = createRuntime({
    accounts: { [account]: token },
    fetch: async (request) => {
      callbacks.push(request)
      return new Response(null, { status: 500 })
    },
  })
  const httpClient = new FetchRequestClient(origin, (request) => runtime.fetch(request))
  class RequestClient extends twilio.RequestClient {
    override request(
      options: Parameters<InstanceType<ReconciliationSdk["RequestClient"]>["request"]>[0],
    ): Promise<never> {
      return httpClient.request(options as unknown as Parameters<FetchRequestClient["request"]>[0])
    }
  }
  const sdk = new twilio.Twilio(account, token, { httpClient: new RequestClient() })
  const admin = (path: string, method = "GET", body?: unknown) =>
    runtime.fetch(
      new Request(`${origin}/__admin${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      }),
    )
  const send = (to = recipient, input: Record<string, string> = {}, namespace = "default") =>
    runtime.fetch(
      new Request(`${origin}${messages}.json`, {
        method: "POST",
        headers: {
          authorization: `Basic ${btoa(`${account}:${token}`)}`,
          "x-mockingbird-namespace": namespace,
        },
        body: new URLSearchParams({ From: sender, To: to, Body: "private body", ...input }),
      }),
    )
  const configure = (body: unknown) => admin(`/recipients/${recipient}`, "PUT", body)
  const status = (sid: string, value: string, errorCode?: number) =>
    admin(`/messages/${sid}/status`, "POST", { status: value, errorCode })
  return { runtime, sdk, callbacks, admin, send, configure, status }
}

test("a recipient refusal is Twilio-shaped, private, namespaced and precedes counted faults", async () => {
  const { runtime, admin, send, configure } = harness()
  expect((await configure({ refuse: { code: 21610 } })).status).toBe(200)
  runtime.applyPreset("sms_4xx", "default", { count: 1 })
  const refused = await send()
  expect(refused.status).toBe(400)
  expect(refused.headers.get("x-twilio-error-code")).toBe("21610")
  expect(await refused.json()).toEqual({
    code: 21610,
    status: 400,
    message: "Attempt to send to unsubscribed recipient",
    more_info: "https://www.twilio.com/docs/errors/21610",
  })
  const journal = await (await admin("/requests")).text()
  expect(journal).toContain("21610")
  expect(journal).toContain("400")
  expect(journal).not.toContain(recipient)
  expect(journal).not.toContain("private body")
  expect(runtime.instance().messages()).toEqual([])
  expect(await (await admin("/outbox")).json()).toMatchObject({ messages: [] })
  expect((await send(recipient, {}, "other")).status).toBe(201)
  expect((await send(other)).headers.get("x-twilio-error-code")).toBe("21211")
  expect((await send(other)).status).toBe(201)
  const point = runtime.snapshots.create().id
  expect(await (await admin(`/recipients/${recipient}`)).json()).toMatchObject({
    refuse: { code: 21610 },
  })
  expect(await (await admin("/recipients")).json()).toMatchObject({
    recipients: [{ phoneNumber: recipient, refuse: { code: 21610 } }],
  })
  await admin(`/recipients/${recipient}`, "DELETE")
  expect((await send()).status).toBe(201)
  runtime.snapshots.restore(point)
  expect((await send()).headers.get("x-twilio-error-code")).toBe("21610")
  await runtime.reset()
  expect((await send()).status).toBe(201)
})

test.each([
  [21614, "'To' number is not a valid mobile number"],
  [21408, "Message blocked: permissions disabled for the destination region"],
] as const)("recipient refusal %i reaches the SDK", async (code, message) => {
  const { sdk, configure } = harness()
  await configure({ refuse: { code } })
  await expect(
    sdk.messages.create({ from: sender, to: recipient, body: "hello" }),
  ).rejects.toMatchObject({ code, status: 400, message })
})

test("inbound keywords affect only the matching sender or Messaging Service", async () => {
  const { admin, send } = harness()
  const keyword = (body: string, messagingServiceSid?: string) =>
    admin("/inbound/sms", "POST", {
      accountSid: account,
      from: recipient,
      to: sender,
      body,
      ...(messagingServiceSid ? { params: { MessagingServiceSid: messagingServiceSid } } : {}),
    })
  for (const [index, stop] of [
    "sToP",
    "STOPALL",
    "UNSUBSCRIBE",
    "CANCEL",
    "END",
    "QUIT",
  ].entries()) {
    const messagingServiceSid = index % 2 === 0 ? undefined : service
    const form = messagingServiceSid ? { MessagingServiceSid: messagingServiceSid } : {}
    await keyword(stop, messagingServiceSid)
    expect((await send(recipient, form)).headers.get("x-twilio-error-code")).toBe("21610")
    expect((await send(recipient, { From: other })).status).toBe(201)
    if (messagingServiceSid) expect((await send()).status).toBe(201)
    await keyword(["start", "UNSTOP", "Yes"][index % 3] ?? "start", messagingServiceSid)
    expect((await send(recipient, form)).status).toBe(201)
  }
})

test("manual status transitions update the SDK and send one signed callback per transition", async () => {
  const { sdk, runtime, callbacks, status } = harness()
  const message = await sdk.messages.create({
    to: recipient,
    from: sender,
    body: "hello",
    statusCallback: hook,
  })
  expect((await status(message.sid, "sent")).status).toBe(200)
  expect((await sdk.messages(message.sid).fetch()).dateSent).toBeInstanceOf(Date)
  expect((await status(message.sid, "delivered")).status).toBe(200)
  const delivered = await sdk.messages(message.sid).fetch()
  expect(delivered).toMatchObject({ status: "delivered", errorCode: null })
  expect((await status(message.sid, "sent")).status).toBe(409)
  expect((await sdk.messages(message.sid).fetch()).dateUpdated).toEqual(delivered.dateUpdated)
  const missing = await status("SM00000000000000000000000000000000", "sent")
  expect(missing.status).toBe(404)
  expect(await missing.json()).toMatchObject({ code: 20404, status: 404 })
  await runtime.webhooks.idle()
  expect(callbacks).toHaveLength(2)
  for (const [index, callback] of callbacks.entries()) {
    const params = Object.fromEntries(new URLSearchParams(await callback.text()))
    const state = index === 0 ? "sent" : "delivered"
    expect(callback.url).toBe(hook)
    expect(callback.headers.get("content-type")).toContain("application/x-www-form-urlencoded")
    expect(params).toEqual({
      MessageSid: message.sid,
      SmsSid: message.sid,
      MessageStatus: state,
      SmsStatus: state,
      AccountSid: account,
      From: sender,
      To: recipient,
      ApiVersion: "2010-04-01",
    })
    expect(
      twilio.validateRequest(token, callback.headers.get("x-twilio-signature") ?? "", hook, params),
    ).toBe(true)
  }
  const [delivery] = runtime.webhooks.deliveries("default")
  if (!delivery) throw new Error("No status callback delivery")
  expect(delivery.attempts).toHaveLength(1)
  expect((await runtime.webhooks.replay(delivery.id))?.attempts).toHaveLength(2)
})

test("both failure states accept every carrier error code and do not post without a URL", async () => {
  const { sdk, callbacks, status } = harness()
  for (const state of ["failed", "undelivered"]) {
    for (const errorCode of [30003, 30004, 30005, 30006, 30007, 30008]) {
      const message = await sdk.messages.create({ from: sender, to: recipient, body: "hello" })
      expect((await status(message.sid, state, errorCode)).status).toBe(200)
      expect(await sdk.messages(message.sid).fetch()).toMatchObject({
        status: state,
        errorCode,
        errorMessage: expect.any(String),
      })
      expect((await status(message.sid, state, errorCode)).status).toBe(409)
    }
  }
  expect(callbacks).toHaveLength(0)
})

test("recipient delivery schedules use the namespace clock and publish filterable status events", async () => {
  const { sdk, runtime, admin, configure, callbacks } = harness()
  await admin("/clock", "POST", { now: 1700000000000, frozen: true })
  await admin("/webhook-endpoints", "PUT", {
    endpoints: [{ url: hook, secret: token, events: ["sms.status"] }],
  })
  for (const afterMs of [0, 2500]) {
    await configure({ deliver: { status: "undelivered", errorCode: 30005, afterMs } })
    const message = await sdk.messages.create({ from: sender, to: recipient, body: "hello" })
    expect(message.status).toBe("queued")
    if (afterMs > 0) {
      expect((await sdk.messages(message.sid).fetch()).status).toBe("queued")
      await admin("/clock", "POST", { advance: afterMs - 1 })
      expect((await sdk.messages(message.sid).fetch()).status).toBe("queued")
      await admin("/clock", "POST", { advance: 1 })
    }
    expect(await sdk.messages(message.sid).fetch()).toMatchObject({
      status: "undelivered",
      errorCode: 30005,
      errorMessage: "Unknown destination handset",
    })
  }
  await runtime.webhooks.idle()
  expect(callbacks).toHaveLength(2)
  expect(new URLSearchParams(await callbacks[0]?.text()).get("ErrorCode")).toBe("30005")
  expect(runtime.webhooks.messages("default").map((event) => event.type)).toEqual([
    "sms.status",
    "sms.status",
  ])
})

test("Messaging Service callbacks are a fallback and a per-message URL takes precedence", async () => {
  const { sdk, callbacks, status, runtime } = harness()
  const messagingService = await sdk.messaging.v1.services.create({
    friendlyName: "SMS test service",
    statusCallback: hook,
  })
  const options = {
    to: recipient,
    messagingServiceSid: messagingService.sid,
    body: "hello",
  }
  const inherited = await sdk.messages.create(options)
  expect(inherited.status).toBe("accepted")
  expect((await status(inherited.sid, "failed", 30004)).status).toBe(200)
  const explicit = await sdk.messages.create({
    ...options,
    statusCallback: "http://app.test/other",
  })
  expect((await status(explicit.sid, "delivered")).status).toBe(200)
  await runtime.webhooks.idle()
  expect(callbacks.map(({ url }) => url)).toEqual([hook, "http://app.test/other"])
  const params = new URLSearchParams(await callbacks[0]?.text())
  expect(params.get("ErrorCode")).toBe("30004")
  expect(params.get("From")).toBe("")
})

test("a snapshot restores pending delivery and reset cancels it", async () => {
  const { sdk, admin, configure, callbacks, runtime } = harness()
  expect((await admin("/clock", "POST", { now: 1700000000000, frozen: true })).status).toBe(200)
  await configure({ deliver: { status: "failed", errorCode: 30008, afterMs: 1000 } })
  const message = await sdk.messages.create({
    from: sender,
    to: recipient,
    body: "hello",
    statusCallback: hook,
  })
  const point = runtime.snapshots.create().id
  expect((await admin("/clock", "POST", { advance: 1000 })).status).toBe(200)
  await runtime.webhooks.idle()
  expect(callbacks).toHaveLength(1)
  runtime.snapshots.restore(point)
  expect((await sdk.messages(message.sid).fetch()).status).toBe("queued")
  expect((await admin("/clock", "POST", { advance: 1000 })).status).toBe(200)
  await runtime.webhooks.idle()
  expect((await sdk.messages(message.sid).fetch()).status).toBe("failed")
  expect(callbacks).toHaveLength(2)
  runtime.snapshots.restore(point)
  await runtime.reset()
  await admin("/clock", "POST", { advance: 1000 })
  await runtime.webhooks.idle()
  expect(callbacks).toHaveLength(2)
})

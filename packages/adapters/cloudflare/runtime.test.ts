import { describe, expect, test } from "bun:test"
import { parseConfig, SUPPORTED_TARGETS } from "./src/config.js"
import { Fleet, type SavedFleet } from "./src/fleet.js"
import { base64, MAX_BODY } from "./src/http.js"
import type { FleetState, WorkerEnv } from "./src/types.js"
import worker from "./src/worker.js"

const domain = "fleets.example.com"
const token = "a".repeat(64)
const config = (name = "demo") => ({
  version: 1 as const,
  name,
  services: { mail: { target: "resend" } },
  tunnels: { api: { port: 3000 } },
})
class MemoryState implements FleetState {
  data = new Map<string, unknown>()
  fail = false
  sockets: WebSocket[] = []
  storage = {
    delete: async (key: string) => this.data.delete(key),
    get: async <T>(key: string) => structuredClone(this.data.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => {
      if (this.fail) throw new Error("disk failure")
      this.data.set(key, structuredClone(value))
    },
  }
  blockConcurrencyWhile<T>(callback: () => Promise<T>) {
    return callback()
  }
  acceptWebSocket(socket: WebSocket) {
    this.sockets.push(socket)
  }
  getWebSockets() {
    return this.sockets
  }
}
function harness() {
  const state = new MemoryState()
  let fleet = new Fleet(state, { FLEET_DOMAIN: domain })
  return {
    state,
    get fleet() {
      return fleet
    },
    recreate() {
      fleet = new Fleet(state, { FLEET_DOMAIN: domain })
      return fleet
    },
  }
}
const claim = (fleet: Fleet, body: unknown = config(), owner = token) =>
  fleet.fetch(
    new Request(`https://${domain}/api/fleets/demo`, {
      method: "PUT",
      headers: { authorization: `Bearer ${owner}` },
      body: JSON.stringify(body),
    }),
  )
const api = (fleet: Fleet, path: string, init?: RequestInit) =>
  fleet.fetch(new Request(`https://demo.${domain}${path}`, init))
const sendMail = (fleet: Fleet, subject = "Hello", text = "test") =>
  api(fleet, "/mail/emails", {
    method: "POST",
    headers: { authorization: "Bearer re_mock", "content-type": "application/json" },
    body: JSON.stringify({
      from: "sender@example.com",
      to: ["recipient@example.com"],
      subject,
      text,
    }),
  })

describe("Cloudflare fleet durable ownership and state", () => {
  test("first claim is atomic and tokens are hashed", async () => {
    const { fleet, state } = harness()
    const responses = await Promise.all([claim(fleet), claim(fleet, config(), "b".repeat(64))])
    expect(responses.map((r) => r.status)).toEqual([200, 403])
    const saved = state.data.get("fleet") as SavedFleet
    expect(saved.owner).not.toBe(token)
    expect(saved.owner).toHaveLength(64)
    expect(JSON.stringify(saved)).not.toContain(token)
    expect((await claim(fleet)).status).toBe(200)
    expect((await claim(fleet, config(), "weak")).status).toBe(401)
  })
  test("owner deletion clears storage and permits a fresh claim", async () => {
    const h = harness()
    await claim(h.fleet)
    const remove = (owner: string) =>
      h.fleet.fetch(
        new Request(`https://${domain}/api/fleets/demo`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${owner}` },
        }),
      )
    expect((await remove("b".repeat(64))).status).toBe(403)
    expect((await remove(token)).status).toBe(204)
    expect(h.state.data.has("fleet")).toBe(false)
    h.recreate()
    expect((await api(h.fleet, "/")).status).toBe(404)
    expect((await claim(h.fleet, config(), "b".repeat(64))).status).toBe(200)
  })
  test("control reads require owner while dashboard is public", async () => {
    const h = harness()
    await claim(h.fleet)
    expect((await h.fleet.fetch(new Request(`https://${domain}/api/fleets/demo`))).status).toBe(401)
    expect((await api(h.fleet, "/")).status).toBe(200)
    expect((await api(h.fleet, "/mail/__admin/state")).status).toBe(401)
    expect((await api(h.fleet, "/mail/%5f%5fadmin/state")).status).toBe(401)
    expect(
      (
        await api(h.fleet, "/mail/__admin/upstream", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(403)
  })
  test("emulator state survives recreation and stays isolated", async () => {
    const h = harness()
    await claim(h.fleet)
    const sent = await sendMail(h.fleet)
    expect(sent.status).toBe(200)
    const { id } = (await sent.json()) as { id: string }
    h.recreate()
    const saved = await api(h.fleet, `/mail/emails/${id}`, {
      headers: { authorization: "Bearer re_mock" },
    })
    expect(saved.status).toBe(200)
    expect(((await saved.json()) as { subject: string }).subject).toBe("Hello")
    const other = harness()
    await claim(other.fleet)
    expect(
      (
        await api(other.fleet, `/mail/emails/${id}`, {
          headers: { authorization: "Bearer re_mock" },
        })
      ).status,
    ).toBe(404)
  })
  test("failed persistence does not acknowledge or retain a mutation", async () => {
    const h = harness()
    await claim(h.fleet)
    const before = structuredClone(h.state.data.get("fleet"))
    h.state.fail = true
    expect((await sendMail(h.fleet)).status).toBe(500)
    expect(h.state.data.get("fleet")).toEqual(before)
    h.state.fail = false
    expect((await sendMail(h.fleet)).status).toBe(200)
  })
  test("quota overflow rolls back the in-memory runtime", async () => {
    const h = harness()
    await claim(h.fleet)
    expect((await sendMail(h.fleet, "Large", "a".repeat(125_000))).status).toBe(507)
    expect((await sendMail(h.fleet)).status).toBe(200)
  })
  test("service additions and key reordering preserve committed state", async () => {
    const h = harness()
    await claim(h.fleet)
    const sent = await sendMail(h.fleet)
    const { id } = (await sent.json()) as { id: string }
    const expanded = {
      ...config(),
      services: { billing: { target: "stripe" }, mail: { target: "resend" } },
    }
    expect((await claim(h.fleet, expanded)).status).toBe(200)
    expect(
      (
        await claim(h.fleet, {
          ...expanded,
          services: { mail: { target: "resend" }, billing: { target: "stripe" } },
        })
      ).status,
    ).toBe(200)
    expect(
      (await api(h.fleet, `/mail/emails/${id}`, { headers: { authorization: "Bearer re_mock" } }))
        .status,
    ).toBe(200)
    expect((await claim(h.fleet)).status).toBe(409)
  })
  test("explicit prune removes and retargets only the selected service state", async () => {
    const h = harness()
    await claim(h.fleet)
    const { id } = (await (await sendMail(h.fleet)).json()) as { id: string }
    const expanded = {
      ...config(),
      services: { mail: { target: "resend" }, other: { target: "tavily" } },
    }
    await claim(h.fleet, expanded)
    const prune = (body: unknown) =>
      h.fleet.fetch(
        new Request(`https://${domain}/api/fleets/demo?prune=true`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        }),
      )
    expect((await prune(config())).status).toBe(200)
    expect(
      (await api(h.fleet, `/mail/emails/${id}`, { headers: { authorization: "Bearer re_mock" } }))
        .status,
    ).toBe(200)
    const changed = { ...config(), services: { mail: { target: "tavily" } } }
    expect((await claim(h.fleet, changed)).status).toBe(409)
    expect((await prune(changed)).status).toBe(200)
    h.recreate()
    expect(
      (
        await api(h.fleet, "/mail/__admin/health", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(200)
  })
  test("bounds input and persists request quota", async () => {
    const h = harness()
    await claim(h.fleet)
    expect(
      (await api(h.fleet, "/api/", { method: "POST", body: "a".repeat(MAX_BODY + 1) })).status,
    ).toBe(413)
    const saved = h.state.data.get("fleet") as SavedFleet
    saved.requests = 10000
    h.recreate()
    expect((await api(h.fleet, "/api/")).status).toBe(429)
  })
  test("validates aliases, collisions, service catalog and tunnel ports", () => {
    expect(parseConfig(config()).tunnels.api?.port).toBe(3000)
    expect(() => parseConfig({ ...config(), name: "bad--name" })).toThrow()
    expect(() => parseConfig({ ...config(), tunnels: { mail: { port: 3000 } } })).toThrow()
    expect(() => parseConfig({ ...config(), tunnels: { api: { port: 65536 } } })).toThrow()
    expect(() => parseConfig({ ...config(), services: { db: { target: "postgres" } } })).toThrow()
  })
  for (const target of SUPPORTED_TARGETS)
    test(`${target} runs as a portable Worker runtime`, async () => {
      const h = harness()
      expect(
        (await claim(h.fleet, { ...config(), services: { service: { target } } })).status,
      ).toBe(200)
      const response = await api(h.fleet, "/service/__admin/health", {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(response.status).toBe(200)
      h.recreate()
      expect(
        (
          await api(h.fleet, "/service/__admin/health", {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(200)
    })
})

describe("bounded HTTP tunnel", () => {
  test("disconnected and unsupported upgrades fail explicitly", async () => {
    const h = harness()
    await claim(h.fleet)
    expect((await api(h.fleet, "/api/path")).status).toBe(503)
    expect((await api(h.fleet, "/api/path", { headers: { upgrade: "websocket" } })).status).toBe(
      501,
    )
  })
  test("root tunnel hostname preserves path/query and correlates binary responses", async () => {
    const h = harness()
    await claim(h.fleet)
    let frame: Record<string, unknown> = {}
    const socket = {
      send(message: string) {
        frame = JSON.parse(message)
        queueMicrotask(() =>
          h.fleet.webSocketMessage(
            socket as unknown as WebSocket,
            JSON.stringify({
              type: "response",
              id: frame.id,
              status: 201,
              headers: { "content-type": "application/octet-stream" },
              body: base64(new Uint8Array([0, 255, 3])),
            }),
          ),
        )
      },
      close() {},
    }
    h.state.sockets = [socket as unknown as WebSocket]
    const response = await h.fleet.fetch(
      new Request(`https://api--demo.${domain}/hello?x=1`, {
        method: "POST",
        headers: {
          connection: "keep-alive",
          "cf-connecting-ip": "private",
          authorization: "Bearer app-key",
        },
        body: "hello",
      }),
    )
    expect(frame.path).toBe("/hello?x=1")
    expect(frame.service).toBe("api")
    expect(frame.body).toBe(btoa("hello"))
    expect(frame.headers).toEqual({
      authorization: "Bearer app-key",
      "x-forwarded-host": `api--demo.${domain}`,
      "x-forwarded-proto": "https",
    })
    expect(response.status).toBe(201)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 255, 3]))
  })
  test("disconnect and malformed responses settle pending requests", async () => {
    const h = harness()
    await claim(h.fleet)
    const socket = {
      send() {
        queueMicrotask(() => h.fleet.webSocketMessage(socket as unknown as WebSocket, "invalid"))
      },
      close() {},
    }
    h.state.sockets = [socket as unknown as WebSocket]
    expect((await api(h.fleet, "/api/path")).status).toBe(503)
  })
  test("tunnel concurrency is bounded and close releases all waiters", async () => {
    const h = harness()
    await claim(h.fleet)
    let count = 0
    let ready: () => void = () => {}
    const filled = new Promise<void>((resolve) => {
      ready = resolve
    })
    const socket = {
      send() {
        if (++count === 16) ready()
      },
      close() {},
    } as unknown as WebSocket
    h.state.sockets = [socket]
    const requests = Array.from({ length: 16 }, () => api(h.fleet, "/api/path"))
    await filled
    expect((await api(h.fleet, "/api/path")).status).toBe(429)
    h.fleet.webSocketClose(socket)
    expect((await Promise.all(requests)).every((response) => response.status === 503)).toBe(true)
  })
  test("HEAD tunnel responses have no body", async () => {
    const h = harness()
    await claim(h.fleet)
    const socket = {
      send(message: string) {
        const frame = JSON.parse(message)
        queueMicrotask(() =>
          h.fleet.webSocketMessage(
            socket as unknown as WebSocket,
            JSON.stringify({
              type: "response",
              id: frame.id,
              status: 200,
              headers: {},
              body: btoa("ignored"),
              cookies: ["session=one; Path=/; HttpOnly", "csrf=two; Path=/"],
            }),
          ),
        )
      },
      close() {},
    }
    h.state.sockets = [socket as unknown as WebSocket]
    const response = await api(h.fleet, "/api/path", { method: "HEAD" })
    expect(await response.text()).toBe("")
    expect(response.headers.getSetCookie()).toEqual([
      "session=one; Path=/; HttpOnly",
      "csrf=two; Path=/",
    ])
  })
  test("pending requests time out", async () => {
    const h = harness()
    await claim(h.fleet)
    h.state.sockets = [{ send() {}, close() {} } as unknown as WebSocket]
    expect((await api(h.fleet, "/api/path")).status).toBe(504)
  }, 35000)
})

test("Worker maps subdomains to one DO per fleet and limits provisioning", async () => {
  const names: string[] = []
  let allow = true
  const env: WorkerEnv = {
    FLEET_DOMAIN: domain,
    FLEETS: {
      idFromName(name) {
        names.push(name)
        return name
      },
      get() {
        return { fetch: async () => new Response("ok") }
      },
    },
    CLAIMS_BY_IP: { limit: async () => ({ success: allow }) },
    CLAIMS_GLOBAL: { limit: async () => ({ success: true }) },
  }
  await worker.fetch(new Request(`https://demo.${domain}/`), env)
  await worker.fetch(new Request(`https://api--demo.${domain}/hello`), env)
  expect(names).toEqual(["demo", "demo"])
  allow = false
  expect(
    (
      await worker.fetch(
        new Request(`https://${domain}/api/fleets/demo`, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}` },
        }),
        env,
      )
    ).status,
  ).toBe(429)
  expect((await worker.fetch(new Request(`https://wrong.example/demo`), env)).status).toBe(404)
})

import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exposeToken, forwardLocalRequest, parseExposeConfig } from "./src/expose.js"

const config = () =>
  parseExposeConfig({
    version: 1,
    name: "example",
    endpoint: "https://fleets.example.com",
    services: { email: { target: "resend" } },
    tunnels: { web: { port: 3000 } },
  })
const message = (overrides = {}) => ({
  type: "request",
  id: "one",
  service: "web",
  method: "POST",
  path: "/hello?q=1",
  headers: { "content-type": "application/octet-stream", host: "attacker.example" },
  body: Buffer.from([0, 255, 1]).toString("base64"),
  ...overrides,
})

describe("expose config", () => {
  test("validates config before provision", () => {
    expect(config().endpoint).toBe("https://fleets.example.com")
    for (const endpoint of [
      "http://remote.example",
      "https://user:pass@example.com",
      "https://example.com/path",
      "https://example.com?token=secret",
    ])
      expect(() => parseExposeConfig({ ...config(), endpoint })).toThrow()
    for (const name of ["bad--name", "Upper", "a".repeat(31), "../bad"])
      expect(() => parseExposeConfig({ ...config(), name })).toThrow()
    expect(() => parseExposeConfig({ ...config(), tunnels: { web: { port: 0 } } })).toThrow()
    expect(() => parseExposeConfig({ ...config(), tunnels: { email: { port: 80 } } })).toThrow()
    expect(() => parseExposeConfig({ ...config(), unknown: true })).toThrow()
  })
  test("keeps a stable per-origin and per-fleet credential in .env.local", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mockingbird-expose-"))
    try {
      const token = await exposeToken(config(), dir)
      expect(token).toMatch(/^[a-f0-9]{64}$/)
      expect(await exposeToken(config(), dir)).toBe(token)
      expect(await exposeToken({ ...config(), name: "another" }, dir)).not.toBe(token)
      expect(
        (await readFile(join(dir, ".env.local"), "utf8")).split("MOCKINGBIRD_EXPOSE_"),
      ).toHaveLength(3)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
describe("local tunnel forwarding", () => {
  test("preserves binary bodies, path and status while pinning loopback and refusing redirects", async () => {
    const transport = (async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:3000/hello?q=1")
      expect(init?.redirect).toBe("manual")
      expect(new Headers(init?.headers).has("host")).toBe(false)
      expect(Buffer.from(init?.body as Uint8Array)).toEqual(Buffer.from([0, 255, 1]))
      return new Response(new Uint8Array([0, 254]), {
        status: 201,
        headers: { "content-type": "application/octet-stream" },
      })
    }) as typeof fetch
    const result = await forwardLocalRequest(config(), message(), transport)
    expect(result.status).toBe(201)
    expect(Buffer.from(result.body, "base64")).toEqual(Buffer.from([0, 254]))
  })
  test("does not fetch arbitrary hosts, ports or unconfigured services", async () => {
    const never = (() => {
      throw new Error("must not call")
    }) as unknown as typeof fetch
    for (const path of ["//evil.example/", "http://evil.example", "/\\evil.example/"])
      expect((await forwardLocalRequest(config(), message({ path }), never)).status).toBe(400)
    expect(
      (await forwardLocalRequest(config(), message({ service: "unknown" }), never)).status,
    ).toBe(404)
    expect(
      (await forwardLocalRequest(config(), message({ service: "toString" }), never)).status,
    ).toBe(404)
    expect(
      (await forwardLocalRequest(config(), message({ body: "x".repeat(1500000) }), never)).status,
    ).toBe(413)
  })
  test("bounds responses and reports connection failures", async () => {
    const large = (async () =>
      new Response(new Uint8Array(1024 * 1024 + 1))) as unknown as typeof fetch
    expect((await forwardLocalRequest(config(), message(), large)).status).toBe(502)
    const failed = (async () => {
      throw new Error("private details")
    }) as unknown as typeof fetch
    const result = await forwardLocalRequest(config(), message(), failed)
    expect(result.status).toBe(502)
    expect(Buffer.from(result.body, "base64").toString()).not.toContain("private details")
  })
})

test("preserves separate cookies for local app sign-in", async () => {
  const headers = new Headers()
  headers.append("set-cookie", "session=one; Path=/; HttpOnly")
  headers.append("set-cookie", "csrf=two; Path=/")
  const transport = (async () => new Response("ok", { headers })) as unknown as typeof fetch
  const result = await forwardLocalRequest(config(), message(), transport)
  expect(result.cookies).toEqual(["session=one; Path=/; HttpOnly", "csrf=two; Path=/"])
  expect(result.headers["set-cookie"]).toBeUndefined()
})

test("one command provisions and carries a real authenticated socket request to localhost", async () => {
  const { runExpose } = await import("./src/expose.js")
  const token = "c".repeat(64)
  const abort = new AbortController()
  let receive!: (value: unknown) => void
  const received = new Promise<unknown>((resolve) => {
    receive = resolve
  })
  const local = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      expect(new URL(request.url).pathname).toBe("/binary")
      expect(await request.text()).toBe("hello")
      return new Response(new Uint8Array([0, 255, 9]), {
        status: 201,
        headers: { "set-cookie": "session=one; HttpOnly" },
      })
    },
  })
  let provisioned = false
  const remote = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${token}`)
      if (request.method === "PUT") {
        expect(new URL(request.url).searchParams.get("prune")).toBe("true")
        provisioned = true
        return Response.json({
          url: "https://demo.example.com",
          services: {},
          tunnels: { web: "https://web--demo.example.com" },
        })
      }
      if (server.upgrade(request)) return undefined
      return new Response("upgrade required", { status: 426 })
    },
    websocket: {
      open(socket) {
        socket.send(
          JSON.stringify(
            message({ path: "/binary", body: Buffer.from("hello").toString("base64") }),
          ),
        )
      },
      message(_socket, data) {
        receive(JSON.parse(String(data)))
      },
    },
  })
  const messages: string[] = []
  const running = runExpose(
    {
      ...config(),
      endpoint: `http://127.0.0.1:${remote.port}`,
      tunnels: { web: { port: local.port as number } },
    },
    token,
    abort.signal,
    (line) => messages.push(line),
    { prune: true },
  )
  try {
    const result = (await received) as { status: number; body: string; cookies: string[] }
    expect(provisioned).toBe(true)
    expect(result.status).toBe(201)
    expect(Buffer.from(result.body, "base64")).toEqual(Buffer.from([0, 255, 9]))
    expect(result.cookies).toEqual(["session=one; HttpOnly"])
    expect(messages.join("\n")).not.toContain(token)
  } finally {
    abort.abort()
    await running
    await remote.stop(true)
    await local.stop(true)
  }
})

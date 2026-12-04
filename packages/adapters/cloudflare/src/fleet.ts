import { mount } from "@crvouga/mockingbird-core"
import { type FleetConfig, parseConfig, provision } from "./config.js"
import { renderDashboard } from "./dashboard.js"
import {
  base64,
  cleanHeaders,
  fail,
  HttpError,
  MAX_BODY,
  ownerHash,
  readBody,
  unbase64,
} from "./http.js"
import { createHostedRuntime, type HostedRuntime } from "./runtime.js"
import type { FleetState, TunnelRequest, WorkerEnv } from "./types.js"

const MAX_STATE = 120 * 1024 // One KV record, below Cloudflare's 128 KiB value limit.
const MAX_PENDING = 16
const TIMEOUT = 30_000
export type SavedFleet = {
  owner: string
  config: FleetConfig
  archive: unknown
  day: number
  requests: number
}
type Pending = { socket: WebSocket; method: string; finish(response: Response): void }

/** All emulator operations serialize and commit their complete archive before a response is returned. */
export class Fleet {
  private saved: SavedFleet | undefined
  private runtime: HostedRuntime | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private readonly ready: Promise<void>
  private queued = 0
  private readonly pending = new Map<string, Pending>()
  constructor(
    private readonly ctx: FleetState,
    private readonly env: Pick<WorkerEnv, "FLEET_DOMAIN">,
  ) {
    this.ready = ctx.blockConcurrencyWhile(async () => {
      this.saved = await ctx.storage.get<SavedFleet>("fleet")
    })
  }
  async fetch(request: Request): Promise<Response> {
    if (
      request.url.length > 8192 ||
      [...request.headers].reduce((size, [key, value]) => size + key.length + value.length, 0) >
        32_768
    )
      return fail(431, "Request headers or URL too large")
    if (this.queued >= 32) return fail(429, "Fleet busy")
    this.queued++
    // Read outside the mutation queue; slow uploads cannot lock all other fleet users.
    let bytes: Uint8Array
    try {
      bytes = await readBody(
        request.body,
        new URL(request.url).hostname === this.env.FLEET_DOMAIN ? 16_384 : MAX_BODY,
      )
    } catch (error) {
      this.queued--
      return fail(error instanceof HttpError ? error.status : 400, "Invalid request body")
    }
    const run = this.queue.then(async () => {
      await this.ready
      try {
        return await this.handle(request, bytes)
      } catch (error) {
        // Discard possibly mutated in-memory state; the committed archive is authoritative.
        await this.runtime?.dispose().catch(() => {})
        this.runtime = undefined
        return {
          response: fail(
            error instanceof HttpError ? error.status : 500,
            error instanceof HttpError ? error.message : "Fleet operation failed",
          ),
        }
      }
    })
    this.queue = run.catch(() => {})
    try {
      return await (await run).response
    } finally {
      this.queued--
    }
  }
  private async persist(saved: SavedFleet) {
    if (new TextEncoder().encode(JSON.stringify(saved)).length > MAX_STATE)
      throw new HttpError(507, "Fleet state quota exceeded (120 KiB)")
    await this.ctx.storage.put("fleet", saved)
    this.saved = saved
  }
  private async getRuntime() {
    if (!this.saved) throw new HttpError(404, "Unknown fleet")
    if (!this.runtime) {
      const runtime = createHostedRuntime(this.saved.config)
      try {
        await runtime.import(this.saved.archive)
      } catch (error) {
        await runtime.dispose()
        throw error
      }
      this.runtime = runtime
    }
    return this.runtime
  }
  private async handle(
    request: Request,
    bytes: Uint8Array,
  ): Promise<{ response: Response | Promise<Response> }> {
    const url = new URL(request.url)
    const domain = this.env.FLEET_DOMAIN
    const control =
      url.hostname === domain ? /^\/api\/fleets\/([^/]+)(\/tunnel)?$/.exec(url.pathname) : null
    const hash = await ownerHash(request)
    if (control) {
      if (!hash) return { response: fail(401, "Owner token required") }
      if (this.saved && (hash !== this.saved.owner || control[1] !== this.saved.config.name))
        return { response: fail(403, "Fleet belongs to another owner") }
      if (request.method === "PUT" && !control[2]) {
        let config: FleetConfig
        try {
          config = parseConfig(JSON.parse(new TextDecoder().decode(bytes)))
        } catch (error) {
          return { response: fail(400, error instanceof Error ? error.message : "Invalid config") }
        }
        if (config.name !== control[1]) return { response: fail(400, "Fleet name must match URL") }
        // Additions preserve state. Destructive changes require an explicit prune flag.
        if (
          this.saved &&
          url.searchParams.get("prune") !== "true" &&
          Object.entries(this.saved.config.services).some(
            ([alias, item]) => config.services[alias]?.target !== item.target,
          )
        )
          return {
            response: fail(
              409,
              "Removing or retargeting services deletes their state; apply with --prune",
            ),
          }
        const initial = createHostedRuntime(config)
        try {
          const archive = await initial.export()
          if (this.saved) {
            const previous = this.saved.archive as typeof archive
            for (const [alias, service] of Object.entries(config.services)) {
              if (
                this.saved.config.services[alias]?.target === service.target &&
                previous.services[alias]
              )
                archive.services[alias] = previous.services[alias]
            }
          }
          await this.persist({
            owner: hash,
            config,
            archive,
            day: this.saved?.day ?? Math.floor(Date.now() / 86400000),
            requests: this.saved?.requests ?? 0,
          })
          await this.runtime?.dispose()
          this.runtime = undefined
        } finally {
          await initial.dispose()
        }
        // A reconfigured tunnel client must reconnect with the newly configured port mapping.
        this.disconnectAll()
        return { response: Response.json(provision(config, domain)) }
      }
      if (!this.saved) return { response: fail(404, "Unknown fleet") }
      if (!control[2] && request.method === "DELETE") {
        await this.ctx.storage.delete("fleet")
        this.saved = undefined
        this.disconnectAll()
        await this.runtime?.dispose().catch(() => {})
        this.runtime = undefined
        return { response: new Response(null, { status: 204 }) }
      }
      if (control[2] && request.method === "GET") return { response: this.connect(request) }
      if (!control[2] && request.method === "GET")
        return {
          response: Response.json({
            ...provision(this.saved.config, domain),
            config: this.saved.config,
          }),
        }
      return { response: fail(405, "Method not allowed") }
    }
    if (!this.saved) return { response: fail(404, "Unknown fleet") }
    const config = this.saved.config
    const label = url.hostname.slice(0, -(domain.length + 1))
    const tunnelHost = label.endsWith(`--${config.name}`)
      ? label.slice(0, -(config.name.length + 2))
      : undefined
    if (
      url.hostname !== `${config.name}.${domain}` &&
      (!tunnelHost || !Object.hasOwn(config.tunnels, tunnelHost))
    )
      return { response: fail(404, "Unknown fleet host") }
    if (!tunnelHost && url.pathname === "/")
      return {
        response: new Response(renderDashboard(config, url.origin), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          },
        }),
      }
    if (request.headers.has("upgrade"))
      return {
        response: fail(
          501,
          "Only HTTP tunneling is supported; WebSocket/TCP upgrades are unavailable",
        ),
      }
    const alias = tunnelHost ?? url.pathname.split("/")[1] ?? ""
    if (!Object.hasOwn(config.tunnels, alias) && !Object.hasOwn(config.services, alias))
      return { response: fail(404, "Unknown service") }
    const day = Math.floor(Date.now() / 86400000)
    const requests = (this.saved.day === day ? this.saved.requests : 0) + 1
    if (requests > 10_000) return { response: fail(429, "Daily fleet request quota exceeded") }
    const next = { ...this.saved, day, requests }
    if (Object.hasOwn(config.tunnels, alias)) {
      await this.persist(next)
      const path =
        (tunnelHost ? url.pathname : url.pathname.slice(alias.length + 1) || "/") + url.search
      return { response: this.forward(request, bytes, alias, path) }
    }
    let path: string
    try {
      path = new URL(
        decodeURIComponent(url.pathname.slice(alias.length + 1) || "/"),
        "https://service.invalid",
      ).pathname
    } catch {
      return { response: fail(400, "Malformed path") }
    }
    if (path.startsWith("/__admin") && hash !== this.saved.owner)
      return { response: fail(401, "Owner token required for emulator controls") }
    // Namespace cardinality and delayed faults are intentionally unavailable on the public host.
    if (path.startsWith("/__admin") && !["/__admin/health", "/__admin/state"].includes(path))
      return { response: fail(403, "This emulator control is disabled on public fleets") }
    const headers = new Headers(request.headers)
    for (const key of [...headers.keys()]) if (key.startsWith("x-mockingbird-")) headers.delete(key)
    headers.set("x-mockingbird-namespace", "default")
    const input = new Request(request.url, {
      method: request.method,
      headers,
      ...(bytes.length ? { body: bytes.slice().buffer } : {}),
    })
    const runtime = await this.getRuntime()
    const response = await mount({ fetch: (req) => runtime.fetch(alias, req) }, `/${alias}`).fetch(
      input,
    )
    const output = await readBody(response.body)
    const archive = await runtime.export()
    await this.persist({ ...next, archive })
    return {
      response: new Response(
        request.method === "HEAD" || [204, 205, 304].includes(response.status)
          ? null
          : output.slice().buffer,
        { status: response.status, headers: response.headers },
      ),
    }
  }
  private connect(request: Request): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return fail(426, "WebSocket upgrade required")
    if (this.ctx.getWebSockets().length) return fail(409, "A tunnel client is already connected")
    const Pair = (
      globalThis as unknown as { WebSocketPair: new () => { 0: WebSocket; 1: WebSocket } }
    ).WebSocketPair
    const pair = new Pair()
    this.ctx.acceptWebSocket(pair[1])
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit)
  }
  private forward(
    request: Request,
    bytes: Uint8Array,
    service: string,
    path: string,
  ): Promise<Response> | Response {
    const socket = this.ctx.getWebSockets()[0]
    if (!socket) return fail(503, "Local tunnel is disconnected")
    if (this.pending.size >= MAX_PENDING) return fail(429, "Too many pending tunnel requests")
    const id = crypto.randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(fail(504, "Local tunnel timed out")), TIMEOUT)
      const finish = (response: Response) => {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve(response)
      }
      this.pending.set(id, { socket, method: request.method, finish })
      const frame: TunnelRequest = {
        type: "request",
        id,
        service,
        method: request.method,
        path,
        headers: {
          ...cleanHeaders(request.headers),
          "x-forwarded-host": new URL(request.url).host,
          "x-forwarded-proto": "https",
        },
        body: bytes.length ? base64(bytes) : null,
      }
      try {
        socket.send(JSON.stringify(frame))
      } catch {
        finish(fail(503, "Local tunnel is disconnected"))
      }
    })
  }
  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    try {
      if (typeof message !== "string" || message.length > Math.ceil(MAX_BODY / 3) * 4 + 32_768)
        throw new Error("Invalid frame")
      const data = JSON.parse(message) as Record<string, unknown>
      if (data.type !== "response" || typeof data.id !== "string") throw new Error("Invalid frame")
      const pending = this.pending.get(data.id)
      if (!pending || pending.socket !== socket) return
      if (
        typeof data.status !== "number" ||
        !Number.isInteger(data.status) ||
        data.status < 200 ||
        data.status > 599 ||
        typeof data.body !== "string" ||
        !data.headers ||
        typeof data.headers !== "object" ||
        Array.isArray(data.headers)
      )
        throw new Error("Invalid response")
      const entries = Object.entries(data.headers)
      if (
        JSON.stringify(data.headers).length > 32_768 ||
        entries.length > 100 ||
        entries.some(([k, v]) => typeof v !== "string" || k.length + v.length > 8192)
      )
        throw new Error("Invalid headers")
      const bytes = unbase64(data.body)
      const headers = new Headers(cleanHeaders(new Headers(entries as [string, string][])))
      if (data.cookies !== undefined) {
        if (
          !Array.isArray(data.cookies) ||
          data.cookies.length > 32 ||
          JSON.stringify(data.cookies).length > 16384 ||
          data.cookies.some((cookie) => typeof cookie !== "string")
        )
          throw new Error("Invalid cookies")
        headers.delete("set-cookie")
        for (const cookie of data.cookies) headers.append("set-cookie", cookie)
      }
      pending.finish(
        new Response(
          pending.method === "HEAD" || [204, 205, 304].includes(data.status)
            ? null
            : bytes.slice().buffer,
          { status: data.status, headers },
        ),
      )
    } catch {
      this.webSocketClose(socket)
      socket.close(1008, "Invalid tunnel response")
    }
  }
  webSocketClose(socket: WebSocket): void {
    for (const pending of this.pending.values())
      if (pending.socket === socket) pending.finish(fail(503, "Local tunnel disconnected"))
  }
  webSocketError(socket: WebSocket): void {
    this.webSocketClose(socket)
  }
  private disconnectAll() {
    for (const socket of this.ctx.getWebSockets()) {
      this.webSocketClose(socket)
      socket.close(1000, "Fleet configuration updated")
    }
  }
}

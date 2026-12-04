import { createHash, randomBytes } from "node:crypto"
import type { EventEmitter } from "node:events"
import { appendFile, chmod, open, readFile, unlink } from "node:fs/promises"
import { resolve } from "node:path"
import WebSocket from "ws"
import { parse as parseYaml } from "yaml"

export type ExposeConfig = {
  version: 1
  name: string
  endpoint: string
  services: Record<string, { target: string }>
  tunnels: Record<string, { port: number }>
}
const label = /^(?!.*--)[a-z][a-z0-9-]{0,28}[a-z0-9]$|^[a-z]$/
const reserved = ["__proto__", "constructor", "prototype"]
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

export function parseExposeConfig(value: unknown): ExposeConfig {
  if (
    !object(value) ||
    value.version !== 1 ||
    typeof value.name !== "string" ||
    !label.test(value.name) ||
    reserved.includes(value.name) ||
    value.name === "api"
  )
    throw new Error("Expected version: 1 and name: a lowercase DNS label (1–30 characters, no --)")
  for (const key of Object.keys(value))
    if (!["version", "name", "endpoint", "services", "tunnels"].includes(key))
      throw new Error(`Unknown expose configuration key: ${key}`)
  if (typeof value.endpoint !== "string")
    throw new Error("endpoint: hosted fleet HTTPS origin is required")
  const endpoint = new URL(value.endpoint)
  if (
    (endpoint.protocol !== "https:" &&
      !(
        endpoint.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
      )) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error(
      "endpoint: must be an HTTPS origin (HTTP allowed only on loopback for development)",
    )
  const services: ExposeConfig["services"] = Object.create(null)
  const tunnels: ExposeConfig["tunnels"] = Object.create(null)
  for (const kind of ["services", "tunnels"] as const) {
    const entries = value[kind] ?? {}
    if (!object(entries)) throw new Error(`${kind}: expected a mapping`)
    for (const [name, entry] of Object.entries(entries)) {
      if (!label.test(name) || reserved.includes(name))
        throw new Error(`${kind}.${name}: invalid or reserved name`)
      if (!object(entry)) throw new Error(`${kind}.${name}: expected a mapping`)
      const key = kind === "services" ? "target" : "port"
      if (Object.keys(entry).some((field) => field !== key))
        throw new Error(`${kind}.${name}: only ${key} is supported`)
      if (kind === "services") {
        if (typeof entry.target !== "string" || !/^[a-z][a-z0-9-]*$/.test(entry.target))
          throw new Error(`services.${name}.target: expected emulator name`)
        services[name] = { target: entry.target }
      } else {
        if (
          typeof entry.port !== "number" ||
          !Number.isInteger(entry.port) ||
          entry.port < 1 ||
          entry.port > 65535
        )
          throw new Error(`tunnels.${name}.port: expected 1–65535`)
        tunnels[name] = { port: entry.port }
      }
    }
  }
  if (Object.keys(services).some((name) => name in tunnels))
    throw new Error("Service and tunnel names must be unique")
  if (Object.keys(services).length + Object.keys(tunnels).length > 8)
    throw new Error("A free fleet supports at most 8 services and tunnels")
  if (!Object.keys(services).length && !Object.keys(tunnels).length)
    throw new Error("Declare at least one emulator or tunnel")
  return { version: 1, name: value.name, endpoint: endpoint.origin, services, tunnels }
}

/** Credential stays outside the committed config. Never printed or sent to a fleet hostname. */
export async function exposeToken(config: ExposeConfig, directory: string): Promise<string> {
  const key = `MOCKINGBIRD_EXPOSE_${createHash("sha256").update(`${config.endpoint}/${config.name}`).digest("hex").slice(0, 24).toUpperCase()}`
  const file = resolve(directory, ".env.local")
  const lock = await open(`${file}.lock`, "wx", 0o600).catch(() => {
    throw new Error("Another expose command is saving credentials; retry after it finishes")
  })
  try {
    const existing =
      process.env[key] ??
      (
        await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return ""
          throw error
        })
      )
        .split(/\r?\n/)
        .find((line) => line.startsWith(`${key}=`))
        ?.slice(key.length + 1)
    if (existing) {
      if (!/^[a-f0-9]{64}$/.test(existing))
        throw new Error(`${key}: expected the saved fleet ownership credential`)
      return existing
    }
    const token = randomBytes(32).toString("hex")
    const ignorePath = resolve(directory, ".gitignore")
    const ignores = await readFile(ignorePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return ""
      throw error
    })
    if (!ignores.split(/\r?\n/).includes(".env.local"))
      await appendFile(ignorePath, "\n.env.local\n.env.local.lock\n")
    await appendFile(file, `\n${key}=${token}\n`, { mode: 0o600 })
    await chmod(file, 0o600)
    return token
  } finally {
    await lock.close()
    await unlink(`${file}.lock`)
  }
}

const MAX_BODY = 1024 * 1024
const forbiddenHeaders = new Set([
  "host",
  "connection",
  "upgrade",
  "transfer-encoding",
  "content-length",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
])
export type TunnelRequest = {
  type: "request"
  id: string
  service: string
  method: string
  path: string
  headers: Record<string, string>
  body: string | null
}
export type TunnelResponse = {
  cookies?: string[]
  type: "response"
  id: string
  status: number
  headers: Record<string, string>
  body: string
}
const failure = (id: string, status: number, message: string): TunnelResponse => ({
  type: "response",
  id,
  status,
  headers: { "content-type": "text/plain" },
  body: Buffer.from(message).toString("base64"),
})

export async function forwardLocalRequest(
  config: ExposeConfig,
  input: unknown,
  transport: typeof fetch = fetch,
): Promise<TunnelResponse> {
  if (!object(input) || input.type !== "request" || typeof input.id !== "string")
    throw new Error("Invalid tunnel message")
  const id = input.id
  if (typeof input.service !== "string" || !Object.hasOwn(config.tunnels, input.service))
    return failure(id, 404, "Unknown local service")
  if (
    typeof input.method !== "string" ||
    !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(input.method) ||
    typeof input.path !== "string" ||
    !input.path.startsWith("/") ||
    input.path.startsWith("//") ||
    input.path.includes("\\") ||
    !object(input.headers) ||
    !(input.body === null || typeof input.body === "string")
  )
    return failure(id, 400, "Invalid tunnel request")
  if (typeof input.body === "string" && input.body.length > Math.ceil(MAX_BODY / 3) * 4)
    return failure(id, 413, "Tunnel body exceeds 1 MiB")
  const body = typeof input.body === "string" ? Buffer.from(input.body, "base64") : undefined
  if (body && body.length > MAX_BODY) return failure(id, 413, "Tunnel body exceeds 1 MiB")
  const headers = new Headers()
  const connectionHeaders =
    typeof input.headers.connection === "string"
      ? input.headers.connection
          .toLowerCase()
          .split(",")
          .map((v) => v.trim())
      : []
  for (const [key, value] of Object.entries(input.headers))
    if (
      typeof value === "string" &&
      !forbiddenHeaders.has(key.toLowerCase()) &&
      !connectionHeaders.includes(key.toLowerCase())
    )
      headers.set(key, value)
  // Concatenation preserves a fixed loopback authority; redirects are never followed.
  const url = `http://127.0.0.1:${config.tunnels[input.service]?.port}${input.path}`
  try {
    const response = await transport(url, {
      method: input.method,
      headers,
      ...(body && !["GET", "HEAD"].includes(input.method) ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    })
    const chunks: Uint8Array[] = []
    let length = 0
    if (response.body) {
      const reader = response.body.getReader()
      try {
        while (true) {
          const part = await reader.read()
          if (part.done) break
          length += part.value.length
          if (length > MAX_BODY) {
            await reader.cancel()
            return failure(id, 502, "Local response exceeds 1 MiB")
          }
          chunks.push(part.value)
        }
      } finally {
        reader.releaseLock()
      }
    }
    const outputHeaders: Record<string, string> = {}
    for (const [key, value] of response.headers)
      if (!forbiddenHeaders.has(key) && key !== "content-encoding" && key !== "set-cookie")
        outputHeaders[key] = value
    return {
      type: "response",
      id,
      status: response.status,
      headers: outputHeaders,
      cookies: response.headers.getSetCookie(),
      body: Buffer.concat(chunks).toString("base64"),
    }
  } catch {
    return failure(id, 502, "Local service unavailable or timed out")
  }
}

/** Holds one authenticated socket; reconnects without re-provisioning or changing ownership. */
export async function runExpose(
  config: ExposeConfig,
  token: string,
  signal: AbortSignal,
  log: (message: string) => void = console.log,
  options: { prune?: boolean } = {},
): Promise<void> {
  const control = `${config.endpoint}/api/fleets/${config.name}`
  const { endpoint: _endpoint, ...declaration } = config
  const response = await fetch(`${control}${options.prune ? "?prune=true" : ""}`, {
    method: "PUT",
    redirect: "error",
    signal,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(declaration),
  })
  const result = (await response.json()) as {
    url?: string
    services?: Record<string, string>
    tunnels?: Record<string, string>
    error?: string | { message?: string }
  }
  if (!response.ok)
    throw new Error(
      (typeof result.error === "string" ? result.error : result.error?.message) ??
        `Provisioning failed (HTTP ${response.status})`,
    )
  log(`Fleet dashboard: ${result.url}`)
  for (const [name, url] of Object.entries({ ...result.services, ...result.tunnels }))
    log(`${name}: ${url}`)
  if (!Object.keys(config.tunnels).length) return
  log(
    "Local services are public while this command runs. Ctrl-C disconnects them; emulators stay hosted.",
  )
  let attempt = 0
  while (!signal.aborted) {
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`${control.replace(/^http/, "ws")}/tunnel`, {
        headers: { authorization: `Bearer ${token}` },
        maxPayload: 2 * MAX_BODY,
        handshakeTimeout: 15_000,
        followRedirects: false,
      })
      let active = 0
      const stop = () => {
        socket.terminate()
        resolve()
      }
      signal.addEventListener("abort", stop, { once: true })
      socket.on("open", () => {
        attempt = 0
        log("Local tunnels connected")
      })
      socket.on("message", (data) => {
        let message: unknown
        try {
          message = JSON.parse(data.toString())
        } catch {
          socket.close(1008, "Invalid message")
          return
        }
        if (active >= 16) {
          if (object(message) && typeof message.id === "string")
            socket.send(JSON.stringify(failure(message.id, 503, "Local tunnel at capacity")))
          return
        }
        active++
        void forwardLocalRequest(config, message)
          .then((reply) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply))
          })
          .catch(() => socket.close(1008, "Invalid request"))
          .finally(() => {
            active--
          })
      })
      socket.on("unexpected-response", (_request, reply) => {
        reply.resume()
        socket.terminate()
        reject(new Error(`Tunnel handshake refused (HTTP ${reply.statusCode})`))
      })
      socket.on("error", () => {})
      socket.on("close", () => {
        signal.removeEventListener("abort", stop)
        resolve()
      })
    })
    if (signal.aborted) break
    log("Tunnel disconnected; reconnecting…")
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5)))
      signal.addEventListener("abort", done, { once: true })
    })
  }
}

export async function exposeFile(file: string, options: { prune?: boolean } = {}): Promise<number> {
  const config = parseExposeConfig(parseYaml(await readFile(file, "utf8")))
  const token = await exposeToken(config, process.cwd())
  const abort = new AbortController()
  const stop = () => abort.abort()
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    await runExpose(config, token, abort.signal, console.log, options)
    return 0
  } finally {
    ;(process as EventEmitter).removeListener("SIGINT", stop)
    ;(process as EventEmitter).removeListener("SIGTERM", stop)
  }
}

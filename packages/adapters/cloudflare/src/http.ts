export const MAX_BODY = 1024 * 1024
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
export const fail = (status: number, message: string) =>
  Response.json({ error: message }, { status })
export async function readBody(
  body: ReadableStream<Uint8Array> | null,
  limit = MAX_BODY,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void reader.cancel().catch(() => {})
  }, 30_000)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (timedOut) throw new HttpError(408, "Body read timed out")
      if (done) break
      length += value.byteLength
      if (length > limit) {
        await reader.cancel()
        throw new HttpError(413, "Body limit exceeded")
      }
      chunks.push(value)
    }
  } finally {
    clearTimeout(timer)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}
export function base64(bytes: Uint8Array): string {
  let result = ""
  for (let i = 0; i < bytes.length; i += 8192)
    result += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(result)
}
export function unbase64(value: string): Uint8Array {
  if (value.length > Math.ceil(MAX_BODY / 3) * 4)
    throw new HttpError(413, "Tunnel response too large")
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
  if (bytes.length > MAX_BODY) throw new HttpError(413, "Tunnel response too large")
  return bytes
}
const hop = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "host",
  "content-length",
])
export function cleanHeaders(input: Headers): Record<string, string> {
  const excluded = new Set([
    ...hop,
    ...(input.get("connection") ?? "")
      .toLowerCase()
      .split(",")
      .map((v) => v.trim()),
  ])
  return Object.fromEntries(
    [...input].filter(
      ([key]) => !excluded.has(key) && !key.startsWith("cf-") && !key.startsWith("x-mockingbird-"),
    ),
  )
}
export async function ownerHash(request: Request): Promise<string | undefined> {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "")?.[1]
  if (!token) return undefined
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
}

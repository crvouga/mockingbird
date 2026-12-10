/**
 * PostgreSQL frontend/backend protocol 3.0 framing, as PgBouncer sees it: the untyped startup
 * packets (StartupMessage, SSLRequest, GSSENCRequest, CancelRequest) and the typed messages
 * (one type byte, an Int32 length that counts itself, then the body). Pure and portable: no
 * `node:` imports, so the codec bundles anywhere.
 *
 * https://www.postgresql.org/docs/current/protocol-message-formats.html
 */

export const PROTOCOL_VERSION_3 = 196608
export const SSL_REQUEST_CODE = 80877103
export const GSSENC_REQUEST_CODE = 80877104
export const CANCEL_REQUEST_CODE = 80877102

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A startup-phase packet: no type byte. */
export type StartupPacket =
  | { kind: "ssl" }
  | { kind: "gssenc" }
  | { kind: "cancel"; pid: number; secret: number }
  | { kind: "startup"; version: number; params: Record<string, string> }
  | { kind: "unknown"; code: number }

/** A typed message, with its full raw bytes kept for verbatim forwarding. */
export type Message = { type: string; body: Uint8Array; raw: Uint8Array }

/** Accumulates bytes from a socket and yields complete frames. */
export class FrameReader {
  private buffer = new Uint8Array(0)

  push(chunk: Uint8Array): void {
    if (this.buffer.length === 0) {
      this.buffer = new Uint8Array(chunk)
      return
    }
    const next = new Uint8Array(this.buffer.length + chunk.length)
    next.set(this.buffer)
    next.set(chunk, this.buffer.length)
    this.buffer = next
  }

  get buffered(): number {
    return this.buffer.length
  }

  /** The next startup-phase packet, or undefined until it has fully arrived. */
  readStartup(): StartupPacket | undefined {
    if (this.buffer.length < 8) return undefined
    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.length)
    const length = view.getInt32(0)
    if (length < 8 || length > 10_000) throw new ProtocolError("invalid startup packet length")
    if (this.buffer.length < length) return undefined
    const code = view.getInt32(4)
    const body = this.buffer.subarray(8, length)
    this.buffer = this.buffer.subarray(length)
    if (code === SSL_REQUEST_CODE) return { kind: "ssl" }
    if (code === GSSENC_REQUEST_CODE) return { kind: "gssenc" }
    if (code === CANCEL_REQUEST_CODE) {
      if (body.length < 8) throw new ProtocolError("invalid cancel request")
      const cancel = new DataView(body.buffer, body.byteOffset, body.length)
      return { kind: "cancel", pid: cancel.getInt32(0), secret: cancel.getInt32(4) }
    }
    if (code >>> 16 !== 3) return { kind: "unknown", code }
    const params: Record<string, string> = {}
    const fields = decoder.decode(body).split("\0")
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const key = fields[i]
      if (key === undefined || key === "") break
      params[key] = fields[i + 1] ?? ""
    }
    return { kind: "startup", version: code, params }
  }

  /** The next typed message, or undefined until it has fully arrived. */
  readMessage(): Message | undefined {
    if (this.buffer.length < 5) return undefined
    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.length)
    const length = view.getInt32(1)
    if (length < 4) throw new ProtocolError("invalid message length")
    const total = length + 1
    if (this.buffer.length < total) return undefined
    const raw = this.buffer.slice(0, total)
    this.buffer = this.buffer.subarray(total)
    return { type: String.fromCharCode(raw[0] ?? 0), body: raw.subarray(5), raw }
  }
}

export class ProtocolError extends Error {}

/** One typed message: type byte, Int32 length, body. */
export const message = (type: string, ...parts: Uint8Array[]): Uint8Array => {
  const size = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(5 + size)
  out[0] = type.charCodeAt(0)
  new DataView(out.buffer).setInt32(1, size + 4)
  let offset = 5
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export const cstring = (value: string): Uint8Array => encoder.encode(`${value}\0`)
export const utf8 = (value: string): Uint8Array => encoder.encode(value)
export const int32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setInt32(0, value)
  return out
}

export const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Read a NUL-terminated string at `offset`; returns the value and the offset after the NUL. */
export const readCString = (bytes: Uint8Array, offset: number): [string, number] => {
  let end = offset
  while (end < bytes.length && bytes[end] !== 0) end++
  return [decoder.decode(bytes.subarray(offset, end)), end + 1]
}

export const decodeText = (bytes: Uint8Array): string => decoder.decode(bytes)

// Frontend messages the proxy writes itself (to the upstream server).

export const startupMessage = (params: Record<string, string>): Uint8Array => {
  const body = concat([
    int32(PROTOCOL_VERSION_3),
    ...Object.entries(params).flatMap(([k, v]) => [cstring(k), cstring(v)]),
    new Uint8Array([0]),
  ])
  return concat([int32(body.length + 4), body])
}

export const cancelRequest = (pid: number, secret: number): Uint8Array =>
  concat([int32(16), int32(CANCEL_REQUEST_CODE), int32(pid), int32(secret)])

export const passwordMessage = (password: string): Uint8Array => message("p", cstring(password))

export const saslInitialResponse = (mechanism: string, data: string): Uint8Array => {
  const payload = utf8(data)
  return message("p", cstring(mechanism), int32(payload.length), payload)
}

export const saslResponse = (data: string): Uint8Array => message("p", utf8(data))

// Backend messages the proxy writes itself (to the client).

export const authenticationOk = (): Uint8Array => message("R", int32(0))
export const authenticationCleartext = (): Uint8Array => message("R", int32(3))
export const authenticationMd5 = (salt: Uint8Array): Uint8Array => message("R", int32(5), salt)
export const authenticationSasl = (mechanisms: string[]): Uint8Array =>
  message("R", int32(10), ...mechanisms.map(cstring), new Uint8Array([0]))
export const authenticationSaslContinue = (data: string): Uint8Array =>
  message("R", int32(11), utf8(data))
export const authenticationSaslFinal = (data: string): Uint8Array =>
  message("R", int32(12), utf8(data))
export const parameterStatus = (name: string, value: string): Uint8Array =>
  message("S", cstring(name), cstring(value))
export const backendKeyData = (pid: number, secret: number): Uint8Array =>
  message("K", int32(pid), int32(secret))
export const readyForQuery = (status: "I" | "T" | "E"): Uint8Array => message("Z", utf8(status))

export type Severity = "ERROR" | "FATAL"

/** ErrorResponse with severity, SQLSTATE and message. */
export const errorResponse = (severity: Severity, code: string, text: string): Uint8Array =>
  message(
    "E",
    cstring(`S${severity}`),
    cstring(`V${severity}`),
    cstring(`C${code}`),
    cstring(`M${text}`),
    new Uint8Array([0]),
  )

/** The fields of an ErrorResponse or NoticeResponse body, keyed by field code. */
export const parseFields = (body: Uint8Array): Record<string, string> => {
  const fields: Record<string, string> = {}
  let offset = 0
  while (offset < body.length && body[offset] !== 0) {
    const code = String.fromCharCode(body[offset] ?? 0)
    const [value, next] = readCString(body, offset + 1)
    fields[code] = value
    offset = next
  }
  return fields
}

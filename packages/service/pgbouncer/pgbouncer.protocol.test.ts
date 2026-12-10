import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { md5Password } from "./src/auth.ts"
import {
  CANCEL_REQUEST_CODE,
  cancelRequest,
  errorResponse,
  FrameReader,
  parseFields,
  startupMessage,
} from "./src/protocol.ts"

describe("wire codec", () => {
  test("frames split across chunks are reassembled, and several in one chunk are split", () => {
    const reader = new FrameReader()
    const startup = startupMessage({ user: "app", database: "db" })
    reader.push(startup.subarray(0, 3))
    expect(reader.readStartup()).toBeUndefined()
    reader.push(startup.subarray(3))
    expect(reader.readStartup()).toEqual({
      kind: "startup",
      version: 196608,
      params: { user: "app", database: "db" },
    })
    const error = errorResponse("FATAL", "08P01", "boom")
    const both = new Uint8Array([...error, ...error])
    reader.push(both.subarray(0, 7))
    expect(reader.readMessage()).toBeUndefined()
    reader.push(both.subarray(7))
    const first = reader.readMessage()
    expect(first?.type).toBe("E")
    expect(parseFields(first?.body ?? new Uint8Array())).toEqual({
      S: "FATAL",
      V: "FATAL",
      C: "08P01",
      M: "boom",
    })
    expect(reader.readMessage()?.type).toBe("E")
    expect(reader.readMessage()).toBeUndefined()
  })

  test("CancelRequest round-trips", () => {
    const reader = new FrameReader()
    reader.push(cancelRequest(1234, -5))
    expect(reader.readStartup()).toEqual({ kind: "cancel", pid: 1234, secret: -5 })
    expect(CANCEL_REQUEST_CODE).toBe(80877102)
  })

  test("MD5 password hashing matches PostgreSQL's md5(md5(password || user) || salt)", () => {
    // PostgreSQL stores md5("postgres" || "postgres") as md53175bce1d3201d16594cebf9d7eb3f9d.
    const salt = new Uint8Array([1, 2, 3, 4])
    const inner = "3175bce1d3201d16594cebf9d7eb3f9d"
    const expected = createHash("md5")
      .update(Buffer.concat([Buffer.from(inner), Buffer.from(salt)]))
      .digest("hex")
    expect(md5Password("postgres", "postgres", salt)).toBe(`md5${expected}`)
  })
})

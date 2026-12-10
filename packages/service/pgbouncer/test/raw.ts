/**
 * A raw PostgreSQL v3 frontend over a TCP socket, for the behaviors `pg` cannot drive
 * (pipelined Queries, a PasswordMessage and Query in one segment, odd startup packets).
 */
import { connect, type Socket } from "node:net"
import { md5Password } from "../src/auth.ts"
import {
  cancelRequest,
  cstring,
  FrameReader,
  type Message,
  message,
  parseFields,
  passwordMessage,
  startupMessage,
} from "../src/protocol.ts"

export type RawResult = { type: string; text?: string; fields?: Record<string, string> }

export class RawClient {
  readonly reader = new FrameReader()
  readonly received: Message[] = []
  closed = false
  private waiters: (() => void)[] = []

  private constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.reader.push(chunk)
      for (let msg = this.reader.readMessage(); msg; msg = this.reader.readMessage()) {
        this.received.push(msg)
      }
      this.wake()
    })
    socket.on("close", () => {
      this.closed = true
      this.wake()
    })
    socket.on("error", () => {})
  }

  private wake(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter()
  }

  static open(port: number): Promise<RawClient> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port })
      socket.once("connect", () => resolve(new RawClient(socket)))
      socket.once("error", reject)
    })
  }

  /** Read one raw byte (the SSLRequest answer). */
  readByte(): Promise<string> {
    return new Promise((resolve) => {
      this.socket.removeAllListeners("data")
      this.socket.once("data", (chunk: Buffer) => resolve(String.fromCharCode(chunk[0] ?? 0)))
    })
  }

  send(...frames: Uint8Array[]): void {
    this.socket.write(Buffer.concat(frames.map((frame) => Buffer.from(frame))))
  }

  /** Wait until `predicate` holds over the received messages (or the socket closes). */
  async until(predicate: (messages: Message[]) => boolean, timeoutMs = 5000): Promise<Message[]> {
    const deadline = Date.now() + timeoutMs
    while (!predicate(this.received)) {
      if (this.closed) return this.received
      if (Date.now() > deadline) throw new Error("timed out waiting for server messages")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50)
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    return this.received
  }

  readyCount(): number {
    return this.received.filter((m) => m.type === "Z").length
  }

  /** Wait for the n-th ReadyForQuery overall. */
  untilReady(count: number): Promise<Message[]> {
    return this.until(() => this.readyCount() >= count)
  }

  errors(): Record<string, string>[] {
    return this.received.filter((m) => m.type === "E").map((m) => parseFields(m.body))
  }

  /** DataRow first-column texts, in order. */
  rows(): string[] {
    return this.received
      .filter((m) => m.type === "D")
      .map((m) => {
        const view = new DataView(m.body.buffer, m.body.byteOffset, m.body.length)
        const length = view.getInt32(2)
        return length < 0 ? "" : Buffer.from(m.body.subarray(6, 6 + length)).toString("utf8")
      })
  }

  close(): void {
    this.socket.destroy()
  }
}

export const query = (sql: string): Uint8Array => message("Q", cstring(sql))
export const terminate = (): Uint8Array => message("X")
export { cancelRequest, md5Password, passwordMessage, startupMessage }

/** Startup + MD5 login; resolves after the first ReadyForQuery. */
export const login = async (
  port: number,
  user: string,
  password: string,
  database = "postgres",
): Promise<RawClient> => {
  const client = await RawClient.open(port)
  client.send(startupMessage({ user, database }))
  const [challenge] = await client.until((m) => m.length > 0)
  if (challenge?.type !== "R") throw new Error(`expected an auth request, got ${challenge?.type}`)
  client.send(passwordMessage(md5Password(user, password, challenge.body.subarray(4, 8))))
  await client.untilReady(1)
  return client
}

/** One client of a wire protocol, as byte streams. */
export type FleetConnection = {
  /** Bytes from the client. Its end is the client hanging up. */
  readable: ReadableStream<Uint8Array>
  /** Bytes to the client. */
  writable: WritableStream<Uint8Array>
}

type Socket = {
  binaryType?: string
  send(data: Uint8Array<ArrayBuffer>): void
  close(code?: number, reason?: string): void
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void
  addEventListener(type: "close" | "error", listener: () => void): void
}

/** An open WebSocket as a {@link FleetConnection}: how TCP reaches a host that only takes HTTP. */
export function webSocketConnection(socket: Socket): FleetConnection {
  let open = true
  const close = (code: number, reason: string) => {
    try {
      socket.close(code, reason)
    } catch {
      // Already closed.
    }
  }
  try {
    socket.binaryType = "arraybuffer"
  } catch {
    // Some runtimes only ever deliver ArrayBuffers.
  }
  return {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        const end = () => {
          if (open) controller.close()
          open = false
        }
        socket.addEventListener("message", ({ data }) => {
          if (!open) return
          if (typeof data === "string") controller.enqueue(new TextEncoder().encode(data))
          else if (data instanceof ArrayBuffer) controller.enqueue(new Uint8Array(data))
          else close(1003, "send binary messages")
        })
        socket.addEventListener("close", end)
        socket.addEventListener("error", end)
      },
      cancel() {
        open = false
        close(1000, "")
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write: (bytes) => socket.send(bytes as Uint8Array<ArrayBuffer>),
      close: () => close(1000, ""),
      abort: () => close(1011, "the emulator closed the connection"),
    }),
  }
}

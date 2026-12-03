/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/mockingbird-adapter-node"
import { createRuntime, type SinchRuntimeOptions } from "./runtime.js"
import { parseSettings } from "./settings.js"

export const DEFAULT_PORT = 8829

export type SinchServerOptions = SinchRuntimeOptions & { port?: number; host?: string }
export type SinchServer = Listening & { runtime: ReturnType<typeof createRuntime> }

export async function createServer(options: SinchServerOptions = {}): Promise<SinchServer> {
  const { port = 0, host, ...runtimeOptions } = options
  const runtime = createRuntime(runtimeOptions)
  return { ...(await listen(runtime, { port, ...(host === undefined ? {} : { host }) })), runtime }
}

export const serveTarget: ServeTarget = {
  name: "sinch",
  defaultPort: DEFAULT_PORT,
  parseSettings,
  create: (_values, common) => {
    const { adminPrefix, adminKey, adminControls, seed, onLog, settings } = common
    return createRuntime({
      ...(adminPrefix !== undefined && { adminPrefix }),
      ...(adminKey !== undefined && { adminKey }),
      ...(adminControls && { adminControls }),
      ...(seed !== undefined && { seed }),
      ...(onLog && { onLog }),
      ...(settings && { settings: parseSettings(settings) }),
    })
  },
}

/** Minimal structural Cloudflare interfaces: the runtime stays testable without vendor globals. */
export interface DurableStorage {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
}
export interface FleetState {
  storage: DurableStorage
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
  acceptWebSocket(socket: WebSocket): void
  getWebSockets(): WebSocket[]
}
export interface WorkerEnv {
  FLEET_DOMAIN: string
  FLEETS: {
    idFromName(name: string): unknown
    get(id: unknown): { fetch(request: Request): Promise<Response> }
  }
  CLAIMS_BY_IP: { limit(input: { key: string }): Promise<{ success: boolean }> }
  CLAIMS_GLOBAL: { limit(input: { key: string }): Promise<{ success: boolean }> }
}
export type TunnelRequest = {
  type: "request"
  id: string
  service: string
  method: string
  path: string
  headers: Record<string, string>
  body: string | null
}

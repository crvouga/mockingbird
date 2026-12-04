export const SUPPORTED_TARGETS = [
  "resend",
  "support",
  "tavily",
  "stripe",
  "twilio",
  "s3",
  "github",
] as const
export type FleetConfig = {
  version: 1
  name: string
  services: Record<string, { target: string }>
  tunnels: Record<string, { port: number }>
}
// '--' is reserved for alias--fleet tunnel hostnames. Combined labels fit DNS's 63 bytes.
export const validLabel = (value: string): boolean =>
  /^[a-z][a-z0-9-]{0,29}$/.test(value) &&
  !value.endsWith("-") &&
  !value.includes("--") &&
  !["__proto__", "constructor", "prototype"].includes(value)
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export function parseConfig(value: unknown): FleetConfig {
  if (
    !record(value) ||
    value.version !== 1 ||
    typeof value.name !== "string" ||
    !validLabel(value.name) ||
    !record(value.services) ||
    (value.tunnels !== undefined && !record(value.tunnels)) ||
    Object.keys(value).some((key) => !["version", "name", "services", "tunnels"].includes(key))
  )
    throw new Error("Expected version 1, a DNS name (1–30 characters), services and tunnels")
  const services: FleetConfig["services"] = {}
  const tunnels: FleetConfig["tunnels"] = {}
  const entries = [...Object.keys(value.services), ...Object.keys(value.tunnels ?? {})]
  if (
    !entries.length ||
    entries.length > 8 ||
    new Set(entries).size !== entries.length ||
    entries.some((key) => !validLabel(key))
  )
    throw new Error("Use 1–8 distinct service/tunnel aliases (DNS labels, no --)")
  for (const [alias, item] of Object.entries(value.services)) {
    if (
      !record(item) ||
      Object.keys(item).length !== 1 ||
      typeof item.target !== "string" ||
      !(SUPPORTED_TARGETS as readonly string[]).includes(item.target)
    )
      throw new Error(`Unsupported target; choose ${SUPPORTED_TARGETS.join(", ")}`)
    services[alias] = { target: item.target }
  }
  for (const [alias, item] of Object.entries(value.tunnels ?? {})) {
    if (
      !record(item) ||
      Object.keys(item).length !== 1 ||
      typeof item.port !== "number" ||
      !Number.isInteger(item.port) ||
      item.port < 1 ||
      item.port > 65535
    )
      throw new Error("Tunnel ports must be integers between 1 and 65535")
    tunnels[alias] = { port: item.port }
  }
  return { version: 1, name: value.name, services, tunnels }
}
export const provision = (config: FleetConfig, domain: string) => {
  const url = `https://${config.name}.${domain}`
  return {
    name: config.name,
    url,
    services: Object.fromEntries(
      Object.keys(config.services).map((alias) => [alias, `${url}/${alias}`]),
    ),
    tunnels: Object.fromEntries(
      Object.keys(config.tunnels).map((alias) => [
        alias,
        `https://${alias}--${config.name}.${domain}`,
      ]),
    ),
  }
}

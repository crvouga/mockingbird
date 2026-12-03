import { fromBase64 } from "@crvouga/mockingbird-service"

export type Settings = {
  applicationKey: string
  applicationSecret: string
  keyId: string
  keySecret: string
  callbackUrl?: string
}

export const defaults: Settings = {
  applicationKey: "sinch-app",
  applicationSecret: "c2luY2gtaW5zZWN1cmUtdGVzdC1vbmx5",
  keyId: "sinch-key",
  keySecret: "sinch-test-only",
}

export const parseSettings = (raw: Record<string, unknown>): Settings => {
  const settings = { ...defaults }
  for (const key of ["applicationKey", "applicationSecret", "keyId", "keySecret"] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== "string" || value.length === 0)
      throw new Error(`sinch settings.${key} must be a nonempty string`)
    settings[key] = value
  }
  for (const key of ["applicationKey", "keyId"] as const) {
    if (/[:\s]/.test(settings[key]))
      throw new Error(`sinch settings.${key} must not contain colons or whitespace`)
  }
  try {
    if (fromBase64(settings.applicationSecret).length === 0) throw new Error()
  } catch {
    throw new Error("sinch settings.applicationSecret must be nonempty Base64")
  }
  if (raw.callbackUrl !== undefined) {
    const url = typeof raw.callbackUrl === "string" ? URL.parse(raw.callbackUrl) : null
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new Error("sinch settings.callbackUrl must be an HTTP(S) URL without credentials")
    settings.callbackUrl = url.href
  }
  return settings
}

export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
export const usNumber = (value: unknown): value is string =>
  typeof value === "string" && /^\+1\d{10}$/.test(value)

export type CodeType = "Numeric" | "Alpha" | "Alphanumeric"
export const codeType = (value: unknown): value is CodeType =>
  value === "Numeric" || value === "Alpha" || value === "Alphanumeric"

export function expiryMs(value: unknown): number {
  if (typeof value !== "string" || !/^\d{2}:[0-5]\d:[0-5]\d$/.test(value)) return 0
  const [hours = 0, minutes = 0, seconds = 0] = value.split(":").map(Number)
  return (hours * 3600 + minutes * 60 + seconds) * 1000
}

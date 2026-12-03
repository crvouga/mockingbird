import { CredentialError } from "@crvouga/mockingbird-credentials"
import { type InstalledParity, installedParity } from "@crvouga/mockingbird-parity"
import { elevenLabsCredentialFields, elevenLabsParityOptions } from "./parity-options.js"

export const runParity: InstalledParity = async ({ env, includeUnsafe, seed }) => {
  try {
    const options = await elevenLabsParityOptions(env, includeUnsafe)
    const url = new URL(options.real.baseUrl)
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
    )
      return { status: "error" }
    const redact = options.redact
    const key = env.ELEVENLABS_API_KEY?.trim()
    return installedParity({
      ...options,
      ...(seed === undefined ? {} : { seed }),
      real: {
        ...options.real,
        fetch: (request) => fetch(request, { redirect: "error" }),
      },
      redact: (text) => {
        // Even short credential values are removed from a consumer report.
        const redacted = redact?.(text) ?? "<redacted>"
        return key && key.length < 4 ? redacted.replaceAll(key, "<redacted>") : redacted
      },
    })
  } catch (error) {
    if (error instanceof CredentialError)
      return { status: "credentials", variables: Object.values(elevenLabsCredentialFields) }
    return { status: "error" }
  }
}

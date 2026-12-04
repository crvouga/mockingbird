import { createFleet, type InProcessService } from "@crvouga/mockingbird-fleet/in-process"
import { createRuntime as github } from "@crvouga/mockingbird-service-github"
import { createRuntime as resend } from "@crvouga/mockingbird-service-resend"
import { createRuntime as s3 } from "@crvouga/mockingbird-service-s3"
import { createRuntime as stripe } from "@crvouga/mockingbird-service-stripe"
import { createRuntime as support } from "@crvouga/mockingbird-service-support"
import { createRuntime as tavily } from "@crvouga/mockingbird-service-tavily"
import { createRuntime as twilio } from "@crvouga/mockingbird-service-twilio"
import type { FleetConfig } from "./config.js"

export const denyOutbound = (async () => {
  throw new Error("Outbound emulator networking is disabled in public fleets")
}) as unknown as typeof fetch
export function createHostedRuntime(config: FleetConfig) {
  const services: Record<string, InProcessService> = {}
  for (const [alias, { target }] of Object.entries(config.services)) {
    services[alias] = {
      version: "0.0.0-development",
      target,
      create: () => {
        if (target === "resend") return resend({ webhooks: { url: "", fetch: denyOutbound } })
        if (target === "stripe") return stripe({ webhooks: { fetch: denyOutbound } })
        if (target === "s3") return s3({ webhooks: { fetch: denyOutbound } })
        if (target === "twilio") return twilio({ fetch: denyOutbound })
        if (target === "github") return github()
        if (target === "support") return support()
        if (target === "tavily") return tavily()
        throw new Error("Unsupported service")
      },
    }
  }
  return createFleet({ services, fetch: denyOutbound })
}
export type HostedRuntime = ReturnType<typeof createHostedRuntime>

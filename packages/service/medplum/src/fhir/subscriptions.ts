import { Collection } from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import {
  type BackgroundJobInteraction,
  getExtensionValue,
  resourceMatchesSubscriptionCriteria,
  stringify,
} from "@medplum/core"
import type { Resource, Subscription } from "@medplum/fhirtypes"
import { uuidFrom } from "../ids.js"
import type { FhirStore } from "./store.js"

export type Delivery = {
  subscription: Subscription
  resource: Resource
  interaction: BackgroundJobInteraction
}

const extensionBase = "https://medplum.com/fhir/StructureDefinition/subscription-"
const maxAttemptsUrl = `${extensionBase}max-attempts`

export const validSubscriptionAttempts = (subscription: Subscription): boolean =>
  (subscription.extension ?? []).every(
    ({ url, valueInteger }) =>
      url !== maxAttemptsUrl ||
      (typeof valueInteger === "number" &&
        Number.isInteger(valueInteger) &&
        valueInteger >= 1 &&
        valueInteger <= 18),
  )

type Attempt = { at: number; status: number | null; success: boolean }

type PendingDelivery = Delivery & {
  attempts?: Attempt[]
  nextAttemptAt?: number
}

type DeliveryReport = {
  id: string
  subscriptionId: string
  attempts: Attempt[]
  nextAttemptAt: number | null
}

type Claim = { id: string; delivery: PendingDelivery }

// API instances sharing a store also share in-flight ownership, without persisting a lease.
const claimsByStore = new WeakMap<SqliteClient, Map<string, Map<string, Claim>>>()

const succeeded = (subscription: Subscription, status: number): boolean => {
  const defaultSuccess = status >= 200 && status < 300
  const codes = getExtensionValue(subscription, `${extensionBase}success-codes`)
  if (typeof codes !== "string" || !codes) return defaultSuccess
  const ranges = codes.replaceAll(" ", "").split(",")
  if (ranges.some((range) => !/^\d{3}(-\d{3})?$/.test(range))) return defaultSuccess
  return ranges.some((range) => {
    const [lower, upper = lower] = range.split("-")
    return status >= Number(lower) && status <= Number(upper)
  })
}

const retryDelay = (id: string, attempt: number): number => {
  // Message ids already incorporate the emulator seed.
  const sample = Number.parseInt(uuidFrom(`webhook/${id}/${attempt}`).slice(0, 8), 16) / 0xffffffff
  return Math.round(Math.min(20_000 * 2 ** (attempt - 1) * (0.9 + 0.2 * sample), 28_800_000))
}

/** A transactional outbox: rolled-back FHIR versions never reach an external endpoint. */
export class RestHookSubscriptions {
  private readonly outbox: Collection<PendingDelivery>
  private readonly history: Collection<DeliveryReport>
  private readonly claims: Map<string, Claim>
  private timer: ReturnType<typeof setTimeout> | undefined

  /** `runBot` takes deliveries whose endpoint is `Bot/<id>`, with the headers a hook would get. */
  constructor(
    private readonly store: FhirStore,
    private readonly now: () => number,
    private readonly runBot: (
      delivery: Delivery & { headers: Record<string, string> },
    ) => Promise<void>,
  ) {
    this.outbox = new Collection(store.sqlite, store.namespace, "medplum:rest-hooks")
    this.history = new Collection(store.sqlite, store.namespace, "medplum:rest-hook-history")
    const namespaces = claimsByStore.get(store.sqlite) ?? new Map<string, Map<string, Claim>>()
    this.claims = namespaces.get(store.namespace) ?? new Map<string, Claim>()
    namespaces.set(store.namespace, this.claims)
    claimsByStore.set(store.sqlite, namespaces)
  }

  async enqueue(
    resource: Resource,
    previous: Resource | undefined,
    interaction: BackgroundJobInteraction,
  ): Promise<void> {
    if (resource.resourceType === "AuditEvent") return
    const projectId = resource.meta?.project
    for (const row of this.store
      .rows("Subscription")
      .filter(
        (row) =>
          !row.deleted &&
          row.projectId === projectId &&
          (row.content as Subscription | undefined)?.status === "active",
      )
      .slice(0, 1000)) {
      const subscription = row.content as Subscription
      if (
        subscription.status !== "active" ||
        subscription.channel?.type !== "rest-hook" ||
        !subscription.channel.endpoint
      )
        continue
      let matches = false
      try {
        matches = await resourceMatchesSubscriptionCriteria({
          resource,
          subscription,
          context: { interaction },
          getPreviousResource: async () => previous,
        })
      } catch {
        // A malformed criterion on an unrelated subscription must not fail a FHIR write.
      }
      if (!matches) continue
      const id = `${subscription.id}/${resource.resourceType}/${resource.id}/${resource.meta?.versionId}`
      this.outbox.insert(id, { subscription, resource, interaction })
    }
  }

  private report(
    id: string,
    delivery: PendingDelivery,
    nextAttemptAt: number | null,
  ): DeliveryReport {
    return {
      id,
      subscriptionId: delivery.subscription.id as string,
      attempts: delivery.attempts ?? [],
      nextAttemptAt,
    }
  }

  reports(): DeliveryReport[] {
    return [
      ...this.history.list({ order: "oldest" }).map(({ value }) => value),
      ...this.outbox
        .list({ order: "oldest" })
        .filter(({ value }) => !value.subscription.channel.endpoint?.startsWith("Bot/"))
        .map(({ id, value }) => this.report(id, value, value.nextAttemptAt ?? null)),
    ]
  }

  reset(): void {
    clearTimeout(this.timer)
    this.claims.clear()
  }

  /** Claim under the namespace lock, then release it before calling any receiver. */
  take(force = false): Claim[] {
    const now = this.now()
    const claims: Claim[] = []
    for (const { id, value: delivery } of this.outbox.list({ order: "oldest" })) {
      if (this.claims.has(id) || (!force && (delivery.nextAttemptAt ?? now) > now)) continue
      if (delivery.attempts?.length) {
        const row = this.store.get("Subscription", delivery.subscription.id as string)
        const subscription = row?.content as Subscription | undefined
        if (
          row?.deleted ||
          subscription?.status !== "active" ||
          subscription.channel?.type !== "rest-hook"
        ) {
          this.complete(id, delivery)
          continue
        }
      }
      const claim = { id, delivery }
      this.claims.set(id, claim)
      claims.push(claim)
    }
    return claims
  }

  private complete(id: string, delivery: PendingDelivery): void {
    this.store.sqlite.transaction(() => {
      this.outbox.delete(id)
      this.history.insert(id, this.report(id, delivery, null))
    })
  }

  async drain(force = false): Promise<void> {
    do {
      const claims = await this.store.exclusively(async () => this.take(force))
      if (!claims.length) break
      await this.deliver(claims)
    } while (force)
    this.schedule()
  }

  private schedule(): void {
    clearTimeout(this.timer)
    let next = Infinity
    for (const { id, value } of this.outbox.list()) {
      if (!this.claims.has(id)) next = Math.min(next, value.nextAttemptAt ?? this.now())
    }
    if (!Number.isFinite(next)) return
    this.timer = setTimeout(
      () => {
        void this.drain().catch(() => {})
      },
      Math.max(0, Math.min(next - this.now(), 28_800_000)),
    )
    this.timer?.unref?.()
  }

  async deliver(claims: Claim[]): Promise<void> {
    await Promise.all(
      claims.map(async (claim) => {
        const { id, delivery } = claim
        const at = this.now()
        const status = await this.send(delivery)
        await this.store.exclusively(async () => {
          if (this.claims.get(id) !== claim) return
          this.claims.delete(id)
          const current = this.outbox.get(id)
          if (!current || current.attempts?.length !== delivery.attempts?.length) return
          if (delivery.subscription.channel.endpoint?.startsWith("Bot/")) {
            this.outbox.delete(id)
            return
          }
          const success = status !== null && succeeded(delivery.subscription, status)
          const attempts = [...(delivery.attempts ?? []), { at, status, success }]
          const maxAttempts = getExtensionValue(delivery.subscription, maxAttemptsUrl)
          const limit =
            typeof maxAttempts === "number" && maxAttempts >= 1 && maxAttempts <= 18
              ? maxAttempts
              : 4
          if (success || attempts.length >= limit) {
            this.complete(id, { ...delivery, attempts })
          } else {
            this.outbox.update(id, {
              ...delivery,
              attempts,
              nextAttemptAt: this.now() + retryDelay(id, attempts.length),
            })
          }
        })
      }),
    )
    this.schedule()
  }

  private async send({ subscription, resource, interaction }: Delivery): Promise<number | null> {
    try {
      const body = interaction === "delete" ? "{}" : stringify(resource)
      const headers = new Headers({
        "Content-Type": "application/fhir+json",
        "X-Medplum-Subscription": subscription.id as string,
        "X-Medplum-Interaction": interaction,
      })
      if (interaction === "delete")
        headers.set("X-Medplum-Deleted-Resource", `${resource.resourceType}/${resource.id}`)
      for (const header of subscription.channel.header ?? []) {
        const colon = header.indexOf(":")
        if (colon > 0) headers.set(header.slice(0, colon).trim(), header.slice(colon + 1).trim())
      }
      const secret =
        getExtensionValue(
          subscription,
          "https://www.medplum.com/fhir/StructureDefinition/subscription-secret",
        ) ||
        getExtensionValue(
          subscription,
          "https://www.medplum.com/fhir/StructureDefinition-subscriptionSecret",
        )
      if (typeof secret === "string" && secret) {
        const key = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        )
        const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))
        headers.set(
          "X-Signature",
          Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join(
            "",
          ),
        )
      }
      if (subscription.channel.endpoint?.startsWith("Bot/")) {
        const record: Record<string, string> = {}
        for (const [name, value] of headers) record[headerName(name)] = value
        await this.runBot({ subscription, resource, interaction, headers: record })
        return null
      }
      const response = await fetch(subscription.channel.endpoint as string, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      })
      await response.body?.cancel().catch(() => {})
      return response.status
    } catch {
      // Hook failures are isolated from the committed write and other subscribers.
      return null
    }
  }
}

/** `X-Medplum-Subscription`, not the `x-medplum-subscription` that `Headers` iterates. */
const headerName = (name: string): string =>
  name.replace(/(^|-)([a-z])/g, (_, dash: string, letter: string) => dash + letter.toUpperCase())

/** An admin setting (`PUT /__admin/settings` and the like) that a snapshot does not hold. */
export type Setting = {
  method: string
  path: string
  namespace: string
  contentType?: string
  body: string
}

/** Admin topics whose effect a snapshot already holds, or that change nothing to keep. */
const NOT_SETTINGS = new Set([
  "branches",
  "checkpoints",
  "clock",
  "controls",
  "faults",
  "fleet",
  "latency",
  "metrics",
  "namespaces",
  "requests",
  "reset",
  "snapshots",
  "state",
  "timeline",
  "ui",
  "upstream",
  "webhook-endpoints",
  "webhooks",
])
const MAX_SETTINGS = 1000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Whether repeating `later` alone has the effect of `earlier` and then `later`. */
const covers = (later: Setting, earlier: Setting): boolean => {
  if (later.body === earlier.body) return true
  try {
    const [a, b] = [JSON.parse(earlier.body), JSON.parse(later.body)] as unknown[]
    // One level deep is as far as a partial write can be told from a whole one.
    return (
      isRecord(a) &&
      isRecord(b) &&
      Object.entries(a).every(([key, value]) => key in b && !isRecord(value))
    )
  } catch {
    return false
  }
}

/** What an admin request does that a save must know about. */
export type AdminChange = {
  /** The namespace it gives a clock, faults or the like. */
  controlled?: string
  /** A namespace it drops. */
  dropped?: string
  /** A namespace it resets; `*` is all of them. */
  reset?: string
  setting?: Setting
}

export const NAMESPACE = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * Read what an admin request does, before the emulator consumes its body. `undefined` for a
 * request to the emulated API, and for one that only reads.
 */
export async function adminChange(
  request: Request,
  prefix: string,
  namespace: string,
): Promise<AdminChange | undefined> {
  const url = new URL(request.url)
  const scope = `${prefix}/ns/`
  const path = url.pathname.startsWith(scope)
    ? url.pathname.slice(scope.length).replace(/^[^/]+/, "")
    : url.pathname
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return undefined
  if (request.method === "GET" || request.method === "HEAD") return undefined
  const [topic = "", name = ""] = path.slice(prefix.length + 1).split("/")
  if (topic === "reset" && request.method === "POST") return { reset: namespace }
  if (topic === "namespaces" && request.method === "DELETE") return { dropped: name }
  const change: AdminChange = NAMESPACE.test(namespace) ? { controlled: namespace } : {}
  if (NOT_SETTINGS.has(topic) || !["PUT", "PATCH", "DELETE"].includes(request.method)) return change
  url.searchParams.delete("namespace")
  const contentType = request.headers.get("content-type")
  return {
    ...change,
    setting: {
      method: request.method,
      path: path + url.search,
      namespace,
      ...(contentType ? { contentType } : {}),
      body: request.method === "DELETE" ? "" : await request.clone().text(),
    },
  }
}

/** The admin settings in effect in one service, in the order to repeat them. */
export class SettingsLog {
  #settings: Setting[]
  /** Namespaces given a clock, faults or the like, which may hold no records to be listed for. */
  readonly controlled = new Set<string>()

  constructor(
    readonly adminPrefix: string,
    settings: readonly Setting[] = [],
  ) {
    this.#settings = [...settings]
  }

  all(): readonly Setting[] {
    return this.#settings
  }

  /** Keep what a request that succeeded did. */
  apply({ controlled, dropped, reset, setting }: AdminChange): void {
    if (controlled !== undefined) this.controlled.add(controlled)
    if (dropped !== undefined) this.forget(dropped)
    if (reset !== undefined) this.forget(reset)
    if (!setting) return
    const same = (other: Setting) =>
      other.path === setting.path && other.namespace === setting.namespace
    const removes = setting.method === "DELETE"
    // A write replaces the ones it covers; a partial one is kept beside them, in order.
    const kept = this.#settings.filter(
      (other) => !same(other) || (!removes && !covers(setting, other)),
    )
    if (!removes) kept.push(setting)
    this.#settings = kept.slice(-MAX_SETTINGS)
  }

  /** A reset returns a namespace to its boot settings. Credential mappings outlive it. */
  forget(namespace: string): void {
    const credentials = `${this.adminPrefix}/credentials`
    this.#settings = this.#settings.filter(
      (setting) =>
        (namespace !== "*" && setting.namespace !== namespace) ||
        setting.path.startsWith(credentials),
    )
    if (namespace === "*") this.controlled.clear()
    else this.controlled.delete(namespace)
  }
}

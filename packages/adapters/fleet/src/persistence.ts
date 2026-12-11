import type { InProcessRuntime } from "./in-process.js"

type Awaitable<T> = T | Promise<T>

/**
 * Where a fleet keeps what its emulators hold: named blobs. One per service, plus one (its name
 * starts with a dot) for the fleet's own checkpoints and clocks. `durableObjectStorage` in
 * `@crvouga/mockingbird-fleet/cloudflare` is one; a directory or a bucket works as well.
 */
export type FleetStorage = {
  list(): Awaitable<string[]>
  read(name: string): Awaitable<Uint8Array | undefined>
  /** Replace the blob. Must be atomic: a reader sees the old one or the new one. */
  write(name: string, bytes: Uint8Array): Awaitable<void>
  delete(name: string): Awaitable<void>
}

export type FleetPersistence = {
  storage: FleetStorage
  /**
   * Save this long after a change. Default 1000 ms. Saving rewrites an emulator's whole state, so
   * a large one is saved less often: at most about 5% of the time goes to saving.
   */
  delayMs?: number
  /**
   * Largest saved (compressed) state of one emulator. Past it the emulator answers `507` to
   * everything but its admin API, so a reset can empty it. Default: no limit.
   */
  maxBytes?: number
  /**
   * When saved state cannot be read back, usually because an upgraded emulator changed its
   * format: `"fail"` (the default) answers `503` and keeps what was saved; `"empty"` starts the
   * emulator from its boot state, and the next save replaces what could not be read.
   */
  onRestoreError?: "fail" | "empty"
  /** Told about a failed save or restore. Default `console.error`. */
  onError?(error: unknown, context: { service: string; phase: "save" | "restore" }): void
  /** Keep the host alive until a scheduled save is done: `ctx.waitUntil` in a Worker. */
  waitUntil?(work: Promise<unknown>): void
}

export class FleetStateTooLarge extends Error {
  override readonly name = "FleetStateTooLarge"
  constructor(service: string, bytes: number, limit: number) {
    super(`${service} holds ${bytes} bytes of compressed state; the limit is ${limit}`)
  }
}

/** An admin setting (`PUT /__admin/settings` and the like) that a snapshot does not hold. */
type Setting = {
  method: string
  path: string
  namespace: string
  contentType?: string
  body: string
}

type ServiceState = {
  format: "mockingbird.service-state/v1"
  version: string
  namespaces: Record<string, unknown>
  snapshots: Record<string, Record<string, unknown>>
  settings: Setting[]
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

/**
 * A running clock is saved as its distance from the wall clock, so time goes on while the host is
 * asleep; a frozen one is saved as the instant it is frozen at. Saving `now` would restart a
 * running clock from the moment of the last save, further behind with every restart.
 */
const eachClock = (
  document: unknown,
  change: (clock: Record<string, unknown>) => Record<string, unknown>,
): unknown => {
  if (!isRecord(document)) return document
  const { clock, data } = document
  return {
    ...document,
    ...(isRecord(clock) && clock.frozen === false ? { clock: change(clock) } : {}),
    // Redis keeps its clock inside its encoded state.
    ...(isRecord(data) && isRecord(data.clock) && data.clock.frozen === false
      ? { data: { ...data, clock: change(data.clock) } }
      : {}),
  }
}
export const detachClock = (document: unknown): unknown =>
  eachClock(document, ({ now, offsetMs: _offset, ...rest }) => {
    const distance = typeof now === "number" ? now - Date.now() : 0
    // An untouched clock may have been read a moment ago; that is not an offset.
    return { ...rest, wallOffsetMs: Math.abs(distance) < 50 ? 0 : distance }
  })
export const attachClock = (document: unknown): unknown =>
  eachClock(document, ({ wallOffsetMs, ...rest }) =>
    typeof wallOffsetMs === "number"
      ? { ...rest, now: Date.now() + wallOffsetMs, offsetMs: wallOffsetMs }
      : rest,
  )

/** The fleet's own record: its name can never be a service's. */
export const FLEET_RECORD = ".fleet"

export type StateStore = ReturnType<typeof createStateStore>

export function createStateStore(
  options: FleetPersistence & {
    /** The service's running instance, or undefined when it is not running. */
    instance(name: string): InProcessRuntime | undefined
    version(name: string): string
    adminPrefix(name: string): string
    adminKey(name: string): string | undefined
    /** Wait for a control operation in progress; returns how to let the next one start. */
    admit(): Promise<() => void>
    captureFleet(): unknown
    restoreFleet(document: unknown): void
  },
) {
  const { storage } = options
  const delayMs = options.delayMs ?? 1000
  const saved = new Set<string>()
  const dirty = new Set<string>()
  const full = new Set<string>()
  const digests = new Map<string, string>()
  const settings = new Map<string, Setting[]>()
  /** Namespaces given a clock, faults or the like, which may hold no records to be listed for. */
  const controlled = new Map<string, Set<string>>()
  /** Exporting a named snapshot is not free and it rarely changes: kept until an admin request. */
  const named = new Map<string, Record<string, Record<string, unknown>>>()
  let hydrated: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduled: (() => void) | undefined
  let costMs = 0
  let saving: Promise<void> = Promise.resolve()
  /** Writes and deletes, one at a time, so a delete is never undone by a write begun before it. */
  let operations: Promise<unknown> = Promise.resolve()
  const inOrder = <T>(operation: () => Awaitable<T>): Promise<T> => {
    const work = operations.then(operation)
    operations = work.catch(() => {})
    return work
  }
  const forgotten = new Map<string, number>()
  let closed = false

  const report =
    options.onError ??
    ((error: unknown, { service, phase }: { service: string; phase: string }) =>
      console.error(`mockingbird fleet: ${phase} of ${service} failed`, error))

  /** Learn what is saved, and put back the fleet's own state. Every request waits for it once. */
  const hydrate = () => {
    hydrated ??= (async () => {
      for (const name of await storage.list()) saved.add(name)
      const bytes = saved.has(FLEET_RECORD) ? await storage.read(FLEET_RECORD) : undefined
      if (bytes) options.restoreFleet(await decode(bytes))
    })().catch((error: unknown) => {
      hydrated = undefined
      throw error
    })
    return hydrated
  }

  const captureService = (name: string, instance: InProcessRuntime): ServiceState => {
    const namespaces: ServiceState["namespaces"] = {}
    const snapshots: ServiceState["snapshots"] = {}
    let kept = named.get(name)
    const list = instance.snapshots.export ? instance.snapshots : undefined
    if (!kept && list) {
      kept = {}
      for (const namespace of instance.namespaces())
        for (const { id } of list.list(namespace)) {
          const documents = kept[namespace] ?? {}
          documents[id] = list.export?.(id, namespace)
          kept[namespace] = documents
        }
      named.set(name, kept)
    }
    for (const namespace of new Set([...instance.namespaces(), ...(controlled.get(name) ?? [])]))
      namespaces[namespace] = detachClock(
        instance.fleetExport(instance.fleetSnapshot(namespace, { live: true })),
      )
    Object.assign(snapshots, kept)
    return {
      format: "mockingbird.service-state/v1",
      version: options.version(name),
      namespaces,
      snapshots,
      settings: settings.get(name) ?? [],
    }
  }

  const save = async (name: string): Promise<void> => {
    await hydrate()
    const release = await options.admit()
    const generation = forgotten.get(name)
    let text: string
    const startedAt = Date.now()
    try {
      if (name === FLEET_RECORD) text = JSON.stringify(options.captureFleet())
      else {
        const instance = options.instance(name)
        if (!instance) return
        text = JSON.stringify(captureService(name, instance))
      }
    } finally {
      release()
    }
    const digest = await sha256(text)
    if (digests.get(name) === digest) return
    const bytes = await gzip(text)
    costMs = Math.max(costMs / 2, Date.now() - startedAt)
    if (options.maxBytes !== undefined && bytes.length > options.maxBytes) {
      full.add(name)
      throw new FleetStateTooLarge(name, bytes.length, options.maxBytes)
    }
    full.delete(name)
    await inOrder(async () => {
      if (forgotten.get(name) !== generation) return
      await storage.write(name, bytes)
      digests.set(name, digest)
      saved.add(name)
    })
  }

  /** Save everything that changed. Rejects with the first failure; what failed stays unsaved. */
  const flush = (): Promise<void> => {
    clearTimeout(timer)
    timer = undefined
    const done = scheduled
    scheduled = undefined
    const run = async () => {
      const names = [...dirty]
      dirty.clear()
      const failed: unknown[] = []
      for (const name of names)
        try {
          await save(name)
        } catch (error) {
          dirty.add(name)
          failed.push(error)
          report(error, { service: name, phase: "save" })
        }
      if (failed.length) throw failed[0]
    }
    const work = saving.then(run)
    saving = work.catch(() => {})
    if (done) void saving.then(done)
    return work
  }

  const touch = (name: string): void => {
    if (closed) return
    dirty.add(name)
    if (timer !== undefined) return
    timer = setTimeout(
      () => void flush().catch(() => {}),
      // About 5% of the time, whatever the size.
      Math.max(delayMs, costMs * 20),
    )
    if (options.waitUntil)
      options.waitUntil(
        new Promise<void>((resolve) => {
          scheduled = resolve
        }),
      )
  }

  /** The setting a request makes, read before the emulator consumes its body. */
  const settingOf = async (
    name: string,
    request: Request,
    namespaceOf: (request: Request) => string,
  ) => {
    const url = new URL(request.url)
    const prefix = options.adminPrefix(name)
    const path = url.pathname.startsWith(`${prefix}/ns/`)
      ? url.pathname.slice(`${prefix}/ns/`.length).replace(/^[^/]+/, "")
      : url.pathname
    const admin = path === prefix || path.startsWith(`${prefix}/`)
    if (admin || [...request.headers.keys()].some((key) => key.startsWith("x-mockingbird-")))
      named.delete(name)
    if (!admin) return undefined
    const topic = path.slice(prefix.length + 1).split("/")[0] ?? ""
    const namespace = namespaceOf(request)
    if (request.method !== "GET") {
      const known = controlled.get(name) ?? new Set()
      if (topic === "namespaces") known.delete(path.split("/").pop() ?? "")
      else if (/^[A-Za-z0-9_.-]{1,64}$/.test(namespace)) known.add(namespace)
      controlled.set(name, known)
    }
    if (topic === "reset" && request.method === "POST") return { reset: namespace }
    if (NOT_SETTINGS.has(topic) || !["PUT", "PATCH", "DELETE"].includes(request.method))
      return undefined
    url.searchParams.delete("namespace")
    const contentType = request.headers.get("content-type")
    return {
      setting: {
        method: request.method,
        path: path + url.search,
        namespace,
        ...(contentType ? { contentType } : {}),
        body: request.method === "DELETE" ? "" : await request.clone().text(),
      } satisfies Setting,
    }
  }

  const keepSetting = (name: string, change: Awaited<ReturnType<typeof settingOf>>): void => {
    if (!change) return
    const list = settings.get(name) ?? []
    if ("reset" in change) {
      forgetSettings(name, change.reset)
      return
    }
    const { setting } = change
    const same = (other: Setting) =>
      other.path === setting.path && other.namespace === setting.namespace
    // A write replaces the ones it covers; a partial one is kept beside them, in order.
    const kept = list.filter(
      (other) => !same(other) || (setting.method !== "DELETE" && !covers(setting, other)),
    )
    if (setting.method !== "DELETE") kept.push(setting)
    settings.set(name, kept.slice(-MAX_SETTINGS))
  }

  /** A reset returns a namespace to its boot settings. Credential mappings outlive it. */
  const forgetSettings = (name: string, namespace: string): void => {
    const list = settings.get(name) ?? []
    settings.set(
      name,
      list.filter(
        (setting) =>
          (namespace !== "*" && setting.namespace !== namespace) ||
          setting.path.startsWith(`${options.adminPrefix(name)}/credentials`),
      ),
    )
    named.delete(name)
    if (namespace === "*") controlled.delete(name)
    else controlled.get(name)?.delete(namespace)
  }

  /** Put back what was saved. `false` when nothing was. */
  const restore = async (name: string, instance: InProcessRuntime): Promise<boolean> => {
    if (!saved.has(name)) return false
    const bytes = await storage.read(name)
    if (!bytes) return false
    const state = (await decode(bytes)) as ServiceState
    if (state?.format !== "mockingbird.service-state/v1")
      throw new Error(`unsupported saved state: ${name}`)
    const adminKey = options.adminKey(name)
    // Settings first: a snapshot restored after them wins where the two overlap. One that names a
    // record is refused here, before the records are back; the snapshot holds its effect.
    for (const setting of state.settings) {
      const response = await instance.fetch(
        new Request(`http://fleet.internal${setting.path}`, {
          method: setting.method,
          headers: {
            "x-mockingbird-namespace": setting.namespace,
            ...(setting.contentType ? { "content-type": setting.contentType } : {}),
            ...(adminKey ? { "x-mockingbird-admin-key": adminKey } : {}),
          },
          body: setting.body,
        }),
      )
      await response.body?.cancel()
    }
    for (const [namespace, document] of Object.entries(state.namespaces))
      instance.fleetRestore(instance.fleetImport(namespace, attachClock(document)), namespace)
    for (const [namespace, documents] of Object.entries(state.snapshots))
      for (const [id, document] of Object.entries(documents))
        instance.snapshots.import?.(document as never, { name: id, namespace })
    settings.set(name, state.settings)
    return true
  }

  return {
    hydrate,
    flush,
    touch,
    restore,
    report,
    settingOf,
    keepSetting,
    forgetSettings,
    has: (name: string) => saved.has(name),
    full: (name: string) => full.has(name),
    limit: options.maxBytes,
    /** Delete a service's saved state. */
    async forget(name: string): Promise<void> {
      dirty.delete(name)
      full.delete(name)
      digests.delete(name)
      settings.delete(name)
      named.delete(name)
      controlled.delete(name)
      forgotten.set(name, (forgotten.get(name) ?? 0) + 1)
      await inOrder(async () => {
        saved.delete(name)
        digests.delete(name)
        await storage.delete(name)
      })
    },
    /** Stop saving. Anything unsaved is lost; `flush` first to keep it. */
    async close(): Promise<void> {
      closed = true
      clearTimeout(timer)
      dirty.clear()
      scheduled?.()
      await saving
    },
  }
}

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

const sha256 = async (text: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")

const gzip = async (text: string): Promise<Uint8Array> =>
  new Uint8Array(
    await new Response(
      new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  )

const decode = async (bytes: Uint8Array): Promise<unknown> =>
  JSON.parse(
    await new Response(
      new Blob([bytes as Uint8Array<ArrayBuffer>])
        .stream()
        .pipeThrough(new DecompressionStream("gzip")),
    ).text(),
  )

import type { InProcessRuntime } from "./in-process.js"
import { type AdminChange, type Setting, SettingsLog } from "./settings.js"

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

type ServiceState = {
  format: "mockingbird.service-state/v1"
  version: string
  namespaces: Record<string, unknown>
  snapshots: Record<string, Record<string, unknown>>
  settings: Setting[]
}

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
    // It was read a moment ago. Rounded, two saves of an unchanged clock are the same.
    return { ...rest, wallOffsetMs: Math.round(distance / 50) * 50 }
  })
export const attachClock = (document: unknown): unknown =>
  eachClock(document, ({ wallOffsetMs, ...rest }) =>
    typeof wallOffsetMs === "number"
      ? { ...rest, now: Date.now() + wallOffsetMs, offsetMs: wallOffsetMs }
      : rest,
  )

/** Roughly how fast state is captured, encoded and compressed. */
const CHARACTERS_PER_MS = 20_000
const MAX_RETRY_MS = 60_000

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
  const logs = new Map<string, SettingsLog>()
  const log = (name: string) => {
    let found = logs.get(name)
    if (!found) {
      found = new SettingsLog(options.adminPrefix(name))
      logs.set(name, found)
    }
    return found
  }
  /** Exporting a named snapshot is not free and it rarely changes: kept until an admin request. */
  const named = new Map<string, Record<string, Record<string, unknown>>>()
  let hydrated: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduled: (() => void) | undefined
  let costMs = 0
  let retryMs = 0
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
      if (!bytes) return
      // Its checkpoints and clocks are worth less than the emulators that would not start.
      try {
        options.restoreFleet(JSON.parse(await gunzip(bytes)))
      } catch (error) {
        report(error, { service: FLEET_RECORD, phase: "restore" })
      }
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
    for (const namespace of new Set([...instance.namespaces(), ...log(name).controlled]))
      namespaces[namespace] = detachClock(
        instance.fleetExport(instance.fleetSnapshot(namespace, { live: true })),
      )
    Object.assign(snapshots, kept)
    return {
      format: "mockingbird.service-state/v1",
      version: options.version(name),
      namespaces,
      snapshots,
      settings: [...log(name).all()],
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
    // In a Worker the clock stands still while code runs, so the size has to tell.
    costMs = Math.max(costMs / 2, Date.now() - startedAt, text.length / CHARACTERS_PER_MS)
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
      // A state too large stays so until something changes it; anything else may have passed.
      const retry = failed.some((error) => !(error instanceof FleetStateTooLarge))
      retryMs = retry ? Math.min(MAX_RETRY_MS, Math.max(delayMs, retryMs * 2)) : 0
      if (retry && !closed) arm(retryMs)
      if (failed.length) throw failed[0]
    }
    const work = saving.then(run)
    saving = work.catch(() => {})
    if (done) void saving.then(done)
    return work
  }

  /** Save after a while, unless a save is on its way. */
  const arm = (afterMs: number): void => {
    if (timer !== undefined) return
    timer = setTimeout(() => void flush().catch(() => {}), afterMs)
    options.waitUntil?.(
      new Promise<void>((resolve) => {
        scheduled = resolve
      }),
    )
  }
  const touch = (name: string): void => {
    if (closed) return
    dirty.add(name)
    // About 5% of the time, whatever the size.
    arm(Math.max(delayMs, costMs * 20))
  }

  /** Put back what was saved. `false` when nothing was. */
  const restore = async (name: string, instance: InProcessRuntime): Promise<boolean> => {
    if (!saved.has(name)) return false
    const bytes = await storage.read(name)
    if (!bytes) return false
    const text = await gunzip(bytes)
    const state = JSON.parse(text) as ServiceState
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
    logs.set(name, new SettingsLog(options.adminPrefix(name), state.settings))
    // Saving what was just read would write the same again.
    digests.set(name, await sha256(text))
    return true
  }

  return {
    hydrate,
    flush,
    touch,
    restore,
    report,
    /** A request may have changed more than records: what it did, if it succeeded. */
    changed(name: string, change: AdminChange): void {
      named.delete(name)
      log(name).apply(change)
    },
    has: (name: string) => saved.has(name),
    full: (name: string) => full.has(name),
    limit: options.maxBytes,
    /** Delete a service's saved state. */
    async forget(name: string): Promise<void> {
      dirty.delete(name)
      full.delete(name)
      digests.delete(name)
      logs.delete(name)
      named.delete(name)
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

const gunzip = (bytes: Uint8Array): Promise<string> =>
  new Response(
    new Blob([bytes as Uint8Array<ArrayBuffer>])
      .stream()
      .pipeThrough(new DecompressionStream("gzip")),
  ).text()

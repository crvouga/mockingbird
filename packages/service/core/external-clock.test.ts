import { describe, expect, test } from "bun:test"
import { admin, create, list, mock, ns, send, T0 } from "./controls.fixture.js"
import { createClock } from "./src/clock.js"

describe("externally driven runtime clocks (#1018)", () => {
  test("timestamps follow a now-only source in every namespace", async () => {
    const source = {
      instant: T0,
      now() {
        return this.instant
      },
    }
    const runtime = mock({ clock: source })
    expect((await create(runtime, "first")).status).toBe(200)
    source.instant += 60_000
    await create(runtime, "second", ns("other"))
    expect((await list(runtime))[0]?.createdAt).toBe(new Date(T0).toISOString())
    expect((await list(runtime, ns("other")))[0]?.createdAt).toBe(
      new Date(source.instant).toISOString(),
    )
    expect((await admin(runtime, "GET", "/clock")).body.now).toBe(source.instant)
  })

  test("clock controls fail explicitly without changing time or other controls", async () => {
    const runtime = mock({ clock: { now: () => T0 } })
    for (const body of [
      { advance: "1h" },
      { set: T0 + 1 },
      { frozen: true },
      { reset: true },
      { autoAdvance: "1s" },
    ]) {
      const result = await admin(runtime, "POST", "/clock", body)
      expect(result.status).toBe(400)
      expect(JSON.stringify(result.body)).toContain("clock is externally driven")
    }
    for (const body of [
      { seed: 99, clock: { now: T0 + 1 } },
      { seed: 99, virtualTime: true },
    ]) {
      expect((await admin(runtime, "PUT", "/controls", body)).status).toBe(400)
      expect(runtime.controls().seed).toBe(0)
    }
    expect(runtime.clock.now()).toBe(T0)
    expect(() => runtime.clock.advance(1)).toThrow("clock is externally driven")
  })

  test("reset and snapshots leave the external source in charge", async () => {
    let now = T0
    const runtime = mock({ clock: { now: () => now } })
    await create(runtime, "kept")
    const snapshot = runtime.snapshots.create()
    const document = runtime.snapshots.export(snapshot.id)
    now += 60_000
    await runtime.reset("*")
    expect(await list(runtime)).toEqual([])
    runtime.snapshots.restore(runtime.snapshots.import(document).id)
    expect((await list(runtime)).map((note) => note.text)).toEqual(["kept"])
    expect(runtime.clock.now()).toBe(now)
  })

  test("clock headers reject before reset, reseed or snapshot changes", async () => {
    const runtime = mock({ clock: { now: () => T0 } })
    await create(runtime, "kept")
    runtime.snapshots.create({ name: "kept" })
    const snapshots = runtime.snapshots.list()
    for (const [header, value] of [
      ["x-mockingbird-time", "2031-01-01T00:00:00Z"],
      ["x-mockingbird-advance", "1h"],
      ["x-mockingbird-virtual-time", "true"],
    ] as const) {
      for (const reset of [false, true]) {
        const response = await send(runtime, "GET", "/v1/notes", {
          headers: {
            [header]: value,
            "x-mockingbird-seed": "99",
            "x-mockingbird-snapshot": "changed",
            ...(reset ? { "x-mockingbird-reset": "true" } : {}),
          },
        })
        expect(response.status).toBe(400)
        expect(await response.text()).toContain("clock is externally driven")
        expect((await list(runtime)).map((note) => note.text)).toEqual(["kept"])
        expect(runtime.controls().seed).toBe(0)
        expect(runtime.snapshots.list()).toEqual(snapshots)
      }
    }
  })

  test("incompatible snapshot headers return 400 without changing records or controls", async () => {
    const virtual = mock({ adminControls: { virtualTime: true } })
    await create(virtual, "virtual")
    const document = virtual.snapshots.export(virtual.snapshots.create().id)
    const runtime = mock({ clock: { now: () => T0 } })
    await create(runtime, "kept")
    const snapshot = runtime.snapshots.import(document)
    const response = await send(runtime, "GET", "/v1/notes", {
      headers: { "x-mockingbird-restore": snapshot.id, "x-mockingbird-seed": "99" },
    })
    expect(response.status).toBe(400)
    expect(await response.text()).toContain("clock is externally driven")
    expect((await list(runtime)).map((note) => note.text)).toEqual(["kept"])
    expect(runtime.controls().seed).toBe(0)
    expect(runtime.snapshots.list()).toEqual([snapshot])
  })

  test("full clocks retain their controls", async () => {
    const clock = createClock(() => T0)
    const runtime = mock({ clock })
    expect(runtime.clock).toBe(clock)
    expect((await admin(runtime, "POST", "/clock", { advance: "1h" })).status).toBe(200)
    expect(runtime.namespaceClock().now()).toBe(T0 + 3_600_000)
  })

  test("restoring virtual-time settings is refused before data changes", async () => {
    const virtual = mock({ adminControls: { virtualTime: true } })
    await create(virtual, "virtual")
    const document = virtual.snapshots.export(virtual.snapshots.create().id)
    const runtime = mock({ clock: { now: () => T0 } })
    await create(runtime, "original")
    const snapshot = runtime.snapshots.import(document)
    expect(() => runtime.snapshots.restore(snapshot.id)).toThrow("clock is externally driven")
    expect((await list(runtime)).map((note) => note.text)).toEqual(["original"])
  })

  test("boot mutations and incomplete controllable clocks fail explicitly", () => {
    expect(() => mock({ clock: { now: () => T0 }, adminControls: { clock: { now: T0 } } })).toThrow(
      "clock is externally driven",
    )
    expect(() => mock({ clock: { now: () => T0 }, adminControls: { virtualTime: true } })).toThrow(
      "clock is externally driven",
    )
    const partial = { now: () => T0, state: () => ({ now: T0, frozen: false, offsetMs: 0 }) }
    expect(() => mock({ clock: partial })).toThrow("complete controllable clock")
  })
})

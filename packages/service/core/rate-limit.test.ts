import { describe, expect, test } from "bun:test"
import { admin, create, list, mock, ns, send, T0 } from "./controls.fixture.js"

const setup = () => mock({ adminControls: { clock: { now: T0, frozen: true }, virtualTime: true } })

describe("stateful rate-limit faults", () => {
  test("only matching requests use capacity, and refusals expire on the namespace clock", async () => {
    const runtime = setup()
    const added = await admin(runtime, "POST", "/faults", {
      operationId: "notes.create",
      path: "/v1/notes",
      method: "post",
      limit: { requests: 3, per: "10s" },
      status: 429,
      headers: { "x-vendor-quota": "3", "Retry-After": "99" },
      body: { error: "over_quota" },
    })
    expect(added).toMatchObject({
      status: 201,
      body: {
        id: "fault_1",
        remaining: null,
        hits: 0,
        seen: 0,
        used: 0,
        limit: { requests: 3, per: 10000, key: "namespace", window: "fixed" },
      },
    })
    const keys = (key: string) => ({ "x-api-key": key })
    for (let i = 0; i < 3; i++)
      expect((await create(runtime, "kept", keys("fake-a"))).status).toBe(200)
    expect(await list(runtime)).toHaveLength(3)
    await admin(runtime, "POST", "/clock", { advance: "250ms" })
    const first = await create(runtime, "blocked", keys("fake-b"))
    expect(first.status).toBe(429)
    expect(first.headers.get("retry-after")).toBe("10")
    expect(first.headers.get("x-vendor-quota")).toBe("3")
    expect(await first.json()).toEqual({ error: "over_quota" })
    await admin(runtime, "POST", "/clock", { advance: "1s" })
    const second = await create(runtime, "blocked", keys("fake-c"))
    expect(second.status).toBe(429)
    expect(second.headers.get("retry-after")).toBe("9")
    expect(await list(runtime)).toHaveLength(3)
    const requests = await admin<{ requests: { status: number; accepted?: boolean }[] }>(
      runtime,
      "GET",
      "/requests",
    )
    const refused = requests.body.requests.filter(({ status }) => status === 429)
    expect(refused).toHaveLength(2)
    expect(refused.every(({ accepted }) => accepted === undefined)).toBe(true)
    expect((await admin(runtime, "GET", "/faults")).body).toMatchObject({
      faults: [{ used: 3, seen: 5, hits: 2, windowStart: T0, windowResetsAt: T0 + 10000 }],
    })
    await admin(runtime, "POST", "/clock", { advance: "8750ms" })
    expect((await admin(runtime, "GET", "/faults/fault_1")).body).toMatchObject({
      used: 0,
      windowStart: null,
      windowResetsAt: null,
    })
    const recovered = await create(runtime, "recovered")
    expect(recovered.status).toBe(200)
    expect(await list(runtime)).toHaveLength(4)
  })

  test.each(["fixed", "sliding"] as const)(
    "%s windows handle staggered admissions",
    async (window) => {
      const runtime = setup()
      expect(
        (
          await admin(runtime, "PUT", "/controls", {
            faults: [{ limit: { requests: 2, per: "10s", window }, status: 503 }],
          })
        ).status,
      ).toBe(200)
      expect((await create(runtime, "one")).status).toBe(200)
      await admin(runtime, "POST", "/clock", { advance: "4s" })
      expect((await create(runtime, "two")).status).toBe(200)
      const blocked = await create(runtime, "blocked")
      expect(blocked.status).toBe(503)
      expect(blocked.headers.get("retry-after")).toBe("6")
      await admin(runtime, "POST", "/clock", { advance: "6s" })
      expect((await create(runtime, "three")).status).toBe(200)
      const fourth = await create(runtime, "four")
      expect(fourth.status).toBe(window === "fixed" ? 200 : 503)
      if (window === "sliding") expect(fourth.headers.get("retry-after")).toBe("4")
      expect((await admin(runtime, "GET", "/faults")).body).toMatchObject({
        faults: [
          { limit: { window }, used: 2, windowStart: T0 + (window === "fixed" ? 10000 : 4000) },
        ],
      })
    },
  )

  test("credential buckets survive snapshot restore and reset to the boot rule", async () => {
    const runtime = mock({
      adminControls: {
        clock: { now: T0, frozen: true },
        faults: [{ id: "quota", limit: { requests: 1, per: "10s", key: "credential" } }],
      },
    })
    const attempt = (key: string, namespace = "default") =>
      create(runtime, "note", { ...ns(namespace), "x-api-key": key })
    expect((await attempt("fake-key-a")).status).toBe(200)
    await admin(runtime, "POST", "/snapshots", { name: "after-a" })
    expect((await attempt("fake-key-b")).status).toBe(200)
    expect((await attempt("fake-key-a")).status).toBe(429)
    expect((await attempt("fake-key-b")).status).toBe(429)
    expect((await attempt("fake-key-a", "other")).status).toBe(200)
    await admin(runtime, "POST", "/clock", { advance: "11s" })
    expect((await attempt("fake-key-a")).status).toBe(200)
    await admin(runtime, "POST", "/snapshots/after-a/restore")
    expect((await attempt("fake-key-a")).status).toBe(429)
    expect((await attempt("fake-key-b")).status).toBe(200)
    expect((await attempt("fake-key-a", "other")).status).toBe(429)
    const exported = await admin(runtime, "GET", "/snapshots/after-a")
    expect(JSON.stringify(exported.body)).not.toContain("fake-key-a")
    await admin(runtime, "POST", "/reset")
    expect((await attempt("fake-key-a")).status).toBe(200)
    expect((await attempt("fake-key-a")).status).toBe(429)
  })

  test("identical requests and seed yield the same refusals", async () => {
    const replay = async () => {
      const runtime = setup()
      await admin(runtime, "POST", "/seed", { seed: 42 })
      await admin(runtime, "POST", "/faults", {
        limit: { requests: 2, per: "5s", key: "credential" },
      })
      const results: number[] = []
      for (const key of ["a", "a", "a", "b", "b", "b"])
        results.push(
          (await create(runtime, "note", { authorization: `Bearer fake-${key}` })).status,
        )
      return results
    }
    const expected = [200, 200, 429, 200, 200, 429]
    expect(await replay()).toEqual(expected)
    expect(await replay()).toEqual(expected)
  })

  test("a service preset shares one credential bucket across concurrent admissions", async () => {
    const runtime = mock({
      credential: (request) => request.headers.get("x-fixture-credential") ?? undefined,
      adminControls: { clock: { now: T0, frozen: true } },
      presets: {
        vendor_quota: {
          description: "Fixture quota",
          rules: [{ limit: { requests: 2, per: "5s", key: "credential" } }],
        },
      },
    })
    expect((await admin(runtime, "POST", "/faults/presets/vendor_quota")).status).toBe(201)
    const call = (key: string) => create(runtime, "note", { "x-fixture-credential": key })
    const results = await Promise.all(Array.from({ length: 5 }, () => call("fixture-a")))
    expect(results.filter((response) => response.status === 200)).toHaveLength(2)
    expect(results.filter((response) => response.status === 429)).toHaveLength(3)
    expect((await call("fixture-b")).status).toBe(200)
  })

  test("invalid limits and one-request limits are rejected without installing a rule", async () => {
    const runtime = setup()
    for (const rule of [
      { limit: { requests: 0, per: "1s" } },
      { limit: { requests: 1, per: "0s" } },
      { limit: { requests: 1, per: "1s", window: "other" } },
      { limit: { requests: 1, per: "1s", key: "other" } },
      { limit: { requests: 1, per: "1s" }, rate: 0.5 },
    ])
      expect((await admin(runtime, "POST", "/faults", rule)).status).toBe(400)
    const response = await send(runtime, "GET", "/v1/notes", {
      headers: { "x-mockingbird-fault": '{"limit":{"requests":1,"per":"1s"}}' },
    })
    expect(response.status).toBe(400)
    expect((await admin(runtime, "GET", "/faults")).body).toEqual({ faults: [] })
  })
})

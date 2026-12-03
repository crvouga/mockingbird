import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getFeatureFlagHash, getFeatureFlagVariant } from "@posthog/core"
import { createRuntime, type PostHogRuntime } from "./src/index.js"
import { serveTarget } from "./src/server.js"

const setup = (runtime: Pick<PostHogRuntime, "fetch"> = createRuntime()) => {
  const send = async (
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) => {
    const response = await runtime.fetch(
      new Request(`http://mock.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: "Bearer phx_test" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    return { status: response.status, body: await response.json() }
  }
  const put = (key: string, body: unknown) => send(`/__admin/flags/${key}`, body, "PUT")
  const evaluate = (id: string, properties?: Record<string, unknown>, keys?: string[]) =>
    send("/flags?v=2", {
      token: "phc_test",
      distinct_id: id,
      person_properties: properties,
      flag_keys_to_evaluate: keys,
    })
  return { send, put, evaluate }
}

const group = (rollout_percentage = 100, properties: unknown[] = [], variant?: string) => ({
  properties,
  rollout_percentage,
  variant,
})

test("release and variant buckets match the SDK and survive restart and rollout increases", async () => {
  const first = setup()
  const restarted = setup()
  const variants = [
    { key: "control", rollout_percentage: 50 },
    { key: "test", rollout_percentage: 50 },
  ]
  const flags = {
    ramp: { filters: { groups: [group(25)] } },
    split: { filters: { groups: [group()], multivariate: { variants } } },
  }
  expect((await first.send("/__admin/flags", { flags }, "PUT")).status).toBe(200)
  const snapshot = (await first.send("/__admin/flags/export")).body
  expect((await restarted.send("/__admin/flags/import", { state: snapshot })).status).toBe(200)
  await first.put("ramp", { filters: { groups: [group(50)] } })

  let enabled = 0
  let controls = 0
  for (let index = 1; index <= 1000; index++) {
    const id = `u${index}`
    const expected = await getFeatureFlagHash("ramp", id)
    const {
      body: { flags: before },
    } = await restarted.evaluate(id)
    const {
      body: { flags: after },
    } = await first.evaluate(id)
    expect(before.ramp.enabled).toBe(expected <= 0.25)
    expect(after.ramp.enabled).toBe(expected <= 0.5)
    if (before.ramp.enabled) {
      expect(after.ramp.enabled).toBe(true)
      enabled++
    }
    expect(before.split.variant).toBe(await getFeatureFlagVariant("split", id, variants))
    expect(after.split.variant).toBe(before.split.variant)
    if (before.split.variant === "control") controls++
  }
  expect(enabled).toBeWithin(210, 291)
  expect(controls).toBeWithin(460, 541)
})

test.each([
  ["exact", ["Premium", "staff"], "PREMIUM", "guest"],
  ["is_not", ["guest"], "staff", "GUEST"],
  ["icontains", ["@example.test"], "qa@EXAMPLE.test", "other.test"],
  ["not_icontains", "guest", "STAFF", "Guest-1"],
  ["regex", "^test-\\d+$", "test-10", "test-no"],
  ["not_regex", "^test-\\d+$", "test-no", "test-10"],
  ["gt", "10", "11", "9"],
  ["gte", "202601010000", "999912312359", "202512311159"],
  ["lt", 10, "9", "10"],
  ["lte", "beta", "beta", "stable"],
  ["is_set", undefined, false, undefined],
  ["is_not_set", undefined, undefined, "present"],
])("evaluates person-property operator %s", async (operator, value, yes, no) => {
  const { put, evaluate } = setup()
  expect(
    (
      await put("release", {
        filters: { groups: [group(100, [{ key: "plan", type: "person", operator, value }])] },
      })
    ).status,
  ).toBe(200)
  expect((await evaluate("u", { plan: yes })).body.flags.release.enabled).toBe(true)
  expect((await evaluate("u", { plan: no })).body.flags.release.enabled).toBe(false)
  expect((await evaluate("u")).body.flags.release.enabled).toBe(operator === "is_not_set")
})

test("management patches retain ordered release conditions, payloads and variant overrides", async () => {
  const { send, evaluate, put } = setup()
  const path = "/api/projects/1/feature_flags"
  expect((await send(path, { key: "release" })).status).toBe(201)
  await put("other", { default: true })
  await send("/__admin/settings", { flagEvaluationReasons: true }, "PUT")
  const properties = [
    { key: "bundle", operator: "gte", value: "10" },
    { key: "plan", operator: "exact", value: "staff" },
  ]
  const filters = {
    groups: [group(0, properties), group(100, properties, "test")],
    multivariate: {
      variants: [
        { key: "control", rollout_percentage: 100 },
        { key: "test", rollout_percentage: 0 },
      ],
    },
    payloads: { control: "false", test: '{"ok":true}' },
  }
  expect((await send(`${path}/release`, { filters }, "PATCH")).status).toBe(200)
  expect((await send(`${path}/release`)).body.filters).toEqual(filters)
  const {
    body: { flags },
  } = await evaluate("u", { bundle: "20", plan: "staff" }, ["release"])
  expect(Object.keys(flags)).toEqual(["release"])
  expect(flags.release).toMatchObject({
    enabled: true,
    variant: "test",
    reason: { code: "condition_match", condition_index: 1 },
    metadata: { payload: '{"ok":true}' },
  })
  expect((await evaluate("u", { bundle: "20" })).body.flags.release).toMatchObject({
    enabled: false,
    reason: { code: "no_condition_match", condition_index: null },
  })
  expect((await evaluate("u", {}, [])).body.flags).toEqual({})
  for (const query of [
    "prop.bundle=20&prop.plan=staff",
    new URLSearchParams({
      person_properties: JSON.stringify({ bundle: 20, plan: "staff" }),
    }).toString(),
  ]) {
    expect(
      (await send(`/__admin/flags/evaluate?v=2&distinct_id=u&${query}`)).body.flags.release,
    ).toEqual(flags.release)
  }
  await put("out", { filters: { groups: [group(0)] } })
  expect((await evaluate("u")).body.flags.out.reason.code).toBe("out_of_rollout_bound")
})

test("snapshot import preserves native filters and reports unmodelled filters", async () => {
  const { send, evaluate, put } = setup()
  await put("old", { default: true })
  const filters = {
    groups: [
      group(100, [{ key: "id", type: "cohort", value: 3 }]),
      group(100, [{ key: "plan", type: "group", value: "paid" }]),
      group(100, [{ key: "beta", operator: "custom", value: true }]),
      group(),
    ],
  }
  const state = {
    flags: {
      release: { enabled: true, filters, payload: { list: [1, 2] } },
      ramp: { enabled: true, rolloutPercentage: 30, payload: "a" },
      inactive: { enabled: false },
    },
  }
  const first = await send("/__admin/flags/import", { state })
  expect(first.body).toEqual({
    imported: 3,
    replaced: 0,
    unmodelled: [
      { key: "release", reason: "unsupported property type: cohort" },
      { key: "release", reason: "unsupported property type: group" },
      { key: "release", reason: "unsupported property operator: custom" },
    ],
  })
  expect((await send("/__admin/flags/release")).body.filters).toEqual(filters)
  expect((await send("/api/projects/1/feature_flags/release/")).body.filters).toEqual(filters)
  expect((await send("/__admin/flags/ramp")).body.filters.groups).toEqual([
    JSON.parse(JSON.stringify(group(30))),
  ])
  const results = (await evaluate("u")).body.flags
  expect(results.old.enabled).toBe(true)
  expect(results.release.metadata.payload).toBe('{"list":[1,2]}')
  expect(results.inactive).toBeUndefined()
  for (const id of ["u1", "u2"]) {
    const flag = (await evaluate(id)).body.flags.ramp
    const expected = (await getFeatureFlagHash("ramp", id)) <= 0.3
    expect(flag.enabled).toBe(expected)
    expect(flag.metadata.payload).toBe(expected ? '"a"' : undefined)
  }
  expect((await send("/__admin/flags/import", { state, replace: true })).body.replaced).toBe(4)
  expect((await evaluate("u")).body.flags.old).toBeUndefined()
})

test("malformed snapshot validation is atomic and leaves existing flags intact", async () => {
  const { send, put } = setup()
  await put("retained", { default: true })
  const before = (await send("/__admin/flags")).body
  for (const state of [
    null,
    [],
    { flags: "bad" },
    ...[
      { enabled: 1 },
      { enabled: true, rolloutPercentage: -1 },
      { enabled: true, rolloutPercentage: 101 },
      { enabled: true, filters: [] },
    ].map((bad) => ({ flags: { new: { enabled: true }, bad } })),
  ]) {
    expect(await send("/__admin/flags/import", { state, replace: true })).toMatchObject({
      status: 400,
      body: {
        type: "validation_error",
        code: "invalid_input",
        detail: expect.any(String),
        attr: expect.any(String),
      },
    })
    expect((await send("/__admin/flags")).body).toEqual(before)
  }
})

test("CLI preloads bundled state and file snapshots through the shared importer", async () => {
  const common = { adminKey: undefined, seed: undefined, onLog: undefined }
  const legacy = setup(await serveTarget.create({ "import-flags": "dev" }, common))
  expect(Object.keys((await legacy.evaluate("u")).body.flags)).toHaveLength(3)
  const dir = mkdtempSync(join(tmpdir(), "mockingbird-posthog-"))
  const file = join(dir, "flags.json")
  try {
    writeFileSync(
      file,
      JSON.stringify({ results: [{ key: "file", active: true, filters: { groups: [group()] } }] }),
    )
    const fileRuntime = setup(await serveTarget.create({ "import-flags-file": file }, common))
    expect((await fileRuntime.evaluate("u")).body.flags.file.enabled).toBe(true)
    expect((await fileRuntime.send("/__admin/flags/import", { from: file })).body.imported).toBe(1)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

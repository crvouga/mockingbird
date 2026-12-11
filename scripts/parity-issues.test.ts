import { expect, test } from "bun:test"
import {
  decodeWatermarks,
  encodeWatermarks,
  type KnownIssue,
  marker,
  nextWatermarks,
  plan,
} from "./parity-issues.ts"
import type { Result } from "./parity-scenarios/core.ts"

const run = {
  key: "123/1",
  url: "https://github.com/owner/repo/actions/runs/123/attempts/1",
  sha: "abcdef",
}
const failed: Result = {
  service: "stripe",
  scenario: "renewal-draft-then-payment",
  outcome: "diverged",
  evidence: "live",
  detail: "unsafe vendor data must not go in an issue",
}
const issue: KnownIssue = {
  number: 42,
  state: "open",
  body: marker(failed.service, failed.scenario),
}

test("one marker identifies a scenario even after retitling; repeat failures update it", () => {
  const opened = plan([failed], [], run)
  expect(opened).toHaveLength(1)
  expect(opened[0]?.kind).toBe("open")
  expect(opened[0]?.body).toContain(
    "bun scripts/parity-scenarios.ts stripe --scenario=renewal-draft-then-payment",
  )
  expect(opened[0]?.body).not.toContain("unsafe vendor")
  expect(plan([failed], [issue], run)[0]).toMatchObject({ kind: "comment", issue: 42 })
  expect(plan([failed], [{ ...issue, state: "closed" }], run)[0]).toMatchObject({
    kind: "reopen",
    issue: 42,
  })
})

test("reporter is idempotent for the same run attempt, including newly opened issues", () => {
  const action = plan([failed], [], run)[0]
  if (!action) throw new Error("missing open action")
  expect(plan([failed], [{ ...issue, body: action.body }], run)).toEqual([])
  expect(plan([failed], [{ ...issue, comments: [action.body] }], run)).toEqual([])
  expect(
    plan([failed], [{ ...issue, comments: [action.body] }], { ...run, key: "123/2" })[0]?.kind,
  ).toBe("comment")
})

test("an older completed run cannot overwrite newer scenario evidence", () => {
  const newer = plan([failed], [], { ...run, key: "124/1" })[0]
  if (!newer) throw new Error("missing action")
  expect(
    plan([{ ...failed, outcome: "passed" }], [{ ...issue, comments: [newer.body] }], run),
  ).toEqual([])
  expect(plan([failed], [{ ...issue, state: "closed", comments: [newer.body] }], run)).toEqual([])
})

test("a pass on an already closed issue records newer evidence before an older failure arrives", () => {
  const closed = { ...issue, state: "closed" as const }
  const actions = plan([{ ...failed, outcome: "passed" }], [closed], { ...run, key: "300/1" })
  expect(actions).toMatchObject([{ kind: "comment", issue: 42 }])
  expect(
    plan([failed], [{ ...closed, comments: [actions[0]?.body ?? ""] }], { ...run, key: "200/1" }),
  ).toEqual([])
})

test("passes without a scenario issue persist a watermark and reject stale or repeated failures", () => {
  const latest = { ...run, key: "300/1" }
  const passed = { ...failed, outcome: "passed" as const }
  expect(plan([passed], [], latest)).toEqual([])
  const state = decodeWatermarks(encodeWatermarks(nextWatermarks([passed], {}, latest)))
  expect(state).toEqual({ "stripe/renewal-draft-then-payment": "300/1" })
  expect(plan([failed], [], { ...run, key: "200/1" }, state)).toEqual([])
  expect(plan([failed], [], latest, state)).toEqual([])
  expect(plan([failed], [], { ...run, key: "300/2" }, state)[0]?.kind).toBe("open")
  expect(nextWatermarks([failed], state, { ...run, key: "200/1" })).toEqual(state)
  for (const result of [
    { ...passed, evidence: "local" as const },
    { ...failed, outcome: "unavailable" as const },
  ])
    expect(nextWatermarks([result], state, { ...run, key: "400/1" })).toEqual(state)
  expect(() => decodeWatermarks(encodeWatermarks({ "invalid/key/extra": "300/1" }))).toThrow(
    "invalid",
  )
  expect(() => decodeWatermarks(encodeWatermarks({ "stripe/example": "bad-run" }))).toThrow(
    "invalid",
  )
})

test("only a live passing result closes the exact observed scenario; skipped and missing evidence do nothing", () => {
  const unrelated = { ...issue, number: 43, body: marker("stripe", "other-scenario") }
  expect(plan([{ ...failed, outcome: "passed" }], [issue, unrelated], run)).toMatchObject([
    { kind: "close", issue: 42 },
  ])
  for (const outcome of ["unavailable", "excluded"] as const)
    expect(plan([{ ...failed, outcome }], [issue], run)).toEqual([])
  for (const outcome of ["passed", "diverged"] as const)
    expect(plan([{ ...failed, evidence: "local", outcome }], [issue], run)).toEqual([])
})

test("passing closes duplicates, failure prefers the open issue, and duplicate observations fail closed", () => {
  const older = { ...issue, number: 4, state: "closed" as const }
  expect(plan([failed], [older, issue], run)[0]?.issue).toBe(42)
  expect(
    plan([{ ...failed, outcome: "passed" }], [issue, { ...issue, number: 43 }], run).map(
      (action) => action.issue,
    ),
  ).toEqual([42, 43])
  expect(() => plan([failed, failed], [], run)).toThrow("duplicate")
  expect(() => plan([{ ...failed, scenario: "malicious\ncommand" }], [], run)).toThrow("identity")
})

import { expect, test } from "bun:test"
import { sqlVerificationPlan } from "./sql-verification-plan.ts"

test("database changes select their oracle and shared inputs select both", () => {
  expect(sqlVerificationPlan(["packages/service/postgres/src/wire/cluster.ts"])).toEqual({
    postgres: true,
    sqlite: false,
    mode: "sample",
  })
  expect(sqlVerificationPlan(["packages/service/sqlite/tests/fuzz/typed.test.ts"])).toEqual({
    postgres: false,
    sqlite: true,
    mode: "sample",
  })
  for (const file of [
    "bun.lock",
    "scripts/sql-verification-plan.ts",
    ".github/workflows/sql-verification.yml",
    "packages/core/src/index.ts",
    "packages/service/core/src/runtime.ts",
  ])
    expect(sqlVerificationPlan([file])).toEqual({ postgres: true, sqlite: true, mode: "sample" })
})

test("unrelated packages need no database oracle; nightly always runs the full corpus", () => {
  expect(
    sqlVerificationPlan(["packages/service/slack/src/index.ts", "docs/DEVELOPMENT.md"]),
  ).toEqual({ postgres: false, sqlite: false, mode: "sample" })
  expect(sqlVerificationPlan([], true)).toEqual({ postgres: true, sqlite: true, mode: "full" })
})

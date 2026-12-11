import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { check, isBudgeted, staticGraph, staticImports } from "./check-bundle-size.ts"

test("static imports are found in minified and unminified output, dynamic ones are not", () => {
  const code = [
    "#!/usr/bin/env node",
    'import{a as i}from"./chunk-A.js";import"./chunk-B.js";export{x}from"./chunk-C.js";',
    'import { y } from "./chunk-D.js"',
    'import "./chunk-E.js"',
    'const lazy=()=>import("./chunk-LAZY.js");import("./chunk-LAZY2.js")',
    'import fs from "node:fs"',
  ].join("\n")
  expect(staticImports(code)).toEqual([
    "./chunk-A.js",
    "./chunk-B.js",
    "./chunk-C.js",
    "./chunk-D.js",
    "./chunk-E.js",
  ])
})

test("the eager graph follows static imports and skips lazy chunks", () => {
  const dir = mkdtempSync(join(tmpdir(), "bundle-size-"))
  try {
    mkdirSync(join(dir, "dist"))
    writeFileSync(
      join(dir, "dist", "index.js"),
      'import{a}from"./shared.js";export const b=()=>import("./lazy.js")',
    )
    writeFileSync(join(dir, "dist", "shared.js"), "export const a=1")
    writeFileSync(join(dir, "dist", "lazy.js"), "export default 'x'.repeat(10)")
    const names = staticGraph(join(dir, "dist", "index.js")).map((f) => f.split("/").pop())
    expect(names.sort()).toEqual(["index.js", "shared.js"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an entry over its budget, or loading the admin client eagerly, fails", () => {
  const size = (key: string, gzip: number, eagerClient = false) => ({
    key,
    files: ["a.js"],
    bytes: gzip * 3,
    gzip,
    eagerClient,
  })
  const budgets = { defaultGzipKiB: 10, entries: { "service/big": 100, "service/gone": 5 } }
  expect(
    check([size("service/small", 9 * 1024), size("service/big", 99 * 1024)], budgets, {
      stale: false,
    }),
  ).toEqual([])
  const failures = check(
    [size("service/small", 11 * 1024), size("service/big", 99 * 1024, true)],
    budgets,
  )
  expect(failures.join("\n")).toContain("service/small: 11.0 KiB")
  expect(failures.join("\n")).toContain("service/big: statically loads the admin client")
  expect(failures.join("\n")).toContain("service/gone: has a budget but no such entry")
})

test("only the runtime, the fleet and emulator services have a budget", () => {
  const packages = join(import.meta.dir, "..", "packages")
  expect(isBudgeted(join(packages, "runtime"))).toBe(true)
  expect(isBudgeted(join(packages, "service", "stripe"))).toBe(true)
  expect(isBudgeted(join(packages, "adapters", "fleet"))).toBe(true)
  expect(isBudgeted(join(packages, "ui"))).toBe(false)
  expect(isBudgeted(join(packages, "service", "stripe", "src"))).toBe(false)
})

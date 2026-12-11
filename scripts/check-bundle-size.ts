/**
 * Bundle-size budget for every emulator and the shared runtime.
 *
 * An emulator can run somewhere small: a Durable Object (a 128 MB isolate and a script-size limit),
 * a browser worker, a serverless function. What counts there is the code a package's entry loads
 * *eagerly*: its static import graph. Large, rarely used assets (the admin page's browser client,
 * the server-rendered UI, hosted-page client bundles) must stay behind a dynamic `import()` so they
 * load on first use and never weigh on startup.
 *
 * For each `exports` entry of `packages/runtime`, `packages/adapters/fleet` and
 * `packages/service/*` this measures the gzipped size of that static graph in `dist` and fails when
 *   - it exceeds the budget (`scripts/bundle-size-budgets.json`: a default, plus per-entry limits
 *     for the few emulators whose engine is genuinely large), or
 *   - the graph reaches the admin client bundle (it must be lazy).
 *
 *   bun scripts/check-bundle-size.ts            check every package against the budgets
 *   bun scripts/check-bundle-size.ts --report   print every entry, largest first
 *
 * Each package's `pack:check` (scripts/pack-check.ts) runs {@link checkPackage} on its own build,
 * so the budget is enforced wherever a package is checked. Run after `build`. A budget is a ceiling, not a target: lower it when an entry shrinks.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { gzipSync } from "node:zlib"

const root = resolve(import.meta.dir, "..")
const BUDGETS = join(import.meta.dir, "bundle-size-budgets.json")
/** Text only the admin page's client bundle contains: its IIFE global (packages/admin-ui/scripts/build.ts). */
const CLIENT_MARKER = "var MockingbirdAdmin="

export type Budgets = { defaultGzipKiB: number; entries: Record<string, number> }
export type EntrySize = {
  key: string
  files: string[]
  bytes: number
  gzip: number
  eagerClient: boolean
}

/** Relative static imports of a built ES module, tolerating minified output. */
export const staticImports = (code: string): string[] =>
  [
    ...code.matchAll(
      /(?:^|[;}\n])\s*(?:import|export)\b[^;"'(]*?from\s*["'](\.[^"']+)["']|(?:^|[;}\n])\s*import\s*["'](\.[^"']+)["']/g,
    ),
  ].map((m) => (m[1] ?? m[2]) as string)

/** Every file `entry` loads before it can run: itself and its static imports, transitively. */
export function staticGraph(entry: string): string[] {
  const seen = new Set<string>()
  const visit = (file: string) => {
    if (seen.has(file) || !existsSync(file)) return
    seen.add(file)
    for (const next of staticImports(readFileSync(file, "utf8")))
      visit(resolve(dirname(file), next))
  }
  visit(entry)
  return [...seen]
}

export function measure(packageDir: string): EntrySize[] {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
    exports?: Record<string, string | { default?: string; import?: string }>
  }
  const out: EntrySize[] = []
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    const file = typeof target === "string" ? target : (target.default ?? target.import)
    if (!file?.endsWith(".js")) continue
    const entry = join(packageDir, file)
    if (!existsSync(entry)) continue
    const files = staticGraph(entry)
    let bytes = 0
    let gzip = 0
    let eagerClient = false
    for (const f of files) {
      const code = readFileSync(f)
      bytes += code.length
      gzip += gzipSync(code).length
      if (code.includes(CLIENT_MARKER)) eagerClient = true
    }
    const key = `${relative(join(root, "packages"), packageDir).replaceAll("\\", "/")}${subpath === "." ? "" : `#${subpath.replace(/^\.\//, "")}`}`
    out.push({ key, files, bytes, gzip, eagerClient })
  }
  return out
}

/** The packages with a budget: the shared runtime, every emulator service and the fleet that hosts them. */
export const isBudgeted = (packageDir: string): boolean => {
  const rel = relative(join(root, "packages"), resolve(packageDir)).replaceAll("\\", "/")
  return rel === "runtime" || rel === "adapters/fleet" || /^service\/[^/]+$/.test(rel)
}

export const loadBudgets = (): Budgets => JSON.parse(readFileSync(BUDGETS, "utf8")) as Budgets

/** The budget problems of one built package (none when it is not budgeted or not built). */
export function checkPackage(packageDir: string, budgets: Budgets = loadBudgets()): string[] {
  if (!isBudgeted(packageDir) || !existsSync(join(packageDir, "dist"))) return []
  return check(measure(resolve(packageDir)), budgets, { stale: false })
}

export function measureAll(): EntrySize[] {
  const dirs = ["runtime", "adapters/fleet"].map((name) => join(root, "packages", name))
  const services = join(root, "packages", "service")
  for (const name of readdirSync(services).sort()) dirs.push(join(services, name))
  return dirs.filter((d) => existsSync(join(d, "dist"))).flatMap(measure)
}

const KiB = (n: number) => `${(n / 1024).toFixed(1)} KiB`

export function check(
  sizes: EntrySize[],
  budgets: Budgets,
  options: { stale?: boolean } = {},
): string[] {
  const failures: string[] = []
  for (const s of sizes) {
    const limit = (budgets.entries[s.key] ?? budgets.defaultGzipKiB) * 1024
    if (s.eagerClient)
      failures.push(`${s.key}: statically loads the admin client bundle; load it with import()`)
    if (s.gzip > limit)
      failures.push(
        `${s.key}: ${KiB(s.gzip)} gzipped eager code exceeds its ${KiB(limit)} budget (${s.files.length} files, ${KiB(s.bytes)} raw)`,
      )
  }
  if (options.stale ?? true)
    for (const key of Object.keys(budgets.entries))
      if (!sizes.some((s) => s.key === key))
        failures.push(`${key}: has a budget but no such entry (stale)`)
  return failures
}

if (import.meta.main) {
  const sizes = measureAll()
  if (sizes.length === 0) {
    console.error("check-bundle-size: nothing built; run `bun run build` first")
    process.exit(1)
  }
  if (process.argv.includes("--report")) {
    for (const s of [...sizes].sort((a, b) => b.gzip - a.gzip))
      console.log(`${KiB(s.gzip).padStart(11)} gz ${KiB(s.bytes).padStart(11)} raw  ${s.key}`)
    process.exit(0)
  }
  const budgets = loadBudgets()
  const failures = check(sizes, budgets)
  if (failures.length > 0) {
    console.error(`check-bundle-size: ${failures.length} problem(s)\n  ${failures.join("\n  ")}`)
    process.exit(1)
  }
  console.log(`check-bundle-size: OK (${sizes.length} entries within budget)`)
}

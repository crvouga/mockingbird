/**
 * Per-package integrity gate for anything that ships to npm.
 *
 * Runs from a workspace package directory (turbo runs it where `pack:check`
 * is defined). Verifies build outputs, npm pack contents, ESM resolution with
 * arethetypeswrong, and publint. Publish-only assertions (provenance, files,
 * repository) apply to packages with `publishConfig.access === "public"`.
 *
 *   bun run pack:check        (via turbo, per package)
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { $ } from "bun"
import { EPIGRAPH, serviceEpigraph } from "../sites/docs/src/lib/content.ts"
import { checkPackage } from "./check-bundle-size.ts"

const pkgDir = process.cwd()
const errors: string[] = []

function fail(message: string): void {
  errors.push(message)
  console.error(`::error::${message}`)
}

async function tryReadJson<T>(rel: string): Promise<T | null> {
  const abs = join(pkgDir, rel)
  if (!existsSync(abs)) return null
  return JSON.parse(await Bun.file(abs).text()) as T
}

const pkg = await tryReadJson<{
  name: string
  version: string
  private?: boolean
  type?: string
  files?: string[]
  exports?: Record<string, { types?: string; default?: string; import?: string }>
  bin?: string | Record<string, string>
  repository?: { url?: string }
  publishConfig?: { access?: string; provenance?: boolean }
  homepage?: string
  keywords?: string[]
  mockingbird?: {
    runtime?: string
    layer?: string
    displayName?: string
    discovery?: {
      guide?: string
      behavior?: string
      capabilities?: string
      contract?: string
      types?: string
      oracle?: { kind?: string; command?: string; note?: string }
      introspection?: string[]
      reporting?: string
    }
  }
}>("package.json")

if (!pkg) {
  console.error(`pack-check: no package.json in ${pkgDir}`)
  process.exit(1)
}

const isPublic = pkg.publishConfig?.access === "public"
const isPrivate = pkg.private === true
const name = pkg.name || "(unnamed)"

console.log(
  `pack-check: ${name}@${pkg.version}${isPublic ? " (public)" : isPrivate ? " (private)" : ""}`,
)

if (pkg.type !== "module") {
  fail(`${name}: package.json must set "type": "module" (ESM-only)`)
}

// --- dist & exports ---
const distJs = "dist/index.js"
const distDts = "dist/index.d.ts"
if (!existsSync(join(pkgDir, distJs)))
  fail(`${name}: missing ${distJs} — build first (bun run build)`)
if (!existsSync(join(pkgDir, distDts)))
  fail(`${name}: missing ${distDts} — build first (bun run build)`)

const exportEntry = pkg.exports?.["."]
if (!exportEntry) {
  fail(`${name}: package.json exports["."] must exist`)
} else if (!exportEntry.types) {
  fail(`${name}: exports["."].types must be set (ship .d.ts)`)
} else {
  const typesRel = exportEntry.types.replace(/^\.\//, "")
  if (!existsSync(join(pkgDir, typesRel))) {
    fail(`${name}: exports["."].types points at ${typesRel} which does not exist`)
  }
}

if (exportEntry && (exportEntry.default || exportEntry.import)) {
  const mainRel = (exportEntry.default || exportEntry.import || "").replace(/^\.\//, "")
  if (!existsSync(join(pkgDir, mainRel))) {
    fail(
      `${name}: exports["."].${exportEntry.default ? "default" : "import"} points at ${mainRel} which does not exist`,
    )
  }
}

if (pkg.bin) {
  const binRel = typeof pkg.bin === "string" ? pkg.bin : (Object.values(pkg.bin)[0] ?? "")
  if (binRel && !existsSync(join(pkgDir, binRel.replace(/^\.\//, "")))) {
    fail(`${name}: bin ${binRel} does not exist`)
  }
}

// --- publish-only assertions ---
if (isPublic) {
  if (!pkg.repository?.url) {
    fail(
      `${name}: publishConfig.access is public but repository.url is missing (npm + GitHub need it)`,
    )
  }
  if (!Array.isArray(pkg.files) || !pkg.files.includes("dist")) {
    fail(`${name}: package.json "files" must include "dist" so the tarball ships the build`)
  }
  if (pkg.publishConfig?.provenance !== true) {
    fail(
      `${name}: publishConfig.provenance should be true for npm Trusted Publishing (OIDC) rebuilds`,
    )
  }
  if (isPublic && pkg.mockingbird?.layer === "service") {
    const discovery = pkg.mockingbird.discovery
    if (!discovery) {
      fail(`${name}: service package needs mockingbird.discovery metadata`)
    } else {
      const artifacts = [
        discovery.guide,
        discovery.behavior,
        discovery.capabilities,
        discovery.contract,
        discovery.types,
      ].filter((value): value is string => Boolean(value))
      for (const artifact of artifacts) {
        if (!existsSync(join(pkgDir, artifact))) {
          fail(`${name}: mockingbird.discovery references missing ${artifact}`)
        }
        const top = artifact.split("/")[0]
        if (top && top !== "dist" && !pkg.files?.includes(top) && !pkg.files?.includes(artifact)) {
          fail(`${name}: discovery artifact ${artifact} is not included in package.json files`)
        }
      }
      if (
        !discovery.oracle?.kind ||
        !discovery.oracle.command ||
        !discovery.oracle.note ||
        !discovery.reporting ||
        !discovery.introspection?.length
      ) {
        fail(
          `${name}: mockingbird.discovery must describe the oracle, reporting, and introspection`,
        )
      }
    }
  }
}

// --- consumer docs (README ships in the tarball; agents in consumer repos read it from node_modules) ---
if (isPublic) {
  const readmePath = join(pkgDir, "README.md")
  if (!pkg.files?.includes("README.md")) {
    fail(`${name}: package.json "files" must include "README.md"`)
  }
  if (!existsSync(readmePath)) {
    fail(`${name}: missing README.md — every published package documents itself for consumers`)
  } else {
    const readme = await Bun.file(readmePath).text()
    if (!readme.startsWith(`# ${name}\n`)) {
      fail(`${name}: README.md must start with "# ${name}"`)
    }
    // A service README opens with what it emulates and a link to its page; others share one line.
    const displayName =
      pkg.mockingbird?.layer === "service" ? pkg.mockingbird.displayName : undefined
    const service = typeof displayName === "string"
    const epigraph = service
      ? serviceEpigraph(name.replace(/^@crvouga\/mockingbird-service-/, ""), displayName)
      : EPIGRAPH
    if (readme.split("\n")[2] !== epigraph) {
      fail(
        `${name}: README.md line 3 must be the ${service ? "service" : "shared"} epigraph from sites/docs/src/lib/content.ts (${epigraph})`,
      )
    }
    const section = (heading: string): string | null => {
      const match = readme.match(
        new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"),
      )
      return match?.[1] ?? null
    }
    if (!section("Install")?.includes(name)) {
      fail(`${name}: README.md needs an "## Install" section that installs ${name}`)
    }
    if (!/```ts\n/.test(section("Usage") ?? "")) {
      fail(`${name}: README.md needs a "## Usage" section with a \`\`\`ts example`)
    }
    // Every runtime export is listed under "## API" (types are covered by the shipped .d.ts).
    const api = section("API")
    if (api === null) {
      fail(`${name}: README.md needs an "## API" section listing the package's exports`)
    } else if (existsSync(join(pkgDir, distJs))) {
      const mod = (await import(join(pkgDir, distJs))) as Record<string, unknown>
      const undocumented = Object.keys(mod).filter((key) => !new RegExp(`\\b${key}\\b`).test(api))
      if (undocumented.length > 0) {
        fail(`${name}: README.md "## API" does not mention: ${undocumented.join(", ")}`)
      }
    }
  }
}

// --- dist homogeneity / portability ---
// A `portable` public package must not ship Node/Bun-only API usage in its ESM.
const runtime = pkg.mockingbird?.runtime
if (isPublic && runtime === "portable") {
  const bundle = existsSync(join(pkgDir, distJs)) ? await Bun.file(join(pkgDir, distJs)).text() : ""
  for (const label of [
    { label: 'from "node:…"', test: (t: string) => /from\s+["']node:/.test(t) },
    { label: 'from "bun:…"', test: (t: string) => /from\s+["']bun:/.test(t) },
    { label: 'import("node:…")', test: (t: string) => /import\s*\(\s*["']node:/.test(t) },
    { label: 'import("bun:…")', test: (t: string) => /import\s*\(\s*["']bun:/.test(t) },
    { label: "require()", test: (t: string) => /\brequire\s*\(/.test(t) },
    { label: "process.", test: (t: string) => /\bprocess\s*\./.test(t) },
    { label: "Bun.", test: (t: string) => /\bBun\s*\./.test(t) },
    { label: "Deno.", test: (t: string) => /\bDeno\s*\./.test(t) },
    { label: "__dirname", test: (t: string) => /\b__dirname\b/.test(t) },
    { label: "__filename", test: (t: string) => /\b__filename\b/.test(t) },
    { label: "module.exports", test: (t: string) => /\bmodule\.exports\b/.test(t) },
    { label: "WebAssembly", test: (t: string) => /\bWebAssembly\b/.test(t) },
  ]) {
    if (label.test(bundle)) {
      fail(
        `${name}: dist/index.js contains Node/Bun-only pattern (${label.label}); keep the build isomorphic`,
      )
    }
  }
}

// --- npm pack (dry list) ---
const pack = await $`npm pack --dry-run --json --ignore-scripts`.cwd(pkgDir).quiet().nothrow()
if (pack.exitCode !== 0) {
  fail(`${name}: npm pack --dry-run failed — the package cannot be packed for npm`)
} else {
  // npm <= 10 prints `[{ files }]`; npm >= 11 prints `{ "<name>": { files } }`.
  type PackEntry = { filename?: string; files?: Array<{ path: string }> }
  let entries: PackEntry[]
  try {
    const parsed = JSON.parse(pack.stdout.toString().trim()) as
      | PackEntry[]
      | Record<string, PackEntry>
    entries = Array.isArray(parsed) ? parsed : Object.values(parsed)
  } catch (err) {
    fail(
      `${name}: npm pack --dry-run returned invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    )
    entries = []
  }
  const files = entries[0]?.files?.map((f) => f.path) ?? []
  const neededFiles = ["dist/index.js", "dist/index.d.ts", "package.json"]
  if (isPublic && pkg.mockingbird?.layer === "service") {
    neededFiles.push("DISCOVERY.md", pkg.mockingbird.discovery?.capabilities ?? "")
    if (pkg.mockingbird.discovery?.contract) neededFiles.push(pkg.mockingbird.discovery.contract)
  }
  for (const needed of neededFiles.filter(Boolean)) {
    if (!files.some((p) => p === needed || p.endsWith(`/${needed}`))) {
      fail(
        `${name}: npm tarball is missing ${needed}. Check package.json "files" and the build output.`,
      )
    }
  }
  if (files.length < 5) {
    fail(`${name}: npm tarball looks empty (${files.length} files). Refusing to publish.`)
  } else {
    console.log(`pack-check: tarball would include ${files.length} files`)
  }
}

// --- publint ---
const publint = await $`bunx publint`.cwd(pkgDir).nothrow()
if (publint.exitCode !== 0) {
  fail(`${name}: publint reported packaging problems — see output above`)
}

// --- arethetypeswrong (ESM-only consumer resolution) ---
const attw = await $`bunx --bun attw --pack . --profile esm-only`.cwd(pkgDir).nothrow()
if (attw.exitCode !== 0) {
  fail(`${name}: arethetypeswrong reported type-packaging problems — see output above`)
}

// --- bundle size: the code an entry loads eagerly must stay small (scripts/check-bundle-size.ts) ---
for (const problem of checkPackage(pkgDir)) fail(problem)

if (errors.length > 0) {
  console.error("")
  console.error(`pack-check FAILED (${errors.length}) — fix the issues above.`)
  console.error("Run: bun run build && bun run pack:check")
  process.exit(1)
}

console.log(`pack-check: ${name} OK`)

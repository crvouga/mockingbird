/**
 * Shared release planning for every public workspace package.
 *
 * Source of truth (same model as semantic-release in the legacy postgres-mem /
 * sqlite-mem repos): versions live in git tags, not in committed package.json
 * files. Each public package is tagged `<name>@<version>` at the commit it was
 * released from; package.json keeps the `0.0.0-development` placeholder.
 *
 * Emulator services (`@crvouga/mockingbird-service-<name>`), the shared runtime they depend
 * on (`@crvouga/mockingbird-runtime`) and the vendor-neutral tools are public. The helper
 * packages they build on are private and bundled into the runtime or a service
 * (scripts/bundle-service.ts), so a public package's sources are its own directory plus
 * every private workspace package its `src` reaches.
 *
 * A package is released when:
 *   - it has never been tagged (initial release), or
 *   - a releasable Conventional Commit touched its sources since its last tag, or
 *   - a public workspace package it depends on at runtime is being released.
 *
 * Bump: BREAKING / `type!` → major, feat → minor, fix/perf/revert/refactor/build/docs → patch,
 * dependency-only release → patch. test/ci/chore/style never release on their own.
 */
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { $ } from "bun"

export const root = join(import.meta.dir, "../..")
export const REPO = "crvouga-organization/mockingbird"
/** npm scope/name of the published packages; independent of the GitHub owner. */
export const NPM_PROJECT = "crvouga/mockingbird"
export const WORKFLOW_FILE = "ci.yml"
/** Where packuments are read. MOCKINGBIRD_NPM_REGISTRY points it at a fake or a mirror. */
export const NPM_REGISTRY = (
  process.env.MOCKINGBIRD_NPM_REGISTRY ?? "https://registry.npmjs.org"
).replace(/\/+$/, "")

// ── Timing and debug output ─────────────────────────────────────────
// Every progress line carries the time since the process started, so a slow step is visible
// in the log. RELEASE_DEBUG=1 also traces each registry request, poll and lock wait.

const startedAt = performance.now()
export const debugEnabled = /^(1|true|yes)$/i.test(process.env.RELEASE_DEBUG ?? "")

/** `[+12.3s]`: seconds since this process started. */
export function since(): string {
  return `[+${((performance.now() - startedAt) / 1000).toFixed(1)}s]`
}

/** A progress line with its elapsed time. */
export function log(message: string): void {
  console.log(`${since()} ${message}`)
}

/** A trace line, printed only with RELEASE_DEBUG=1. */
export function debug(message: string): void {
  if (debugEnabled) console.error(`${since()} debug: ${message}`)
}

/** Run `fn` over `items` with at most `limit` in flight; results keep the input order. */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      out[index] = await fn(items[index] as T, index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/** A promise-chain lock: `run` calls execute one at a time, in call order. */
export function mutex(label: string) {
  let tail: Promise<unknown> = Promise.resolve()
  return function run<T>(work: () => Promise<T>): Promise<T> {
    const queuedAt = performance.now()
    const result = tail.then(() => {
      const waited = performance.now() - queuedAt
      if (waited > 1_000) debug(`${label}: waited ${(waited / 1000).toFixed(1)}s for the lock`)
      return work()
    })
    tail = result.catch(() => {})
    return result
  }
}
export const PLACEHOLDER_VERSION = "0.0.0-development"
export const INITIAL_VERSION = "0.1.0"

/** Archived standalone packages superseded by workspace packages. */
export const LEGACY_PACKAGES = [
  {
    name: "@crvouga/postgres-mem",
    repo: "crvouga-organization/postgres-mem",
    replacement: "@crvouga/mockingbird-service-postgres",
  },
  {
    name: "@crvouga/sqlite-mem",
    repo: "crvouga-organization/sqlite-mem",
    replacement: "@crvouga/mockingbird-service-sqlite",
  },
] as const

export const legacyDeprecationMessage = (replacement: string): string =>
  `Moved to ${replacement} (https://github.com/${REPO}). This package is archived and no longer maintained.`

/** Packages once published from this repo whose workspace directory has since been deleted. */
export const REMOVED_PACKAGES = ["@crvouga/mockingbird", "@crvouga/mockingbird-openbao"] as const

export const RETIRED_DEPRECATION_MESSAGE = `No longer published: Mockingbird now ships only its emulator services (@crvouga/mockingbird-service-*), which bundle this code. See https://github.com/${REPO}.`

export type Retired = {
  name: string
  message: string
  /** Deprecate only once this package is on npm, so the message never points at nothing. */
  requires?: string
}

/**
 * npm packages this repo no longer publishes: the archived legacy packages, deleted
 * workspace packages, and every private workspace package (helpers are bundled into the
 * services, never published).
 * Releases deprecate the ones still live on npm; packages never published are skipped.
 */
export function retiredPackages(packages: WorkspacePackage[]): Retired[] {
  return [
    ...LEGACY_PACKAGES.map((l) => ({
      name: l.name,
      message: legacyDeprecationMessage(l.replacement),
      requires: l.replacement,
    })),
    ...[...REMOVED_PACKAGES, ...packages.filter((p) => !p.isPublic).map((p) => p.name)].map(
      (name) => ({ name, message: RETIRED_DEPRECATION_MESSAGE }),
    ),
  ]
}

// ── Workspace discovery ────────────────────────────────────────────

export type Manifest = {
  name?: string
  version?: string
  private?: boolean
  publishConfig?: { access?: string }
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

export type WorkspacePackage = {
  name: string
  dir: string
  relDir: string
  manifestPath: string
  isPublic: boolean
  /** Workspace packages this one needs at runtime (dependencies / peer / optional). */
  runtimeDeps: string[]
  /** Directories whose changes release this package: its own plus the private packages it bundles. */
  sourceDirs: string[]
}

const WORKSPACE_IMPORT = /\bfrom\s+["'](@crvouga\/mockingbird(?:-[a-z0-9-]+)?)(?:\/[^"']*)?["']/g

/** Workspace packages imported by a package's shipped `src` (tests excluded). */
function srcImports(dir: string): Set<string> {
  const out = new Set<string>()
  for (const rel of new Bun.Glob("src/**/*.ts").scanSync({ cwd: dir })) {
    if (rel.endsWith(".test.ts")) continue
    for (const m of readFileSync(join(dir, rel), "utf8").matchAll(WORKSPACE_IMPORT)) {
      if (m[1]) out.add(m[1])
    }
  }
  return out
}

export function discoverPackages(): WorkspacePackage[] {
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    workspaces: string[]
  }
  const found = new Map<string, Omit<WorkspacePackage, "sourceDirs"> & { deps: string[] }>()
  for (const pattern of rootManifest.workspaces) {
    for (const rel of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })) {
      const manifestPath = join(root, rel)
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest
      if (!manifest.name) continue
      const dir = join(manifestPath, "..")
      found.set(manifest.name, {
        name: manifest.name,
        dir,
        relDir: relative(root, dir),
        manifestPath,
        isPublic: manifest.private !== true && manifest.publishConfig?.access === "public",
        runtimeDeps: [],
        deps: Object.keys({
          ...manifest.dependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        }),
      })
    }
  }
  const isPrivate = (name: string) => found.has(name) && !found.get(name)?.isPublic
  /** Private workspace packages reached from `name`'s src, through their runtime deps. */
  const bundled = (name: string): string[] => {
    const seen = new Set<string>()
    const pkg = found.get(name)
    const queue = pkg ? [...srcImports(pkg.dir)].filter(isPrivate) : []
    for (let next = queue.pop(); next; next = queue.pop()) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(...(found.get(next)?.deps ?? []).filter(isPrivate))
    }
    return [...seen].sort()
  }
  return [...found.values()]
    .map(({ deps, ...pkg }) => ({
      ...pkg,
      runtimeDeps: deps.filter((d) => found.has(d)),
      sourceDirs: pkg.isPublic
        ? [pkg.relDir, ...bundled(pkg.name).map((d) => found.get(d)?.relDir as string)]
        : [pkg.relDir],
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Dependencies before dependents, so every published pin already exists on npm. */
export function topoSort<T extends { name: string; runtimeDeps: string[] }>(pkgs: T[]): T[] {
  const byName = new Map(pkgs.map((p) => [p.name, p]))
  const out: T[] = []
  const state = new Map<string, "visiting" | "done">()
  const visit = (pkg: T) => {
    const s = state.get(pkg.name)
    if (s === "done") return
    if (s === "visiting") throw new Error(`release: dependency cycle through ${pkg.name}`)
    state.set(pkg.name, "visiting")
    for (const dep of pkg.runtimeDeps) {
      const d = byName.get(dep)
      if (d) visit(d)
    }
    state.set(pkg.name, "done")
    out.push(pkg)
  }
  for (const pkg of pkgs) visit(pkg)
  return out
}

// ── Publish manifests ──────────────────────────────────────────────

const RUNTIME_DEP_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const

/**
 * Pin a manifest for packing: its own version, plus every `workspace:` runtime
 * dependency rewritten to the concrete version that dependency resolves to.
 *
 * Rewriting the specifiers here is what makes a published pin installable.
 * `bun pm pack` does substitute `workspace:*`, but from its lockfile view of the
 * workspace rather than the manifest on disk — so pinning only the `version`
 * field still ships `"<dep>": "0.0.0-development"`, a version that does not
 * exist on npm, and every consumer needs an override to install at all.
 */
export function pinManifest(raw: string, version: string, versions: Map<string, string>): string {
  // Fields this script does not model are preserved: JSON.parse keeps them.
  const manifest = JSON.parse(raw) as Manifest
  manifest.version = version
  for (const field of RUNTIME_DEP_FIELDS) {
    const deps = manifest[field]
    if (!deps) continue
    for (const [dep, range] of Object.entries(deps)) {
      if (!range.startsWith("workspace:")) continue
      const resolved = versions.get(dep)
      if (!resolved) {
        throw new Error(
          `release: ${manifest.name ?? "(unnamed)"} depends on ${dep} (${range}), which has no published version`,
        )
      }
      deps[dep] = resolved
    }
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

/** Runtime dependency pins a consumer could not resolve from npm alone. */
export function unresolvablePins(manifest: Manifest): string[] {
  const bad: string[] = []
  for (const field of RUNTIME_DEP_FIELDS) {
    for (const [dep, range] of Object.entries(manifest[field] ?? {})) {
      if (range.startsWith("workspace:") || range.includes(PLACEHOLDER_VERSION)) {
        bad.push(`${field}.${dep} = "${range}"`)
      }
    }
  }
  return bad
}

/** The `package.json` a consumer would install, read back out of a packed tarball. */
export async function packedManifest(tarball: string): Promise<Manifest> {
  const read = await $`tar -xzOf ${tarball} package/package.json`.quiet().nothrow()
  if (read.exitCode !== 0) throw new Error(`could not read package.json from ${tarball}`)
  return JSON.parse(read.stdout.toString()) as Manifest
}

/**
 * The peer dependencies a consumer installs to use every entry point of these packages.
 *
 * A peer marked optional in `peerDependenciesMeta` is still required by the entry points
 * that import it (e.g. a `./react` subpath needs `react`), so a project importing every
 * entry point installs optional peers too. Names in `provided` (the packages themselves, or
 * anything the consumer already pins) are left alone. When two packages declare different
 * ranges for one peer, the ranges are joined with a space: npm reads that as their
 * intersection, so the install fails loudly if no version satisfies both.
 */
export function consumerPeerDependencies(
  manifests: Manifest[],
  provided: ReadonlySet<string>,
): Record<string, string> {
  const ranges = new Map<string, string[]>()
  for (const manifest of manifests) {
    for (const [dep, range] of Object.entries(manifest.peerDependencies ?? {})) {
      if (provided.has(dep)) continue
      const seen = ranges.get(dep) ?? []
      if (!seen.includes(range)) seen.push(range)
      ranges.set(dep, seen)
    }
  }
  return Object.fromEntries(
    [...ranges].sort(([a], [b]) => a.localeCompare(b)).map(([dep, list]) => [dep, list.join(" ")]),
  )
}

// ── Git ────────────────────────────────────────────────────────────

export const tagName = (name: string, version: string): string => `${name}@${version}`

export async function latestTaggedVersion(name: string): Promise<string | null> {
  const result = await $`git tag --list ${`${name}@*`}`.cwd(root).quiet().nothrow()
  return latestVersionIn(name, result.text().split("\n"))
}

/** The highest `<name>@x.y.z` among `tags`, or null. */
export function latestVersionIn(name: string, tags: readonly string[]): string | null {
  const prefix = `${name}@`
  const versions = tags
    .map((t) => t.trim())
    .filter((t) => t.startsWith(prefix))
    .map((t) => t.slice(prefix.length))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
  if (versions.length === 0) return null
  return versions.sort((a, b) => Bun.semver.order(b, a))[0] ?? null
}

export type Commit = { hash: string; subject: string; body: string }

/** Non-merge commits since `tag` that touched any of `dirs` (PR commits are commitlint-enforced). */
export async function commitsTouching(tag: string, dirs: string[], to = "HEAD"): Promise<Commit[]> {
  const sep = "\u001e"
  const result =
    await $`git log --no-merges ${`--format=%H%x1f%s%x1f%b${sep}`} ${`${tag}..${to}`} -- ${dirs}`
      .cwd(root)
      .quiet()
  return result
    .text()
    .split(sep)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const [hash = "", subject = "", body = ""] = block.split("\u001f")
      return { hash: hash.trim(), subject: subject.trim(), body: body.trim() }
    })
}

// ── Conventional Commits ───────────────────────────────────────────

export type Bump = "major" | "minor" | "patch"
const ORDER: Bump[] = ["patch", "minor", "major"]
const PATCH_TYPES = new Set(["fix", "perf", "revert", "refactor", "build", "docs"])
const HEADER = /^(\w+)(\([^)]*\))?(!)?:\s*(.*)$/

export function parseCommit(commit: Commit): { type: string | null; bump: Bump | null } {
  const m = commit.subject.match(HEADER)
  const type = m?.[1] ?? null
  if (m?.[3] === "!" || /^BREAKING[ -]CHANGE:/m.test(commit.body)) return { type, bump: "major" }
  if (type === "feat") return { type, bump: "minor" }
  if (type && PATCH_TYPES.has(type)) return { type, bump: "patch" }
  return { type, bump: null }
}

export const stripType = (subject: string): string => subject.match(HEADER)?.[4] ?? subject

export function maxBump(bumps: (Bump | null)[]): Bump | null {
  let best: Bump | null = null
  for (const b of bumps) if (b && (!best || ORDER.indexOf(b) > ORDER.indexOf(best))) best = b
  return best
}

export function bumpVersion(version: string, bump: Bump): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version)
  if (!match) throw new Error(`Invalid release version: ${version}`)
  const [major = 0, minor = 0, patch = 0] = match.slice(1, 4).map(Number)
  if (bump === "major") return `${major + 1}.0.0`
  if (bump === "minor") return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

/** Name reservations contain no code and must not change the first release version. */
export function firstReleaseVersion(published: readonly string[]): string {
  const latest = published
    .filter((version) => version !== RESERVED_VERSION)
    .sort((a, b) => Bun.semver.order(b, a))[0]
  return latest ? bumpVersion(latest, "patch") : INITIAL_VERSION
}

// ── npm ────────────────────────────────────────────────────────────

/** Published versions, `[]` if the package does not exist, or an error string. */
type Packument = { versions?: Record<string, unknown>; time?: Record<string, string> }

/**
 * GET a packument straight from the registry, bypassing caches like `npm view --prefer-online`.
 * A direct fetch costs ~100ms where spawning npm cost about a second, and the release reads
 * hundreds of packuments. `null` when the package does not exist. Retries transient failures.
 */
async function fetchPackument(
  name: string,
  abbreviated: boolean,
): Promise<Packument | null | { error: string }> {
  const url = `${NPM_REGISTRY}/${name.replaceAll("/", "%2f")}`
  let detail = ""
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await Bun.sleep(500 * attempt)
    const at = performance.now()
    try {
      const res = await fetch(url, {
        headers: {
          accept: abbreviated ? "application/vnd.npm.install-v1+json" : "application/json",
          "cache-control": "no-cache",
        },
        signal: AbortSignal.timeout(30_000),
      })
      debug(`GET ${url} → ${res.status} in ${Math.round(performance.now() - at)}ms`)
      if (res.status === 404) return null
      if (res.ok) return (await res.json()) as Packument
      detail = `registry returned HTTP ${res.status} for ${name}`
      if (res.status < 500 && res.status !== 429) break
    } catch (error) {
      detail = `registry request for ${name} failed: ${error instanceof Error ? error.message : String(error)}`
      debug(detail)
    }
  }
  return { error: detail }
}

/** Every version npm lists for `name` (`[]` if the package does not exist). */
export async function npmVersions(name: string): Promise<string[] | { error: string }> {
  const doc = await fetchPackument(name, true)
  if (doc === null) return []
  if ("error" in doc) return { error: doc.error as string }
  return Object.keys(doc.versions ?? {})
}

/**
 * Versions npm will never accept again: published once, then unpublished or removed by npm.
 * They stay in the packument's `time` map but not in `versions`, and every publish of one fails
 * with E400 "Cannot publish over previously published version". `[]` if the package is new.
 */
export async function npmBurntVersions(name: string): Promise<string[] | { error: string }> {
  const doc = await fetchPackument(name, false)
  if (doc === null) return []
  if ("error" in doc) return { error: doc.error as string }
  return burntVersions(doc.time ?? {}, Object.keys(doc.versions ?? {}))
}

export function burntVersions(time: Record<string, string>, live: string[]): string[] {
  const listed = new Set(live)
  return Object.keys(time).filter(
    (v) => v !== "created" && v !== "modified" && v !== "unpublished" && !listed.has(v),
  )
}

/** The planned version, or the next patch npm can still accept. */
export function skipBurnt(version: string, burnt: ReadonlySet<string>): string {
  let next = version
  while (burnt.has(next)) next = bumpVersion(next, "patch")
  return next
}

/** Why `npm publish` failed, from its output. Only an auth failure points at the Trusted Publisher. */
export function publishFailureKind(output: string): "version-taken" | "auth" | "other" {
  if (/cannot publish over (?:the )?previously published version|EPUBLISHCONFLICT/i.test(output)) {
    return "version-taken"
  }
  if (/ENEEDAUTH|E401|E403|E404|\b40[134]\b|OIDC|trusted publish/i.test(output)) return "auth"
  return "other"
}

/** npm can accept a publish before registry readers can resolve the version. */
/** Poll delays: quick at first (npm often lists a small package within seconds), then every 10s. */
export function visibilityDelayMs(attempt: number): number {
  return [2_000, 3_000, 5_000][attempt] ?? 10_000
}

export const VISIBILITY_TIMEOUT_MS = 15 * 60_000

export async function waitForNpmVersion(
  name: string,
  version: string,
  options: {
    versions?: typeof npmVersions
    sleep?: (ms: number) => Promise<unknown>
  } = {},
): Promise<string | null> {
  const versions = options.versions ?? npmVersions
  const sleep = options.sleep ?? Bun.sleep
  let detail = "version is not listed"
  // Poll for fifteen minutes: a multi-megabyte tarball can take npm more than five to list.
  // Do not tag a pending publish: subsequent plans use tags to decide which dependency
  // versions are ready for consumers.
  let waited = 0
  for (let attempt = 0; ; attempt++) {
    const published = await versions(name)
    if (Array.isArray(published) && published.includes(version)) {
      if (attempt > 0) log(`${name}@${version} is visible on npm (after ${waited / 1000}s)`)
      return null
    }
    detail = Array.isArray(published) ? "version is not listed" : published.error
    if (waited >= VISIBILITY_TIMEOUT_MS) break
    if (attempt === 0) log(`waiting for ${name}@${version} to become visible on npm`)
    else debug(`${name}@${version} not visible yet after ${waited / 1000}s (${detail})`)
    const delay = Math.min(visibilityDelayMs(attempt), VISIBILITY_TIMEOUT_MS - waited)
    await sleep(delay)
    waited += delay
  }
  return `${name}@${version} is not visible on npm after 15 minutes (${detail}). npm may still be processing it; retry the release.`
}

/**
 * Why a package cannot be published from this run, or null.
 * Trusted Publishing (OIDC) can only publish new versions of a package that exists on npm;
 * creating one needs an interactive local npm login. Only that package is blocked: the rest
 * of the run keeps releasing (docs/RELEASING.md).
 */
export function initialPackageBlocker(
  published: string[],
  run: { inCi: boolean; local: boolean; dryRun: boolean },
): string[] | null {
  if (published.length > 0 || !run.inCi || run.local || run.dryRun) return null
  return [
    "package does not exist on npm yet, and Trusted Publishing (OIDC) cannot create packages.",
    "First-publish it with an interactive maintainer login, attach this workflow as its Trusted",
    "Publisher, then re-run CI: bun run release:seed",
  ]
}

/**
 * The closing errors for releases only the local seed can finish: packages that are not on npm
 * yet, and published ones whose OIDC publish npm rejected (no usable Trusted Publisher).
 * "Every other package was released" is claimed only when nothing else failed.
 */
export function seedSummary(run: {
  needsSeed: string[]
  needsTrust: string[]
  failed: number
}): string[] {
  const { needsSeed, needsTrust, failed } = run
  if (needsSeed.length === 0 && needsTrust.length === 0) return []
  const lines: string[] = []
  if (needsSeed.length > 0) {
    lines.push(
      `::error::${needsSeed.length} initial npm package(s) need an interactive local seed: ${needsSeed.join(", ")}`,
    )
  }
  if (needsTrust.length > 0) {
    lines.push(
      `::error::${needsTrust.length} published package(s) were rejected by npm Trusted Publishing and need their publisher attached by the local seed: ${needsTrust.join(", ")}`,
    )
  }
  const others = failed === needsSeed.length + needsTrust.length
  const command =
    needsSeed.length > 0
      ? "bun run release:seed"
      : "bun run release:seed -- --trust-only --refresh-rejected"
  lines.push(`${others ? "Every other package was released. " : ""}Run ${command}, then retry CI.`)
  return lines
}

/**
 * Attempt every release in order (dependencies first). A release that fails, or whose
 * dependency failed, never stops the independent ones. Returns the names that did not release.
 */
export async function releaseInOrder<R extends { pkg: { name: string; runtimeDeps: string[] } }>(
  releases: R[],
  attempt: (release: R) => Promise<boolean>,
  onSkip: (release: R, blockedBy: string[]) => void,
): Promise<Set<string>> {
  const failed = new Set<string>()
  for (const release of releases) {
    const blockedBy = release.pkg.runtimeDeps.filter((d) => failed.has(d))
    if (blockedBy.length > 0) {
      failed.add(release.pkg.name)
      onSkip(release, blockedBy)
    } else if (!(await attempt(release))) {
      failed.add(release.pkg.name)
    }
  }
  return failed
}

export function redact(text: string): string {
  return text
    .replace(/npm_[A-Za-z0-9]{20,}/g, "npm_***")
    .replace(/_authToken=\S+/g, "_authToken=***")
}

const RETRYABLE_GITHUB =
  /HTTP (?:500|502|503|504)\b|secondary rate limit|abuse detection|rate limit exceeded/i

/** GitHub occasionally returns 500 while creating many releases; those are worth retrying. */
export function isRetryableGitHubError(text: string): boolean {
  return RETRYABLE_GITHUB.test(text)
}

/** 5s, 10s, 20s, 40s, then 60s. `attempt` is 0-based. */
export function githubRetryDelayMs(attempt: number): number {
  return Math.min(5000 * 2 ** attempt, 60_000)
}

// ── Plan ───────────────────────────────────────────────────────────

export type Release = {
  pkg: WorkspacePackage
  previous: string | null
  version: string
  bump: Bump | "initial"
  commits: Commit[]
  /** Workspace dependencies released in the same run. */
  dependencyUpdates: string[]
}

export type Plan = {
  packages: WorkspacePackage[]
  /** Version every public package resolves to after this run (released or last tag). */
  versions: Map<string, string>
  releases: Release[]
}

export async function computePlan(): Promise<Plan> {
  const packages = discoverPackages()
  const publicPkgs = packages.filter((p) => p.isPublic)
  const versions = new Map<string, string>()
  const releases = new Map<string, Release>()

  // One tag listing for every package, then each package's npm and git lookups in parallel.
  const tags = (await $`git tag --list`.cwd(root).quiet()).text().split("\n")
  const planned = await mapPool(publicPkgs, 8, async (pkg): Promise<Release | string | null> => {
    const previous = latestVersionIn(pkg.name, tags)
    if (!previous) {
      // Never tagged: first release. If npm already has versions (e.g. a manual
      // seed), release the next patch above them so provenance builds win.
      const published = await npmVersions(pkg.name)
      if (!Array.isArray(published)) throw new Error(`npm view ${pkg.name}: ${published.error}`)
      return {
        pkg,
        previous: null,
        version: firstReleaseVersion(published),
        bump: "initial",
        commits: [],
        dependencyUpdates: [],
      }
    }
    const commits = await commitsTouching(tagName(pkg.name, previous), pkg.sourceDirs)
    const bump = maxBump(commits.map((c) => parseCommit(c).bump))
    if (!bump) return previous
    return {
      pkg,
      previous,
      version: bumpVersion(previous, bump),
      bump,
      commits: commits.filter((c) => parseCommit(c).bump),
      dependencyUpdates: [],
    }
  })
  publicPkgs.forEach((pkg, index) => {
    const result = planned[index]
    if (result === null || result === undefined) return
    if (typeof result === "string") {
      versions.set(pkg.name, result)
      return
    }
    if (result.previous) versions.set(pkg.name, result.previous)
    releases.set(pkg.name, result)
  })

  // Workspace deps are pinned exactly at pack time, so dependents must re-release.
  let changed = true
  while (changed) {
    changed = false
    for (const pkg of publicPkgs) {
      const updated = pkg.runtimeDeps.filter((d) => releases.has(d))
      if (updated.length === 0) continue
      const existing = releases.get(pkg.name)
      if (existing) {
        existing.dependencyUpdates = updated
        continue
      }
      const previous = versions.get(pkg.name)
      if (!previous) continue
      releases.set(pkg.name, {
        pkg,
        previous,
        version: bumpVersion(previous, "patch"),
        bump: "patch",
        commits: [],
        dependencyUpdates: updated,
      })
      changed = true
    }
  }

  // A version npm burnt (published, then removed) can never be published again; without this
  // every later run plans it again and fails with E400 forever.
  const queue = [...releases.values()]
  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      let burnt = await npmBurntVersions(r.pkg.name)
      if (!Array.isArray(burnt)) burnt = await npmBurntVersions(r.pkg.name)
      if (!Array.isArray(burnt)) throw new Error(`npm view ${r.pkg.name}: ${burnt.error}`)
      const version = skipBurnt(r.version, new Set(burnt))
      if (version !== r.version) {
        console.warn(
          `::warning::${r.pkg.name}@${r.version} was published and removed on npm before; releasing ${version} instead`,
        )
        r.version = version
      }
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker))

  for (const r of releases.values()) versions.set(r.pkg.name, r.version)
  const ordered = topoSort(publicPkgs).filter((p) => releases.has(p.name))
  return {
    packages,
    versions,
    releases: ordered.map((p) => releases.get(p.name) as Release),
  }
}

/** Releasable commits grouped under Breaking / Features / Fixes headings, as Markdown lines. */
function commitSections(commits: Commit[]): string[] {
  const lines: string[] = []
  const link = (c: Commit) =>
    `- ${stripType(c.subject)} ([${c.hash.slice(0, 7)}](https://github.com/${REPO}/commit/${c.hash}))`
  const sections: [string, (c: Commit) => boolean][] = [
    ["⚠️ Breaking changes", (c) => parseCommit(c).bump === "major"],
    ["Features", (c) => parseCommit(c).bump === "minor"],
    ["Fixes and improvements", (c) => parseCommit(c).bump === "patch"],
  ]
  for (const [title, match] of sections) {
    const matched = commits.filter(match)
    if (matched.length === 0) continue
    lines.push(`### ${title}`, "", ...matched.map(link), "")
  }
  return lines
}

export function releaseNotes(release: Release, versions: Map<string, string>): string {
  const lines: string[] = []
  if (release.bump === "initial") lines.push("Initial release.", "")
  lines.push(...commitSections(release.commits))
  if (release.dependencyUpdates.length > 0) {
    lines.push(
      "### Dependencies",
      "",
      ...release.dependencyUpdates.map((d) => `- \`${d}@${versions.get(d)}\``),
      "",
    )
  }
  const pkgUrl = `https://www.npmjs.com/package/${release.pkg.name}/v/${release.version}`
  lines.push(`npm: [${release.pkg.name}@${release.version}](${pkgUrl})`)
  return lines.join("\n")
}

/**
 * The package's whole changelog, newest first: the release being cut (when given),
 * then every tagged release, each with the releasable commits since the tag before it.
 * Built from git tags at publish time, so nothing version-shaped is ever committed.
 */
export async function changelog(pkg: WorkspacePackage, upcoming?: Release): Promise<string> {
  const listed = await $`git tag --list ${`${pkg.name}@*`}`.cwd(root).quiet().nothrow()
  const tagged = listed
    .text()
    .split("\n")
    .map((t) => t.trim().slice(pkg.name.length + 1))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => Bun.semver.order(b, a))
  const lines = [`# Changelog — ${pkg.name}`, ""]
  if (upcoming) {
    lines.push(`## ${upcoming.version} (${new Date().toISOString().slice(0, 10)})`, "")
    if (upcoming.bump === "initial") lines.push("Initial release.", "")
    lines.push(...commitSections(upcoming.commits))
    if (upcoming.dependencyUpdates.length > 0) {
      lines.push("### Dependencies", "", ...upcoming.dependencyUpdates.map((d) => `- \`${d}\``), "")
    }
  }
  for (const [index, version] of tagged.entries()) {
    const tag = tagName(pkg.name, version)
    const date = (await $`git log -1 --format=%as ${tag}`.cwd(root).quiet().nothrow()).text().trim()
    lines.push(`## ${version}${date ? ` (${date})` : ""}`, "")
    const previous = tagged[index + 1]
    if (previous === undefined) {
      lines.push("Initial release.", "")
      continue
    }
    const commits = await commitsTouching(tagName(pkg.name, previous), pkg.sourceDirs, tag)
    const sections = commitSections(commits)
    lines.push(...(sections.length > 0 ? sections : ["Dependency updates only.", ""]))
  }
  return `${lines.join("\n").trimEnd()}\n`
}

// ── Name reservation ───────────────────────────────────────────────

/**
 * A new public package is reserved on npm before it merges: a placeholder version under its
 * own dist-tag lets OIDC publish the real first release from CI (OIDC cannot create packages).
 * Versions come from git tags, so the placeholder never affects the release plan.
 */
export const RESERVED_VERSION = "0.0.0-reserved"
export const RESERVED_DIST_TAG = "reserved"

export function reserveCommand(): string {
  return "bun run release:seed -- --reserve"
}

/** The placeholder's package.json: no code, no bin, nothing a consumer could run. */
export function reservationManifest(name: string): string {
  return `${JSON.stringify(
    {
      name,
      version: RESERVED_VERSION,
      description: `Placeholder reserving ${name} for its first release from ${REPO}. Install a release version instead.`,
      license: "MIT",
      repository: { type: "git", url: `git+https://github.com/${REPO}.git` },
      files: ["README.md"],
    },
    null,
    2,
  )}\n`
}

export function reservationReadme(name: string): string {
  return `# ${name}\n\nThis version only reserves the package name. Releases are published from https://github.com/${REPO}.\n`
}

/** Public packages npm has never seen, and packages npm could not be asked about. */
export async function unreservedPackages(
  names: string[],
  versions: (name: string) => Promise<string[] | { error: string }> = npmVersions,
): Promise<{ missing: string[]; errors: { name: string; error: string }[] }> {
  const missing: string[] = []
  const errors: { name: string; error: string }[] = []
  const queue = [...names]
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      let result = await versions(name)
      // One retry: a registry blip should not fail a pull request.
      if (!Array.isArray(result)) result = await versions(name)
      if (!Array.isArray(result)) errors.push({ name, error: result.error })
      else if (result.length === 0) missing.push(name)
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker))
  return { missing: missing.sort(), errors: errors.sort((a, b) => a.name.localeCompare(b.name)) }
}

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { discoverPackages, root, WORKFLOW_FILE } from "../release/lib.ts"
import { command, inspect, pool, yamlFile } from "./io.ts"
import { type HealthItem, report } from "./report.ts"

export function releaseConfiguration(workflow: Record<string, unknown>): string[] {
  const jobs = workflow.jobs as
    | Record<
        string,
        {
          permissions?: Record<string, string>
          environment?: unknown
          steps?: Array<{ env?: Record<string, string>; with?: Record<string, unknown> }>
        }
      >
    | undefined
  const release = jobs?.release
  const global = workflow.permissions as Record<string, string> | undefined
  const problems: string[] = []
  if (!release) return ["Release job is missing"]
  const effective = release.permissions ?? global
  if (effective?.["id-token"] !== "write") problems.push("Release lacks id-token: write")
  if (effective?.contents !== "write")
    problems.push("Release lacks contents: write for tags and GitHub Releases")
  if (release.environment)
    problems.push("Release is scoped to an environment, unlike the configured npm publisher")
  for (const step of release.steps ?? []) {
    if (step.env?.NODE_AUTH_TOKEN || step.env?.NPM_TOKEN || step.with?.["registry-url"])
      problems.push("Release config adds legacy npm authentication that can interfere with OIDC")
  }
  return problems
}

export async function runRepositoryHealth() {
  const items: HealthItem[] = []
  const errors = releaseConfiguration(yamlFile(`.github/workflows/${WORKFLOW_FILE}`))
  items.push({
    id: "release-oidc",
    status: errors.length ? "fail" : "ok",
    message:
      errors.join("; ") ||
      "Release grants OIDC and tag permissions, uses no environment or legacy npm token.",
    remedy: "Correct .github/workflows/ci.yml and keep it consistent with npm publishers.",
  })
  const publishSource = readFileSync(join(root, ".github/workflows/publish.yml"), "utf8")
  const wrangler = JSON.parse(readFileSync(join(root, "sites/docs/wrangler.jsonc"), "utf8")) as {
    name?: string
    main?: string
    assets?: { directory?: string }
    durable_objects?: unknown
    routes?: Array<{ pattern?: string; custom_domain?: boolean }>
  }
  const staticWorker =
    wrangler.name === "mockingbird-docs" &&
    wrangler.main === undefined &&
    wrangler.durable_objects === undefined &&
    wrangler.assets?.directory === "./dist" &&
    Boolean(
      wrangler.routes?.some(
        (route) => route.pattern === "mockingbird.codes" && route.custom_domain === true,
      ),
    )
  const publishing =
    staticWorker &&
    publishSource.includes("CLOUDFLARE_API_TOKEN") &&
    publishSource.includes("CLOUDFLARE_ACCOUNT_ID") &&
    publishSource.includes("bun run docs:build") &&
    !publishSource.includes("uses: crvouga/")
  items.push({
    id: "docs-publish-contract",
    status: publishing ? "ok" : "fail",
    message: publishing
      ? "Docs deploy builds static assets and publishes directly to Cloudflare Workers Static Assets (mockingbird.codes)."
      : "Docs publish workflow or sites/docs/wrangler.jsonc differs from the self-contained static Cloudflare contract.",
    remedy: "Check .github/workflows/publish.yml and sites/docs/wrangler.jsonc.",
  })
  for (const pkg of discoverPackages().filter((entry) => entry.isPublic)) {
    const manifest = JSON.parse(readFileSync(pkg.manifestPath, "utf8")) as {
      version?: string
      publishConfig?: { access?: string; provenance?: boolean }
      files?: string[]
    }
    const ready =
      manifest.version === "0.0.0-development" &&
      manifest.publishConfig?.access === "public" &&
      manifest.publishConfig.provenance === true &&
      manifest.files?.includes("dist")
    items.push({
      id: pkg.name,
      status: ready ? "ok" : "fail",
      message: ready
        ? "Public manifest uses release-time versions, provenance, and dist packaging."
        : "Manifest version, public access, provenance, or dist files are misconfigured.",
      remedy: `Inspect ${pkg.relDir}/package.json.`,
    })
  }
  const syncs = [
    "check:agents",
    "check:worktree",
    "check:llms",
    "check:readme",
    "check:brands",
    "check:parity-tiers",
    "check:service-discovery",
  ]
  items.push(
    ...(await pool(
      syncs,
      (script) =>
        inspect(script, async () => {
          try {
            await command([process.execPath, "run", script], 60_000)
          } catch {
            return {
              id: script,
              status: "fail",
              message: "Repository configuration or generated files are stale.",
              remedy: `bun run ${script} (shows exact files and regeneration instructions)`,
            }
          }
          return {
            id: script,
            status: "ok",
            message: "Repository/generated configuration is current.",
          }
        }),
      2,
    )),
  )
  const resolver = existsSync(join(root, ".github/resolve-issues-app.json"))
  items.push({
    id: "issue-resolver-login",
    status: resolver ? "ok" : "optional",
    message: resolver
      ? "GitHub App configuration exists; interactive user credentials are checked when dispatching."
      : "Issue resolver GitHub App setup has not been configured in this checkout.",
    ...(!resolver
      ? {
          remedy:
            "bun github:resolve-issues setup (only needed to dispatch autonomous issue resolution)",
        }
      : {}),
  })
  return report("repository", "Repository infrastructure configuration", items)
}

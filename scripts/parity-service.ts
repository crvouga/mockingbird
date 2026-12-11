/** OpenAPI walks plus named business scenarios. Missing or excluded evidence exits 2, never a pass. */
import { join } from "node:path"
import type { Result } from "./parity-scenarios/core.ts"
import { hasScenarios, resultExitCode, runScenarios, writeReport } from "./parity-scenarios.ts"
import { parityServices, resolveSelector, SCENARIO_ONLY_SERVICES } from "./parity-tiers.ts"

const root = join(import.meta.dir, "..")

async function main(): Promise<number> {
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  let wanted: string[]
  try {
    wanted = resolveSelector(args)
  } catch (error) {
    console.error((error as Error).message)
    return 2
  }
  if (args.length > 0 && wanted.length === 0) {
    console.log(`no services match ${args.join(" ")}; nothing to run`)
    return 0
  }
  if (!wanted.length) {
    console.error(
      `usage: bun run parity:service -- <service…> | --all | --tier=<hot|warm|cold>\nservices: ${parityServices()
        .map((service) => `${service.name} (${service.tier})`)
        .join(", ")}`,
    )
    return 2
  }
  const results: Result[] = []
  let walkFailed = false
  for (const name of wanted) {
    console.log(`\n── ${name} ─────────────────────────────`)
    if (name === "openai") {
      results.push({
        service: name,
        scenario: "live-inference",
        outcome: "excluded",
        evidence: "none",
        detail:
          "subscription-only policy excludes billed inference; use deterministic local contract tests",
      })
    } else {
      if (hasScenarios(name)) {
        results.push(...(await runScenarios(name)))
        // Preserve completed business evidence if the subsequent legacy walk times out.
        if (Bun.env.PARITY_SCENARIO_REPORT)
          await writeReport(Bun.env.PARITY_SCENARIO_REPORT, results)
      }
      if (!SCENARIO_ONLY_SERVICES.includes(name)) {
        const child = Bun.spawn(["bun", "run", "--cwd", `packages/service/${name}`, "parity"], {
          cwd: root,
          stdio: ["inherit", "inherit", "inherit"],
        })
        const code = await child.exited
        results.push({
          service: name,
          scenario: name === "oauth" ? "public-discovery-jwks" : "openapi-walk",
          outcome: code === 0 ? "passed" : "unavailable",
          evidence: code === 0 ? "live" : "none",
          detail:
            code === 0
              ? "package live parity passed"
              : code === 2
                ? "package reported missing credentials or excluded live evidence"
                : "package parity failed; inspect its log (not classified as a business-scenario mismatch)",
        })
        // Legacy walks do not distinguish transport failures from mismatches. Keep the failure
        // exit status without auto-filing an issue that asserts unobserved vendor divergence.
        if (code !== 0 && code !== 2) walkFailed = true
      }
    }
    if (Bun.env.PARITY_SCENARIO_REPORT) await writeReport(Bun.env.PARITY_SCENARIO_REPORT, results)
  }
  console.log("\nlive parity summary")
  for (const result of results)
    console.log(`  ${result.service}/${result.scenario}: ${result.outcome} (${result.detail})`)
  return walkFailed ? 1 : resultExitCode(results)
}

if (import.meta.main) process.exit(await main())

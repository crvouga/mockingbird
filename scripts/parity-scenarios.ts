/** Run with `bun scripts/parity-scenarios.ts <service...> [--local] [--scenario=<id>]`. */
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import {
  compareScenario,
  type Result,
  type Scenario,
  Unavailable,
} from "./parity-scenarios/core.ts"
import { githubScenarios } from "./parity-scenarios/github.ts"
import { paddleScenarios } from "./parity-scenarios/paddle.ts"
import { stripeScenarios } from "./parity-scenarios/stripe.ts"
import { credentialProblem, liveTarget, mockTarget } from "./parity-scenarios/targets.ts"

export const scenarios = [...stripeScenarios, ...paddleScenarios, ...githubScenarios]
export const SCENARIO_SERVICES = ["stripe", "paddle", "github"] as const
export const hasScenarios = (name: string): name is Scenario["service"] =>
  SCENARIO_SERVICES.some((service) => service === name)

export async function runScenarios(
  service: Scenario["service"],
  options: { local?: boolean; scenario?: string } = {},
): Promise<Result[]> {
  const results: Result[] = []
  const selected = scenarios.filter(
    (entry) => entry.service === service && (!options.scenario || entry.id === options.scenario),
  )
  if (!selected.length) throw new Error("no scenario matches the selector")
  const problem = options.local ? undefined : credentialProblem(service, process.env)
  for (const scenario of selected) {
    const base = { service, scenario: scenario.id }
    if (problem)
      results.push({ ...base, outcome: "unavailable", evidence: "none", detail: problem })
    else {
      try {
        // Create the local side first: an import failure must not leak a live webhook listener.
        const mock = await mockTarget(scenario)
        const real = options.local ? await mockTarget(scenario) : await liveTarget(scenario)
        results.push(await compareScenario(scenario, real, mock, options.local ? "local" : "live"))
      } catch (error) {
        results.push({
          ...base,
          outcome: "unavailable",
          evidence: "none",
          detail: error instanceof Unavailable ? error.message : "scenario setup failed",
        })
      }
    }
    const result = results.at(-1)
    if (result)
      console.log(
        `${result.service}/${result.scenario}: ${result.outcome} (${result.evidence}; ${result.detail})`,
      )
  }
  return results
}

export async function writeReport(path: string, results: Result[]): Promise<void> {
  mkdirSync(dirname(path), { recursive: true })
  await Bun.write(path, `${JSON.stringify({ version: 1, results }, null, 2)}\n`)
}
export const resultExitCode = (results: Result[]): number =>
  results.some((entry) => entry.outcome === "diverged")
    ? 1
    : results.some((entry) => entry.outcome === "unavailable" || entry.outcome === "excluded")
      ? 2
      : 0

if (import.meta.main) {
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  const local = args.includes("--local")
  const scenario = args.find((arg) => arg.startsWith("--scenario="))?.slice("--scenario=".length)
  const names = args.filter((arg) => !arg.startsWith("--"))
  const unknown = args.find(
    (arg) => arg.startsWith("--") && arg !== "--local" && !arg.startsWith("--scenario="),
  )
  if (unknown || !names.length || names.some((name) => !hasScenarios(name))) {
    console.error(
      "usage: bun scripts/parity-scenarios.ts <stripe|paddle|github...> [--local] [--scenario=<id>]",
    )
    process.exit(2)
  }
  const results: Result[] = []
  for (const name of names)
    if (hasScenarios(name))
      results.push(...(await runScenarios(name, { local, ...(scenario ? { scenario } : {}) })))
  if (Bun.env.PARITY_SCENARIO_REPORT) await writeReport(Bun.env.PARITY_SCENARIO_REPORT, results)
  process.exit(resultExitCode(results))
}

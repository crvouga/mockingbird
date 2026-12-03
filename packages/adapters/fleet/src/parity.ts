import { readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { MockingbirdConfig } from "@crvouga/mockingbird-adapter-node"
import type { InstalledParity, ParityDivergence } from "@crvouga/mockingbird-parity"

type InstalledManifest = {
  name?: string
  version?: string
  mockingbird?: { parityTier?: string }
}

async function serviceManifest(location: string, name: string): Promise<InstalledManifest> {
  for (let directory = dirname(location); ; directory = dirname(directory)) {
    const manifest = await readFile(join(directory, "package.json"), "utf8").catch((error) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
    if (manifest) {
      const parsed = JSON.parse(manifest) as InstalledManifest
      if (parsed.name === name) return parsed
    }
    if (directory === dirname(directory)) throw new Error(`could not read ${name} metadata`)
  }
}

const block = (value: unknown) =>
  (JSON.stringify(value, null, 2) ?? "unavailable")
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n")

function parityIssue(
  packageName: string,
  version: string,
  service: string,
  seed: number,
  divergence: ParityDivergence,
) {
  const { operationId, kind, requests, oracle, emulator } = divergence
  const title = `[${service}] parity: ${operationId} (${kind})`
  const body = [
    "## Service",
    `- Package: \`${packageName}@${version}\`\n- Runtime: Node ${process.versions.node}\n- Client: raw fetch\n- Oracle: vendor sandbox\n- Evidence: live parity run with FC_SEED=${seed}`,
    "## What diverges",
    `\`${operationId}\` reported \`${kind}\`.`,
    "## Reproduction",
    `Replay the same configuration, safety flags, and run limits with \`--seed=${seed}\`. The shrunk operation sequence follows.\n\n${block(requests)}`,
    "## Oracle response",
    block(oracle),
    "## Emulator response",
    block(emulator),
  ].join("\n\n")
  return { title, body }
}

export async function runFleetParity(
  values: Record<string, unknown>,
  config: MockingbirdConfig,
  projectRoot: string,
): Promise<number> {
  const selected = values.service
  if (
    typeof selected !== "string" ||
    !config?.services ||
    !Object.hasOwn(config.services, selected)
  )
    throw new Error("--service must name an entry in the fleet configuration")
  const service = config.services[selected]?.target ?? selected
  if (typeof service !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(service))
    throw new Error("invalid service suffix")
  if (values["safe-only"] && values["include-unsafe"])
    throw new Error("--safe-only and --include-unsafe are mutually exclusive")
  const rawSeed = values.seed
  const seed = rawSeed === undefined ? undefined : Number(rawSeed)
  if (
    seed !== undefined &&
    (typeof rawSeed !== "string" || !/^-?\d+$/.test(rawSeed) || (seed | 0) !== seed)
  )
    throw new Error("--seed must be a signed 32-bit integer")
  const packageName = `@crvouga/mockingbird-service-${service}`
  const require = createRequire(resolve(projectRoot, "package.json"))
  let entry: string
  try {
    entry = require.resolve(packageName)
  } catch {
    throw new Error(`install ${packageName} in the consumer project`)
  }
  const manifest = await serviceManifest(entry, packageName)
  const tier = manifest.mockingbird?.parityTier
  let parityEntry: string | undefined
  if (tier === "hot" || tier === "warm") {
    try {
      parityEntry = require.resolve(`${packageName}/parity`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error
    }
  }
  if (!parityEntry || !manifest.version) {
    console.error(
      `${service}: ${tier === "cold" ? "cold-tier parity" : "installed parity is not configured"}`,
    )
    return 3
  }

  const { runParity } = (await import(pathToFileURL(parityEntry).href)) as {
    runParity?: InstalledParity
  }
  if (typeof runParity !== "function") {
    console.error(`${service}: installed parity is not configured`)
    return 3
  }
  const result = await runParity({
    includeUnsafe: values["include-unsafe"] === true,
    env: process.env,
    ...(seed === undefined ? {} : { seed }),
  })
  if (result.status === "credentials") {
    console.error(`${service}: set ${result.variables.join(", ")} in the environment`)
    return 2
  }
  if (result.status === "error") {
    console.error(`${service}: could not complete parity; check the sandbox and run settings`)
    return 1
  }

  const { version } = manifest
  const divergences =
    result.status === "diverged"
      ? [
          {
            ...result.divergence,
            issue: parityIssue(
              packageName,
              version,
              service,
              result.report.seed,
              result.divergence,
            ),
          },
        ]
      : []
  const report = {
    ...result.report,
    service,
    version,
    timestamp: new Date().toISOString(),
    divergences,
  }
  const out = typeof values.out === "string" ? values.out : "report.json"
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  console.log(`${service}: parity ${result.status}; report written to ${out}`)
  return result.status === "diverged" ? 1 : 0
}

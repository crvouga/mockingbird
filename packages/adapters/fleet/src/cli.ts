#!/usr/bin/env node
import type { EventEmitter } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import {
  createInstalledServiceLoader,
  fleetCommands,
  isDeclaration,
  localFleetConfig,
  type MockingbirdConfig,
  parseDeclaration,
  runCli,
} from "@crvouga/mockingbird-adapter-node"
import { parse as parseYaml } from "yaml"
import { fleetCatalog } from "./catalog.js"
import { DASHBOARD_PORT } from "./dashboard.js"
import { runFleetParity } from "./parity.js"
import { startFleet } from "./start.js"

const projectRoot = process.cwd()

/** A configuration file as data: YAML or JSON (YAML is a superset, so one parser reads both). */
const readDocument = async (path: string): Promise<unknown> =>
  parseYaml(await readFile(path, "utf8"))

/**
 * The fleet to run locally. `mockingbird.yaml` (a multi-fleet declaration) and a plain local
 * fleet configuration are both accepted.
 */
async function localConfig(path: string, fleet: unknown): Promise<MockingbirdConfig> {
  const document = await readDocument(path)
  if (!isDeclaration(document)) {
    if (fleet !== undefined) throw new Error("--fleet applies to a mockingbird.yaml declaration")
    return document as MockingbirdConfig
  }
  return localFleetConfig(parseDeclaration(document), typeof fleet === "string" ? fleet : undefined)
}

const load = (name: string) => createInstalledServiceLoader({ projectRoot, services: [name] })(name)
const main = () =>
  runCli(
    {
      bin: "mockingbird-fleet",
      description: "Run and manage installed Mockingbird emulators",
      commands: {
        ...fleetCommands(load),
        catalog: {
          summary: "Write a module of the installed emulators, each loaded on first use",
          options: {
            out: { type: "string", description: "Module to write (default: standard output)" },
            services: { type: "string", description: "Comma-separated names (default: all)" },
            "project-root": { type: "string", description: "Consumer package root (default: cwd)" },
          },
          async run(values) {
            const module = fleetCatalog({
              projectRoot:
                typeof values["project-root"] === "string" ? values["project-root"] : projectRoot,
              ...(typeof values.services === "string"
                ? { services: values.services.split(",").map((name) => name.trim()) }
                : {}),
            })
            if (typeof values.out === "string") await writeFile(values.out, module)
            else process.stdout.write(module)
            return 0
          },
        },
        parity: {
          summary: "Compare an installed emulator against its live sandbox",
          options: {
            config: {
              type: "string",
              description: "Fleet configuration in YAML or JSON (required)",
            },
            fleet: { type: "string", description: "Which fleet of a declaration to compare" },
            service: {
              type: "string",
              description: "Service entry in the configuration (required)",
            },
            seed: { type: "string", description: "Replay a fast-check seed" },
            out: { type: "string", description: "JSON report path (default: report.json)" },
            "project-root": { type: "string", description: "Consumer package root (default: cwd)" },
            "safe-only": {
              type: "boolean",
              description: "Only run safe live operations (default)",
            },
            "include-unsafe": {
              type: "boolean",
              description: "Enable service-approved unsafe operations",
            },
          },
          async run(values) {
            if (typeof values.config !== "string") throw new Error("--config required")
            return runFleetParity(
              values,
              await localConfig(values.config, values.fleet),
              typeof values["project-root"] === "string" ? values["project-root"] : projectRoot,
            )
          },
        },
        serve: {
          summary: "Start a fleet locally from mockingbird.yaml or a fleet configuration",
          options: {
            config: {
              type: "string",
              description: "mockingbird.yaml, or a fleet configuration in YAML or JSON (required)",
            },
            fleet: {
              type: "string",
              description: "Which fleet of mockingbird.yaml to run, when it declares several",
            },
            "project-root": { type: "string", description: "Consumer package root (default: cwd)" },
            "ready-json": { type: "boolean", description: "Print public readiness JSON" },
            "ready-file": { type: "string", description: "Atomic public readiness file" },
            "connections-file": { type: "string", description: "Private connection file (0600)" },
            dashboard: {
              type: "boolean",
              description:
                "Also serve the dashboard: every emulator's admin UI and the notifications UI on one page",
            },
            "dashboard-port": {
              type: "string",
              description: `Dashboard port (default ${DASHBOARD_PORT}; 0 picks a free one). Implies --dashboard`,
            },
          },
          async run(values) {
            if (typeof values.config !== "string") throw new Error("--config required")
            const config = await localConfig(values.config, values.fleet)
            if (!config.adminKey && process.env.MOCKINGBIRD_ADMIN_KEY)
              config.adminKey = process.env.MOCKINGBIRD_ADMIN_KEY
            const dashboardPort =
              values["dashboard-port"] === undefined ? undefined : Number(values["dashboard-port"])
            if (
              dashboardPort !== undefined &&
              (!Number.isInteger(dashboardPort) || dashboardPort < 0 || dashboardPort > 65535)
            )
              throw new Error("--dashboard-port: expected 0-65535")
            // Flags win over the file: the port alone turns the dashboard on.
            if (values.dashboard || dashboardPort !== undefined)
              config.dashboard = {
                ...(typeof config.dashboard === "object" ? config.dashboard : {}),
                ...(dashboardPort !== undefined ? { port: dashboardPort } : {}),
              }
            const fleet = await startFleet(config, {
              load: createInstalledServiceLoader({
                projectRoot:
                  typeof values["project-root"] === "string" ? values["project-root"] : projectRoot,
                services: Object.entries(config.services).map(
                  ([name, entry]) => entry.target ?? name,
                ),
              }),
              ...(typeof values["ready-file"] === "string"
                ? { readyFile: values["ready-file"] }
                : {}),
              ...(typeof values["connections-file"] === "string"
                ? { connectionsFile: values["connections-file"] }
                : {}),
              onReady(manifest) {
                if (values["ready-json"]) console.log(JSON.stringify(manifest))
                else {
                  console.log(`fleet ready: ${manifest.adminBase}`)
                  if (manifest.dashboard) console.log(`dashboard:   ${manifest.dashboard}`)
                }
              },
            })
            return await new Promise<number>((resolve, reject) => {
              const stop = () => {
                ;(process as EventEmitter).removeListener("SIGINT", stop)
                ;(process as EventEmitter).removeListener("SIGTERM", stop)
                void fleet.close().then(() => resolve(0), reject)
              }
              process.once("SIGINT", stop)
              process.once("SIGTERM", stop)
            })
          },
        },
      },
    },
    process.argv.slice(2),
  )
// A mistake in a file, a flag or the environment is a message and exit code 1, not a stack trace.
process.exitCode = await main().catch((error: unknown) => {
  console.error(`mockingbird-fleet: ${error instanceof Error ? error.message : String(error)}`)
  return 1
})

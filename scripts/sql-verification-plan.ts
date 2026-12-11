/** Scope database differential checks; history consistency runs on every PR. */
import { appendFileSync } from "node:fs"

export function sqlVerificationPlan(files: string[], full = false) {
  const shared = files.some(
    (file) =>
      !file.includes("/") ||
      file.startsWith(".github/") ||
      file.startsWith("scripts/") ||
      (file.startsWith("packages/") && !file.startsWith("packages/service/")) ||
      file.startsWith("packages/service/core/"),
  )
  return {
    postgres: full || shared || files.some((file) => file.startsWith("packages/service/postgres/")),
    sqlite: full || shared || files.some((file) => file.startsWith("packages/service/sqlite/")),
    mode: full ? "full" : "sample",
  }
}

if (import.meta.main) {
  const base = process.env.SQL_BASE_SHA
  const full = process.env.GITHUB_EVENT_NAME !== "pull_request"
  let files: string[] = []
  if (!full) {
    if (!base || !/^[a-f0-9]{40}$/i.test(base))
      throw new Error("SQL_BASE_SHA must name the PR base commit")
    const diff = Bun.spawnSync(["git", "diff", "--name-only", "-z", `${base}...HEAD`])
    if (diff.exitCode !== 0) throw new Error(diff.stderr.toString())
    files = diff.stdout.toString().split("\0").filter(Boolean)
  }
  const plan = sqlVerificationPlan(files, full)
  console.log(JSON.stringify(plan))
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(plan)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    )
}

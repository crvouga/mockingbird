/** One issue per live scenario, following release/check-issues.ts's hidden-marker lifecycle. */
import type { Result } from "./parity-scenarios/core.ts"

export type KnownIssue = {
  number: number
  state: "open" | "closed"
  body: string
  comments?: string[]
}
export type Run = { url: string; sha: string; key: string }
export type Action = {
  kind: "open" | "comment" | "reopen" | "close"
  key: string
  title: string
  body: string
  issue?: number
}
export const marker = (service: string, scenario: string) =>
  `<!-- parity-scenario: ${service}/${scenario} -->`
const runMarker = (run: Run, key: string) => `<!-- parity-run: ${run.key} ${key} -->`
const safeName = /^[a-z0-9][a-z0-9-]*$/
const runKey = /^(\d+)\/(\d+)$/
export type Watermarks = Record<string, string>
export const watermarkMarker = "<!-- parity-watermarks-v1 -->"
const newer = (candidate: string, previous: string): boolean => {
  const a = runKey.exec(candidate)
  const b = runKey.exec(previous)
  return (
    !!a &&
    !!b &&
    (BigInt(a[1] as string) > BigInt(b[1] as string) ||
      (a[1] === b[1] && BigInt(a[2] as string) > BigInt(b[2] as string)))
  )
}

/** A closed automation record retains passes even before a scenario has ever failed. */
export function encodeWatermarks(value: Watermarks): string {
  return `${watermarkMarker}\n\nAutomation state for live parity reporting. Keep this issue closed; its run identifiers prevent older results from reopening resolved failures. No vendor payloads are stored.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`
}
export function decodeWatermarks(body: string): Watermarks {
  const match = /```json\n([\s\S]*?)\n```/.exec(body)
  if (!body.includes(watermarkMarker) || !match) throw new Error("invalid parity reporting state")
  const value: unknown = JSON.parse(match[1] as string)
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid parity reporting state")
  for (const [key, stamp] of Object.entries(value)) {
    const parts = key.split("/")
    if (
      parts.length !== 2 ||
      !parts.every((part) => safeName.test(part)) ||
      typeof stamp !== "string" ||
      !runKey.test(stamp)
    )
      throw new Error("invalid parity reporting state")
  }
  return value as Watermarks
}
export function nextWatermarks(results: Result[], previous: Watermarks, run: Run): Watermarks {
  if (!runKey.test(run.key)) throw new Error("invalid parity run identifier")
  const next = { ...previous }
  for (const result of results) {
    if (result.evidence !== "live" || !["passed", "diverged"].includes(result.outcome)) continue
    if (!safeName.test(result.service) || !safeName.test(result.scenario))
      throw new Error("invalid scenario identity")
    const key = `${result.service}/${result.scenario}`
    if (!next[key] || newer(run.key, next[key])) next[key] = run.key
  }
  return next
}

export function plan(
  results: Result[],
  issues: KnownIssue[],
  run: Run,
  watermarks: Watermarks = {},
): Action[] {
  const actions: Action[] = []
  const seen = new Set<string>()
  for (const result of results) {
    // Local self-comparisons and transport/missing-credential failures are never live evidence.
    if (result.evidence !== "live" || !["passed", "diverged"].includes(result.outcome)) continue
    if (!safeName.test(result.service) || !safeName.test(result.scenario))
      throw new Error("invalid scenario identity")
    const key = `${result.service}/${result.scenario}`
    if (seen.has(key)) throw new Error("duplicate scenario result")
    seen.add(key)
    if (watermarks[key] && (watermarks[key] === run.key || newer(watermarks[key], run.key)))
      continue
    const tagged = issues.filter(
      (issue) =>
        typeof issue.body === "string" &&
        issue.body.includes(marker(result.service, result.scenario)),
    )
    // Serialized jobs may still finish out of order. An older run must not close/reopen the
    // issue after a newer run has already reported this same scenario.
    const currentRun = /^(\d+)\/(\d+)$/.exec(run.key)
    if (
      currentRun &&
      tagged.some((issue) =>
        [issue.body, ...(issue.comments ?? [])].some((text) =>
          [...text.matchAll(/<!-- parity-run: (\d+)\/(\d+) ([a-z0-9/-]+) -->/g)].some(
            (match) =>
              match[3] === key &&
              (BigInt(match[1] as string) > BigInt(currentRun[1] as string) ||
                (match[1] === currentRun[1] &&
                  BigInt(match[2] as string) > BigInt(currentRun[2] as string))),
          ),
        ),
      )
    )
      continue
    const current =
      tagged.find((issue) => issue.state === "open") ??
      tagged.sort((a, b) => b.number - a.number)[0]
    const stamp = runMarker(run, key)
    const recorded = (issue: KnownIssue) =>
      issue.body.includes(stamp) || issue.comments?.some((comment) => comment.includes(stamp))
    // Only static identity and run metadata go in GitHub: never forward arbitrary result.detail.
    const body = [
      marker(result.service, result.scenario),
      stamp,
      `Live scenario \`${key}\` ${result.outcome === "diverged" ? "diverged after canonicalisation" : "passes again"}.`,
      "",
      `[Parity run](${run.url}), commit \`${run.sha}\`.`,
      "",
      `Reproduce: \`bun scripts/parity-scenarios.ts ${result.service} --scenario=${result.scenario}\`.`,
      "The report artifact contains the mismatch location; request and response payloads are intentionally omitted.",
    ].join("\n")
    const title = `[${result.service}] parity: business scenario ${result.scenario}`
    if (result.outcome === "passed") {
      for (const issue of tagged.filter((entry) => entry.state === "open"))
        actions.push({
          kind: "close",
          key,
          title,
          body: recorded(issue) ? "" : body,
          issue: issue.number,
        })
      if (current?.state === "closed" && !recorded(current))
        actions.push({ kind: "comment", key, title, body, issue: current.number })
    } else if (!current) actions.push({ kind: "open", key, title, body })
    else if (current.state === "closed")
      actions.push({
        kind: "reopen",
        key,
        title,
        body: recorded(current) ? "" : body,
        issue: current.number,
      })
    else if (!recorded(current))
      actions.push({ kind: "comment", key, title, body, issue: current.number })
  }
  return actions
}

async function main() {
  const dryRun = process.argv.includes("--dry-run")
  if (!dryRun && Bun.env.GITHUB_REF !== "refs/heads/main")
    throw new Error("issue reporting is restricted to main")
  const path = Bun.env.PARITY_SCENARIO_REPORT
  if (!path) throw new Error("missing PARITY_SCENARIO_REPORT")
  const report = (await Bun.file(path).json()) as { version: number; results: Result[] }
  if (report.version !== 1 || !Array.isArray(report.results))
    throw new Error("unsupported parity report")
  const repository = Bun.env.GITHUB_REPOSITORY ?? (dryRun ? "owner/repo" : "")
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error("missing or invalid GITHUB_REPOSITORY")
  const key = `${Bun.env.GITHUB_RUN_ID ?? "local"}/${Bun.env.GITHUB_RUN_ATTEMPT ?? "1"}`
  const run: Run = {
    key,
    sha: Bun.env.GITHUB_SHA ?? "unknown",
    url: `https://github.com/${repository}/actions/runs/${key.split("/")[0]}/attempts/${key.split("/")[1]}`,
  }
  const token = Bun.env.GH_TOKEN
  if (!dryRun && !token) throw new Error("missing GH_TOKEN")
  const api = async (path: string, method = "GET", body?: unknown): Promise<unknown> => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw new Error(`issue reporter: GitHub HTTP ${response.status}`)
    return await response.json()
  }
  const pages = async <T>(path: string): Promise<T[]> => {
    const rows: T[] = []
    for (let page = 1; ; page++) {
      const batch = (await api(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      )) as T[]
      if (!Array.isArray(batch)) throw new Error("invalid GitHub pagination response")
      rows.push(...batch)
      if (batch.length < 100) return rows
    }
  }
  const issues: KnownIssue[] = dryRun
    ? []
    : await pages<KnownIssue>("issues?state=all&labels=agent-reported,parity")
  const states = issues.filter((issue) => issue.body?.includes(watermarkMarker))
  if (states.length > 1) throw new Error("duplicate parity reporting state records")
  const state = states[0]
  const watermarks = state ? decodeWatermarks(state.body) : {}
  for (const issue of issues) {
    if (!issue.body?.includes("<!-- parity-scenario:")) continue
    issue.comments = (await pages<{ body: string }>(`issues/${issue.number}/comments`)).map(
      (comment) => comment.body,
    )
  }
  for (const action of plan(report.results, issues, run, watermarks)) {
    console.log(`${action.kind}: ${action.key}`)
    if (dryRun) continue
    if (action.kind === "open")
      await api("issues", "POST", {
        title: action.title,
        body: action.body,
        labels: ["agent-reported", "parity"],
      })
    else {
      if (action.kind === "reopen") await api(`issues/${action.issue}`, "PATCH", { state: "open" })
      if (action.body) await api(`issues/${action.issue}/comments`, "POST", { body: action.body })
      if (action.kind === "close")
        await api(`issues/${action.issue}`, "PATCH", { state: "closed", state_reason: "completed" })
    }
  }
  if (dryRun) return
  const next = nextWatermarks(report.results, watermarks, run)
  if (JSON.stringify(next) !== JSON.stringify(watermarks) || state?.state === "open") {
    let number = state?.number
    if (number === undefined) {
      const created = (await api("issues", "POST", {
        title: "[parity] Scenario reporting state",
        body: encodeWatermarks(next),
        labels: ["agent-reported", "parity"],
      })) as { number: number }
      number = created.number
    }
    await api(`issues/${number}`, "PATCH", {
      body: encodeWatermarks(next),
      state: "closed",
      state_reason: "completed",
    })
  }
}

if (import.meta.main) await main()

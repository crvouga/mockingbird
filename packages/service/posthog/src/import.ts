import {
  adminView,
  type FlagRecord,
  type FlagSpec,
  type FlagValue,
  parseFlagSpec,
} from "./flags.js"
import { isPercentage, isRecord, unmodelledFilters, validateFilters } from "./release-conditions.js"

/** Flag state snapshot accepted by the importer. */
export type FlagStateFile = {
  generatedAt?: string
  flags: {
    flag: string
    posthog: Partial<
      Record<
        string,
        {
          project: string
          projectId?: number
          /** `missing` | `inactive` | `rollout 0` | `targeted` | `ramping` | `live` */
          state: string
          variants?: { variant: string; rolloutPercentage: number }[]
        }[]
      >
    >
  }[]
}

export type ImportOptions = {
  /** `dev` or `prod`. */
  env: string
  /** Which PostHog project's state to take. Default `member-app` (the backend's project too). */
  project?: string
}

/**
 * Map one flag state to what `/flags` answers for a user no targeting names:
 *
 * - `live` → `true`, or the variant with the largest rollout;
 * - `rollout 0`, `targeted`, `ramping` → `false` (a partial rollout is deterministic here: off);
 * - `inactive` and `missing` → absent (PostHog never returns inactive flags).
 */
export const valueForState = (
  state: string,
  variants: { variant: string; rolloutPercentage: number }[] = [],
): FlagValue | null => {
  if (state === "live") {
    const top = [...variants].sort((a, b) => b.rolloutPercentage - a.rolloutPercentage)[0]
    return top?.variant ?? true
  }
  if (state === "rollout 0" || state === "targeted" || state === "ramping") return false
  return null
}

/** Flag specs for one environment/project of a state file. Absent flags are left out. */
export const specsFromState = (
  file: FlagStateFile,
  options: ImportOptions,
): Record<string, FlagSpec> => {
  const project = options.project ?? "member-app"
  const specs: Record<string, FlagSpec> = Object.create(null)
  for (const entry of file.flags) {
    const row = entry.posthog[options.env]?.find((each) => each.project === project)
    if (!row) continue
    const value = valueForState(row.state, row.variants)
    if (value === null) continue
    specs[entry.flag] = { default: value, payload: null, overrides: [] }
  }
  return specs
}

type ImportReport = {
  specs: Record<string, FlagSpec>
  unmodelled: { key: string; reason: string }[]
  legacy?: ImportOptions
}

type ImportError = { detail: string; attr: string }

export const parseFlagImport = (
  state: unknown,
  options: ImportOptions,
): ImportReport | ImportError => {
  if (!isRecord(state)) return { detail: "state must be an object", attr: "state" }
  if (Array.isArray(state.flags)) {
    for (const entry of state.flags) {
      if (!isRecord(entry) || typeof entry.flag !== "string" || !isRecord(entry.posthog))
        return { detail: "invalid legacy flag entry", attr: "state.flags" }
      const rows = entry.posthog[options.env]
      if (
        rows !== undefined &&
        (!Array.isArray(rows) ||
          !rows.every(
            (row) =>
              isRecord(row) &&
              typeof row.project === "string" &&
              typeof row.state === "string" &&
              (row.variants === undefined ||
                (Array.isArray(row.variants) &&
                  row.variants.every(
                    (variant) =>
                      isRecord(variant) &&
                      typeof variant.variant === "string" &&
                      isPercentage(variant.rolloutPercentage),
                  ))),
          ))
      )
        return { detail: "invalid legacy project state", attr: "state.flags" }
    }
    return {
      specs: specsFromState(state as FlagStateFile, options),
      unmodelled: [],
      legacy: options,
    }
  }

  // Accept key maps directly or under flags, and a page from the management API.
  const entries: [string, unknown][] = Array.isArray(state.results)
    ? state.results.map((row) => [isRecord(row) && typeof row.key === "string" ? row.key : "", row])
    : Object.entries(
        isRecord(state.flags) &&
          typeof state.flags.enabled !== "boolean" &&
          typeof state.flags.active !== "boolean"
          ? state.flags
          : state,
      )
  const specs: Record<string, FlagSpec> = Object.create(null)
  const unmodelled: ImportReport["unmodelled"] = []
  for (const [key, row] of entries) {
    const attr = `state.flags.${key}`
    if (!key || !isRecord(row)) return { detail: "each flag needs a key and an object", attr }
    const enabled = Object.hasOwn(row, "enabled") ? row.enabled : row.active
    if (typeof enabled !== "boolean")
      return { detail: "enabled must be boolean", attr: `${attr}.enabled` }
    const percentage = Object.hasOwn(row, "rolloutPercentage")
      ? row.rolloutPercentage
      : row.rollout_percentage
    if (percentage !== undefined && !isPercentage(percentage))
      return {
        detail: "rolloutPercentage must be between 0 and 100",
        attr: `${attr}.rolloutPercentage`,
      }
    if (row.filters !== undefined) {
      const issue = validateFilters(row.filters)
      if (issue) return { detail: issue, attr: `${attr}.filters` }
    }
    const filters = isRecord(row.filters)
      ? row.filters
      : "default" in row
        ? undefined
        : { groups: [{ properties: [], rollout_percentage: percentage ?? 100 }] }
    const spec = parseFlagSpec({ ...row, active: enabled && row.deleted !== true, filters })
    if (typeof spec === "string") return { detail: spec, attr }
    specs[key] = {
      ...spec,
      ...(percentage !== undefined ? { rolloutPercentage: percentage } : {}),
    }
    if (filters) {
      for (const reason of unmodelledFilters(filters)) unmodelled.push({ key, reason })
    }
  }
  return { specs, unmodelled }
}

/** A key map that can be passed directly as `state` to the importer. */
export const exportFlags = (flags: FlagRecord[]) =>
  Object.fromEntries(
    flags
      .filter((flag) => !flag.deleted)
      .map((flag) => {
        const view = adminView(flag)
        const groups = flag.filters?.groups
        const singleGroup = Array.isArray(groups) && groups.length === 1 ? groups[0] : undefined
        const percentage = isRecord(singleGroup) ? singleGroup.rollout_percentage : undefined
        return [
          flag.key,
          {
            enabled: flag.active,
            ...(flag.rolloutPercentage != null || isPercentage(percentage) || !flag.filters
              ? {
                  rolloutPercentage:
                    flag.rolloutPercentage ?? percentage ?? (flag.default ? 100 : 0),
                }
              : {}),
            payload: view.payload,
            ...(flag.name ? { name: flag.name } : {}),
            ...(flag.filters ? { filters: flag.filters } : { default: flag.default }),
            ...(view.overrides.length > 0 ? { overrides: view.overrides } : {}),
          },
        ]
      }),
  )

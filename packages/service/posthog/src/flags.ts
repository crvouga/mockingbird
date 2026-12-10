import {
  evaluateConditions,
  isRecord,
  type ReleaseResult,
  validateFilters,
} from "./release-conditions.js"

/**
 * The flag model behind the mock and how it evaluates.
 *
 * A flag has an optional default (`null` = PostHog does not return the flag at all, which is
 * different from `false`: the member app's `hasFlag` falls through to static defaults only for
 * an absent key), ordered overrides by `distinct_id` or `person_properties.email`, and a
 * payload stored as the JSON string PostHog puts on the wire.
 */

/** A flag's value: on/off, or a multivariate variant key (which means "on"). */
export type FlagValue = boolean | string

export type FlagOverride = {
  distinct_id?: string
  email?: string
  value: FlagValue
  /** JSON string sent as `metadata.payload`; falls back to the flag's payload. */
  payload?: string | null
}

export type FlagRecord = {
  id: number
  key: string
  name: string
  /** Inactive (or deleted) flags are never returned, like PostHog. */
  active: boolean
  deleted: boolean
  /** Value for everyone no override matches; `null` = the flag is absent for them. */
  default: FlagValue | null
  /** JSON string sent as `metadata.payload` when the flag is enabled. */
  payload: string | null
  overrides: FlagOverride[]
  /** Original PostHog release conditions. */
  filters?: Record<string, unknown>
  rolloutPercentage?: number | null
  version: number
  created_at: string
  updated_at: string
}

/** What a caller identifies as on `/flags`. */
export type FlagSubject = {
  distinct_id: string
  person_properties?: Record<string, unknown>
}

export type Evaluation = {
  key: string
  value: FlagValue
  payload: string | null
  /** Which condition matched: override index, or `overrides.length` for the default. */
  conditionIndex: number | null
  reason?: ReleaseResult["reason"]
  flag: FlagRecord
}

/** The flag's value for this subject, or `undefined` when PostHog would omit the flag. */
export const evaluateFlag = (flag: FlagRecord, subject: FlagSubject): Evaluation | undefined => {
  if (!flag.active || flag.deleted) return undefined
  const email =
    typeof subject.person_properties?.email === "string"
      ? subject.person_properties.email.trim().toLowerCase()
      : undefined
  for (const [index, override] of flag.overrides.entries()) {
    const byId = override.distinct_id !== undefined && override.distinct_id === subject.distinct_id
    const byEmail =
      override.email !== undefined && email !== undefined && override.email.toLowerCase() === email
    if (byId || byEmail) {
      return {
        key: flag.key,
        value: override.value,
        payload: override.payload !== undefined ? override.payload : flag.payload,
        conditionIndex: index,
        flag,
      }
    }
  }
  if (flag.filters) {
    const result = evaluateConditions(
      flag.key,
      flag.filters,
      subject,
      flag.rolloutPercentage ?? undefined,
    )
    const payloads = flag.filters.payloads
    const payloadKey = String(result.value)
    const payload =
      isRecord(payloads) && Object.hasOwn(payloads, payloadKey)
        ? wirePayload(payloads[payloadKey])
        : flag.payload
    return { key: flag.key, ...result, flag, payload }
  }
  if (flag.default === null) return undefined
  return {
    key: flag.key,
    value: flag.default,
    payload: flag.payload,
    conditionIndex: flag.overrides.length,
    flag,
  }
}

const enabledOf = (value: FlagValue) => value !== false

/** One entry of the `/flags?v=2` `flags` map (what `@posthog/core` `normalizeFlagsResponse` reads). */
export const flagDetail = (evaluation: Evaluation, includeReason = false) => {
  const enabled = enabledOf(evaluation.value)
  const code = evaluation.reason ?? (enabled ? "condition_match" : "no_condition_match")
  return {
    key: evaluation.key,
    enabled,
    variant: typeof evaluation.value === "string" ? evaluation.value : null,
    ...(includeReason || evaluation.reason === undefined
      ? {
          reason: {
            code,
            condition_index: enabled ? evaluation.conditionIndex : null,
            description: enabled
              ? `Matched condition set ${(evaluation.conditionIndex ?? 0) + 1}`
              : code === "out_of_rollout_bound"
                ? "Outside the rollout percentage"
                : "No matching condition set",
          },
        }
      : {}),
    metadata: {
      id: evaluation.flag.id,
      version: evaluation.flag.version,
      description: evaluation.flag.name || null,
      ...(enabled && evaluation.payload !== null ? { payload: evaluation.payload } : {}),
    },
  }
}

/** The legacy (`/decide`, `/flags?v=1`) maps: values and JSON-string payloads. */
export const legacyMaps = (evaluations: Evaluation[]) => {
  const featureFlags: Record<string, FlagValue> = Object.create(null)
  const featureFlagPayloads: Record<string, string> = Object.create(null)
  for (const evaluation of evaluations) {
    featureFlags[evaluation.key] = evaluation.value
    if (enabledOf(evaluation.value) && evaluation.payload !== null) {
      featureFlagPayloads[evaluation.key] = evaluation.payload
    }
  }
  return { featureFlags, featureFlagPayloads }
}

/** Store a payload as PostHog sends it: a JSON string. `undefined` / `null` mean none. */
export const payloadString = (payload: unknown): string | null =>
  payload === undefined || payload === null ? null : JSON.stringify(payload)

const wirePayload = (payload: unknown) =>
  typeof payload === "string" ? payload : payloadString(payload)

export const parsePayload = (payload: string | null): unknown => {
  if (payload === null) return null
  try {
    return JSON.parse(payload)
  } catch {
    return payload
  }
}

/** The admin view of a flag (payloads parsed back). */
export const adminView = (flag: FlagRecord) => ({
  key: flag.key,
  id: flag.id,
  name: flag.name,
  active: flag.active,
  ...(flag.filters ? { filters: flag.filters } : {}),
  default: flag.default,
  payload: parsePayload(flag.payload),
  overrides: flag.overrides.map((o) => ({
    ...(o.distinct_id !== undefined ? { distinct_id: o.distinct_id } : {}),
    ...(o.email !== undefined ? { email: o.email } : {}),
    value: o.value,
    ...(o.payload !== undefined ? { payload: parsePayload(o.payload) } : {}),
  })),
  version: flag.version,
  updated_at: flag.updated_at,
})

/**
 * A flag definition: the validated body of `PUT /__admin/flags/:key`, and what
 * `createRuntime({ flags })` / `new PostHogAPI({ flags })` boot with. Omitted fields default
 * like the admin route: `default` → `null` (absent), `payload` → `null`, `overrides` → `[]`.
 */
export type FlagSpec = {
  filters?: Record<string, unknown>
  rolloutPercentage?: number | null
  name?: string
  active?: boolean
  default?: FlagValue | null
  /** The JSON **string** sent as `metadata.payload` (see {@link payloadString}). */
  payload?: string | null
  overrides?: FlagOverride[]
}

/** A {@link FlagSpec} with every defaultable field filled in. */
export type NormalizedFlagSpec = FlagSpec & {
  default: FlagValue | null
  payload: string | null
  overrides: FlagOverride[]
}

const isValue = (value: unknown): value is FlagValue =>
  typeof value === "boolean" || (typeof value === "string" && value.length > 0)

/** Parse `{default?, payload?, overrides?, active?, name?}`; a string is the error. */
export const parseFlagSpec = (body: unknown): NormalizedFlagSpec | string => {
  if (body === undefined) return { default: null, payload: null, overrides: [] }
  if (!isRecord(body)) return "expected a JSON object"
  const value = body.default ?? body.value
  if (value !== undefined && value !== null && !isValue(value)) {
    return "default must be true, false, a variant string, or null (absent)"
  }
  const overrides: FlagOverride[] = []
  if (body.overrides !== undefined) {
    if (!Array.isArray(body.overrides)) return "overrides must be a list"
    for (const each of body.overrides) {
      if (!isRecord(each)) return "each override is {distinct_id?|email?, value, payload?}"
      const id = each.distinct_id ?? each.distinctId
      const email = each.email
      if (id === undefined && email === undefined) return "each override needs distinct_id or email"
      if (id !== undefined && typeof id !== "string" && typeof id !== "number")
        return "override distinct_id must be a string"
      if (email !== undefined && typeof email !== "string") return "override email must be a string"
      const overrideValue = each.value ?? true
      if (!isValue(overrideValue)) return "override value must be true, false or a variant string"
      overrides.push({
        ...(id !== undefined ? { distinct_id: String(id) } : {}),
        ...(typeof email === "string" ? { email } : {}),
        value: overrideValue,
        ...("payload" in each ? { payload: payloadString(each.payload) } : {}),
      })
    }
  }
  if (body.active !== undefined && typeof body.active !== "boolean") return "active must be boolean"
  if (body.name !== undefined && typeof body.name !== "string") return "name must be a string"
  if (body.filters !== undefined) {
    const error = validateFilters(body.filters)
    if (error) return error
  }
  return {
    ...(typeof body.name === "string" ? { name: body.name } : {}),
    ...(typeof body.active === "boolean" ? { active: body.active } : {}),
    ...(isRecord(body.filters) ? { filters: body.filters } : {}),
    default: value === undefined ? null : (value as FlagValue | null),
    payload: payloadString(body.payload),
    overrides,
  }
}

const isPayload = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === "string"

/**
 * Check and fill in a programmatic {@link FlagSpec} (boot `flags`). Unlike
 * {@link parseFlagSpec} (which takes admin JSON with raw payload values), payloads here are
 * already JSON strings and overrides use the typed shape. A string is the error.
 */
export const normalizeFlagSpec = (spec: unknown): NormalizedFlagSpec | string => {
  if (!isRecord(spec)) return "expected an object {default?, payload?, overrides?, …}"
  if (spec.default !== undefined && spec.default !== null && !isValue(spec.default)) {
    return "default must be true, false, a variant string, or null (absent)"
  }
  if (!isPayload(spec.payload)) {
    return "payload must be a JSON string or null (use payloadString(value))"
  }
  const overrides: FlagOverride[] = []
  if (spec.overrides !== undefined) {
    if (!Array.isArray(spec.overrides)) return "overrides must be a list"
    for (const each of spec.overrides) {
      if (!isRecord(each)) return "each override is {distinct_id?|email?, value, payload?}"
      if (each.distinct_id === undefined && each.email === undefined) {
        return "each override needs distinct_id or email"
      }
      if (each.distinct_id !== undefined && typeof each.distinct_id !== "string") {
        return "override distinct_id must be a string"
      }
      if (each.email !== undefined && typeof each.email !== "string") {
        return "override email must be a string"
      }
      if (!isValue(each.value)) return "override value must be true, false or a variant string"
      if (!isPayload(each.payload)) {
        return "override payload must be a JSON string or null (use payloadString(value))"
      }
      overrides.push({
        ...(each.distinct_id !== undefined ? { distinct_id: each.distinct_id } : {}),
        ...(each.email !== undefined ? { email: each.email } : {}),
        value: each.value,
        ...(each.payload !== undefined ? { payload: each.payload } : {}),
      })
    }
  }
  if (spec.active !== undefined && typeof spec.active !== "boolean") return "active must be boolean"
  if (spec.name !== undefined && typeof spec.name !== "string") return "name must be a string"
  if (
    spec.rolloutPercentage !== undefined &&
    spec.rolloutPercentage !== null &&
    typeof spec.rolloutPercentage !== "number"
  ) {
    return "rolloutPercentage must be a number or null"
  }
  if (spec.filters !== undefined) {
    if (!isRecord(spec.filters)) return "filters must be an object"
    const error = validateFilters(spec.filters)
    if (error) return error
  }
  return {
    ...(spec as FlagSpec),
    default: (spec.default ?? null) as FlagValue | null,
    payload: spec.payload ?? null,
    overrides,
  }
}

/** Normalize every boot flag, throwing a `TypeError` naming the first invalid key. */
export const normalizeFlagSpecs = (
  specs: Record<string, FlagSpec>,
): Record<string, NormalizedFlagSpec> => {
  if (!isRecord(specs)) throw new TypeError("posthog flags: expected {<key>: FlagSpec}")
  const out: Record<string, NormalizedFlagSpec> = Object.create(null)
  for (const [key, spec] of Object.entries(specs)) {
    const normalized = normalizeFlagSpec(spec)
    if (typeof normalized === "string") throw new TypeError(`posthog flags: ${key}: ${normalized}`)
    out[key] = normalized
  }
  return out
}

// ---- The management API's `filters` shape (read by management clients) ----

type RestGroup = {
  properties: { key: string; type: string; operator: string; value: string[] }[]
  rollout_percentage: number
  variant: string | null
}

/** A flag as `GET /api/projects/{id}/feature_flags/` lists it. */
export const restView = (flag: FlagRecord) => {
  const groups: RestGroup[] = flag.overrides.map((o) => ({
    properties: [
      {
        key: o.distinct_id !== undefined ? "distinct_id" : "email",
        type: "person",
        operator: "exact",
        value: [o.distinct_id ?? o.email ?? ""],
      },
    ],
    rollout_percentage: o.value === false ? 0 : 100,
    variant: typeof o.value === "string" ? o.value : null,
  }))
  if (flag.default !== null) {
    groups.push({
      properties: [],
      rollout_percentage: flag.default === false ? 0 : 100,
      variant: typeof flag.default === "string" ? flag.default : null,
    })
  }
  const variants = [
    ...new Set(
      [flag.default, ...flag.overrides.map((o) => o.value)].filter(
        (v): v is string => typeof v === "string",
      ),
    ),
  ]
  const payloads: Record<string, unknown> = Object.create(null)
  if (flag.payload !== null) {
    payloads[typeof flag.default === "string" ? flag.default : "true"] = flag.payload
  }
  return {
    id: flag.id,
    key: flag.key,
    name: flag.name,
    active: flag.active,
    deleted: flag.deleted,
    created_at: flag.created_at,
    updated_at: flag.updated_at,
    version: flag.version,
    filters: flag.filters ?? {
      groups,
      multivariate:
        variants.length > 0
          ? {
              variants: variants.map((key, index) => ({
                key,
                rollout_percentage:
                  Math.floor(100 / variants.length) + (index < 100 % variants.length ? 1 : 0),
              })),
            }
          : null,
      payloads,
    },
  }
}

/** Keep the management definition intact so it can be read back and evaluated. */
export const fromFilters = (filters: unknown): NormalizedFlagSpec => ({
  ...(isRecord(filters) ? { filters } : {}),
  default: false,
  payload: null,
  overrides: [],
})

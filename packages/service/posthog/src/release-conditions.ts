import { sha1 } from "@noble/hashes/legacy.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import type { FlagSubject, FlagValue } from "./flags.js"

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const records = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : [])
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value])
const operators = new Set([
  "exact",
  "is_not",
  "icontains",
  "not_icontains",
  "regex",
  "not_regex",
  "gt",
  "gte",
  "lt",
  "lte",
  "is_set",
  "is_not_set",
])

const text = (value: unknown): string =>
  typeof value === "object" ? JSON.stringify(value) : String(value)

const numeric = (value: unknown) =>
  typeof value === "number" || (typeof value === "string" && value.trim() !== "")
    ? Number(value)
    : NaN

const regex = (value: unknown): RegExp | undefined => {
  try {
    return new RegExp(text(value))
  } catch {
    return undefined
  }
}

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (char) => char.toLowerCase())

export const unmodelledFilters = (filters: Record<string, unknown>): string[] => {
  const reasons = new Set<string>()
  if (filters.aggregation_group_type_index != null) reasons.add("group targeting")
  for (const group of records(filters.groups)) {
    for (const property of records(group.properties)) {
      const operator = property.operator ?? "exact"
      if (property.type != null && property.type !== "person")
        reasons.add(`unsupported property type: ${String(property.type)}`)
      else if (typeof operator !== "string" || !operators.has(operator))
        reasons.add(`unsupported property operator: ${String(operator)}`)
      else if (
        (operator === "regex" || operator === "not_regex") &&
        !asList(property.value).every(regex)
      )
        reasons.add("invalid regular expression")
    }
  }
  return [...reasons]
}

const matches = (property: Record<string, unknown>, subject: FlagSubject): boolean => {
  const { key, type, value } = property
  const operator = property.operator ?? "exact"
  if (typeof key !== "string" || (type != null && type !== "person")) return false
  const properties = subject.person_properties
  const actual =
    key === "distinct_id"
      ? subject.distinct_id
      : properties && Object.hasOwn(properties, key)
        ? properties[key]
        : undefined
  if (operator === "is_set") return actual !== undefined
  if (operator === "is_not_set") return actual === undefined
  if (actual === undefined) return false
  if (actual === null && operator !== "exact" && operator !== "is_not") return false

  const expected = asList(value)
  switch (operator) {
    case "exact":
    case "is_not": {
      const equal = expected.some((item) => text(actual).toLowerCase() === text(item).toLowerCase())
      return operator === "exact" ? equal : !equal
    }
    case "icontains":
    case "not_icontains": {
      const contains = expected.some((item) =>
        asciiLower(text(actual)).includes(asciiLower(text(item))),
      )
      return operator === "icontains" ? contains : !contains
    }
    case "regex":
    case "not_regex": {
      const patterns = expected.map(regex)
      if (patterns.some((pattern) => pattern === undefined)) return false
      const found = patterns.some((pattern) => pattern?.test(text(actual)))
      return operator === "regex" ? found : !found
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return expected.some((item) => {
        const left = numeric(actual)
        const right = numeric(item)
        const asNumber = Number.isFinite(left) && Number.isFinite(right)
        const lhs = asNumber ? left : text(actual)
        const rhs = asNumber ? right : text(item)
        if (operator === "gt") return lhs > rhs
        if (operator === "gte") return lhs >= rhs
        if (operator === "lt") return lhs < rhs
        return lhs <= rhs
      })
    default:
      return false
  }
}

// PostHog's SDK uses the first 60 bits of the SHA-1 digest and an independent variant salt.
const bucket = (key: string, id: string, salt = "") =>
  Number.parseInt(
    bytesToHex(sha1(new TextEncoder().encode(`${key}.${id}${salt}`))).slice(0, 15),
    16,
  ) / Number(0xfffffffffffffffn)

const variantFor = (key: string, id: string, multivariate: unknown): string | undefined => {
  if (!isRecord(multivariate)) return undefined
  const hash = bucket(key, id, "variant")
  let end = 0
  for (const variant of records(multivariate.variants)) {
    if (typeof variant.key !== "string" || typeof variant.rollout_percentage !== "number") continue
    end += variant.rollout_percentage / 100
    if (hash < end) return variant.key
  }
  return undefined
}

export type ReleaseResult = {
  value: FlagValue
  conditionIndex: number | null
  reason: "condition_match" | "out_of_rollout_bound" | "no_condition_match"
}

export const evaluateConditions = (
  key: string,
  filters: Record<string, unknown>,
  subject: FlagSubject,
  fallbackRollout?: number,
): ReleaseResult => {
  let outsideRollout = false
  if (filters.aggregation_group_type_index == null) {
    const groups =
      filters.groups === undefined && fallbackRollout !== undefined
        ? [{ rollout_percentage: fallbackRollout }]
        : records(filters.groups)
    for (const [index, group] of groups.entries()) {
      const properties = group.properties ?? []
      if (
        !Array.isArray(properties) ||
        !properties.every((p) => isRecord(p) && matches(p, subject))
      )
        continue
      const percentage = group.rollout_percentage ?? 100
      if (typeof percentage !== "number") continue
      if (
        percentage <= 0 ||
        (percentage < 100 && bucket(key, subject.distinct_id) > percentage / 100)
      ) {
        outsideRollout = true
        continue
      }
      const variant =
        typeof group.variant === "string" && group.variant
          ? group.variant
          : variantFor(key, subject.distinct_id, filters.multivariate)
      return { value: variant || true, conditionIndex: index, reason: "condition_match" }
    }
  }
  return {
    value: false,
    conditionIndex: null,
    reason: outsideRollout ? "out_of_rollout_bound" : "no_condition_match",
  }
}

export const isPercentage = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100

export const validateFilters = (filters: unknown): string | undefined => {
  if (!isRecord(filters)) return "filters must be an object"
  const { groups, multivariate, payloads } = filters
  if (payloads != null && !isRecord(payloads)) return "payloads must be an object"
  if (groups !== undefined) {
    if (!Array.isArray(groups)) return "groups must be a list"
    for (const group of groups) {
      if (!isRecord(group)) return "each group must be an object"
      const { properties, rollout_percentage, variant } = group
      if (
        properties !== undefined &&
        (!Array.isArray(properties) ||
          !properties.every((p) => isRecord(p) && typeof p.key === "string"))
      )
        return "properties must be a list of objects with string keys"
      for (const property of (properties ?? []) as Record<string, unknown>[]) {
        if (
          (property.type != null && typeof property.type !== "string") ||
          (property.operator != null && typeof property.operator !== "string")
        )
          return "property type and operator must be strings"
        // The contract allows a scalar, null or a list; an object matches no branch.
        if (isRecord(property.value)) return "property value must be a scalar or a list"
      }
      if (rollout_percentage != null && !isPercentage(rollout_percentage))
        return "group rollout_percentage must be between 0 and 100"
      if (variant != null && typeof variant !== "string") return "group variant must be a string"
    }
  }
  if (
    multivariate != null &&
    (!isRecord(multivariate) ||
      !Array.isArray(multivariate.variants) ||
      !multivariate.variants.every(
        (v) => isRecord(v) && typeof v.key === "string" && isPercentage(v.rollout_percentage),
      ))
  )
    return "multivariate variants must have a string key and rollout_percentage between 0 and 100"
  return undefined
}

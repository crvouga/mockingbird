import { ControlError, type Duration, durationMs, isRecord } from "./controls.js"

/** An admission quota applied on the namespace clock. */
export type FaultLimit = {
  requests: number
  per: Duration
  key?: "namespace" | "credential"
  window?: "fixed" | "sliding"
}

export type LimitState = {
  used: number
  windowStart: number | null
  windowResetsAt: number | null
}

export type LimitBucket = { start: number; used: number } | { arrivals: number[] }

export type LimitBuckets = {
  keys: Map<string, LimitBucket>
  sweepAt?: number
}

export const normalizeLimit = (value: unknown): FaultLimit => {
  if (!isRecord(value)) throw new ControlError("fault.limit: expected an object")
  for (const field of Object.keys(value))
    if (!["requests", "per", "key", "window"].includes(field))
      throw new ControlError(`fault.limit: unknown field ${JSON.stringify(field)}`)
  const { requests, key = "namespace", window = "fixed" } = value
  if (typeof requests !== "number" || !Number.isSafeInteger(requests) || requests < 1)
    throw new ControlError("fault.limit.requests: expected a positive integer")
  const per = durationMs(value.per, "fault.limit.per")
  if (per <= 0 || per > Number.MAX_SAFE_INTEGER)
    throw new ControlError(
      "fault.limit.per: expected a positive duration in the safe millisecond range",
    )
  if (key !== "namespace" && key !== "credential")
    throw new ControlError('fault.limit.key: expected "namespace" or "credential"')
  if (window !== "fixed" && window !== "sliding")
    throw new ControlError('fault.limit.window: expected "fixed" or "sliding"')
  return { requests, per, key, window }
}

const startOf = (bucket: LimitBucket): number | undefined =>
  "start" in bucket ? bucket.start : bucket.arrivals[0]

const activeBucket = (bucket: LimitBucket, per: number, now: number): LimitBucket | undefined => {
  const start = startOf(bucket)
  // An explicit rewind before the active window starts a new one.
  if (start === undefined || now < start) return undefined
  if (now < start + per) return bucket
  if ("start" in bucket) return undefined
  const first = bucket.arrivals.findIndex((arrival) => arrival + per > now)
  return first < 0 ? undefined : { arrivals: bucket.arrivals.slice(first) }
}

export const describeLimit = (
  buckets: Iterable<LimitBucket>,
  limit: FaultLimit,
  now: number,
): LimitState => {
  let used = 0
  let windowStart: number | null = null
  for (const bucket of buckets) {
    const active = activeBucket(bucket, Number(limit.per), now)
    if (!active) continue
    used += "used" in active ? active.used : active.arrivals.length
    const start = startOf(active) as number
    if (windowStart === null || start < windowStart) windowStart = start
  }
  return {
    used,
    windowStart,
    windowResetsAt: windowStart === null ? null : windowStart + Number(limit.per),
  }
}

/** Record an admission, or return the delay in whole seconds before the next one. */
export const admit = (
  buckets: LimitBuckets,
  key: string,
  limit: FaultLimit,
  now: number,
): number | undefined => {
  const per = Number(limit.per)
  // Reclaim expired credential buckets even if the same credentials never return.
  if (buckets.sweepAt === undefined || now >= buckets.sweepAt) {
    for (const [credential, bucket] of buckets.keys) {
      const last = "start" in bucket ? bucket.start : bucket.arrivals.at(-1)
      if (last !== undefined && last + per <= now) buckets.keys.delete(credential)
    }
    buckets.sweepAt = now + per
  }
  const previous = buckets.keys.get(key)
  const bucket =
    (previous && activeBucket(previous, per, now)) ??
    (limit.window === "sliding" ? { arrivals: [] } : { start: now, used: 0 })
  buckets.keys.set(key, bucket)
  const used = "used" in bucket ? bucket.used : bucket.arrivals.length
  if (used >= limit.requests) return Math.ceil(((startOf(bucket) as number) + per - now) / 1000)
  if ("used" in bucket) bucket.used++
  else {
    // Requests can finish matching out of order, and the clock can be moved backward.
    const after = bucket.arrivals.at(-1)
    const index =
      after !== undefined && now < after
        ? bucket.arrivals.findIndex((arrival) => arrival > now)
        : bucket.arrivals.length
    bucket.arrivals.splice(index, 0, now)
  }
  return undefined
}

import type { AssistantMessage, ChatScript } from "./state.js"
import { object } from "./state.js"

export class ChatContractError extends Error {
  constructor(
    message: string,
    readonly param: string,
    readonly code: string | null = null,
  ) {
    super(message)
  }
}
export function invalid(message: string, param: string): never {
  throw new ChatContractError(message, param)
}
export function unsupported(message: string, param: string): never {
  throw new ChatContractError(
    `Local emulator limitation: ${message}`,
    param,
    "mockingbird_unsupported",
  )
}
export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
export function fields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path = "",
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      invalid(`Unrecognized request argument supplied: ${key}`, path ? `${path}.${key}` : key)
  }
}
export function validateChatOptions(b: Record<string, unknown>): void {
  fields(b, [
    "model",
    "messages",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "max_tokens",
    "max_completion_tokens",
    "stream",
    "stream_options",
    "store",
    "prompt_cache_key",
    "metadata",
    "response_format",
    "temperature",
    "top_p",
    "frequency_penalty",
    "presence_penalty",
    "seed",
    "n",
    "logprobs",
    "top_logprobs",
    "service_tier",
    "stop",
    "user",
    "safety_identifier",
  ])
  for (const [key, min, max, integral] of [
    ["temperature", 0, 2, false],
    ["top_p", 0, 1, false],
    ["frequency_penalty", -2, 2, false],
    ["presence_penalty", -2, 2, false],
    ["n", 1, 128, true],
    ["top_logprobs", 0, 20, true],
    ["seed", Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, true],
  ] as const) {
    const value = b[key]
    if (value == null) continue
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (integral && !Number.isSafeInteger(value))
    )
      invalid(
        `Invalid '${key}': expected ${integral ? "an integer" : "a number"} between ${min} and ${max}.`,
        key,
      )
  }
  for (const key of ["stream", "store", "logprobs", "parallel_tool_calls"]) {
    if (b[key] != null && typeof b[key] !== "boolean")
      invalid(`Invalid '${key}': expected a boolean.`, key)
  }
  if (b.top_logprobs != null && b.logprobs !== true)
    invalid("'top_logprobs' requires 'logprobs' to be true.", "top_logprobs")
  if (b.max_tokens != null && b.max_completion_tokens != null)
    invalid("Specify only one token limit.", "max_completion_tokens")
  if (
    b.service_tier != null &&
    (typeof b.service_tier !== "string" ||
      !["auto", "default", "flex", "scale", "priority", "fast"].includes(b.service_tier))
  )
    invalid("Invalid service tier.", "service_tier")
  for (const key of ["prompt_cache_key", "user", "safety_identifier"]) {
    if (b[key] != null && typeof b[key] !== "string")
      invalid(`Invalid '${key}': expected a string.`, key)
  }
  if (
    b.metadata != null &&
    (!record(b.metadata) ||
      Object.keys(b.metadata).length > 16 ||
      Object.entries(b.metadata).some(
        ([k, v]) => k.length > 64 || typeof v !== "string" || v.length > 512,
      ))
  )
    invalid("Invalid metadata.", "metadata")
  if (b.stream_options != null) {
    if (!record(b.stream_options)) invalid("Invalid stream options.", "stream_options")
    fields(b.stream_options, ["include_usage"], "stream_options")
    if (b.stream !== true) invalid("'stream_options' requires streaming.", "stream_options")
    if (
      b.stream_options.include_usage != null &&
      typeof b.stream_options.include_usage !== "boolean"
    )
      invalid("Invalid include_usage.", "stream_options.include_usage")
  }
  if (b.stop != null) {
    const stops = Array.isArray(b.stop) ? b.stop : [b.stop]
    if (!stops.length || stops.length > 4 || stops.some((s) => typeof s !== "string" || !s))
      invalid("'stop' must be a string or one to four nonempty strings.", "stop")
  }
  if (b.tool_choice !== undefined) {
    if (!["auto", "none", "required"].includes(String(b.tool_choice))) {
      const choice = object(b.tool_choice)
      if (choice.type !== "function" || typeof object(choice.function).name !== "string")
        invalid("Invalid tool choice.", "tool_choice")
    }
  }
}
export const byteLength = (text: string): number => new TextEncoder().encode(text).length
export const outputText = (m: AssistantMessage): string =>
  (m.content ?? "") +
  (m.refusal ?? "") +
  (m.tool_calls ?? []).map((t) => t.function.name + t.function.arguments).join("")
export const estimate = (text: string): number => Math.max(1, Math.ceil(byteLength(text) / 4))
/** Preserve Unicode code points when a byte budget ends inside a UTF-8 sequence. */
export function prefix(text: string, budget: number): string {
  let used = 0,
    result = ""
  for (const char of text) {
    const size = byteLength(char)
    if (used + size > budget) break
    used += size
    result += char
  }
  return result
}
export function boundOutput(
  script: ChatScript,
  b: Record<string, unknown>,
): { message: AssistantMessage; completion: number; finish: string } {
  const message = structuredClone(script.message)
  let finish = script.finish_reason ?? (message.tool_calls ? "tool_calls" : "stop")
  let stopped = false
  if (typeof message.content === "string" && b.stop != null) {
    const stops = (Array.isArray(b.stop) ? b.stop : [b.stop]) as string[]
    const positions = stops.map((s) => message.content?.indexOf(s) ?? -1).filter((i) => i >= 0)
    if (positions.length) {
      message.content = message.content.slice(0, Math.min(...positions))
      finish = "stop"
      stopped = true
    }
  }
  let completion = stopped
    ? estimate(outputText(message))
    : (script.usage?.completion_tokens ?? estimate(outputText(message)))
  const cap = b.max_completion_tokens ?? b.max_tokens
  if (typeof cap === "number" && completion > cap) {
    const text = outputText(message)
    let remaining =
      script.usage?.completion_tokens !== undefined && !stopped
        ? Math.floor((byteLength(text) * cap) / completion)
        : cap * 4
    const take = (value: string): string => {
      const result = prefix(value, remaining)
      remaining -= byteLength(result)
      // A partial code point leaves no usable budget for later fields.
      if (result.length < value.length) remaining = 0
      return result
    }
    if (message.content !== null) message.content = take(message.content)
    if (message.refusal) message.refusal = take(message.refusal)
    if (message.tool_calls)
      message.tool_calls = message.tool_calls.flatMap((call) => {
        if (remaining === 0) return []
        const name = take(call.function.name)
        return [{ ...call, function: { name, arguments: take(call.function.arguments) } }]
      })
    if (!message.tool_calls?.length) delete message.tool_calls
    completion = cap
    finish = "length"
  }
  return { message, completion, finish }
}
export type TokenLogprob = {
  token: string
  bytes: number[]
  logprob: number
  top_logprobs: { token: string; bytes: number[]; logprob: number }[]
}
export type Logprobs = { content: TokenLogprob[] | null; refusal: TokenLogprob[] | null }
/** A deterministic fixture has one possible next token, so its log probability is zero. */
export function tokenLogprobs(text: string, top: number): TokenLogprob[] {
  const tokens: string[] = []
  let token = ""
  for (const char of text) {
    if (byteLength(token + char) > 4 && token) {
      tokens.push(token)
      token = ""
    }
    token += char
  }
  if (token) tokens.push(token)
  return tokens.map((token) => {
    const item = { token, bytes: Array.from(new TextEncoder().encode(token)), logprob: 0 }
    return { ...item, top_logprobs: top > 0 ? [item] : [] }
  })
}
export function logprobs(message: AssistantMessage, top: number): Logprobs {
  return {
    content: message.content === null ? null : tokenLogprobs(message.content, top),
    refusal: message.refusal ? tokenLogprobs(message.refusal, top) : null,
  }
}

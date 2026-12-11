import { fields, invalid, record, unsupported } from "./chat-contract.js"
import type { AssistantMessage } from "./state.js"

type Schema = Record<string, unknown>
const path = "response_format.json_schema.schema"
const formats: Record<string, { pattern: RegExp; sample: string }> = {
  "date-time": {
    pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/,
    sample: "2000-01-01T00:00:00Z",
  },
  date: { pattern: /^\d{4}-\d{2}-\d{2}$/, sample: "2000-01-01" },
  time: { pattern: /^\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/, sample: "00:00:00Z" },
  duration: {
    pattern: /^P(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?$/,
    sample: "PT0S",
  },
  email: { pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, sample: "fixture@example.test" },
  hostname: {
    pattern:
      /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/,
    sample: "example.test",
  },
  ipv4: {
    pattern: /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/,
    sample: "127.0.0.1",
  },
  uuid: {
    pattern: /^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/,
    sample: "00000000-0000-4000-8000-000000000000",
  },
}
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]))
  return (
    record(a) &&
    record(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]))
  )
}
class JsonSchema {
  private sampleBudget = 10000
  constructor(
    readonly root: Schema,
    readonly strict: boolean,
  ) {
    this.check(root, new Set())
    const resolved = this.resolve(root)
    if (resolved.type !== "object" || resolved.anyOf)
      invalid("The root schema must be an object without anyOf.", path)
  }
  resolve(s: Schema): Schema {
    const seen = new Set<Schema>()
    while (s.$ref !== undefined) {
      if (seen.has(s)) invalid("Circular schema reference without a value type.", path)
      seen.add(s)
      const ref = s.$ref
      if (typeof ref !== "string" || (ref !== "#" && !ref.startsWith("#/")))
        unsupported("Only local JSON Schema references are supported.", path)
      let target: unknown = this.root
      if (ref !== "#")
        for (const key of ref
          .slice(2)
          .split("/")
          .map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"))) {
          target = record(target) && Object.hasOwn(target, key) ? target[key] : undefined
        }
      if (!record(target)) invalid("Invalid schema reference.", path)
      s = target
    }
    return s
  }
  check(input: unknown, seen: Set<Schema>): void {
    if (!record(input)) invalid("Expected a JSON Schema object.", path)
    if (seen.has(input)) return
    seen.add(input)
    const allowed = [
      "$ref",
      "$defs",
      "definitions",
      "type",
      "properties",
      "required",
      "additionalProperties",
      "items",
      "enum",
      "const",
      "anyOf",
      "title",
      "description",
      "default",
      "examples",
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "multipleOf",
      "minItems",
      "maxItems",
      "minLength",
      "maxLength",
      "pattern",
      "format",
    ]
    for (const key of Object.keys(input))
      if (!allowed.includes(key))
        unsupported(`JSON Schema keyword '${key}' is not supported.`, path)
    if (input.$ref !== undefined) {
      if (
        Object.keys(input).some(
          (k) => !["$ref", "$defs", "definitions", "title", "description"].includes(k),
        )
      )
        unsupported("Schema constraints alongside $ref are not supported.", path)
      this.check(this.resolve(input), seen)
    } else {
      const types = Array.isArray(input.type) ? input.type : [input.type]
      if (
        input.type !== undefined &&
        (!types.length ||
          types.some(
            (t) =>
              !["object", "array", "string", "number", "integer", "boolean", "null"].includes(
                String(t),
              ),
          ))
      )
        invalid("Invalid schema type.", path)
      if (
        input.type === undefined &&
        input.anyOf === undefined &&
        input.enum === undefined &&
        !Object.hasOwn(input, "const")
      )
        invalid("Schema needs a type, anyOf, enum or const.", path)
      if (types.includes("object")) {
        if (input.properties !== undefined && !record(input.properties))
          invalid("Invalid schema properties.", path)
        const properties = (input.properties ?? {}) as Schema
        if (
          input.required !== undefined &&
          (!Array.isArray(input.required) ||
            input.required.some((k) => typeof k !== "string" || !Object.hasOwn(properties, k)) ||
            new Set(input.required).size !== input.required.length)
        )
          invalid("Invalid schema required fields.", path)
        if (
          this.strict &&
          (input.additionalProperties !== false ||
            !Array.isArray(input.required) ||
            Object.keys(properties).some((k) => !(input.required as unknown[]).includes(k)))
        )
          invalid(
            "Strict object schemas require every property in required and additionalProperties: false.",
            path,
          )
        if (
          input.additionalProperties !== undefined &&
          typeof input.additionalProperties !== "boolean"
        )
          this.check(input.additionalProperties, seen)
        for (const s of Object.values(properties)) this.check(s, seen)
      } else if (
        ["properties", "required", "additionalProperties"].some((k) => input[k] !== undefined)
      )
        invalid("Object keywords require type object.", path)
      if (types.includes("array")) this.check(input.items, seen)
      if (input.anyOf !== undefined) {
        if (!Array.isArray(input.anyOf) || !input.anyOf.length)
          invalid("anyOf must be a nonempty array.", path)
        for (const s of input.anyOf) this.check(s, seen)
      }
      if (input.enum !== undefined && (!Array.isArray(input.enum) || !input.enum.length))
        invalid("enum must be nonempty.", path)
      for (const key of [
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "multipleOf",
        "minItems",
        "maxItems",
        "minLength",
        "maxLength",
      ]) {
        const value = input[key]
        if (value === undefined) continue
        if (
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          (key === "multipleOf" && value <= 0) ||
          ((key.endsWith("Items") || key.endsWith("Length")) &&
            (!Number.isSafeInteger(value) || value < 0))
        )
          invalid(`Invalid schema ${key}.`, path)
      }
      for (const [min, max] of [
        ["minimum", "maximum"],
        ["minItems", "maxItems"],
        ["minLength", "maxLength"],
      ]) {
        if (
          min &&
          max &&
          typeof input[min] === "number" &&
          typeof input[max] === "number" &&
          input[min] > input[max]
        )
          invalid("Schema minimum exceeds maximum.", path)
      }
      if (input.pattern !== undefined) {
        if (typeof input.pattern !== "string") invalid("Invalid schema pattern.", path)
        try {
          new RegExp(input.pattern, "u")
        } catch {
          invalid("Invalid schema regular expression.", path)
        }
      }
      if (
        input.format !== undefined &&
        (typeof input.format !== "string" || !Object.hasOwn(formats, input.format))
      )
        unsupported("This JSON Schema string format is not supported.", path)
    }
    for (const key of ["$defs", "definitions"]) {
      if (input[key] === undefined) continue
      if (!record(input[key])) invalid("Invalid schema definitions.", path)
      for (const s of Object.values(input[key])) this.check(s, seen)
    }
  }
  matches(input: Schema, value: unknown, depth = 0): boolean {
    if (depth > 64) return false
    const s = this.resolve(input)
    const types = Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type]
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
    if (
      types.length &&
      !types.some(
        (t) =>
          t === type || (t === "integer" && typeof value === "number" && Number.isInteger(value)),
      )
    )
      return false
    if (s.enum && !(s.enum as unknown[]).some((v) => equal(v, value))) return false
    if (Object.hasOwn(s, "const") && !equal(s.const, value)) return false
    if (s.anyOf && !(s.anyOf as Schema[]).some((branch) => this.matches(branch, value, depth + 1)))
      return false
    if (record(value)) {
      const properties = (s.properties ?? {}) as Schema
      if (((s.required ?? []) as string[]).some((k) => !Object.hasOwn(value, k))) return false
      for (const [k, v] of Object.entries(value)) {
        if (Object.hasOwn(properties, k)) {
          if (!this.matches(properties[k] as Schema, v, depth + 1)) return false
        } else if (s.additionalProperties === false) return false
        else if (
          record(s.additionalProperties) &&
          !this.matches(s.additionalProperties, v, depth + 1)
        )
          return false
      }
    }
    if (Array.isArray(value)) {
      if (typeof s.minItems === "number" && value.length < s.minItems) return false
      if (typeof s.maxItems === "number" && value.length > s.maxItems) return false
      if (s.items && !value.every((v) => this.matches(s.items as Schema, v, depth + 1)))
        return false
    }
    if (typeof value === "string") {
      if (typeof s.minLength === "number" && Array.from(value).length < s.minLength) return false
      if (typeof s.maxLength === "number" && Array.from(value).length > s.maxLength) return false
      if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) return false
      if (typeof s.format === "string" && !formats[s.format]?.pattern.test(value)) return false
    }
    if (typeof value === "number") {
      if (typeof s.minimum === "number" && value < s.minimum) return false
      if (typeof s.maximum === "number" && value > s.maximum) return false
      if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) return false
      if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) return false
      if (
        typeof s.multipleOf === "number" &&
        Math.abs(value / s.multipleOf - Math.round(value / s.multipleOf)) > 1e-9
      )
        return false
    }
    return true
  }
  sample(input = this.root, depth = 0): unknown {
    if (--this.sampleBudget < 0)
      unsupported("Schema synthesis exceeds the local work limit; queue a matching script.", path)
    if (depth > 32)
      unsupported("Recursive schema has no bounded fixture value; queue a matching script.", path)
    const s = this.resolve(input)
    const candidates: unknown[] = []
    if (Object.hasOwn(s, "const")) candidates.push(s.const)
    if (Array.isArray(s.enum)) candidates.push(...s.enum)
    if (s.anyOf)
      for (const branch of s.anyOf as Schema[]) {
        try {
          const candidate = this.sample(branch, depth + 1)
          if (this.matches(s, candidate)) return candidate
        } catch {
          /* Try the next finite branch. */
        }
      }
    const types = Array.isArray(s.type) ? s.type : [s.type]
    if (types.includes("null")) candidates.push(null)
    for (const value of candidates) if (value !== undefined && this.matches(s, value)) return value
    for (const type of types) {
      if (type === "null") candidates.push(null)
      if (type === "boolean") candidates.push(false, true)
      if (type === "string") {
        const min = Number(s.minLength ?? 0)
        if (min > 10000)
          unsupported("Generated strings are limited to 10000 characters; queue a script.", path)
        if (typeof s.format === "string") candidates.push(formats[s.format]?.sample)
        candidates.push("", "a".repeat(min), "fixture", "0", "a", "A")
        if (typeof s.pattern === "string") {
          // Literal anchored strings and simple character classes cover common fixture schemas.
          const literal = /^\^([\w -]+)\$$/.exec(s.pattern)
          if (literal) candidates.push(literal[1])
          const repeated = /^\^\[([a-zA-Z0-9])-([a-zA-Z0-9])\]\{(\d+)(?:,\d*)?\}\$$/.exec(s.pattern)
          if (repeated && Number(repeated[3]) <= 10000)
            candidates.push((repeated[1] ?? "a").repeat(Number(repeated[3])))
        }
      }
      if (type === "number" || type === "integer") {
        const step = typeof s.multipleOf === "number" ? s.multipleOf : 1
        const lower = Number(s.minimum ?? s.exclusiveMinimum ?? 0)
        const upper = Number(s.maximum ?? s.exclusiveMaximum ?? 0)
        candidates.push(
          0,
          lower,
          upper,
          Math.ceil(lower / step) * step,
          (Math.floor(lower / step) + 1) * step,
          Math.floor(upper / step) * step,
          (Math.ceil(upper / step) - 1) * step,
          (lower + upper) / 2,
        )
      }
      if (type === "array") {
        const length = Number(s.minItems ?? 0)
        if (length > 1000)
          unsupported("Generated arrays are limited to 1000 items; queue a script.", path)
        candidates.push(Array.from({ length }, () => this.sample(s.items as Schema, depth + 1)))
      }
      if (type === "object") {
        const properties = (s.properties ?? {}) as Schema
        candidates.push(
          Object.fromEntries(
            ((s.required ?? []) as string[]).map((k) => [
              k,
              this.sample(properties[k] as Schema, depth + 1),
            ]),
          ),
        )
      }
    }
    for (const value of candidates) if (value !== undefined && this.matches(s, value)) return value
    unsupported(
      "Cannot synthesize this schema deterministically; queue a schema-valid script.",
      path,
    )
  }
}
export type ResponseFormat = {
  defaultContent: () => string
  validate: (message: AssistantMessage, finish?: string) => void
}
export function responseFormat(value: unknown): ResponseFormat {
  if (value === undefined) return { defaultContent: () => "Fixture response", validate: () => {} }
  if (!record(value)) invalid("Invalid response_format.", "response_format")
  if (
    typeof value.type !== "string" ||
    !["text", "json_object", "json_schema"].includes(value.type)
  )
    invalid("Invalid response_format type.", "response_format.type")
  fields(
    value,
    value.type === "json_schema" ? ["type", "json_schema"] : ["type"],
    "response_format",
  )
  let schema: JsonSchema | undefined
  if (value.type === "json_schema") {
    const config = value.json_schema
    if (!record(config))
      invalid("Missing json_schema configuration.", "response_format.json_schema")
    fields(config, ["name", "description", "schema", "strict"], "response_format.json_schema")
    if (typeof config.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(config.name))
      invalid("Missing or invalid schema name.", "response_format.json_schema.name")
    if (config.strict != null && typeof config.strict !== "boolean")
      invalid("Invalid strict value.", "response_format.json_schema.strict")
    if (config.description !== undefined && typeof config.description !== "string")
      invalid("Invalid schema description.", "response_format.json_schema.description")
    if (!record(config.schema)) invalid("Missing or invalid JSON schema.", path)
    schema = new JsonSchema(config.schema, config.strict === true)
  }
  return {
    defaultContent: () =>
      value.type === "text" ? "Fixture response" : JSON.stringify(schema ? schema.sample() : {}),
    validate: (message, finish) => {
      if (
        value.type === "text" ||
        message.refusal ||
        message.tool_calls ||
        finish === "length" ||
        finish === "content_filter"
      )
        return
      let parsed: unknown
      try {
        parsed = JSON.parse(message.content ?? "")
      } catch {
        invalid("Script content is not valid JSON for response_format.", "response_format")
      }
      if (!record(parsed) || (schema && !schema.matches(schema.root, parsed)))
        invalid("Script content does not match response_format.", "response_format")
    },
  }
}

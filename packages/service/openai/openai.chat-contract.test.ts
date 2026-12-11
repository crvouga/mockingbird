import { expect, test } from "bun:test"
import { type ChatScript, createRuntime } from "./src/index.js"
import { consumer } from "./test/consumer.js"

const request = { model: "fixture-chat", messages: [{ role: "user", content: "Return JSON" }] }
const schema = {
  type: "object",
  properties: { answer: { type: "integer" } },
  required: ["answer"],
  additionalProperties: false,
}
const format = { type: "json_schema", json_schema: { name: "answer", strict: true, schema } }
const script = (content: string): ChatScript => ({
  kind: "chat",
  message: { role: "assistant", content },
})

test("#1005: structured defaults obey JSON modes and reject malformed formats", async () => {
  const c = consumer(createRuntime())
  for (const [response_format, expected] of [
    [format, { answer: 0 }],
    [{ type: "json_object" }, {}],
  ] as const) {
    const res = await c.chat({ ...request, response_format })
    expect(res.status).toBe(200)
    expect(JSON.parse((await res.json()).choices[0].message.content)).toEqual(expected)
  }
  for (const response_format of [
    { type: "yaml" },
    { type: "json_schema", json_schema: { schema } },
    {
      type: "json_schema",
      json_schema: {
        name: "x",
        strict: true,
        schema: { ...schema, additionalProperties: undefined },
      },
    },
    null,
    [],
    "json_object",
    { type: "json_object", extra: true },
  ]) {
    const res = await c.chat({ ...request, response_format })
    expect(res.status).toBe(400)
    expect((await res.json()).error.type).toBe("invalid_request_error")
  }
})

test("#1005: schema mismatches reject atomically, with refusal and length exceptions", async () => {
  for (const content of ["not JSON", '{"answer":"wrong"}', '{"answer":1,"extra":true}']) {
    const runtime = createRuntime({ scripts: [script(content)] })
    const c = consumer(runtime)
    expect((await c.chat({ ...request, response_format: format, store: true })).status).toBe(400)
    expect(runtime.instance("default").state.chats.list()).toHaveLength(0)
    expect(runtime.instance("default").state.scripts.list()[0]?.value.consumed).toBe(false)
    expect((await c.chat(request)).status).toBe(200)
  }
})

test("#1012: content-only estimates and both token budgets truncate stored and streamed responses", async () => {
  const one = consumer(createRuntime({ scripts: [script("x")] }))
  expect((await (await one.chat(request)).json()).usage.completion_tokens).toBe(1)
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    const c = consumer(createRuntime({ scripts: [script("abcdefghijklmnopqrst")] }))
    const result = await (await c.chat({ ...request, [field]: 2, store: true })).json()
    expect(result.choices[0].message.content).toBe("abcdefgh")
    expect(result.choices[0].finish_reason).toBe("length")
    expect(result.usage.completion_tokens).toBe(2)
    expect(await (await c.request(`/v1/chat/completions/${result.id}`)).json()).toEqual(result)
  }
})

test("#1013: invalid parameters reject without consumption; n and logprobs produce usable choices", async () => {
  const runtime = createRuntime({ scripts: [script("abcdefghi")] })
  const c = consumer(runtime)
  for (const extra of [
    { temperature: 3 },
    { temperature: -1 },
    { temperature: "1" },
    { frobnicate: 1 },
    { n: 0 },
    { n: 1.5 },
    { logprobs: "yes" },
    { top_logprobs: 2 },
    { logprobs: true, top_logprobs: 21 },
  ]) {
    const res = await c.chat({ ...request, ...extra })
    expect(res.status).toBe(400)
    expect((await res.json()).error.type).toBe("invalid_request_error")
  }
  expect(runtime.instance("default").state.scripts.list()[0]?.value.consumed).toBe(false)
  const result = await (await c.chat({ ...request, n: 2, logprobs: true, top_logprobs: 2 })).json()
  expect(result.choices.map((c: { index: number }) => c.index)).toEqual([0, 1])
  expect(result.usage.completion_tokens).toBe(6)
  for (const choice of result.choices) {
    expect(choice.logprobs.content.map((p: { token: string }) => p.token).join("")).toBe(
      choice.message.content,
    )
    for (const token of choice.logprobs.content) {
      expect(new TextDecoder().decode(new Uint8Array(token.bytes))).toBe(token.token)
      expect(token.logprob).toBeLessThanOrEqual(0)
      expect(token.top_logprobs.length).toBeGreaterThan(0)
      expect(token.top_logprobs.length).toBeLessThanOrEqual(2)
    }
  }
})

test("#1014: successful JSON and SSE include completion metadata and deterministic vendor headers", async () => {
  const c = consumer(createRuntime())
  const res = await c.chat(request)
  for (const header of [
    "x-request-id",
    "openai-version",
    "openai-processing-ms",
    "x-ratelimit-limit-requests",
    "x-ratelimit-remaining-requests",
    "x-ratelimit-reset-requests",
    "x-ratelimit-limit-tokens",
    "x-ratelimit-remaining-tokens",
    "x-ratelimit-reset-tokens",
  ])
    expect(res.headers.get(header)).not.toBeNull()
  const result = await res.json()
  expect(result.choices[0].message).toMatchObject({ refusal: null, annotations: [] })
  expect(result.service_tier).toBe("default")
  expect(result.usage.prompt_tokens_details).toEqual({ cached_tokens: 0, audio_tokens: 0 })
  expect(result.usage.completion_tokens_details).toEqual({
    reasoning_tokens: 0,
    audio_tokens: 0,
    accepted_prediction_tokens: 0,
    rejected_prediction_tokens: 0,
  })
})

const sse = async (response: Response) =>
  (await response.text())
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: {"))
    .map((frame) => JSON.parse(frame.slice(6)))

test("parallel_tool_calls false rejects incompatible scripts atomically in JSON and SSE", async () => {
  for (const stream of [false, true]) {
    for (const count of [1, 2]) {
      const fixture: ChatScript = {
        kind: "chat",
        message: {
          role: "assistant",
          content: null,
          tool_calls: Array.from({ length: count }, (_, index) => ({
            type: "function",
            function: { name: `tool_${index}`, arguments: "{}" },
          })),
        },
      }
      const runtime = createRuntime({ scripts: [fixture] })
      const c = consumer(runtime)
      const body = {
        ...request,
        stream,
        store: true,
        tools: fixture.message.tool_calls?.map((call) => ({
          type: "function",
          function: { name: call.function.name, parameters: { type: "object" } },
        })),
      }
      const response = await c.chat({ ...body, parallel_tool_calls: false })
      expect(response.status).toBe(count === 1 ? 200 : 400)
      if (count === 2) {
        expect((await response.json()).error.param).toBe("parallel_tool_calls")
        expect(runtime.instance("default").state.scripts.list()[0]?.value.consumed).toBe(false)
        expect(runtime.instance("default").state.chats.list()).toHaveLength(0)
        const allowed = await c.chat({ ...body, stream: false, parallel_tool_calls: true })
        expect(allowed.status).toBe(200)
        expect((await allowed.json()).choices[0].message.tool_calls).toHaveLength(2)
        const omitted = await consumer(createRuntime({ scripts: [fixture] })).chat({
          ...body,
          stream: false,
        })
        expect(omitted.status).toBe(200)
        expect((await omitted.json()).choices[0].message.tool_calls).toHaveLength(2)
      }
      expect(runtime.instance("default").state.scripts.list()[0]?.value.consumed).toBe(true)
    }
  }
})

test("structured schemas synthesize nested arrays, refs, nullable values and constraints", async () => {
  const c = consumer(createRuntime())
  const nested = {
    type: "object",
    additionalProperties: false,
    properties: {
      list: { type: "array", minItems: 2, items: { $ref: "#/$defs/entry" } },
      optional: { anyOf: [{ type: "string", enum: ["fixture"] }, { type: "null" }] },
      next: { anyOf: [{ type: "null" }, { $ref: "#" }] },
      code: { type: "string", pattern: "^[A-Z]{3}$" },
    },
    required: ["list", "optional", "next", "code"],
    $defs: {
      entry: {
        type: "object",
        properties: { value: { type: "number", minimum: 5, maximum: 8, multipleOf: 2 } },
        required: ["value"],
        additionalProperties: false,
      },
    },
  }
  const res = await c.chat({
    ...request,
    response_format: { ...format, json_schema: { ...format.json_schema, schema: nested } },
  })
  expect(res.status).toBe(200)
  expect(JSON.parse((await res.json()).choices[0].message.content)).toEqual({
    list: [{ value: 8 }, { value: 8 }],
    optional: "fixture",
    next: null,
    code: "AAA",
  })
})

test("unsupported schema keywords and synthesis limits are explicit, while a valid scripted pattern succeeds", async () => {
  const runtime = createRuntime({ scripts: [script('{"answer":"xyz!"}')] })
  const c = consumer(runtime)
  const response_format = (property: unknown) => ({
    ...format,
    json_schema: { ...format.json_schema, schema: { ...schema, properties: { answer: property } } },
  })
  const unsupported = await c.chat({
    ...request,
    response_format: response_format({ type: "string", not: { const: "wrong" } }),
  })
  expect(unsupported.status).toBe(400)
  expect((await unsupported.json()).error.code).toBe("mockingbird_unsupported")
  expect(runtime.instance("default").state.scripts.list()[0]?.value.consumed).toBe(false)
  const regex = response_format({ type: "string", pattern: "^xyz!$" })
  expect((await c.chat({ ...request, response_format: regex })).status).toBe(200)
  const absent = await c.chat({ ...request, response_format: regex })
  expect(absent.status).toBe(400)
  expect((await absent.json()).error.code).toBe("mockingbird_unsupported")
})

test("strict schemas validate nested requirements and malformed bounds before consumption", async () => {
  const runtime = createRuntime({ scripts: [script('{"answer":1}')] })
  const c = consumer(runtime)
  for (const invalidSchema of [
    { ...schema, required: [] },
    {
      ...schema,
      properties: {
        answer: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
      },
    },
    { ...schema, properties: { answer: { type: "number", minimum: 3, maximum: 2 } } },
    { ...schema, properties: { answer: { type: "string", pattern: "[" } } },
    { ...schema, properties: { answer: { $ref: "#/missing" } } },
    {
      ...schema,
      properties: { answer: { type: "array", items: { type: "integer" }, minItems: -1 } },
    },
  ])
    expect(
      (
        await c.chat({
          ...request,
          response_format: {
            ...format,
            json_schema: { ...format.json_schema, schema: invalidSchema },
          },
        })
      ).status,
    ).toBe(400)
  expect(runtime.instance("default").state.scripts.list()[0]?.value.consumed).toBe(false)
})

test("refusals, tool calls and explicit incomplete scripts remain valid structured-output exceptions", async () => {
  for (const fixture of [
    { kind: "chat", message: { role: "assistant", content: null, refusal: "fixture refusal" } },
    { ...script('{"answer":'), finish_reason: "length" },
    {
      kind: "chat",
      message: { role: "assistant", content: null },
      finish_reason: "content_filter",
    },
    {
      kind: "chat",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ type: "function", function: { name: "lookup", arguments: "{}" } }],
      },
    },
  ] as ChatScript[]) {
    const c = consumer(createRuntime({ scripts: [fixture] }))
    expect((await c.chat({ ...request, response_format: format })).status).toBe(200)
  }
  for (const content of ["[]", "1", "null", "not-json"]) {
    const c = consumer(createRuntime({ scripts: [script(content)] }))
    expect((await c.chat({ ...request, response_format: { type: "json_object" } })).status).toBe(
      400,
    )
  }
})

test("UTF-8 and explicit usage budgets cap every choice and SSE reconstructs the stored result", async () => {
  for (const fixture of [
    script("a🦉🦉abcd"),
    {
      ...script("abcdefghijklmnopqrst"),
      usage: { prompt_tokens: 4, completion_tokens: 10, cached_tokens: 2 },
    },
  ]) {
    const c = consumer(createRuntime({ scripts: [fixture] }))
    const response = await c.chat({
      ...request,
      max_completion_tokens: 2,
      n: 2,
      stream: true,
      stream_options: { include_usage: true },
      store: true,
      logprobs: true,
      top_logprobs: 2,
      service_tier: "fast",
    })
    expect(response.status).toBe(200)
    const frames = await sse(response)
    const stored = await (await c.request(`/v1/chat/completions/${frames[0].id}`)).json()
    expect(frames.at(-1).usage).toEqual(stored.usage)
    expect(stored.usage.completion_tokens).toBe(4)
    expect(stored.usage.total_tokens).toBe(stored.usage.prompt_tokens + 4)
    for (const choice of stored.choices) {
      const deltas = frames.flatMap((f) => f.choices).filter((v) => v.index === choice.index)
      expect(deltas.map((d) => d.delta.content ?? "").join("")).toBe(choice.message.content)
      expect(deltas.flatMap((d) => d.logprobs?.content ?? [])).toEqual(choice.logprobs.content)
      expect(deltas.at(-1).finish_reason).toBe("length")
      expect(choice.message.content.includes("�")).toBe(false)
      expect(choice.message.content).toBe(fixture.usage ? "abcd" : "a🦉")
    }
    expect(frames.every((f) => f.service_tier === "priority")).toBe(true)
  }
})

test("tool arguments and refusals count output payloads and are capped without wrapper overhead", async () => {
  for (const fixture of [
    { kind: "chat", message: { role: "assistant", content: null, refusal: "abcdefghijklmnop" } },
    {
      kind: "chat",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { type: "function", function: { name: "f", arguments: '{"long":"argument"}' } },
        ],
      },
    },
  ] as ChatScript[]) {
    const c = consumer(createRuntime({ scripts: [fixture] }))
    const result = await (await c.chat({ ...request, max_tokens: 2 })).json()
    expect(result.usage.completion_tokens).toBe(2)
    expect(result.choices[0].finish_reason).toBe("length")
    const message = result.choices[0].message
    expect(message.refusal ?? message.tool_calls[0].function.arguments).toBe(
      fixture.message.refusal ? "abcdefgh" : '{"long"',
    )
  }
  const c = consumer(createRuntime({ scripts: [script("abcdefgh")] }))
  const exact = await (await c.chat({ ...request, max_tokens: 2 })).json()
  expect(exact.choices[0].finish_reason).toBe("stop")
})

test("request validation covers boundary types and reports the offending parameter", async () => {
  const c = consumer(createRuntime())
  for (const [key, value] of [
    ["n", 129],
    ["n", "2"],
    ["temperature", []],
    ["max_tokens", 0],
    ["max_completion_tokens", 1.2],
    ["top_logprobs", -1],
    ["top_p", 2],
    ["frequency_penalty", -3],
    ["presence_penalty", 3],
    ["service_tier", ["default"]],
    ["stream_options", []],
    ["stop", []],
  ] as const) {
    const response = await c.chat({ ...request, [key]: value })
    expect(response.status).toBe(400)
    expect((await response.json()).error.param).toBe(key)
  }
  expect((await c.chat({ ...request, max_tokens: 1, max_completion_tokens: 2 })).status).toBe(400)
  expect((await c.chat({ ...request, response_format: { type: ["text"] } })).status).toBe(400)
  for (const temperature of [0, 2, null])
    expect((await c.chat({ ...request, temperature, n: null, max_tokens: null })).status).toBe(200)
})

test("stop sequences preserve structured-output validation and do not consume mismatching scripts", async () => {
  const runtime = createRuntime({ scripts: [script('{"answer":12}')] })
  const c = consumer(runtime)
  expect((await c.chat({ ...request, response_format: format, stop: ["12"] })).status).toBe(400)
  expect(runtime.instance("default").state.scripts.list()[0]?.value.consumed).toBe(false)
  const valid = await (await c.chat({ ...request, stop: "12" })).json()
  expect(valid.choices[0].message.content).toBe('{"answer":')
  expect(valid.choices[0].finish_reason).toBe("stop")
})

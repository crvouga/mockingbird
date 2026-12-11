import { expect, test } from "bun:test"
import { createClock } from "@crvouga/mockingbird-service"
import { createRuntime } from "./src/index.js"
import { consumer } from "./test/consumer.js"

const request = {
  model: "fixture-chat",
  messages: [{ role: "user", content: "Return a JSON object" }],
  store: true,
  response_format: {
    type: "json_schema",
    json_schema: {
      name: "receipt",
      strict: true,
      schema: {
        type: "object",
        properties: { accepted: { type: "boolean" } },
        required: ["accepted"],
        additionalProperties: false,
      },
    },
  },
}

// Local business-scenario corpus for #1086. Never schedules or contacts billed inference.
test("scenario: structured response -> stored read/list -> rejected request -> deletion", async () => {
  const runtime = createRuntime()
  const c = consumer(runtime)
  const createdResponse = await c.chat(request)
  expect(createdResponse.status).toBe(200)
  const created = await createdResponse.json()
  expect(JSON.parse(created.choices[0].message.content)).toEqual({ accepted: false })
  expect(await (await c.request(`/v1/chat/completions/${created.id}`)).json()).toEqual(created)
  expect((await (await c.request("/v1/chat/completions?limit=1")).json()).data).toEqual([created])
  for (const extra of [
    { temperature: 3 },
    { unknown_parameter: true },
    { response_format: { type: "yaml" } },
  ]) {
    const response = await c.chat({ ...request, ...extra })
    expect(response.status).toBe(400)
    expect((await response.json()).error.type).toBe("invalid_request_error")
  }
  const unauthorized = await c.json("/v1/chat/completions", request, {
    headers: { authorization: "Bearer fixture-invalid" },
  })
  expect(unauthorized.status).toBe(401)
  expect((await unauthorized.json()).error.code).toBe("invalid_api_key")
  expect((await c.request("/v1/chat/completions?limit=0")).status).toBe(400)
  expect((await c.request("/v1/chat/completions?order=invalid")).status).toBe(400)
  expect((await (await c.request("/v1/chat/completions")).json()).data).toEqual([created])
  expect((await c.request(`/v1/chat/completions/${created.id}`, { method: "DELETE" })).status).toBe(
    200,
  )
  expect((await c.request(`/v1/chat/completions/${created.id}`)).status).toBe(404)
  expect((await (await c.request("/v1/chat/completions")).json()).data).toEqual([])
})

test("scenario: truncated JSON -> retry larger budget -> namespace quota window rollover/reset", async () => {
  const clock = createClock(() => 1800000000000)
  const runtime = createRuntime({ clock })
  const c = consumer(runtime, "scenario-a")
  const limited = await (await c.chat({ ...request, max_completion_tokens: 1 })).json()
  expect(limited.choices[0].finish_reason).toBe("length")
  expect(limited.usage.completion_tokens).toBe(1)
  expect(() => JSON.parse(limited.choices[0].message.content)).toThrow()
  const response = await c.chat({ ...request, max_completion_tokens: 128 })
  const complete = await response.json()
  expect(complete.choices[0].finish_reason).toBe("stop")
  expect(JSON.parse(complete.choices[0].message.content)).toEqual({ accepted: false })
  expect(response.headers.get("x-ratelimit-remaining-requests")).toBe("9998")
  expect(Number(response.headers.get("x-ratelimit-remaining-tokens"))).toBe(
    1000000 - limited.usage.total_tokens - complete.usage.total_tokens,
  )
  expect((await c.chat({ ...request, n: 0 })).headers.get("x-ratelimit-remaining-requests")).toBe(
    "9998",
  )
  expect(
    (await consumer(runtime, "scenario-b").chat(request)).headers.get(
      "x-ratelimit-remaining-requests",
    ),
  ).toBe("9999")
  clock.advance(30000)
  expect((await c.request("/v1/models")).headers.get("x-ratelimit-reset-requests")).toBe("30s")
  clock.advance(30000)
  const next = await c.chat(request)
  expect(next.headers.get("x-ratelimit-remaining-requests")).toBe("9999")
  expect(next.headers.get("x-ratelimit-reset-requests")).toBe("60s")
  await c.admin("/reset", {})
  expect((await c.request("/v1/models")).headers.get("x-ratelimit-remaining-requests")).toBe(
    "10000",
  )
  expect((await c.request(`/v1/chat/completions/${complete.id}`)).status).toBe(404)
})

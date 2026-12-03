import { expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/mockingbird-parity"
import { fcParameters } from "@crvouga/mockingbird-testing"
import { document, SinchAPI, supportedOperationIds } from "./src/index.js"
import { basic, NOW, START, signedHeaders, TOKEN } from "./test/consumer.js"

const baseUrl = "https://mock.sinch.test"
const build = () => new SinchAPI({ now: () => NOW })

const authenticated = (api: SinchAPI) => async (request: Request) => {
  const path = new URL(request.url).pathname
  const headers = new Headers(request.headers)
  if (path.startsWith(START)) {
    const body = await request.clone().text()
    const auth = signedHeaders(
      request.method,
      request.url,
      new Date(NOW).toISOString(),
      headers.get("content-type") ?? "",
      body,
    )
    for (const [name, value] of Object.entries(auth)) headers.set(name, value)
  } else if (path === TOKEN) {
    headers.set("authorization", basic())
  } else if (path.startsWith("/v2/projects/")) {
    const response = await api.fetch(
      new Request(baseUrl + TOKEN, {
        method: "POST",
        headers: { authorization: basic() },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      }),
    )
    headers.set("authorization", `Bearer ${(await response.json()).access_token}`)
  }
  return api.fetch(new Request(request, { headers }))
}

const walk = (diverge = false) => {
  const reference = build()
  const { seed, numRuns } = fcParameters(process.env)
  return parity({
    provider: "sinch",
    spec: document,
    real: { baseUrl, allowedHosts: ["mock.sinch.test"], fetch: authenticated(reference) },
    mock: {
      baseUrl,
      create: () => {
        const send = authenticated(build())
        return {
          fetch: async (request) => {
            const response = await send(request)
            if (diverge && response.ok) {
              return Response.json({ ...(await response.json()), expires_in: 1 })
            }
            return response
          },
        }
      },
    },
    ...(diverge ? { only: ["IssueToken"], invalidProbability: 0 } : {}),
    includeUnsafe: true,
    cleanup: () => reference.reset(),
    numRuns: numRuns ?? 18,
    maxCommands: 16,
    ...(seed === undefined ? {} : { seed }),
    latencyToleranceMs: 1_000,
    env: process.env,
    sleep: async () => {},
    log: () => {},
  })
}

test("independent Sinch instances agree and validate against all supported operations", async () => {
  const report = await walk()
  expect(Object.keys(report.exercised).sort()).toEqual([...supportedOperationIds].sort())
})

test("self-parity catches a divergent token lifetime", async () => {
  await expect(walk(true)).rejects.toBeInstanceOf(ParityError)
})

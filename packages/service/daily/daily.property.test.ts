import { describe, expect, test } from "bun:test"
import { ParityError, type ParityOptions, parity } from "@crvouga/mockingbird-parity"
import { fcParameters } from "@crvouga/mockingbird-testing"
import fc from "fast-check"
import { DailyAPI, document, supportedOperationIds } from "./src/index.js"

const params = fcParameters(process.env)
const MOCK_HOST = "mock.daily.local"
const now = () => 1_700_000_000_000

const auth = () => ({ authorization: "Bearer daily-parity-key" })

describe("DailyAPI", () => {
  test(
    "self-parity: independent instances agree on every random walk and conform to the spec",
    async () => {
      const reference = new DailyAPI({ now })
      const options: ParityOptions = {
        provider: "daily",
        spec: document,
        real: {
          baseUrl: `https://${MOCK_HOST}`,
          allowedHosts: [MOCK_HOST],
          headers: auth,
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          create: () => new DailyAPI({ now }),
          baseUrl: `https://${MOCK_HOST}`,
          headers: auth,
        },
        cleanup: async () => {
          await reference.reset()
        },
        includeUnsafe: true,
        latencyToleranceMs: 1_000,
        env: process.env,
        sleep: async () => {},
        log: () => {},
      }
      const report = await parity({
        ...options,
        numRuns: params.numRuns ?? 25,
        maxCommands: 20,
        ...(params.seed === undefined ? {} : { seed: params.seed }),
      })
      expect(report.walks).toBeGreaterThan(0)
      // Random walks can omit an operation. Fill those gaps with reproducible focused
      // walks, retaining both the unrestricted random checks and full coverage assertion.
      for (const operationId of supportedOperationIds) {
        if (report.exercised[operationId]) continue
        const focused = await parity({
          ...options,
          only: [operationId],
          numRuns: 5,
          maxCommands: 1,
          missingProbability: 1,
          seed: 42,
          env: {},
        })
        expect(focused.exercised[operationId]).toBeGreaterThan(0)
        Object.assign(report.exercised, focused.exercised)
      }
      expect(Object.keys(report.exercised).sort()).toEqual([...supportedOperationIds].sort())
    },
    { timeout: 120_000 },
  )

  test(
    "a deliberately divergent instance is caught and shrunk",
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.integer(), async (seed) => {
          const reference = new DailyAPI({ now })
          const faulty = () => {
            const api = new DailyAPI({ now })
            return {
              fetch: async (request: Request) => {
                const response = await api.fetch(request)
                if (response.status !== 200) return response
                const body = (await response.json()) as { privacy: string }
                return Response.json(
                  { ...body, privacy: body.privacy === "public" ? "private" : "public" },
                  { status: 200 },
                )
              },
            }
          }
          const failure = await parity({
            provider: "daily",
            spec: document,
            real: {
              baseUrl: `https://${MOCK_HOST}`,
              allowedHosts: [MOCK_HOST],
              headers: auth,
              fetch: (r) => reference.fetch(r),
            },
            mock: { create: faulty, baseUrl: `https://${MOCK_HOST}`, headers: auth },
            cleanup: async () => {
              await reference.reset()
            },
            only: ["CreateRoom"],
            weights: { CreateRoom: 1 },
            includeUnsafe: true,
            numRuns: 10,
            maxCommands: 3,
            seed,
            invalidProbability: 0,
            sleep: async () => {},
            log: () => {},
          }).then(
            () => undefined,
            (error: unknown) => error,
          )
          expect(failure).toBeInstanceOf(ParityError)
        }),
        { ...params, numRuns: 3 },
      )
    },
    { timeout: 60_000 },
  )
})

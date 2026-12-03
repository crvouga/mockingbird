import type { CanonicalExchange, Exchange } from "@crvouga/mockingbird-canonicalize"
import { listOperations } from "@crvouga/mockingbird-openapi"
import { type ParityOptions, type ParityReport, parity } from "./parity.js"
import { ParityError, type Redactor } from "./report.js"

export type InstalledParityOptions = {
  includeUnsafe: boolean
  seed?: number
  env: Record<string, string | undefined>
}

export type ParityDivergence = {
  operationId: string
  kind: string
  requests: { operationId: string; method: string; path: string }[]
  oracle: unknown
  emulator: unknown
}

export type InstalledParityResult =
  | { status: "passed"; report: ParityReport }
  | { status: "diverged"; report: ParityReport; divergence: ParityDivergence }
  | { status: "credentials"; variables: readonly string[] }
  | { status: "error" }

export type InstalledParity = (options: InstalledParityOptions) => Promise<InstalledParityResult>

const sensitiveField =
  /authorization|cookie|password|passwd|secret|token|credential|api[_-]?key|email|^input$|^request[_-]?body$/i
const email = /[^\s<>"(),;:@]+@[^\s<>"(),;:@]+\.[^\s<>"(),;:@]+/g
const bearer = /\b(?:Bearer|Basic)\s+[\w.+/=-]+/gi

const sanitize = (value: unknown, redact: Redactor): unknown => {
  if (typeof value === "string")
    return redact(value).replace(email, "<redacted>").replace(bearer, "<redacted>")
  if (Array.isArray(value)) return value.map((item) => sanitize(item, redact))
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        String(sanitize(name, redact)),
        sensitiveField.test(name) ? "<redacted>" : sanitize(item, redact),
      ]),
    )
  return value
}

const response = (exchange: Exchange | CanonicalExchange | undefined, redact: Redactor) => {
  if (!exchange) return null
  const { status, headers, body } = exchange
  return {
    status,
    headers: sanitize(
      Object.fromEntries(
        Object.entries(headers).filter(
          ([name]) => name === "content-type" || name === "character-cost",
        ),
      ),
      redact,
    ),
    body:
      body.kind === "json" || body.kind === "form"
        ? sanitize(body.value, redact)
        : { kind: body.kind },
  }
}

/** Run the service's live options while exporting only the fields intended for a public report. */
export async function installedParity(options: ParityOptions): Promise<InstalledParityResult> {
  try {
    const report = await parity({ ...options, log: () => {} })
    return report.operations > 0 ? { status: "passed", report } : { status: "error" }
  } catch (error) {
    if (!(error instanceof ParityError) || !error.report) return { status: "error" }
    const { details, report } = error
    const { operationId, kind } = details
    if (kind === "real-transport" || kind === "mock-transport") return { status: "error" }
    const operations = new Map(
      listOperations(options.spec).map(({ operationId, method, path }) => [
        operationId,
        { method: method.toUpperCase(), path },
      ]),
    )
    const requests = [
      ...details.history.map((entry) => entry.split(" ", 1)[0] ?? ""),
      operationId,
    ].flatMap((id) => {
      const route = operations.get(id)
      return route ? [{ operationId: id, ...route }] : []
    })
    const redact = options.redact ?? (() => "<redacted>")
    return {
      status: "diverged",
      report,
      divergence: {
        operationId,
        kind,
        requests,
        oracle: response(
          kind === "mismatch"
            ? details.real.canonical
            : "realResponse" in details
              ? details.realResponse
              : undefined,
          redact,
        ),
        emulator: response(
          kind === "mismatch"
            ? details.mock.canonical
            : kind === "mock-conformance"
              ? details.response
              : kind === "latency"
                ? details.mockResponse
                : undefined,
          redact,
        ),
      },
    }
  }
}

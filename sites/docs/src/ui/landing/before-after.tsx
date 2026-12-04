import {
  type Attempt,
  formatDuration,
  type Outcome,
  outcomeOf,
  summarize,
} from "../../lib/test-run.ts"
import { VendorLogo } from "./vendor-logo.tsx"

/**
 * Each test, the service it calls, what the call costs against the live sandbox, and the
 * milliseconds it takes against an emulator. Illustrative, not measured.
 */
const TESTS: { service: string; name: string; live: Attempt[]; local: number }[] = [
  {
    service: "stripe",
    name: "charges the card",
    live: [{ shown: 480, end: "passed" }],
    local: 2,
  },
  {
    service: "twilio",
    name: "texts the receipt",
    live: [{ shown: 1200, end: "passed" }],
    local: 1,
  },
  {
    service: "openai",
    name: "summarizes the order",
    live: [{ shown: 6400, end: "passed" }],
    local: 3,
  },
  {
    service: "slack",
    name: "posts to #orders",
    live: [
      { shown: 900, end: "failed", note: "429" },
      { shown: 2000, end: "passed" },
    ],
    local: 1,
  },
  {
    service: "resend",
    name: "emails the invoice",
    live: [{ shown: 730, end: "passed" }],
    local: 2,
  },
  {
    service: "s3",
    name: "stores the PDF",
    live: [{ shown: 30_000, end: "failed", note: "timeout" }],
    local: 3,
  },
]

export type FigureService = { name: string; vendor: string; logo: string }

export function BeforeAfter({ services }: { services: FigureService[] }) {
  const rows = TESTS.map((test) => {
    const service = services.find((item) => item.name === test.service)
    if (!service) throw new Error(`Missing service in comparison: ${test.service}`)
    return {
      ...test,
      service,
      outcome: outcomeOf(test.live),
      note: test.live.find((attempt) => attempt.note)?.note,
      liveTotal: test.live.reduce((sum, attempt) => sum + attempt.shown, 0),
    }
  })
  const counts: Record<Outcome, number> = { passed: 0, flaky: 0, failed: 0 }
  for (const row of rows) counts[row.outcome]++

  return (
    <figure className="m-0">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-separator">
          <tr>
            <th scope="col" className="py-2 pr-3">
              Checkout test
            </th>
            <th scope="col" className="py-2 pr-3">
              Live sandbox
            </th>
            <th scope="col" className="py-2">
              In process
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-separator">
          {rows.map(({ service, name, outcome, note, liveTotal, local }) => (
            <tr key={service.name}>
              <th scope="row" className="py-2 pr-3 font-medium">
                <a
                  href={`/services/${service.name}`}
                  className="inline-flex items-center gap-2 text-link"
                >
                  <VendorLogo logo={service.logo} size={20} />
                  {service.vendor}
                </a>
                <span className="block text-xs text-muted">{name}</span>
              </th>
              <td className="py-2 pr-3 tabular-nums">
                {formatDuration(liveTotal)}
                {outcome !== "passed" ? (
                  <span className="block text-xs text-muted">
                    {outcome === "flaky" ? `${note}, retried` : note}
                  </span>
                ) : null}
              </td>
              <td className="py-2 tabular-nums">{formatDuration(local)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot className="border-t border-separator font-semibold">
          <tr>
            <th scope="row" className="py-2 pr-3">
              Total
            </th>
            <td className="py-2 pr-3">
              {formatDuration(rows.reduce((sum, row) => sum + row.liveTotal, 0))}
              <span className="block text-xs font-normal text-muted">{summarize(counts)}</span>
            </td>
            <td className="py-2">
              {formatDuration(rows.reduce((sum, row) => sum + row.local, 0))}
              <span className="block text-xs font-normal text-muted">{rows.length} passed</span>
            </td>
          </tr>
        </tfoot>
      </table>
      <figcaption className="mt-2 text-xs text-muted">
        Illustrative timings for <code>bun test checkout.test.ts</code>.
      </figcaption>
    </figure>
  )
}

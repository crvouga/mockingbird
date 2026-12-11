import { PageHeader, StatusChip } from "@crvouga/mockingbird-ui/react"
import { Alert, buttonVariants, Card, Meter, Table } from "@heroui/react"
import { Fragment, type ReactNode } from "react"
import { CATEGORIES, type CategorySlug } from "../../lib/categories.ts"
import { percent } from "../../lib/format.ts"
import type { Service } from "../../lib/types.ts"
import { CodeFrame } from "../code.tsx"
import { Icon } from "../icon.tsx"
import {
  ButtonLink,
  Crumbs,
  FactChip,
  FeaturedChip,
  Html,
  Monogram,
  Section,
  TextLink,
  Toc,
} from "../primitives.tsx"
import { MethodChip } from "./method.tsx"

const categoryLabel = (slug: string) => CATEGORIES[slug as CategorySlug]?.label ?? slug

/**
 * The top of an emulator's page, written for someone who arrived from a search and has never
 * heard of the project: what it is, where it runs, how to install it, and the README's first
 * usage example, all on the first screen. `install` is the Install island, passed from the page.
 */
export function ServiceHeader({
  service: s,
  definition,
  install,
}: {
  service: Service
  /** The line under the H1 that says what every emulator is and where it runs. */
  definition: string
  install?: ReactNode
}) {
  const host = new URL(s.brand.website).hostname.replace(/^www\./, "")
  const sdks = s.usage?.packages ?? []
  return (
    <header className="flex flex-col gap-5 border-b border-separator pb-10">
      <Crumbs
        items={[
          { label: "Emulators", href: "/services" },
          { label: categoryLabel(s.category), href: `/categories/${s.category}` },
          { label: s.displayName },
        ]}
      />
      <div className="flex items-start gap-4">
        <Monogram name={s.displayName} logo={s.brand.logo} size="lg" />
        <div className="min-w-0 flex-1 [&_[data-mockingbird-page-header]]:mb-0">
          <PageHeader
            title={`${s.displayName} emulator`}
            eyebrow={<code className="font-mono text-xs">{s.packageName}</code>}
            description={s.description}
          />
        </div>
      </div>
      <p className="max-w-3xl text-sm leading-relaxed text-muted">{definition}</p>
      {s.scaffold ? (
        <Alert status="warning" className="max-w-3xl">
          <Alert.Indicator>
            <Icon name="layers" />
          </Alert.Indicator>
          <Alert.Content>
            <Alert.Title>Scaffold: no {s.displayName} operations are implemented yet</Alert.Title>
            <Alert.Description>
              The package installs and answers the transport, but every {s.displayName} call fails.
              See what is planned below, or{" "}
              <TextLink href="/docs/reporting-issues">request the operations you need</TextLink>.
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        {s.featured ? <FeaturedChip /> : null}
        <FactChip>Parity: {s.parity}</FactChip>
        <FactChip color="accent">{categoryLabel(s.category)}</FactChip>
        {s.awsOperations ? (
          <FactChip>{s.awsOperations.implemented.length} AWS operations</FactChip>
        ) : s.opsTotal > 0 && !s.rpcContract ? (
          <FactChip>
            {s.opsSupported} of {s.opsTotal} operations
          </FactChip>
        ) : null}
        {s.surfaces.inProcess ? <FactChip>In-process fetch</FactChip> : null}
        {s.surfaces.server ? <FactChip>Node server</FactChip> : null}
        {s.surfaces.cli ? (
          <FactChip>
            <code className="font-mono">{s.surfaces.cli}</code>
          </FactChip>
        ) : null}
      </div>
      <div id="quick-start" className="flex max-w-4xl scroll-mt-20 flex-col gap-3">
        {install ? <div className="min-w-0 sm:max-w-xl">{install}</div> : null}
        {s.usage ? (
          <>
            <CodeFrame
              ariaLabel={`${s.displayName} emulator usage example`}
              icon="file"
              label="example.ts"
              html={s.usage.html}
              wrap
            />
            {sdks.length > 0 ? (
              <p className="text-xs leading-relaxed text-muted [&_code]:font-mono [&_code]:text-foreground">
                The example imports{" "}
                {sdks.map((pkg, i) => (
                  <Fragment key={pkg}>
                    {i > 0 ? (i === sdks.length - 1 ? " and " : ", ") : null}
                    <code>{pkg}</code>
                  </Fragment>
                ))}
                , the client your app already uses; install {sdks.length > 1 ? "them" : "it"} too in
                an empty project. From the package README, which ships in the npm tarball.
              </p>
            ) : (
              <p className="text-xs text-muted">
                From the package README, which ships in the npm tarball.
              </p>
            )}
          </>
        ) : null}
      </div>
      <Card className="max-w-3xl" aria-label={`About ${s.brand.vendor}`}>
        <Card.Content className="flex flex-col gap-2 text-sm">
          <p className="text-muted">
            <strong className="font-semibold text-foreground">Emulates {s.brand.vendor}.</strong>
            {s.brand.description ? ` ${s.brand.description}` : ""}
          </p>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <TextLink href={s.brand.website} external>
              <Icon name="globe" className="size-3.5" /> {host}
            </TextLink>
            {s.brand.docs ? (
              <TextLink href={s.brand.docs} external>
                <Icon name="file" className="size-3.5" /> {s.brand.vendor} API reference
              </TextLink>
            ) : null}
          </div>
        </Card.Content>
      </Card>
      <div className="flex flex-wrap gap-2">
        <ButtonLink href={s.links.source} size="sm" icon="github" external>
          Source on GitHub
        </ButtonLink>
        <ButtonLink href={s.links.npm} size="sm" icon="package" external>
          {s.packageName} on npm
        </ButtonLink>
        <ButtonLink href={`/services/${s.name}.md`} size="sm" icon="file">
          README as Markdown
        </ButtonLink>
        <ButtonLink href={s.links.discovery} size="sm" external>
          Agent discovery index
        </ButtonLink>
        {s.links.support ? (
          <ButtonLink href={s.links.support} size="sm" external>
            Coverage notes (SUPPORT.md)
          </ButtonLink>
        ) : null}
      </div>
    </header>
  )
}

const codeList = (names: string[]) =>
  names.map((name, i) => (
    <Fragment key={name}>
      {i > 0 ? ", " : null}
      <code>{name}</code>
    </Fragment>
  ))

/**
 * What the emulator covers and what it does not, from its coverage data: the operations of its
 * vendored contract, the AWS operations it implements, or, for an engine, its compatibility
 * matrix. Gaps are listed by name.
 */
export function Supported({ service: s }: { service: Service }) {
  const unsupported = s.operations.filter((o) => !o.supported).map((o) => o.id)
  const notes = s.links.support ?? s.links.compatibility
  const notesLink = notes ? (
    <TextLink href={notes} external>
      {s.links.support ? "SUPPORT.md" : "COMPATIBILITY.md"}
    </TextLink>
  ) : null
  let body: ReactNode
  if (s.awsOperations) {
    const { implemented, planned } = s.awsOperations
    body = (
      <>
        {implemented.length > 0 ? (
          <p>
            <strong className="text-foreground">
              {implemented.length} AWS operations are implemented:
            </strong>{" "}
            {codeList(implemented)}.
          </p>
        ) : null}
        {planned.length > 0 ? (
          <p>
            <strong className="text-foreground">Planned, not implemented:</strong>{" "}
            {codeList(planned)}.
          </p>
        ) : null}
        <p>
          Any other {s.displayName} operation fails with an explicit error. The emulator models API
          state, not AWS infrastructure, quotas, billing or IAM enforcement.
          {notesLink ? <> Details: {notesLink}.</> : null}
        </p>
      </>
    )
  } else if (s.rpcContract) {
    body = (
      <p>
        The vendored contract routes the {s.displayName} API through{" "}
        {codeList(s.operations.filter((o) => /Rpc$/.test(o.id)).map((o) => o.id))}, one operation
        that takes the action name, so an operation count would understate what is covered.{" "}
        {notesLink ? (
          <>The actions it implements, and the gaps: {notesLink} and the README below.</>
        ) : (
          <>The README below lists the actions it implements and the gaps.</>
        )}
      </p>
    )
  } else if (s.opsTotal > 0) {
    body = (
      <>
        <p>
          <strong className="text-foreground">
            {s.opsSupported} of {s.opsTotal} operations
          </strong>{" "}
          in the vendored {s.contract.title ?? `${s.displayName} API`} contract are emulated. The
          contract is the part of the {s.brand.vendor} API this emulator models; operations outside
          it are not emulated. <TextLink href="#operations">Every operation</TextLink> is listed
          below.
        </p>
        {unsupported.length > 0 ? (
          <p>
            <strong className="text-foreground">Not emulated:</strong> {codeList(unsupported)}.
            {notesLink ? <> Why each gap exists: {notesLink}.</> : null}
          </p>
        ) : null}
      </>
    )
  } else {
    body = (
      <p>
        {s.kind === "sql"
          ? `An engine's coverage is the SQL it accepts rather than a list of API operations.`
          : `This emulator speaks the ${s.displayName} wire protocol, so its coverage is the commands it accepts rather than a list of HTTP operations.`}{" "}
        {notesLink ? (
          <>
            What is supported, what differs and how it is verified: {notesLink}, and the README
            below.
          </>
        ) : (
          <>The README below lists what is supported and what is not.</>
        )}
      </p>
    )
  }
  return (
    <Section id="supported" title={`What the ${s.displayName} emulator supports`}>
      <div className="flex max-w-3xl flex-col gap-3 text-sm leading-relaxed text-muted [&_a]:text-link [&_code]:font-mono [&_code]:text-[0.85em] [&_code]:[overflow-wrap:anywhere]">
        {body}
      </div>
    </Section>
  )
}

/** How the emulator differs from the vendor's own sandbox, test mode or a real server. */
export function Comparison({ service: s, html }: { service: Service; html: string }) {
  const sources = s.comparison?.vendorSources ?? []
  return (
    <Section id="compared" title={`How it differs from real ${s.displayName}`}>
      <div className="flex max-w-3xl flex-col gap-3 text-sm leading-relaxed text-muted">
        <Html
          as="p"
          html={html}
          className="[&_a]:text-link [&_code]:font-mono [&_code]:text-[0.85em]"
        />
        {sources.length > 0 ? (
          <p className="text-xs">
            Vendor behavior checked against{" "}
            {sources.map((href, i) => (
              <Fragment key={href}>
                {i > 0 ? ", " : null}
                <TextLink href={href} external>
                  {new URL(href).hostname.replace(/^www\./, "")}
                  {new URL(href).pathname.replace(/\/$/, "")}
                </TextLink>
              </Fragment>
            ))}
            .
          </p>
        ) : null}
      </div>
    </Section>
  )
}

/**
 * Where to go next: the other emulators in the same category, other ways to run this one, and
 * the guides that apply to every emulator.
 */
export function Related({
  service: s,
  siblings,
}: {
  service: Service
  siblings: { name: string; displayName: string; parity: string; scaffold: boolean }[]
}) {
  const label = categoryLabel(s.category)
  return (
    <Section id="related" title="Related emulators and guides">
      <div className="grid max-w-4xl gap-8 text-sm leading-relaxed md:grid-cols-2">
        <div>
          <h3 className="mb-2 text-[15px] font-semibold">Other {label.toLowerCase()} emulators</h3>
          {siblings.length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {siblings.map((sibling) => (
                <li key={sibling.name}>
                  <TextLink href={`/services/${sibling.name}`}>
                    {sibling.displayName} emulator
                  </TextLink>
                  <span className="text-muted">
                    {" "}
                    · {sibling.scaffold ? "scaffold, no operations yet" : sibling.parity}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">This is the only one so far.</p>
          )}
          <p className="mt-3">
            <TextLink href={`/categories/${s.category}`} arrow>
              All {label.toLowerCase()} emulators
            </TextLink>
          </p>
        </div>
        <div className="[&_code]:font-mono [&_code]:text-[0.85em]">
          <h3 className="mb-2 text-[15px] font-semibold">Run it other ways</h3>
          <ul className="m-0 flex list-disc flex-col gap-1.5 pl-5 text-muted marker:text-muted">
            {s.surfaces.cli ? (
              <li>
                On a local port: <code>npx {s.surfaces.cli} serve</code>, then point your app's base
                URL at it.
              </li>
            ) : null}
            {s.surfaces.server ? (
              <li>
                With other emulators as a fleet: several emulators started from one{" "}
                <code>mockingbird.json</code>, each on its own port.{" "}
                <TextLink href="/docs/fleets">Fleets guide</TextLink>
              </li>
            ) : null}
            {s.kind === "http" ? (
              <li>
                Reset, snapshot, move the clock or inject faults between tests: the same{" "}
                <TextLink href="/docs/admin-controls">admin controls</TextLink> on every HTTP
                emulator.
              </li>
            ) : null}
            <li>
              <TextLink href="/docs/getting-started">Getting started</TextLink>: a passing test
              against an emulator, step by step.
            </li>
          </ul>
        </div>
      </div>
    </Section>
  )
}

/** The page body beside its table of contents (a right column on wide screens). */
export function ServiceLayout({
  toc,
  children,
}: {
  toc: { depth: number; slug: string; text: string }[]
  children?: ReactNode
}) {
  return (
    <div className="grid gap-14 pt-12 xl:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">{children}</div>
      <Toc items={toc} />
    </div>
  )
}

/** Paths wrap only at "/", never inside a segment. */
const breakable = (path: string) =>
  path.split(/(?=\/)/).map((segment, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a path's segments are fixed.
    <Fragment key={i}>
      {i > 0 ? <wbr /> : null}
      {segment}
    </Fragment>
  ))

/**
 * Every operation in the vendored contract, emulated or not, with how much is covered. On an HTTP
 * emulator each emulated one has a Try button (`data-try-op`) that opens it in the playground.
 */
export function Operations({ service: s }: { service: Service }) {
  const p = percent(s.opsSupported, s.opsTotal)
  const gaps = s.operations.some((o) => !o.supported)
  return (
    <Section
      id="operations"
      title="Operations"
      description={
        s.awsOperations
          ? "The contract is the generic AWS transport every AWS emulator answers; the AWS operations it implements are listed above."
          : `${s.opsSupported} of ${s.opsTotal} operations in the vendored contract are emulated.${s.contract.upstream ? ` ${s.contract.upstream}` : ""}`
      }
    >
      <Meter aria-label="Operations emulated" value={p} className="mb-4 w-full max-w-md" size="sm">
        <Meter.Track>
          <Meter.Fill />
        </Meter.Track>
      </Meter>
      <Table>
        <Table.ScrollContainer className="max-h-[32rem] overflow-auto">
          <Table.Content aria-label={`${s.displayName} operations`} className="min-w-[40rem]">
            <Table.Header className="sticky top-0 z-10">
              <Table.Column>Method</Table.Column>
              <Table.Column>Path</Table.Column>
              <Table.Column isRowHeader>Operation</Table.Column>
              <Table.Column>
                <span className="sr-only">Status</span>
              </Table.Column>
            </Table.Header>
            <Table.Body>
              {s.operations.map((o) => (
                <Table.Row key={o.id} id={o.id} data-unsupported={String(!o.supported)}>
                  <Table.Cell>
                    <MethodChip method={o.method} />
                  </Table.Cell>
                  <Table.Cell className="min-w-[12ch] font-mono text-xs">
                    <span className={o.supported ? "" : "text-muted"}>{breakable(o.path)}</span>
                  </Table.Cell>
                  <Table.Cell className="min-w-48">
                    <span
                      className={`block font-mono text-xs [overflow-wrap:anywhere] ${o.supported ? "" : "text-muted"}`}
                    >
                      {o.id}
                    </span>
                    {o.summary ? (
                      <span className="block text-xs text-muted">{o.summary}</span>
                    ) : null}
                  </Table.Cell>
                  <Table.Cell className="text-right whitespace-nowrap">
                    {o.supported ? (
                      s.kind === "http" ? (
                        <button
                          type="button"
                          data-try-op={o.id}
                          className={buttonVariants({ variant: "ghost", size: "sm" })}
                        >
                          Try
                        </button>
                      ) : null
                    ) : (
                      <StatusChip status="neutral">Not emulated</StatusChip>
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
      {gaps && s.links.support ? (
        <p className="mt-3 text-sm text-muted">
          Why each gap exists is recorded in{" "}
          <TextLink href={s.links.support} external>
            SUPPORT.md
          </TextLink>
          .
        </p>
      ) : null}
    </Section>
  )
}

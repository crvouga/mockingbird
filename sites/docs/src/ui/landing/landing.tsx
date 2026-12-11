/**
 * The landing page's blocks (src/pages/index.astro arranges them, with the islands between).
 * Built from HeroUI Cards, Chips and Table and the shared components, like every other page.
 */
import { Card, Chip, Table } from "@heroui/react"
import type { ReactNode } from "react"
import { CodeFrame } from "../code.tsx"
import { Icon, type IconName } from "../icon.tsx"
import { ButtonLink, FeatureCard, Html, IconTile, Monogram, TextLink } from "../primitives.tsx"

/**
 * The first screen: the one-sentence definition, with headline services named in the H1, and
 * those services as links beside it.
 */
export function Hero({
  title,
  definitionHtml,
  headline,
}: {
  title: string
  /** The definition, as build-time HTML. */
  definitionHtml: string
  headline: { name: string; displayName: string; logo: string | null; parity: string }[]
}) {
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] items-center gap-8 pt-4 pb-8 md:pt-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:gap-12">
      <div className="min-w-0">
        <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">{title}</h1>
        <Html
          as="p"
          html={definitionHtml}
          className="mt-4 max-w-[62ch] text-base leading-relaxed text-muted [&_strong]:text-foreground"
        />
        <div className="mt-5 flex flex-wrap gap-2.5">
          <ButtonLink href="#catalog" variant="primary" arrow>
            Browse emulators by category
          </ButtonLink>
          <ButtonLink href="/docs/getting-started">Write your first test</ButtonLink>
        </div>
      </div>
      <ul aria-label="Headline emulators" className="m-0 grid list-none gap-2.5 p-0">
        {headline.map((s) => (
          <li key={s.name}>
            <a
              href={`/services/${s.name}`}
              className="group flex items-center gap-3 rounded-xl border border-separator bg-surface px-4 py-3 text-foreground no-underline transition-colors hover:bg-surface-secondary"
            >
              <Monogram name={s.displayName} logo={s.logo} size="sm" />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold group-hover:text-accent">
                  {s.displayName} emulator
                </span>
                <span className="block truncate text-xs text-muted">{s.parity}</span>
              </span>
              <Icon name="arrow-right" />
            </a>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function Stats({ services, ops }: { services: number; ops: number }) {
  return (
    <ul
      aria-label="Emulator coverage and runtimes"
      className="m-0 flex list-none flex-wrap gap-x-5 gap-y-2 border-y border-separator px-0 py-3 text-sm text-muted"
    >
      <li>
        <TextLink href="/services">{services} emulators</TextLink>
      </li>
      <li>
        <TextLink href="/coverage">{ops} supported operations</TextLink>
      </li>
      <li>Node.js, Bun, browsers, Workers</li>
    </ul>
  )
}

/** Code panels side by side (stacked on a narrow screen). */
export function CodePanels({
  panels,
  columns = 3,
}: {
  panels: { label: string; file: string; icon: IconName; html: string; ariaLabel: string }[]
  columns?: 1 | 3
}) {
  return (
    <div className={`mb-4 grid grid-cols-1 gap-4 ${columns === 3 ? "lg:grid-cols-3" : ""}`.trim()}>
      {panels.map((panel) => (
        <CodeFrame
          key={panel.ariaLabel}
          ariaLabel={panel.ariaLabel}
          icon={panel.icon}
          label={panel.file}
          badge={
            <Chip color="accent" variant="soft" size="sm">
              <Chip.Label>{panel.label}</Chip.Label>
            </Chip>
          }
          html={panel.html}
          wrap
        />
      ))}
    </div>
  )
}

export type Feature = {
  title: string
  html: string
  href?: string
}

export function FeatureGrid({ features, className }: { features: Feature[]; className?: string }) {
  return (
    <div
      className={`grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 ${className ?? ""}`.trim()}
    >
      {features.map((feature) => (
        <FeatureCard key={feature.title} {...feature} />
      ))}
    </div>
  )
}

/** A closing callout under a section: an icon, a point, and where to go next. */
export function Callout({
  icon,
  title,
  children,
  actions,
}: {
  icon: IconName
  title: string
  children: ReactNode
  actions: ReactNode
}) {
  return (
    <Card className="mt-4 flex-row flex-wrap items-center gap-5 bg-surface-secondary p-6">
      <IconTile name={icon} />
      <div className="min-w-0 flex-1 basis-72">
        <h3 className="text-base font-semibold">{title}</h3>
        <div className="mt-1.5 text-sm leading-relaxed text-muted [&_a]:text-link [&_code]:font-mono [&_code]:text-[0.85em]">
          {children}
        </div>
      </div>
      <div className="flex flex-wrap gap-2.5">{actions}</div>
    </Card>
  )
}

export function FleetSteps({ steps }: { steps: { title: string; html: string }[] }) {
  return (
    <ol className="m-0 grid list-decimal gap-2 pl-5 text-sm leading-relaxed text-muted marker:text-muted">
      {steps.map((step) => (
        <li key={step.title}>
          <strong className="text-foreground">{step.title}.</strong>{" "}
          <Html
            html={step.html}
            className="[&_a]:text-link [&_code]:font-mono [&_code]:text-[0.85em]"
          />
        </li>
      ))}
    </ol>
  )
}

export function Devices({
  channels,
}: {
  channels: { icon: string; title: string; services: string; body: string }[]
}) {
  return (
    <section
      aria-label="What each device shows"
      className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
    >
      {channels.map((channel) => (
        <Card key={channel.title} className="h-full">
          <Card.Header className="flex-row items-center gap-3">
            <IconTile name={channel.icon} />
            <div>
              <Card.Title className="text-base font-semibold">{channel.title}</Card.Title>
              <Card.Description className="text-xs">{channel.services}</Card.Description>
            </div>
          </Card.Header>
          <Card.Content>
            <p className="text-sm leading-relaxed text-muted">{channel.body}</p>
          </Card.Content>
        </Card>
      ))}
    </section>
  )
}

export type CategorySummary = {
  slug: string
  label: string
  count: number
  blurb: string
  members: { name: string; displayName: string; scaffold: boolean }[]
}

/**
 * The catalog by category: every emulator, each a link to its page, so a visitor (or a crawler)
 * reaches any of them in one click. Scaffolds are listed, muted, after the rest.
 */
export function Categories({ categories }: { categories: CategorySummary[] }) {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {categories.map((category) => (
        <Card key={category.slug} className="h-full">
          <Card.Header className="flex-row items-baseline justify-between gap-3">
            <h3 className="text-[15px] font-semibold">
              <a
                href={`/categories/${category.slug}`}
                className="text-foreground hover:text-accent"
              >
                {category.label} emulators
              </a>
            </h3>
            <span className="font-mono text-xs text-muted">{category.count}</span>
          </Card.Header>
          <Card.Content className="flex flex-col gap-3">
            <p className="text-sm text-muted">{category.blurb}</p>
            <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1.5 p-0 text-sm">
              {category.members.map((service) => (
                <li key={service.name}>
                  <a
                    href={`/services/${service.name}`}
                    className={service.scaffold ? "text-muted hover:text-accent" : "text-link"}
                    title={
                      service.scaffold
                        ? `${service.displayName} emulator (scaffold: no operations yet)`
                        : `${service.displayName} emulator`
                    }
                  >
                    {service.displayName}
                  </a>
                </li>
              ))}
            </ul>
          </Card.Content>
        </Card>
      ))}
    </div>
  )
}

export function FeaturedHeader() {
  return (
    <div className="mt-7 flex flex-wrap items-center justify-between gap-4">
      <h3 className="flex items-center gap-2 text-[15px] font-semibold">
        <Icon name="star-fill" className="size-4 text-accent" /> Featured emulators
      </h3>
      <TextLink href="/services?featured=1" arrow>
        View featured
      </TextLink>
      <p className="basis-full text-sm text-muted">
        Start with payments, SQL, object storage, or healthcare integrations. Open an emulator to
        explore its contract and try the playground.
      </p>
    </div>
  )
}

export function ContractTable({ rows }: { rows: [string, string][] }) {
  return (
    <Table>
      <Table.ScrollContainer>
        <Table.Content aria-label="Service interface">
          <Table.Header>
            <Table.Column isRowHeader>Interface</Table.Column>
            <Table.Column>Behavior</Table.Column>
          </Table.Header>
          <Table.Body>
            {rows.map(([surface, detail]) => (
              <Table.Row key={surface} id={surface}>
                <Table.Cell className="align-top [&_code]:font-mono [&_code]:text-[13px]">
                  <Html html={surface} />
                </Table.Cell>
                <Table.Cell className="align-top text-muted [&_a]:text-link [&_code]:font-mono [&_code]:text-[13px] [&_code]:text-foreground">
                  <Html html={detail} />
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Content>
      </Table.ScrollContainer>
    </Table>
  )
}

const AGENT_LINKS: { href: string; icon: IconName; path: string; label: string }[] = [
  {
    href: "/llms.txt",
    icon: "bot",
    path: "/llms.txt",
    label: "Emulator index and declared parity",
  },
  {
    href: "/llms-full.txt",
    icon: "file",
    path: "/llms-full.txt",
    label: "Every package guide in one file",
  },
  {
    href: "/catalog.json",
    icon: "database",
    path: "/catalog.json",
    label: "Interfaces and operation coverage",
  },
  {
    href: "/services/stripe.md",
    icon: "file",
    path: "/services/<name>.md",
    label: "Raw markdown for each emulator",
  },
]

export function AgentDocs({ html }: { html: string }) {
  return (
    <Card className="grid grid-cols-1 gap-6 bg-surface-secondary p-6 md:grid-cols-2 md:gap-14 md:p-8">
      <div>
        <p className="text-sm text-muted">Machine-readable documentation</p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight">
          Source-backed guides for developers and agents.
        </h2>
        <Html
          as="p"
          html={html}
          className="mt-4 text-sm leading-relaxed text-muted [&_a]:text-link [&_code]:font-mono [&_code]:text-[0.85em]"
        />
      </div>
      <ul className="m-0 list-none divide-y divide-separator p-0">
        {AGENT_LINKS.map((link) => (
          <li key={link.href}>
            <a
              href={link.href}
              className="group flex items-center gap-3 py-3.5 text-muted no-underline"
            >
              <Icon name={link.icon} />
              <span className="min-w-0 flex-1 text-xs">
                <strong className="mb-1 block font-mono text-[13px] text-foreground group-hover:text-accent">
                  {link.path}
                </strong>
                {link.label}
              </span>
              <Icon name="arrow-right" />
            </a>
          </li>
        ))}
      </ul>
    </Card>
  )
}

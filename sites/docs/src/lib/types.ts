export type ServiceKind = "http" | "sql" | "node"

export interface Operation {
  id: string
  method: string
  path: string
  summary: string | null
  tag: string | null
  supported: boolean
  contentType: string | null
  /** Sample request body derived from the operation's schema, already encoded for `contentType`. */
  body: string
  /** Set when the body cannot be edited as text (binary, multipart, event streams). */
  bodyNote: string | null
  /** Required query parameters, encoded, without the leading `?`. */
  query: string
  headers: Record<string, string>
  /** The sample request, sent to a fresh instance of the emulator at build time, answered 2xx/3xx. */
  verified: boolean
}

export interface TocEntry {
  depth: number
  slug: string
  text: string
}

export interface ServiceExample {
  id: string
  key: string
  title: string
  description: string
  entry: string
  sources: { path: string; code: string; html: string }[]
}

/** Browser components may return a disposer; importing their module must be DOM-free. */
export interface ExampleModule {
  mount(host: HTMLElement): void | (() => void) | Promise<undefined | (() => void)>
}

/** The vendor a service emulates, from sites/docs/src/data/brands.json (`bun run brands:sync`). */
export interface Brand {
  vendor: string
  website: string
  /** The vendor's API reference, when it publishes one. */
  docs: string | null
  description: string | null
  color: string | null
  /** Logo path on the docs site. */
  logo: string
}

export interface Service {
  name: string
  packageName: string
  displayName: string
  description: string
  keywords: string[]
  category: string
  /** The vendor surface this emulator keeps in step, declared as `mockingbird.parity`. */
  parity: string
  /** Editorially featured in the docs, declared as `mockingbird.featured`. */
  featured: boolean
  kind: ServiceKind
  surfaces: {
    /** Exports `createRuntime()`: an in-process `fetch(Request) → Response`. */
    inProcess: boolean
    /** Ships a Node HTTP server entry (`<package>/server`). */
    server: boolean
    /** The CLI binary name, when the package ships one. */
    cli: string | null
  }
  operations: Operation[]
  opsSupported: number
  opsTotal: number
  playground: {
    /** The operation the playground opens on: verified at build time when any sample is. */
    operation: string | null
    /** How the contract says to authenticate, shown next to the request headers. */
    authHint: string | null
  }
  /** Origin the playground addresses requests to (the contract's first server). */
  origin: string | null
  contract: { title: string | null; upstream: string | null }
  links: {
    npm: string
    source: string
    readme: string
    /** Installed-package index for coding agents and tooling. */
    discovery: string
    support: string | null
    /** COMPATIBILITY.md, for an engine whose coverage is a dialect rather than operations. */
    compatibility: string | null
  }
  readme: { markdown: string; html: string; toc: TocEntry[] }
  /** First TypeScript example in the README that only imports the package's main entry. */
  example: { code: string; html: string } | null
  /**
   * The first TypeScript example under the README's "## Usage" heading (`pack:check` requires
   * one), with the npm packages it imports besides this one: the vendor SDK it points at the
   * emulator, when it uses one.
   */
  usage: { code: string; html: string; packages: string[] } | null
  /**
   * How this emulator differs from the vendor's own sandbox, test mode or a real server, from
   * src/data/sandbox-comparisons.json. Null when there is nothing specific to say.
   */
  comparison: { text: string; vendorSources: string[] } | null
  /** A transport scaffold: the package exists but emulates no vendor operation yet. */
  scaffold: boolean
  /**
   * For an AWS emulator whose contract is the generic AWS transport (`AwsQuery`, `AwsRest*`),
   * the AWS operations it actually implements and the ones its README lists as planned, from the
   * README; the build checks each implemented name against the built module.
   */
  awsOperations: { implemented: string[]; planned: string[] } | null
  /**
   * The vendored contract routes some or all of the API through one RPC operation (`DynamoDbRpc`,
   * `CognitoRpc`), so counting its operations understates what the emulator covers.
   */
  rpcContract: boolean
  examples: ServiceExample[]
  hue: number
  brand: Brand
}

export interface CategorySummary {
  slug: string
  label: string
  blurb: string
  count: number
}

export interface Guide {
  file: string
  slug: string
  title: string
  summary: string
  /** Slug of the guide this is a page of, for the pages of a guide that has them. */
  parent?: string
  /** Extra words the page is found by. */
  keywords: string
  markdown: string
  html: string
  toc: TocEntry[]
}

export interface Catalog {
  repo: string
  guides: Guide[]
  /** The repo's generated llms.txt, served as-is so agents see one index. */
  llmsTxt: string
  services: Service[]
  categories: CategorySummary[]
  totals: {
    services: number
    /** Services whose operations can be counted (see `countedOperations` in lib/meta.ts). */
    servicesCounted: number
    opsSupported: number
    opsTotal: number
  }
}

/** The per-service slice the search UI and command palette load on every page. */
export interface SearchEntry {
  name: string
  displayName: string
  category: string
  categoryLabel: string
  description: string
  text: string
}

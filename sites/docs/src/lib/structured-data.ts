/**
 * schema.org structured data for the docs site, written into each page's `<head>` as one JSON-LD
 * `@graph` by `Base.astro`. Every node is built from the catalog and the shared copy; nothing is
 * typed in by hand. `integrations/structured-data.test.ts` validates the shapes.
 *
 * - The project: a `SoftwareSourceCode` node (the repository) and the `WebSite`.
 * - A service page: the package as `SoftwareSourceCode`, part of the project.
 * - A guide: `TechArticle`.
 * - Every page below the homepage: a `BreadcrumbList` matching its visible breadcrumbs.
 */
import { DEFINITION, IDENTITY, RUNTIMES } from "./content.ts"

export type JsonLdNode = { "@type": string; "@id"?: string } & Record<string, unknown>

/** The runtimes every emulator's portable entry runs in, as `runtimePlatform` lists them. */
export const RUNTIME_PLATFORMS = RUNTIMES.replace(", and ", ", ").split(", ")

export const absolute = (path: string): string => new URL(path, IDENTITY.docs).href

const PROJECT_ID = absolute("/#project")
const WEBSITE_ID = absolute("/#website")

/** The license every published package declares (`check:readme` fails if they disagree). */
export const LICENSE = "https://opensource.org/licenses/MIT"

export function websiteNode(): JsonLdNode {
  return {
    "@type": "WebSite",
    "@id": WEBSITE_ID,
    name: IDENTITY.name,
    url: absolute("/"),
    description: DEFINITION,
    inLanguage: "en",
  }
}

/** The project as source code: the monorepo every emulator package is published from. */
export function projectNode(services: number): JsonLdNode {
  return {
    "@type": "SoftwareSourceCode",
    "@id": PROJECT_ID,
    name: IDENTITY.name,
    description: `${DEFINITION} ${services} emulators, each its own npm package.`,
    url: absolute("/"),
    codeRepository: IDENTITY.home,
    programmingLanguage: "TypeScript",
    runtimePlatform: RUNTIME_PLATFORMS,
    license: LICENSE,
    keywords: ["emulator", "mock", "fake", "in-memory", "testing", "TypeScript"],
  }
}

/** One emulator package. */
export function serviceNode(service: {
  name: string
  packageName: string
  displayName: string
  description: string
  links: { source: string }
}): JsonLdNode {
  return {
    "@type": "SoftwareSourceCode",
    "@id": absolute(`/services/${service.name}#package`),
    name: `${service.displayName} emulator (${service.packageName})`,
    description: service.description,
    url: absolute(`/services/${service.name}`),
    codeRepository: service.links.source,
    programmingLanguage: "TypeScript",
    runtimePlatform: RUNTIME_PLATFORMS,
    license: LICENSE,
    isPartOf: { "@id": PROJECT_ID },
  }
}

/** A guide in `docs/`. */
export function articleNode(guide: { title: string; summary: string }, path: string): JsonLdNode {
  return {
    "@type": "TechArticle",
    "@id": absolute(`${path}#article`),
    headline: guide.title,
    description: guide.summary.replace(/`/g, ""),
    url: absolute(path),
    inLanguage: "en",
    isPartOf: { "@id": WEBSITE_ID },
    about: { "@id": PROJECT_ID },
  }
}

/** Breadcrumbs from the homepage down to the current page, which is listed last without a link. */
export function breadcrumbNode(trail: { name: string; path?: string }[]): JsonLdNode {
  const items = [{ name: IDENTITY.name, path: "/" }, ...trail]
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      ...(item.path ? { item: absolute(item.path) } : {}),
    })),
  }
}

/** The `<script type="application/ld+json">` body: one graph, safe to inline in HTML. */
export function jsonLdScript(nodes: JsonLdNode[]): string {
  return JSON.stringify({ "@context": "https://schema.org", "@graph": nodes }).replace(
    /</g,
    "\\u003c",
  )
}

/**
 * What each node type needs to be useful: schema.org's expected properties for the types used
 * here, and Google's required ones for `BreadcrumbList`. Returns the problems found.
 */
export function validateJsonLd(nodes: JsonLdNode[]): string[] {
  const problems: string[] = []
  const required: Record<string, string[]> = {
    WebSite: ["name", "url"],
    SoftwareSourceCode: ["name", "description", "url", "codeRepository", "programmingLanguage"],
    TechArticle: ["headline", "description", "url"],
    BreadcrumbList: ["itemListElement"],
  }
  for (const node of nodes) {
    const fields = required[node["@type"]]
    if (!fields) {
      problems.push(`unexpected @type ${node["@type"]}`)
      continue
    }
    for (const field of fields) {
      const value = node[field]
      if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
        problems.push(`${node["@type"]} is missing ${field}`)
      }
    }
    for (const field of ["url", "codeRepository", "item"]) {
      const value = node[field]
      if (typeof value === "string" && !/^https:\/\//.test(value)) {
        problems.push(`${node["@type"]}.${field} must be an absolute https URL: ${value}`)
      }
    }
    if (node["@type"] === "BreadcrumbList") {
      const items = node.itemListElement as { position: number; name: string; item?: string }[]
      items.forEach((item, index) => {
        if (item.position !== index + 1)
          problems.push(`breadcrumb ${index} has position ${item.position}`)
        if (!item.name) problems.push(`breadcrumb ${index} has no name`)
        if (index < items.length - 1 && !item.item)
          problems.push(`breadcrumb ${index} has no item URL`)
      })
    }
  }
  return problems
}

/**
 * What search engines and link previews read from the built site: one indexable address per page,
 * all of them in the sitemap, a unique title and description each, one H1, and structured data
 * that validates. The test task depends on the build, so the prerendered pages are on disk.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { Glob } from "bun"
import { META_DESCRIPTION_MAX } from "../src/lib/meta.ts"
import { FIRST_TEST } from "../src/lib/quick-start.ts"
import { type JsonLdNode, validateJsonLd } from "../src/lib/structured-data.ts"

const client = join(import.meta.dir, "../dist")
const ORIGIN = "https://mockingbird.codes"

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")

const pages = [...new Glob("**/*.html").scanSync(client)]
  .filter((file) => !file.startsWith(`storybook${sep}`) && !file.startsWith("storybook/"))
  .map((file) => {
    const html = readFileSync(join(client, file), "utf8")
    const path =
      `/${relative(".", file).split(sep).join("/")}`
        .replace(/(^|\/)index\.html$/, "")
        .replace(/\.html$/, "") || "/"
    const graphs = [
      ...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g),
    ].map((m) => m[1] as string)
    return {
      path,
      title: decode(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? ""),
      description: decode(/<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? ""),
      canonical: /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1],
      noindex: /<meta name="robots" content="noindex"/.test(html),
      h1: [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map((m) =>
        decode((m[1] as string).replace(/<[^>]+>/g, "").trim()),
      ),
      graphs,
    }
  })

/** Pages served at their own canonical address: the ones that should be indexed. */
const indexable = pages.filter((p) => !p.noindex && p.canonical === new URL(p.path, ORIGIN).href)

describe("sitemap and robots", () => {
  test("the sitemap lists exactly the indexable pages", () => {
    const xml = readFileSync(join(client, "sitemap.xml"), "utf8")
    const listed = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort()
    expect(listed).toEqual(indexable.map((p) => p.canonical).sort())
  })

  test("robots.txt points at the sitemap and keeps crawlers out of the UI catalog", () => {
    const robots = readFileSync(join(client, "robots.txt"), "utf8")
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`)
    expect(robots).toContain("Disallow: /storybook/")
  })

  test("every page is either indexable at one address or marked noindex", () => {
    const neither = pages.filter((p) => !p.noindex && !p.canonical).map((p) => p.path)
    expect(neither).toEqual([])
  })
})

describe("titles, descriptions and headings", () => {
  test("indexable pages have unique titles", () => {
    const seen = new Map<string, string[]>()
    for (const p of indexable) seen.set(p.title, [...(seen.get(p.title) ?? []), p.path])
    expect([...seen.values()].filter((paths) => paths.length > 1)).toEqual([])
  })

  test("indexable pages have unique descriptions that fit a search result", () => {
    const seen = new Map<string, string[]>()
    for (const p of indexable) seen.set(p.description, [...(seen.get(p.description) ?? []), p.path])
    expect([...seen.values()].filter((paths) => paths.length > 1)).toEqual([])
    expect(indexable.filter((p) => [...p.description].length > META_DESCRIPTION_MAX)).toEqual([])
    expect(indexable.filter((p) => p.description.trim() === "").map((p) => p.path)).toEqual([])
  })

  test("indexable pages have exactly one H1", () => {
    expect(
      indexable.filter((p) => p.h1.length !== 1).map((p) => `${p.path}: ${p.h1.length}`),
    ).toEqual([])
  })

  test("the homepage names real services, emulators and TypeScript", () => {
    const home = pages.find((p) => p.path === "/")
    expect(home?.title).toMatch(/emulators/i)
    expect(home?.title).toContain("TypeScript")
    expect(home?.title).toContain("Stripe")
    expect(home?.h1[0]).toMatch(
      /^Emulators for Stripe, Postgres, S3, Twilio and \d+ more services$/,
    )
  })

  test("service pages put the service first and say emulator", () => {
    const services = indexable.filter((p) => /^\/services\/[^/]+$/.test(p.path))
    expect(services.length).toBeGreaterThan(100)
    for (const p of services) {
      const name = p.h1[0]?.replace(/ emulator$/, "")
      expect(p.h1[0]).toEndWith(" emulator")
      expect(p.title).toBe(`${name} emulator for TypeScript tests · Mockingbird`)
      expect(p.description.startsWith(`${name} emulator`)).toBe(true)
      expect(p.description).toContain("Node, Bun, browsers and Workers")
    }
  })
})

describe("structured data", () => {
  const withGraphs = pages.filter((p) => p.graphs.length > 0)

  test("indexable pages carry structured data, and noindex pages carry none", () => {
    expect(indexable.filter((p) => p.graphs.length === 0).map((p) => p.path)).toEqual([])
    expect(pages.filter((p) => p.noindex && p.graphs.length > 0).map((p) => p.path)).toEqual([])
  })

  test("every graph parses and validates", () => {
    const problems: string[] = []
    for (const page of withGraphs) {
      for (const text of page.graphs) {
        const graph = JSON.parse(text) as { "@context": string; "@graph": JsonLdNode[] }
        if (graph["@context"] !== "https://schema.org") problems.push(`${page.path}: @context`)
        for (const problem of validateJsonLd(graph["@graph"]))
          problems.push(`${page.path}: ${problem}`)
      }
    }
    expect(problems).toEqual([])
  })

  test("pages below the homepage carry breadcrumbs that end at the page", () => {
    for (const page of withGraphs.filter((p) => p.path !== "/")) {
      const graph = JSON.parse(page.graphs[0] as string)["@graph"] as JsonLdNode[]
      const crumbs = graph.find((n) => n["@type"] === "BreadcrumbList")
      expect(crumbs).toBeDefined()
      const items = crumbs?.itemListElement as { item?: string }[]
      expect(items[0]?.item).toBe(`${ORIGIN}/`)
      expect(items.at(-1)?.item).toBeUndefined()
    }
  })
})

test("getting started shows the first test the build runs, verbatim", () => {
  const guide = readFileSync(join(import.meta.dir, "../../../docs/GETTING_STARTED.md"), "utf8")
  expect(guide).toContain(`\`\`\`ts\n${FIRST_TEST.code}\n\`\`\``)
  expect(guide).toContain(`npm install -D ${FIRST_TEST.packages.join(" ")}`)
  expect(guide).toContain(FIRST_TEST.run)
  // Fleets come after the first passing test, never before it.
  const prose = guide.replace(/<!--[\s\S]*?-->/g, "")
  expect(prose.indexOf("fleet")).toBeGreaterThan(prose.indexOf(FIRST_TEST.run))
})

test("the build wrote the agent files", () => {
  for (const file of ["llms.txt", "llms-full.txt", "catalog.json", "sitemap.xml", "robots.txt"]) {
    expect(existsSync(join(client, file))).toBe(true)
  }
})

import { guideCanonicalPath } from "./guides.ts"
import type { Catalog } from "./types.ts"

/** Pages that are not generated from the catalog, and are meant to be found. */
const STATIC_PAGES = [
  "/",
  "/services",
  "/coverage",
  "/why",
  "/docs",
  "/examples",
  "/examples/medical-testing",
  "/identity",
]

/**
 * Every indexable page, by path: the canonical address of each page the build writes, without
 * the ones marked `noindex` (scaffold emulators, the 404, the social card) or the ones that
 * defer to another address (`/docs/why` → `/why`). `integrations/seo.test.ts` checks this list
 * against the built pages, so a new page that is left out fails the build's tests.
 */
export function sitemapPaths(
  catalog: Pick<Catalog, "services" | "categories" | "guides">,
): string[] {
  const guides = catalog.guides
    .map((guide) => guideCanonicalPath(guide.slug))
    .filter((path) => path.startsWith("/docs/"))
  return [
    ...STATIC_PAGES,
    ...catalog.categories.map((c) => `/categories/${c.slug}`),
    ...catalog.services.filter((s) => !s.scaffold).map((s) => `/services/${s.name}`),
    ...guides,
  ]
}

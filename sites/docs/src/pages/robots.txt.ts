import type { APIRoute } from "astro"
import { IDENTITY } from "../lib/content.ts"
import { STORYBOOK_PATH } from "../lib/headers.ts"

/**
 * Crawl everything but the UI catalog, which frames the site's own pages and would compete with
 * them, and point crawlers at the sitemap.
 */
export const GET: APIRoute = () =>
  new Response(
    [
      "User-agent: *",
      `Disallow: ${STORYBOOK_PATH}/`,
      "",
      `Sitemap: ${new URL("/sitemap.xml", IDENTITY.docs).href}`,
      "",
    ].join("\n"),
    { headers: { "content-type": "text/plain; charset=utf-8" } },
  )

import catalog from "virtual:mockingbird/catalog"
import type { APIRoute } from "astro"
import { IDENTITY } from "../lib/content.ts"
import { sitemapPaths } from "../lib/sitemap.ts"

/** https://www.sitemaps.org/protocol.html: every indexable page, at its canonical address. */
export const GET: APIRoute = () => {
  const urls = sitemapPaths(catalog).map(
    (path) => `  <url><loc>${new URL(path, IDENTITY.docs).href}</loc></url>`,
  )
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    "</urlset>",
    "",
  ].join("\n")
  return new Response(body, { headers: { "content-type": "application/xml; charset=utf-8" } })
}

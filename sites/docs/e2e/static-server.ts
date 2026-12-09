import { existsSync, readFileSync, statSync } from "node:fs"
import { join, normalize } from "node:path"
import { matchHeadersFile } from "../src/lib/headers.ts"

const DIST = join(import.meta.dir, "../dist")

/**
 * Serves the built static `sites/docs/dist` directory with `dist/_headers`, matching Cloudflare
 * Workers Static Assets (`html_handling: "auto-trailing-slash"`, `not_found_handling: "404-page"`).
 */
export function startStaticDocsServer() {
  const headersFile = readFileSync(join(DIST, "_headers"), "utf8")
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url)
      const pathname = normalize(decodeURIComponent(url.pathname))
      const headers = new Headers(matchHeadersFile(headersFile, pathname))
      const resolveFile = (candidate: string) => {
        const full = join(DIST, candidate)
        return existsSync(full) && statSync(full).isFile() ? full : undefined
      }
      const exact = resolveFile(pathname)
      const html = !exact ? resolveFile(`${pathname.replace(/\/$/, "")}.html`) : undefined
      const index = !exact && !html ? resolveFile(join(pathname, "index.html")) : undefined
      const found = exact ?? html ?? index
      if (found) return new Response(Bun.file(found), { headers })
      const notFound = resolveFile("404.html")
      return new Response(notFound ? Bun.file(notFound) : "Not found", { status: 404, headers })
    },
  })
  return {
    origin: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  }
}

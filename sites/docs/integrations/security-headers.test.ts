import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  allowRuntimeStyles,
  DOCS_REDIRECTS,
  extractMetaCsp,
  FRAME_ANCESTORS_CSP,
  matchHeadersFile,
  renderHeadersFile,
  renderRedirectsFile,
  rewriteMetaCsp,
  SECURITY_HEADERS,
  STORYBOOK_CSP,
  STORYBOOK_PATH,
} from "../src/lib/headers.ts"

describe("static security headers", () => {
  const headersFile = renderHeadersFile()

  test("global paths get all security headers and frame-ancestors 'self'", () => {
    for (const url of ["/", "/services", "/services/stripe", "/docs/fleets", "/nope"]) {
      const headers = matchHeadersFile(headersFile, url)
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(headers[name]).toBe(value)
      }
      expect(headers["Content-Security-Policy"]).toBe(FRAME_ANCESTORS_CSP)
    }
  })

  test("the UI catalog under /storybook gets its own policy without appending the global CSP", () => {
    for (const url of [
      "/storybook",
      "/storybook/",
      "/storybook/iframe.html?id=x",
      "/storybook/notifications/index.json",
    ]) {
      const headers = matchHeadersFile(headersFile, url)
      expect(headers["Content-Security-Policy"]).toBe(STORYBOOK_CSP)
    }
    expect(STORYBOOK_CSP).toContain("frame-ancestors 'self'")
    expect(SECURITY_HEADERS["X-Frame-Options"]).toBe("SAMEORIGIN")
    expect(matchHeadersFile(headersFile, "/storybookish")["Content-Security-Policy"]).toBe(
      FRAME_ANCESTORS_CSP,
    )
  })

  test("/health.json is never cached", () => {
    expect(matchHeadersFile(headersFile, "/health.json")["Cache-Control"]).toBe("no-store")
  })

  test("_redirects emits every permanent redirect", () => {
    const redirects = renderRedirectsFile()
    for (const [from, to] of Object.entries(DOCS_REDIRECTS)) {
      expect(redirects).toContain(`${from} ${to} 301`)
    }
  })
})

test("style-src allows runtime <style> elements while scripts stay hashed", () => {
  const astro =
    "default-src 'self'; script-src 'self' 'sha256-a='; style-src 'self' 'sha256-b=' 'sha256-c='; style-src-attr 'unsafe-inline';"
  expect(allowRuntimeStyles(astro)).toBe(
    "default-src 'self'; script-src 'self' 'sha256-a='; style-src 'self' 'unsafe-inline'; style-src-attr 'unsafe-inline';",
  )
  const html = `<head><meta http-equiv="content-security-policy" content="${astro}"></head>`
  const rewritten = rewriteMetaCsp(html)
  expect(extractMetaCsp(rewritten)).not.toContain("sha256-b=")
  expect(extractMetaCsp(rewritten)).toContain("script-src 'self' 'sha256-a='")
  expect(extractMetaCsp(rewritten)).toContain("style-src 'self' 'unsafe-inline'")
})

const dist = join(import.meta.dir, "../dist")

// `test` depends on `build`: every inline script a page runs must be in that page's <meta> CSP,
// or the browser blocks it. An `is:inline` script outside <InlineScript> fails here.
test.skipIf(!existsSync(join(dist, "_headers")))(
  "every built page has _headers, _redirects, and a <meta> CSP allowing each of its inline scripts",
  () => {
    expect(readFileSync(join(dist, "_headers"), "utf8")).toBe(renderHeadersFile())
    expect(readFileSync(join(dist, "_redirects"), "utf8")).toBe(renderRedirectsFile())

    const blocked: string[] = []
    const invalidMeta: string[] = []
    for (const file of new Bun.Glob("**/*.html").scanSync({ cwd: dist })) {
      // The UI catalog is served with its own policy via _headers.
      if (file.startsWith(`${STORYBOOK_PATH.slice(1)}/`)) continue
      const html = readFileSync(join(dist, file), "utf8")
      // Static redirect stub pages emitted by Astro only carry <meta http-equiv="refresh">.
      if (/<meta\b[^>]*http-equiv=["']refresh["']/i.test(html)) continue
      const csp = extractMetaCsp(html)
      if (!csp) {
        invalidMeta.push(`${file}: missing <meta> CSP`)
        continue
      }
      if (csp.includes("frame-ancestors")) invalidMeta.push(`${file}: frame-ancestors in <meta>`)
      const scriptSrc = /script-src([^;]*)/.exec(csp)?.[1] ?? ""
      for (const [, code = ""] of html.matchAll(
        /<script(?![^>]*\bsrc=)(?![^>]*type="application\/(?:ld\+)?json")[^>]*>([\s\S]*?)<\/script>/g,
      )) {
        const hash = `sha256-${createHash("sha256").update(code).digest("base64")}`
        if (!scriptSrc.includes(`'${hash}'`)) blocked.push(`${file}: ${code.trim().slice(0, 40)}`)
      }
    }
    expect(invalidMeta).toEqual([])
    expect(blocked).toEqual([])
  },
)

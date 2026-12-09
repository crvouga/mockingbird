import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AstroIntegration } from "astro"
import {
  renderHeadersFile,
  renderRedirectsFile,
  rewriteMetaCsp,
  STORYBOOK_PATH,
} from "../src/lib/headers.ts"

function walkHtml(dir: string, skipDir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (full === skipDir) continue
      walkHtml(full, skipDir, out)
    } else if (entry.isFile() && entry.name.endsWith(".html")) {
      out.push(full)
    }
  }
  return out
}

/**
 * Post-processes the static Astro build for Cloudflare Workers Static Assets:
 *   1. Rewrites each HTML page's `<meta>` CSP so live examples can inject runtime `<style>` tags
 *      while preserving Astro's per-page `script-src` SHA-256 hashes.
 *   2. Emits `dist/_headers` (security headers, `frame-ancestors`, `/storybook/*` CSP, `/health.json`).
 *   3. Emits `dist/_redirects` (permanent 301 redirects).
 */
export function staticHeaders(): AstroIntegration {
  return {
    name: "mockingbird-static-headers",
    hooks: {
      "astro:build:done": ({ dir, logger }) => {
        const outDir = fileURLToPath(dir)
        const storybookDir = join(outDir, STORYBOOK_PATH.slice(1))
        let rewritten = 0
        for (const full of walkHtml(outDir, storybookDir)) {
          const before = readFileSync(full, "utf8")
          const after = rewriteMetaCsp(before)
          if (after !== before) {
            writeFileSync(full, after)
            rewritten++
          }
        }
        writeFileSync(join(outDir, "_headers"), renderHeadersFile())
        writeFileSync(join(outDir, "_redirects"), renderRedirectsFile())
        logger.info(`Static headers & redirects written (${rewritten} HTML CSP policies adjusted)`)
      },
    },
  }
}

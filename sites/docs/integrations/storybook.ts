import { cpSync, existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AstroIntegration } from "astro"

/**
 * Publishes the UI catalog (sites/storybook, built first by turbo as a dependency of this site)
 * at `/storybook/`: copied into the static output after `astro build`, next to the pages its
 * "Docs site" stories frame. `integrations/static-headers.ts` gives the path its own CSP in `_headers`.
 */
export function storybook(repoRoot: string): AstroIntegration {
  const built = join(repoRoot, "sites/storybook/storybook-static")
  return {
    name: "mockingbird-storybook",
    hooks: {
      "astro:build:done": ({ dir, logger }) => {
        if (!existsSync(join(built, "index.html"))) {
          logger.warn(
            `${built} is not built; /storybook/ is left out (turbo run build builds it first)`,
          )
          return
        }
        const target = join(fileURLToPath(dir), "storybook")
        cpSync(built, target, { recursive: true })
        logger.info(`UI catalog published at /storybook/ (${target})`)
      },
    },
  }
}

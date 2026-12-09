import { fileURLToPath } from "node:url"
import react from "@astrojs/react"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "astro/config"
import { catalog } from "./integrations/catalog/index.ts"
import { deployment } from "./integrations/deployment.ts"
import { staticHeaders } from "./integrations/static-headers.ts"
import { storybook } from "./integrations/storybook.ts"
import { IDENTITY } from "./src/lib/content.ts"
import { DOCS_REDIRECTS, PAGE_CSP_DIRECTIVES } from "./src/lib/headers.ts"

const docsRoot = fileURLToPath(new URL(".", import.meta.url))
const repoRoot = fileURLToPath(new URL("../..", import.meta.url))

// scripts/worktree/run.sh sets this so each worktree keeps the port reserved for it.
// Astro's server config has no strictPort; Vite's does, and that is what stops
// the dev server from sliding onto the next workspace's port.
const reservedDocsPort = Number(process.env.MOCKINGBIRD_DOCS_PORT)
const pinDocsPort =
  Number.isInteger(reservedDocsPort) && reservedDocsPort > 0 && reservedDocsPort < 65536

export default defineConfig({
  site: IDENTITY.docs,
  output: "static",
  build: { format: "file" },
  security: {
    csp: {
      directives: [...PAGE_CSP_DIRECTIVES],
      // Shiki highlights with style="" attributes, which cannot be hashed. integrations/static-headers.ts
      // also swaps the <style> hashes for 'unsafe-inline', since live examples add styles at runtime.
      // No `style-src` resource is listed, so Astro keeps its default, 'self'.
      styleDirective: {
        resources: [{ resource: "'unsafe-inline'", kind: "attribute" }],
      },
    },
  },
  // integrations/catalog/markdown.ts renders every document and highlights it itself.
  markdown: { syntaxHighlight: false },
  redirects: { ...DOCS_REDIRECTS },
  trailingSlash: "ignore",
  devToolbar: { enabled: false },
  prefetch: { prefetchAll: true, defaultStrategy: "hover" },
  integrations: [
    deployment(repoRoot),
    {
      name: "mockingbird-vite-cache",
      hooks: {
        "astro:config:setup": ({ command, updateConfig }) => {
          // A build must not replace optimized dependencies that a running dev server serves.
          updateConfig({
            // Astro's build-time CSP cannot hash styles and scripts injected by Vite in dev.
            ...(command === "dev" ? { security: { csp: false } } : {}),
            vite: {
              cacheDir: fileURLToPath(new URL(`./node_modules/.vite/${command}/`, import.meta.url)),
            },
          })
        },
      },
    },
    catalog({ repoRoot, docsRoot }),
    storybook(repoRoot),
    staticHeaders(),
    // React islands render the shared Mockingbird components (@crvouga/mockingbird-ui/react).
    react(),
  ],
  ...(pinDocsPort ? { server: { port: reservedDocsPort, host: "127.0.0.1" } } : {}),
  vite: {
    // Compiles stylesheets that `@import "@crvouga/mockingbird-ui/theme.css"` (Tailwind CSS v4,
    // HeroUI and the Mockingbird theme); stylesheets that do not import Tailwind pass through.
    plugins: [tailwindcss()],
    optimizeDeps: {
      // The app is lazy-loaded; discover its nested dependencies before the first launch. Vite
      // resolves each one from the package named before the `>`, which takes no subpath.
      include: [
        "react",
        "react-dom/client",
        "@heroui/react",
        "hono",
        "hono/cookie",
        "hono/http-exception",
        "oauth4webapi",
      ].map((dependency) => `@crvouga/mockingbird-example-medical-testing > ${dependency}`),
    },
    // Each in-browser emulator is its own lazily loaded chunk; the largest carry a recorded corpus.
    build: { chunkSizeWarningLimit: 20_000 },
    server: {
      ...(pinDocsPort ? { port: reservedDocsPort, strictPort: true, host: "127.0.0.1" } : {}),
      watch: {
        // Vite ignores node_modules by default, but every `@crvouga/*` workspace
        // package this site imports (service emulators, example apps) is symlinked
        // there and rebuilt independently (`bun run build` in its own package) —
        // without this, `astro dev` keeps serving a stale in-memory copy of a
        // workspace package's `dist/` output until the dev server is restarted.
        ignored: ["!**/node_modules/@crvouga/**"],
      },
    },
  },
})

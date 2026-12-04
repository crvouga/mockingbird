import type { Meta, StoryObj } from "@storybook/html-vite"
import { renderDashboard } from "../../../../packages/adapters/cloudflare/src/dashboard.js"
import { markup } from "../../src/story.js"

export default {
  title: "Cloudflare/Fleet dashboard",
  parameters: {
    layout: "fullscreen",
    sources: [
      "packages/adapters/cloudflare/src/dashboard.ts",
      "packages/adapters/cloudflare/src/worker.ts",
      "packages/adapters/cloudflare/src/fleet.ts",
    ],
  },
} satisfies Meta

export const FullStack: StoryObj = markup(() =>
  renderDashboard(
    {
      name: "demo",
      services: { email: { target: "resend" }, search: { target: "tavily" } },
      tunnels: { web: { port: 3000 }, api: { port: 8080 } },
    },
    "https://demo.example.com",
  ),
)
export const EmulatorsOnly: StoryObj = markup(() =>
  renderDashboard(
    {
      name: "demo",
      services: { email: { target: "resend" } },
      tunnels: {},
    },
    "https://demo.example.com",
  ),
)
export const TunnelsOnly: StoryObj = markup(() =>
  renderDashboard(
    {
      name: "demo",
      services: {},
      tunnels: { web: { port: 3000 } },
    },
    "https://demo.example.com",
  ),
)

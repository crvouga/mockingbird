/*! Adapted from vercel-labs/emulate (Apache-2.0), modified for Mockingbird. See port.json, LICENSE_EMULATE and THIRD_PARTY_NOTICES.md. */
import type { RouteContext } from "../../core/index.js";
import { githubRateLimits } from "../protocol.js";

export function rateLimitRoutes({ app, store }: RouteContext): void {
  app.get("/rate_limit", (c) => c.json(githubRateLimits(store, c.get("authUser"), c.get("authApp")?.appId)));
}

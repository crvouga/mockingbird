import { sha256 } from "@noble/hashes/sha2.js";
import { DroppedConnectionError } from "@crvouga/mockingbird-service";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ApiError, type AppEnv, type AuthUser, type Hono, type Store, type TokenMap } from "../core/index.js";
import { lookupRepo, timestamp } from "./helpers.js";
import { canAccessRepo } from "./route-helpers.js";
import { getGitHubStore } from "./store.js";

export interface GitHubProtocolOptions {
  /** Presence of an explicit token map, even an empty one, disables fallback identities. */
  strictTokens?: boolean;
  /** Native operations still run behind the same GitHub authentication middleware. */
  native?: (request: Request) => Promise<Response> | undefined;
}

export function githubDocumentation(request: Request): string {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/search/")) return "https://docs.github.com/v3/search";
  if (/^\/repos\/[^/]+\/[^/]+\/issues(?:\/\d+)?$/.test(path)) {
    const operation = request.method === "POST" ? "create-an-issue"
      : request.method === "PATCH" ? "update-an-issue"
      : /\/\d+$/.test(path) ? "get-an-issue" : "list-repository-issues";
    return `https://docs.github.com/rest/issues/issues#${operation}`;
  }
  return "https://docs.github.com/rest";
}

type Principal = { key: string; authenticated: boolean };
const principal = (user?: AuthUser, appId?: number): Principal => user
  ? { key: `user:${user.id}`, authenticated: true }
  : appId !== undefined ? { key: `app:${appId}`, authenticated: true }
  : { key: "anonymous", authenticated: false };
type RateWindow = { reset: number; used: number };

function rateWindow(store: Store, identity: Principal, resource: string): RateWindow {
  const key = `github:quota:${identity.key}:${resource}`;
  const now = Math.floor(store.now() / 1000);
  const existing = store.meta.get(key) as RateWindow | undefined;
  if (existing && existing.reset > now) return existing;
  const window = { used: 0, reset: now + (resource === "search" ? 60 : 3600) };
  store.meta.insert(key, window);
  return window;
}

function rateResource(store: Store, identity: Principal, resource: string) {
  const window = rateWindow(store, identity, resource);
  const limit = resource === "search" ? (identity.authenticated ? 30 : 10)
    : identity.authenticated ? 5000 : 60;
  return { limit, remaining: Math.max(0, limit - window.used), ...window, resource };
}

/** Deterministic fixture quotas, not GitHub account-specific quota enforcement. */
export function githubRateLimits(store: Store, user?: AuthUser, appId?: number) {
  const identity = principal(user, appId);
  const core = rateResource(store, identity, "core");
  return { resources: { core, search: rateResource(store, identity, "search") }, rate: core };
}

export function createGitHubProtocol(options: GitHubProtocolOptions = {}) {
  const principals = new WeakMap<Request, Principal>();
  return {
    register(app: Hono<AppEnv>, store: Store, tokenMap?: TokenMap) {
      // Collection timestamps are provider-specific; do not alter another vendor's Store.
      store.isoNow = () => timestamp(store.now);
      app.onError((error, c) => {
        if (error instanceof DroppedConnectionError) throw error;
        const status = error instanceof ApiError ? error.status : 500;
        return c.json({
          message: error instanceof Error ? error.message.replace(/^Validation failed$/, "Validation Failed") : "Internal Server Error",
          ...(error instanceof ApiError && error.errors ? { errors: error.errors } : {}),
          documentation_url: status === 401 ? "https://docs.github.com/rest" : githubDocumentation(c.req.raw),
          status: String(status),
        }, status);
      });
      app.use("*", async (c, next) => {
        c.set("docsUrl", githubDocumentation(c.req.raw));
        const auth = c.req.header("authorization");
        const strict = options.strictTokens || store.meta.get("github:strict-tokens") === true;
        if (auth) {
          const match = /^(?:Bearer|token)\s+(\S+)$/i.exec(auth);
          if (!match || (!c.get("authApp") && (strict ? !tokenMap?.has(match[1]!) : !c.get("authUser")))) {
            throw new ApiError(401, "Bad credentials");
          }
        }
        principals.set(c.req.raw, principal(c.get("authUser"), c.get("authApp")?.appId));
        const repoPath = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(c.req.path);
        if (repoPath) {
          const gh = getGitHubStore(store);
          const repo = lookupRepo(gh, decodeURIComponent(repoPath[1]!), decodeURIComponent(repoPath[2]!));
          if (repo?.private && !canAccessRepo(gh, c.get("authUser"), repo)) throw new ApiError(404, "Not Found");
        }
        if (strict && !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && repoPath && !c.get("authUser")) {
          throw new ApiError(401, "Requires authentication");
        }
        const native = options.native?.(c.req.raw);
        if (native) return native;
        await next();
      });
    },
    async finalize(request: Request, response: Response, store: Store): Promise<Response> {
      const identity = principals.get(request) ?? principal();
      const path = new URL(request.url).pathname;
      let result = response;
      // Direct middleware errors use the same envelope as thrown errors. Emulator-only
      // unsupported responses keep their own explicit code and are never disguised.
      if (response.status >= 400 && response.status < 500 && response.headers.get("content-type")?.includes("application/json")) {
        const body = await response.clone().json() as Record<string, unknown>;
        if (!body.code) {
          result = new Response(JSON.stringify({ ...body, status: String(response.status), documentation_url: body.documentation_url ?? githubDocumentation(request) }), { status: response.status, headers: response.headers });
        }
      }
      if (["GET", "HEAD"].includes(request.method) && result.status === 200) {
        const bytes = new Uint8Array(await result.clone().arrayBuffer());
        const etag = `W/"${bytesToHex(sha256(bytes))}"`;
        result.headers.set("etag", etag);
        const condition = request.headers.get("if-none-match");
        if (condition?.split(",").some((tag) => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""))) {
          const headers = new Headers(result.headers);
          headers.delete("content-length");
          headers.delete("content-type");
          result = new Response(null, { status: 304, headers });
        }
      }
      const resource = path.startsWith("/search/") ? "search" : "core";
      const window = rateWindow(store, identity, resource);
      if (path !== "/rate_limit" && !(result.status === 304 && identity.authenticated)) {
        store.meta.insert(`github:quota:${identity.key}:${resource}`, { ...window, used: window.used + 1 });
      }
      const rate = rateResource(store, identity, resource);
      for (const [name, value] of Object.entries(rate)) result.headers.set(`x-ratelimit-${name}`, String(value));
      if (request.method === "HEAD" && result.body) return new Response(null, { status: result.status, headers: result.headers });
      return result;
    },
  };
}

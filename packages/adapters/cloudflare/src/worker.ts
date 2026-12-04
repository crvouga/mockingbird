import { validLabel } from "./config.js"
import { fail, ownerHash } from "./http.js"
import type { WorkerEnv } from "./types.js"

export { Fleet } from "./fleet.js"

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url)
    const domain = env.FLEET_DOMAIN.toLowerCase()
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      return fail(400, "HTTPS is required")
    if (url.hostname === domain && url.pathname === "/health" && request.method === "GET")
      return Response.json({ status: "ok" })
    const control =
      url.hostname === domain ? /^\/api\/fleets\/([^/]+)(\/tunnel)?$/.exec(url.pathname) : null
    let name: string | undefined
    if (control) {
      name = control[1]
      if (!(await ownerHash(request)))
        return fail(401, "A 64-character hex Bearer owner token is required")
      if (request.method === "PUT" && !control[2]) {
        // Cloudflare supplies this header; never trust a caller-selected quota key.
        const ip = request.headers.get("cf-connecting-ip") ?? "local"
        if (
          !(await env.CLAIMS_BY_IP.limit({ key: ip })).success ||
          !(await env.CLAIMS_GLOBAL.limit({ key: "provision" })).success
        )
          return fail(429, "Provisioning rate limit exceeded")
      }
    } else if (url.hostname.endsWith(`.${domain}`)) {
      const label = url.hostname.slice(0, -(domain.length + 1))
      const parts = label.split("--")
      if (parts.length > 2 || parts.some((part) => !validLabel(part)))
        return fail(404, "Unknown fleet")
      name = parts.at(-1)
    }
    if (!name || !validLabel(name)) return fail(404, "Unknown fleet")
    return env.FLEETS.get(env.FLEETS.idFromName(name)).fetch(request)
  },
}

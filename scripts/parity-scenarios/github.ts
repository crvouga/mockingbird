import { pick, type Scenario } from "./core.ts"

export const GITHUB_VERSION = "2026-03-10"
/** No account token, fixture repository, mutation or private-repository enumeration required. */
export const githubScenarios: Scenario[] = [
  {
    service: "github",
    id: "public-repository-conditional-read",
    async run(client) {
      const path = "/repos/octocat/Hello-World"
      const first = await client.raw(path, { auth: "none" })
      client.observations.push({
        step: "repository",
        status: first.status,
        body: pick(first.body, ["name", "full_name", "private", "default_branch"]),
      })
      client.check("public-repository-success", first.status === 200)
      const etag = first.headers.get("etag")
      client.check("etag-present", typeof etag === "string" && etag.length > 0)
      if (!etag) return
      const cached = await client.raw(path, { auth: "none", ifNoneMatch: etag })
      client.observations.push({
        step: "conditional-read",
        status: cached.status,
        body: cached.body,
      })
      client.check("not-modified", cached.status === 304)
      client.check("etag-retained", cached.headers.get("etag") === etag)
      client.check(
        "version-retained",
        cached.headers.get("x-github-api-version-selected") === GITHUB_VERSION,
      )
    },
  },
  {
    service: "github",
    id: "search-missing-query",
    async run(client) {
      await client.call("search", "/search/issues", { auth: "none" }, undefined, [422])
    },
  },
  {
    service: "github",
    id: "invalid-token-user",
    async run(client) {
      await client.call("user", "/user", { auth: "invalid" }, undefined, [401])
    },
  },
  {
    service: "github",
    id: "anonymous-user",
    async run(client) {
      await client.call("user", "/user", { auth: "none" }, undefined, [401])
    },
  },
  {
    service: "github",
    id: "invalid-token-repository",
    async run(client) {
      await client.call(
        "repository",
        "/repos/octocat/Hello-World",
        { auth: "invalid" },
        undefined,
        [401],
      )
    },
  },
  {
    service: "github",
    id: "missing-repository",
    async run(client) {
      await client.call(
        "repository",
        "/repos/mockingbird-parity-no-such-owner/mockingbird-parity-no-such-repository",
        { auth: "none" },
        undefined,
        [404],
      )
    },
  },
]

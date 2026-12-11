import { expect, test } from "bun:test"
import { createClock } from "@crvouga/mockingbird-service"
import { createRuntime, type GitHubRuntimeOptions } from "./src/index.js"

// Deliberately inert local fixture strings: never send these to a vendor.
const valid = "fixture-valid"
const invalid = "fixture-invalid"
const root = "/repos/synthetic-org/example"
const a = "a".repeat(40)
const b = "b".repeat(40)
const fixtures = {
  users: [{ login: "fixture-user" }],
  orgs: [{ login: "synthetic-org", members: [{ login: "fixture-user", role: "admin" as const }] }],
  tokens: { [valid]: { login: "fixture-user", scopes: ["repo"] } },
}
async function setup(options: GitHubRuntimeOptions = {}) {
  const clock = createClock(() => Date.parse("2026-01-02T03:04:05.678Z"))
  clock.freeze()
  const runtime = createRuntime({ clock, fixtures, ...options })
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    runtime.fetch(
      new Request(path.startsWith("http") ? path : `http://github.mock${path}`, {
        method,
        headers: {
          authorization: `Bearer ${valid}`,
          "content-type": "application/json",
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  for (const [name, isPrivate] of [
    ["example", false],
    ["private", true],
  ] as const) {
    expect(
      (
        await request("/__admin/github/repositories", "POST", {
          owner: "synthetic-org",
          name,
          private: isPrivate,
          commits: [
            { sha: a, parents: [] },
            { sha: b, parents: [a] },
          ],
          branches: { main: a, topic: b },
        })
      ).status,
    ).toBe(201)
  }
  return { runtime, clock, request }
}

test("#1006 fixture allowlist rejects bad credentials before reads or writes on both route sets", async () => {
  const { request } = await setup()
  for (const path of [
    root,
    `${root}/issues`,
    `${root}/git/ref/heads/main`,
    `${root}/pulls`,
    "/search/issues?q=t5",
  ]) {
    const denied = await request(path, "GET", undefined, { authorization: `token ${invalid}` })
    expect(denied.status).toBe(401)
    expect(await denied.json()).toMatchObject({
      message: "Bad credentials",
      status: "401",
      documentation_url: "https://docs.github.com/rest",
    })
    expect((await request(path, "GET", undefined, { authorization: "" })).status).toBe(200)
  }
  for (const path of [`${root}/issues`, `${root}/pulls`]) {
    expect(
      (
        await request(
          path,
          "POST",
          { title: "Rejected", head: "topic", base: "main" },
          { authorization: `Bearer ${invalid}` },
        )
      ).status,
    ).toBe(401)
  }
  expect(await (await request(`${root}/issues?state=all`)).json()).toEqual([])
  expect((await request(`${root}/issues`, "POST", { title: "Accepted" })).status).toBe(201)
})

test("#1007 HEAD shares GET routing, validators and errors without a response body", async () => {
  const { request } = await setup()
  for (const path of [root, `${root}/issues`]) {
    const get = await request(path)
    const head = await request(path, "HEAD")
    expect(head.status).toBe(200)
    expect(await head.text()).toBe("")
    expect(head.headers.get("etag")).toBe(get.headers.get("etag"))
    const cached = await request(path, "HEAD", undefined, {
      "if-none-match": get.headers.get("etag") as string,
    })
    expect(cached.status).toBe(304)
    expect(await cached.text()).toBe("")
  }
  const original = await request(root, "HEAD")
  expect((await request(root, "PATCH", { default_branch: "changed" })).status).toBe(200)
  const updated = await request(root, "HEAD", undefined, {
    "if-none-match": original.headers.get("etag") as string,
  })
  expect(updated.status).toBe(200)
  expect(updated.headers.get("etag")).not.toBe(original.headers.get("etag"))
  for (const [path, authorization, status] of [
    ["/user", "", 401],
    ["/repos/missing/missing", "", 404],
    [`${root}/issues`, `Bearer ${invalid}`, 401],
  ] as const) {
    const response = await request(path, "HEAD", undefined, { authorization })
    expect(response.status).toBe(status)
    expect(await response.text()).toBe("")
  }
})

test("#1006 private resources are concealed and token policy is explicit, resettable and namespace-local", async () => {
  const { request, runtime } = await setup()
  for (const suffix of ["", "/issues", "/pulls", "/git/ref/heads/main"]) {
    const path = `/repos/synthetic-org/private${suffix}`
    const denied = await request(path, "GET", undefined, { authorization: "" })
    expect(denied.status).toBe(404)
    expect(await denied.json()).toMatchObject({ message: "Not Found", status: "404" })
    expect((await request(path)).status).toBe(200)
  }
  const compat = await setup({ fixtures: { orgs: fixtures.orgs, users: fixtures.users } })
  expect(
    (
      await compat.request(`${root}/issues`, "GET", undefined, {
        authorization: `Bearer ${invalid}`,
      })
    ).status,
  ).toBe(200)
  const empty = await setup({ fixtures: { ...fixtures, tokens: {} } })
  expect((await empty.request(root)).status).toBe(401)
  await runtime.instance().reset()
  expect((await request("/user")).status).toBe(200)
  expect(
    (await request("/user", "GET", undefined, { authorization: `Bearer ${invalid}` })).status,
  ).toBe(401)
  expect(
    (await request("/user", "GET", undefined, { "x-mockingbird-namespace": "separate" })).status,
  ).toBe(200)
})

test("#1007 polling uses validators, avoids authenticated 304 charges and observes later changes", async () => {
  const { request, clock } = await setup()
  const initial = await (await request("/rate_limit")).json()
  expect(initial.resources.core).toMatchObject({ limit: 5000, used: 0, remaining: 5000 })
  const created = await request(`${root}/issues`, "POST", { title: "Polling task" })
  expect(created.headers.get("x-ratelimit-used")).toBe("1")
  const first = await request(`${root}/issues/1`)
  const etag = first.headers.get("etag")
  expect(etag).toMatch(/^(W\/)?"[^"]+"$/)
  expect(first.headers.get("x-ratelimit-resource")).toBe("core")
  expect(first.headers.get("x-ratelimit-used")).toBe("2")
  expect(first.headers.get("x-ratelimit-remaining")).toBe("4998")
  const reset = first.headers.get("x-ratelimit-reset")
  clock.advance(2000)
  const unchanged = await request(`${root}/issues/1`, "GET", undefined, {
    "if-none-match": `"another", ${etag}`,
  })
  expect(unchanged.status).toBe(304)
  expect(await unchanged.text()).toBe("")
  expect(unchanged.headers.get("etag")).toBe(etag)
  expect(unchanged.headers.get("x-ratelimit-used")).toBe("2")
  expect(unchanged.headers.get("x-ratelimit-reset")).toBe(reset)
  await request(`${root}/issues/1`, "PATCH", { title: "Polling task changed" })
  const changed = await request(`${root}/issues/1`, "GET", undefined, {
    "if-none-match": etag ?? "",
  })
  expect(changed.status).toBe(200)
  expect(changed.headers.get("etag")).not.toBe(etag)
  expect((await changed.json()).title).toBe("Polling task changed")
  expect((await (await request("/rate_limit")).json()).resources.core.used).toBe(4)
  const native = await request(root)
  expect(
    (await request(root, "GET", undefined, { "if-none-match": native.headers.get("etag") ?? "" }))
      .status,
  ).toBe(304)
  const search = await request(
    `/search/issues?q=${encodeURIComponent("repo:synthetic-org/example Polling")}`,
  )
  expect(search.headers.get("x-ratelimit-resource")).toBe("search")
  expect(search.headers.get("x-ratelimit-used")).toBe("1")
  clock.advance(3600_000)
  expect((await (await request("/rate_limit")).json()).resources.core.used).toBe(0)
})

test("#1007 conditional reads never bypass auth or hide a deletion, and anonymous quota is separate", async () => {
  const { request } = await setup()
  const first = await request(root)
  const etag = first.headers.get("etag") ?? ""
  expect(
    (
      await request(root, "GET", undefined, {
        authorization: `Bearer ${invalid}`,
        "if-none-match": etag,
      })
    ).status,
  ).toBe(401)
  const anonymous = await request(root, "GET", undefined, { authorization: "" })
  expect(anonymous.headers.get("x-ratelimit-limit")).toBe("60")
  expect(anonymous.headers.get("x-ratelimit-used")).toBe("2")
  const privateRead = await request("/repos/synthetic-org/private")
  expect(
    (
      await request("/repos/synthetic-org/private", "GET", undefined, {
        authorization: "",
        "if-none-match": privateRead.headers.get("etag") ?? "",
      })
    ).status,
  ).toBe(404)
  expect(
    (await request(`${root}/issues/999`, "GET", undefined, { "if-none-match": "*" })).status,
  ).toBe(404)
  expect((await request(root, "DELETE")).status).toBe(204)
  expect((await request(root, "GET", undefined, { "if-none-match": etag })).status).toBe(404)
})

test("#1006 explicit top-level credentials reject unknown tokens and conceal private repos from other users", async () => {
  const { request } = await setup({
    fixtures: {},
    tokens: { [valid]: { login: "admin", id: 1, scopes: ["repo"] } },
  })
  expect((await request("/user")).status).toBe(200)
  for (const authorization of [`Bearer ${invalid}`, "Bearer", "Basic fixture-invalid"]) {
    expect((await request(root, "GET", undefined, { authorization })).status).toBe(401)
  }
  for (const suffix of ["", "/issues", "/pulls", "/git/ref/heads/main"]) {
    expect((await request(`/repos/synthetic-org/private${suffix}`)).status).toBe(404)
  }
})

test("#1007 quota observations restore with Timeline and remain isolated across namespaces/reset", async () => {
  const { request, runtime } = await setup()
  await request("/user")
  const checkpoint = await (await request("/__admin/checkpoints", "POST", {})).json()
  await request("/user")
  expect((await (await request("/rate_limit")).json()).resources.core.used).toBe(2)
  expect(
    (await request("/__admin/branches/main/checkout", "POST", { checkpoint: checkpoint.id }))
      .status,
  ).toBe(200)
  expect((await (await request("/rate_limit")).json()).resources.core.used).toBe(1)
  expect(
    (
      await (
        await request("/rate_limit", "GET", undefined, { "x-mockingbird-namespace": "separate" })
      ).json()
    ).resources.core.used,
  ).toBe(0)
  await runtime.instance().reset()
  expect((await (await request("/rate_limit")).json()).resources.core.used).toBe(0)
})

test("#1008 validation and missing-resource errors have GitHub details and no side effects", async () => {
  const { request } = await setup()
  const missingTitle = await request(`${root}/issues`, "POST", {})
  expect(missingTitle.status).toBe(422)
  expect(await missingTitle.json()).toEqual({
    message: 'Invalid request.\n\n"title" wasn\'t supplied.',
    documentation_url: "https://docs.github.com/rest/issues/issues#create-an-issue",
    status: "422",
  })
  const emptyTitle = await request(`${root}/issues`, "POST", { title: " " })
  expect(await emptyTitle.json()).toMatchObject({
    message: "Validation Failed",
    status: "422",
    errors: [{ resource: "Issue", field: "title", code: "missing_field" }],
  })
  const missing = await request(`${root}/issues/999`)
  expect(missing.status).toBe(404)
  expect(await missing.json()).toEqual({
    message: "Not Found",
    documentation_url: "https://docs.github.com/rest/issues/issues#get-an-issue",
    status: "404",
  })
  const search = await request("/search/issues")
  expect(search.status).toBe(422)
  expect(await search.json()).toEqual({
    message: "Validation Failed",
    errors: [{ resource: "Search", field: "q", code: "missing" }],
    documentation_url: "https://docs.github.com/v3/search",
    status: "422",
  })
  expect(await (await request(`${root}/issues?state=all`)).json()).toEqual([])
  expect(
    (await (await request(`${root}/issues`, "POST", { title: "First valid issue" })).json()).number,
  ).toBe(1)
})

test("#1009 mixed issue/PR work queue filters before pagination and follows PR lifecycle", async () => {
  const { request, clock } = await setup()
  await request(`${root}/issues`, "POST", { title: "Issue one" })
  clock.advance(1000)
  const pull = await (
    await request(`${root}/pulls`, "POST", { title: "Pull two", head: "topic", base: "main" })
  ).json()
  expect(pull.number).toBe(2)
  clock.advance(1000)
  await request(`${root}/issues`, "POST", { title: "Issue three" })
  const page = await request(`${root}/issues?state=all&per_page=2`)
  const list = await page.json()
  expect(list.map((row: { number: number }) => row.number)).toEqual([3, 2])
  expect(list[1].pull_request).toMatchObject({
    url: expect.stringContaining("/pulls/2"),
    html_url: expect.stringContaining("/pull/2"),
    diff_url: expect.stringContaining("/pull/2.diff"),
    patch_url: expect.stringContaining("/pull/2.patch"),
    merged_at: null,
  })
  expect(list[0].pull_request).toBeUndefined()
  const next = /<([^>]+)>; rel="next"/.exec(page.headers.get("link") ?? "")?.[1] ?? ""
  expect((await (await request(next)).json()).map((row: { number: number }) => row.number)).toEqual(
    [1],
  )
  await request(`${root}/pulls/2`, "PATCH", { state: "closed" })
  const closed = await (await request(`${root}/issues?state=closed`)).json()
  expect(closed.map((row: { number: number }) => row.number)).toEqual([2])
  expect(closed[0].closed_at).not.toBeNull()
  expect(
    (await (await request(`${root}/issues?state=open`)).json()).map(
      (row: { number: number }) => row.number,
    ),
  ).toEqual([3, 1])
})

test("#1010 resource timestamps use seconds while user content and since instants retain their meaning", async () => {
  const { request, clock } = await setup()
  const content = "2026-01-02T03:04:05.678Z"
  const issue = await (
    await request(`${root}/issues`, "POST", { title: content, body: content })
  ).json()
  expect(issue.created_at).toBe("2026-01-02T03:04:05Z")
  expect(issue.updated_at).toBe(issue.created_at)
  expect(issue.title).toBe(content)
  expect(issue.body).toBe(content)
  expect((await (await request(root)).json()).created_at).toBe(issue.created_at)
  const pull = await (
    await request(`${root}/pulls`, "POST", { title: "Time check", head: "topic", base: "main" })
  ).json()
  expect(pull.created_at).toBe(issue.created_at)
  clock.advance(2000)
  const updated = await (await request(`${root}/issues/1`, "PATCH", { state: "closed" })).json()
  expect(updated.created_at).toBe(issue.created_at)
  expect(updated.closed_at).toBe("2026-01-02T03:04:07Z")
  expect(updated.updated_at).toBe(updated.closed_at)
  const since = await (
    await request(`${root}/issues?state=all&since=2026-01-02T03%3A04%3A06.900Z`)
  ).json()
  expect(since.map((row: { number: number }) => row.number)).toEqual([1])
})

test("#1011 search-based deduplication matches words and quoted phrases with filters and pagination", async () => {
  const { request } = await setup()
  for (const [title, body] of [
    ["t5", ""],
    ["t50", ""],
    ["t51", ""],
    ["t59", ""],
    ["T5: ready", ""],
    ["Other", "a t5 fix"],
    ["alpha middle beta", ""],
    ["alpha beta", ""],
    ["alpha", "beta"],
    ["alphabeta", ""],
  ]) {
    expect((await request(`${root}/issues`, "POST", { title, body })).status).toBe(201)
  }
  const search = async (q: string) =>
    (
      await request(`/search/issues?q=${encodeURIComponent(`repo:synthetic-org/example ${q}`)}`)
    ).json()
  expect(
    (await search("t5")).items
      .map((row: { number: number }) => row.number)
      .sort((x: number, y: number) => x - y),
  ).toEqual([1, 5, 6])
  expect((await search('"alpha beta"')).items.map((row: { number: number }) => row.number)).toEqual(
    [8],
  )
  expect(
    (await search("alpha beta")).items
      .map((row: { number: number }) => row.number)
      .sort((x: number, y: number) => x - y),
  ).toEqual([7, 8, 9])
  expect((await search("t5 in:title")).total_count).toBe(2)
  await request(`${root}/issues/1`, "PATCH", { state: "closed" })
  expect((await search("t5 state:open")).total_count).toBe(2)
  const paged = await request(
    `/search/issues?per_page=1&q=${encodeURIComponent("repo:synthetic-org/example t5 state:open")}`,
  )
  expect((await paged.json()).total_count).toBe(2)
  expect(paged.headers.get("link")).toContain('rel="next"')
})

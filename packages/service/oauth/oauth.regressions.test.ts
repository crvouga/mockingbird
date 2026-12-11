/**
 * RFC 6749 §§3.1/3.2, 4.1.2.1, 5.2; RFC 7009 §2.2.1; OIDC Core 1.0 §5.3.2.
 * Google azp=aud is a documented single-client best guess, not live-oracle evidence.
 * See README: Protocol error and claim fidelity.
 */
import { describe, expect, test } from "bun:test"
import { createLocalJWKSet, jwtVerify } from "jose"
import { type Account, createRuntime, type Provider } from "./src/index.js"

const origin = "https://identity.test"
const callback = "https://app.test/callback"
const client = { id: "app", name: "App", secret: "fixture", redirectUris: [callback] }
const account = { id: "ada", name: "Ada", email: "ada@example.test" }
const make = (provider: Provider, identity: Account = account) =>
  createRuntime({ provider, clients: [client], accounts: [identity] })
type Runtime = ReturnType<typeof make>
const basic = (credentials = "app:wrong") => `Basic ${btoa(credentials)}`
const post = (api: Runtime, path: string, body: Record<string, string>, authorization?: string) =>
  api.fetch(
    new Request(`${origin}${path}`, {
      method: "POST",
      body: new URLSearchParams(body),
      headers: authorization ? { authorization } : {},
    }),
  )
const authParams = () =>
  new URLSearchParams({
    client_id: client.id,
    redirect_uri: callback,
    response_type: "code",
    scope: "openid email profile",
    state: "state-round-trip",
  })
const exchangeParams = (code: string) => ({
  grant_type: "authorization_code",
  code,
  redirect_uri: callback,
})

async function authorize(api: Runtime, offline = false) {
  const params = authParams()
  if (offline) {
    params.set("access_type", "offline")
    params.set("prompt", "consent")
  }
  const start = await api.fetch(new Request(`${origin}/authorize?${params}`))
  expect(start.status).toBe(200)
  const transaction = /name="transaction" value="([^"]+)"/.exec(await start.text())?.[1]
  if (!transaction) throw new Error("Authorization did not open an interaction")
  const selected = await post(api, "/interaction", {
    transaction,
    action: "select",
    account: "ada",
  })
  expect(selected.status).toBe(200)
  const consent = await post(api, "/interaction", { transaction, action: "allow" })
  expect(consent.status).toBe(302)
  const location = new URL(consent.headers.get("location") ?? "")
  expect(location.searchParams.get("state")).toBe("state-round-trip")
  const code = location.searchParams.get("code")
  if (!code) throw new Error("Consent did not issue a code")
  return code
}

for (const provider of ["oidc", "google"] as const) {
  describe(`${provider}: RFC error regressions`, () => {
    for (const path of ["/token", "/revoke"]) {
      for (const [label, authorization] of [
        ["wrong secret", basic()],
        ["unknown client", basic("unknown:wrong")],
        ["malformed base64", "Basic !!!"],
        ["missing separator", basic("app")],
        ["invalid escaping", basic("app:%")],
        ["empty credentials", "Basic"],
        ["case-insensitive scheme", basic().replace("Basic", "bAsIc")],
      ] as const) {
        test(`${path}: ${label} returns a Basic challenge`, async () => {
          const response = await post(
            make(provider),
            path,
            { ...exchangeParams("unknown"), token: "unknown" },
            authorization,
          )
          expect(response.status).toBe(401)
          expect(await response.json()).toMatchObject({ error: "invalid_client" })
          expect(response.headers.get("www-authenticate")).toMatch(/^Basic realm="[^"]+"$/)
          expect(response.headers.get("cache-control")).toBe("no-store")
        })
      }
      test(`${path}: body authentication failure does not advertise Basic`, async () => {
        const response = await post(make(provider), path, {
          ...exchangeParams("unknown"),
          token: "unknown",
          client_id: client.id,
          client_secret: "wrong",
        })
        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({ error: "invalid_client" })
        expect(response.headers.has("www-authenticate")).toBe(false)
      })
    }
    for (const value of [undefined, "", "unsupported"]) {
      const label = value === undefined ? "missing" : value === "" ? "empty" : value
      test(`${label} grant_type distinguishes missing from unsupported`, async () => {
        const body: Record<string, string> = { code: "unknown", redirect_uri: callback }
        if (value !== undefined) body.grant_type = value
        const response = await post(make(provider), "/token", body, basic("app:fixture"))
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({
          error: value ? "unsupported_grant_type" : "invalid_request",
        })
        expect(response.headers.has("www-authenticate")).toBe(false)
      })
      test(`${label} response_type preserves state on the trusted callback`, async () => {
        const params = authParams()
        if (value === undefined) params.delete("response_type")
        else params.set("response_type", value)
        const api = make(provider)
        const response = await api.fetch(new Request(`${origin}/authorize?${params}`))
        expect(response.status).toBe(302)
        const location = new URL(response.headers.get("location") ?? "")
        expect(location.origin + location.pathname).toBe(callback)
        expect(location.searchParams.get("error")).toBe(
          value ? "unsupported_response_type" : "invalid_request",
        )
        expect(location.searchParams.get("state")).toBe("state-round-trip")
        params.set("redirect_uri", "https://untrusted.test/callback")
        const untrusted = await api.fetch(new Request(`${origin}/authorize?${params}`))
        expect(untrusted.status).toBe(400)
        expect(untrusted.headers.has("location")).toBe(false)
      })
    }
  })

  describe(`${provider}: optional claims`, () => {
    for (const [label, identity, expected, omitted] of [
      ["single name", account, { given_name: "Ada", name: "Ada" }, ["family_name"]],
      [
        "explicit empty optional fields",
        {
          ...account,
          givenName: "",
          familyName: "",
          locale: "",
          picture: "",
          emailVerified: false,
        },
        { name: "Ada", email_verified: false },
        ["given_name", "family_name", "locale", "picture"],
      ],
      [
        "explicit populated names",
        { ...account, givenName: "Given", familyName: "Family" },
        { given_name: "Given", family_name: "Family" },
        [],
      ],
    ] as const) {
      test(`${label}: signed ID token and UserInfo omit unavailable claims`, async () => {
        const api = make(provider, identity)
        const response = await post(
          api,
          "/token",
          exchangeParams(await authorize(api)),
          basic("app:fixture"),
        )
        expect(response.status).toBe(200)
        const tokens = await response.json()
        const keys = await (await api.fetch(new Request(`${origin}/jwks`))).json()
        const { payload } = await jwtVerify(tokens.id_token, createLocalJWKSet(keys), {
          issuer: origin,
          audience: client.id,
        })
        const userinfo = await api.fetch(
          new Request(`${origin}/userinfo`, {
            headers: { authorization: `Bearer ${tokens.access_token}` },
          }),
        )
        expect(userinfo.status).toBe(200)
        const user = await userinfo.json()
        for (const claims of [payload, user]) {
          expect(claims).toMatchObject({ sub: account.id, ...expected })
          for (const key of omitted) expect(claims).not.toHaveProperty(key)
        }
        expect(user).not.toHaveProperty("azp")
        if (provider === "google") expect(payload.azp).toBe(client.id)
      })
    }
  })
}

test("Google authorize → failed auth → exchange → refresh → failed revoke → revoke scenario", async () => {
  const api = make("google")
  const code = await authorize(api, true)
  const bad = await post(api, "/token", exchangeParams(code), basic())
  expect(bad.status).toBe(401)
  expect(bad.headers.get("www-authenticate")).toStartWith("Basic ")
  const missing = await post(api, "/token", { code, redirect_uri: callback }, basic("app:fixture"))
  expect(await missing.json()).toMatchObject({ error: "invalid_request" })
  // Neither failure may consume the code.
  const exchanged = await post(api, "/token", exchangeParams(code), basic("app:fixture"))
  expect(exchanged.status).toBe(200)
  const tokens = await exchanged.json()
  expect(tokens.refresh_token).toBeString()
  const keys = createLocalJWKSet(await (await api.fetch(new Request(`${origin}/jwks`))).json())
  const verify = async (id: string) => {
    const { payload } = await jwtVerify(id, keys, { issuer: origin, audience: client.id })
    expect(payload).toMatchObject({ sub: account.id, azp: client.id })
    expect(payload).not.toHaveProperty("family_name")
  }
  await verify(tokens.id_token)
  const refreshed = await post(
    api,
    "/token",
    { grant_type: "refresh_token", refresh_token: tokens.refresh_token },
    basic("app:fixture"),
  )
  expect(refreshed.status).toBe(200)
  const next = await refreshed.json()
  await verify(next.id_token)
  const invalid = await post(api, "/revoke", { token: tokens.refresh_token }, basic())
  expect(invalid.status).toBe(401)
  expect(invalid.headers.get("www-authenticate")).toStartWith("Basic ")
  const user = () =>
    api.fetch(
      new Request(`${origin}/v1/userinfo`, {
        headers: { authorization: `Bearer ${next.access_token}` },
      }),
    )
  expect((await user()).status).toBe(200)
  expect(
    (await post(api, "/revoke", { token: tokens.refresh_token }, basic("app:fixture"))).status,
  ).toBe(200)
  const revoked = await user()
  expect(revoked.status).toBe(401)
  expect(revoked.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"')
  expect(
    await (
      await post(
        api,
        "/token",
        { grant_type: "refresh_token", refresh_token: tokens.refresh_token },
        basic("app:fixture"),
      )
    ).json(),
  ).toMatchObject({ error: "invalid_grant" })
})

test("generic OIDC ID tokens do not gain Google's azp claim", async () => {
  const api = make("oidc")
  const tokens = await (
    await post(api, "/token", exchangeParams(await authorize(api)), basic("app:fixture"))
  ).json()
  const keys = await (await api.fetch(new Request(`${origin}/jwks`))).json()
  const { payload } = await jwtVerify(tokens.id_token, createLocalJWKSet(keys), {
    issuer: origin,
    audience: client.id,
  })
  expect(payload).not.toHaveProperty("azp")
})

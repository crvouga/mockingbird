import { describe, expect, test } from "bun:test"
import { createLocalJWKSet, jwtVerify } from "jose"
import { createRuntime } from "./src/runtime.js"

// Managed login v2 prompt forwarding, upstream OAuth federation, the hosted-UI SSO cookie, /logout
// and the implicit grant (#957).
//
// Evidence: ONLY "Classic (v1) strips `prompt` before the IdP redirect" is oracle-observed (one live
// observation quoted in the issue). Everything else is a best guess from the Cognito docs, not
// oracle-verified:
// https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html
// https://docs.aws.amazon.com/cognito/latest/developerguide/logout-endpoint.html
// https://docs.aws.amazon.com/cognito/latest/developerguide/managed-login-branding.html
const origin = "http://cognito.test"
const poolId = "us-east-1_fixture"
const clientId = "test-client"
const callback = "https://app.example.test/callback"
const home = "https://app.example.test/"
const GOOGLE = {
  authorizeUrl: "https://accounts.google.test/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.google.test/token",
  userinfoUrl: "https://openidconnect.google.test/v1/userinfo",
  clientId: "google-client-id",
  clientSecret: "google-client-secret",
}
const { userinfoUrl: _userinfoUrl, ...withoutUserinfo } = GOOGLE
const ada = {
  username: "ada",
  password: "Synthetic1",
  confirmed: true,
  attributes: [
    { Name: "email", Value: "ada@example.test" },
    { Name: "email_verified", Value: "true" },
  ],
}
const AUTH = { authorization: "AWS4-HMAC-SHA256 Credential=fixture/x" }
const verifier = "synthetic-verifier-0123456789-abcdefghijklmnopqrstuvwxyz"
const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url")

type Call = { url: string; method: string; body: string; authorization: string | null }
type Upstream = { calls: Call[]; failToken: boolean; claims: Record<string, unknown> }
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
/** A stand-in for Google's token and userinfo endpoints. */
const fakeUpstream = (userinfo = true) => {
  const upstream: Upstream = {
    calls: [],
    failToken: false,
    claims: {
      sub: "google-sub-1",
      email: "grace@example.test",
      email_verified: true,
      name: "Grace",
    },
  }
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    upstream.calls.push({
      url: request.url,
      method: request.method,
      body: await request.text(),
      authorization: request.headers.get("authorization"),
    })
    if (request.url === GOOGLE.tokenUrl)
      return upstream.failToken
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({
            access_token: "upstream-access-token",
            token_type: "Bearer",
            expires_in: 3599,
            id_token: `${b64({ alg: "none" })}.${b64(upstream.claims)}.sig`,
          })
    if (userinfo && request.url === GOOGLE.userinfoUrl) return Response.json(upstream.claims)
    return new Response("not found", { status: 404 })
  }
  return { upstream, fetcher }
}

const setup = (
  options: Parameters<typeof createRuntime>[0] = {},
  { userinfo = true }: { userinfo?: boolean } = {},
) => {
  const { upstream, fetcher } = fakeUpstream(userinfo)
  const runtime = createRuntime({
    poolId,
    clientId,
    users: [ada],
    appClients: [
      {
        clientId,
        callbackUrls: [callback],
        logoutUrls: [home],
        allowedOAuthFlows: ["code", "implicit"],
      },
    ],
    upstreamProviders: { Google: GOOGLE },
    upstreamFetch: fetcher,
    ...options,
  })
  return { runtime, upstream }
}
type Runtime = ReturnType<typeof setup>["runtime"]

const rpc = (runtime: Runtime, target: string, body: unknown, admin = true) =>
  runtime.fetch(
    new Request(`${origin}/`, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `AWSCognitoIdentityProviderService.${target}`,
        ...(admin ? AUTH : {}),
      },
      body: JSON.stringify(body),
    }),
  )
const createDomain = (runtime: Runtime, ManagedLoginVersion?: number, Domain = "login-test") =>
  rpc(runtime, "CreateUserPoolDomain", {
    UserPoolId: poolId,
    Domain,
    ...(ManagedLoginVersion !== undefined ? { ManagedLoginVersion } : {}),
  })
const updateDomain = (runtime: Runtime, ManagedLoginVersion: number, Domain = "login-test") =>
  rpc(runtime, "UpdateUserPoolDomain", { UserPoolId: poolId, Domain, ManagedLoginVersion })
const createBranding = (runtime: Runtime, ClientId = clientId) =>
  rpc(runtime, "CreateManagedLoginBranding", {
    UserPoolId: poolId,
    ClientId,
    UseCognitoProvidedValues: true,
  })
/** A v2 domain with branding on the client: the managed-login configuration. */
const managedLogin = async (runtime: Runtime) => {
  expect((await createDomain(runtime, 2)).status).toBe(200)
  expect((await createBranding(runtime)).status).toBe(200)
}

const authorize = (
  runtime: Runtime,
  params: Record<string, string> = {},
  cookie?: string | null,
  path = "/oauth2/authorize",
) =>
  runtime.fetch(
    new Request(
      `${origin}${path}?${new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: callback,
        scope: "email openid profile",
        state: "app-state",
        ...params,
      })}`,
      cookie ? { headers: { cookie } } : {},
    ),
  )
const location = (response: Response) => new URL(response.headers.get("location") as string)
const sessionCookie = (response: Response) => {
  const header = response.headers.getSetCookie().find((value) => value.startsWith("cognito="))
  return header as string
}
/** The `name=value` pair a browser would send back. */
const cookiePair = (setCookie: string) => setCookie.split(";")[0] as string
const idpCallback = (runtime: Runtime, params: Record<string, string>, cookie?: string | null) =>
  runtime.fetch(
    new Request(`${origin}/oauth2/idpresponse?${new URLSearchParams(params)}`, {
      ...(cookie ? { headers: { cookie } } : {}),
    }),
  )
/** Authorizes through Google and completes the upstream callback; returns the callback response. */
const federate = async (
  runtime: Runtime,
  params: Record<string, string> = {},
  cookie?: string | null,
) => {
  const redirect = await authorize(runtime, { identity_provider: "Google", ...params }, cookie)
  expect(redirect.status).toBe(302)
  const state = location(redirect).searchParams.get("state") as string
  return idpCallback(runtime, { code: "upstream-code", state }, cookie)
}
const exchange = (runtime: Runtime, code: string, extra: Record<string, string> = {}) =>
  runtime.fetch(
    new Request(`${origin}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: callback,
        ...extra,
      }).toString(),
    }),
  )
const verify = async (runtime: Runtime, token: string) => {
  const jwks = await (
    await runtime.fetch(new Request(`${origin}/${poolId}/.well-known/jwks.json`))
  ).json()
  return (await jwtVerify(token, createLocalJWKSet(jwks))).payload
}
const WATCHED =
  /^cognito_(users|hosted_grants|sso_sessions|domains|managed_login_branding|sessions)$/
/** Row counts of the collections an unintended state change would touch. */
const counts = (runtime: Runtime) =>
  Object.fromEntries(
    runtime
      .state()
      .collections.filter((collection) => WATCHED.test(collection.name))
      .map((collection) => [collection.name, collection.count]),
  )
const loginCookie = async (runtime: Runtime, params: Record<string, string> = {}) => {
  const callbackResponse = await federate(runtime, params)
  expect(callbackResponse.status).toBe(302)
  return cookiePair(sessionCookie(callbackResponse))
}

describe("Cognito managed login v2, upstream federation, SSO and /logout (#957)", () => {
  test("1: Classic (v1) domain strips prompt before the upstream IdP redirect (oracle-observed)", async () => {
    const { runtime } = setup()
    const created = await createDomain(runtime, 1)
    expect(created.status).toBe(200)
    expect((await created.json()).ManagedLoginVersion).toBe(1)
    const response = await authorize(runtime, {
      identity_provider: "Google",
      prompt: "select_account",
    })
    expect(response.status).toBe(302)
    const target = location(response)
    expect(`${target.origin}${target.pathname}`).toBe(GOOGLE.authorizeUrl)
    expect(target.searchParams.has("prompt")).toBe(false)
    expect(target.searchParams.get("client_id")).toBe(GOOGLE.clientId)
    expect(target.searchParams.get("response_type")).toBe("code")
    expect(target.searchParams.get("redirect_uri")).toBe(`${origin}/oauth2/idpresponse`)
    expect(target.searchParams.get("scope")).toBe("openid email profile")
    expect(target.searchParams.get("state")).toBeString()
    // With no domain at all the default is Classic as well.
    const bare = setup().runtime
    const bareTarget = location(
      await authorize(bare, { identity_provider: "Google", prompt: "select_account" }),
    )
    expect(bareTarget.searchParams.has("prompt")).toBe(false)
  })

  test("2: moving the domain to managed login v2 with branding forwards prompt", async () => {
    const { runtime } = setup()
    await createDomain(runtime, 1)
    const updated = await updateDomain(runtime, 2)
    expect(updated.status).toBe(200)
    expect((await updated.json()).ManagedLoginVersion).toBe(2)
    expect((await createBranding(runtime)).status).toBe(200)
    const forwarded = location(
      await authorize(runtime, { identity_provider: "Google", prompt: "select_account" }),
    )
    expect(forwarded.searchParams.get("prompt")).toBe("select_account")
    // Space-delimited values are forwarded; `none` never is.
    const both = location(
      await authorize(runtime, { identity_provider: "Google", prompt: "login consent" }),
    )
    expect(both.searchParams.get("prompt")).toBe("login consent")
    const consent = location(
      await authorize(runtime, { identity_provider: "Google", prompt: "consent" }),
    )
    expect(consent.searchParams.get("prompt")).toBe("consent")
    const none = await authorize(runtime, { identity_provider: "Google", prompt: "none" })
    expect(none.status).toBe(302)
    expect(location(none).searchParams.get("error")).toBe("login_required")
    // No prompt, no prompt parameter.
    const plain = location(await authorize(runtime, { identity_provider: "Google" }))
    expect(plain.searchParams.has("prompt")).toBe(false)
    const described = await (
      await rpc(runtime, "DescribeUserPoolDomain", { Domain: "login-test" })
    ).json()
    expect(described.DomainDescription).toMatchObject({
      Domain: "login-test",
      UserPoolId: poolId,
      ManagedLoginVersion: 2,
      Status: "ACTIVE",
    })
  })

  test("2: an unknown prompt value on managed login answers invalid_request and changes no state", async () => {
    const { runtime } = setup()
    await managedLogin(runtime)
    const before = counts(runtime)
    const response = await authorize(runtime, { identity_provider: "Google", prompt: "bogus" })
    const target = location(response)
    expect(`${target.origin}${target.pathname}`).toBe(callback)
    expect(target.searchParams.get("error")).toBe("invalid_request")
    expect(target.searchParams.get("state")).toBe("app-state")
    const both = await authorize(runtime, { identity_provider: "Google", prompt: "none login" })
    expect(location(both).searchParams.get("error")).toBe("invalid_request")
    expect(counts(runtime)).toEqual(before)
  })

  test("3: managed login without branding on the client surfaces a missing-branding error", async () => {
    const { runtime } = setup()
    expect((await createDomain(runtime, 2)).status).toBe(200)
    const before = counts(runtime)
    const response = await authorize(runtime)
    expect(response.status).toBe(400)
    expect(response.headers.get("content-type")).toContain("text/html")
    const html = await response.text()
    expect(html).toContain("managed_login_branding_missing")
    expect(html).toContain(clientId)
    expect(counts(runtime)).toEqual(before)
    // Branding on the client makes the Cognito-rendered login page available again.
    expect((await createBranding(runtime)).status).toBe(200)
    const page = await authorize(runtime)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('data-username="ada"')
    // Deleting it restores the error.
    const branding = await (
      await rpc(runtime, "DescribeManagedLoginBrandingByClient", {
        UserPoolId: poolId,
        ClientId: clientId,
      })
    ).json()
    const deleted = await rpc(runtime, "DeleteManagedLoginBranding", {
      UserPoolId: poolId,
      ManagedLoginBrandingId: branding.ManagedLoginBranding.ManagedLoginBrandingId,
    })
    expect(deleted.status).toBe(200)
    expect((await authorize(runtime)).status).toBe(400)
  })

  test("3: managed login branding operations follow the API reference", async () => {
    const { runtime } = setup({
      appClients: [
        { clientId, callbackUrls: [callback] },
        { clientId: "other", callbackUrls: [callback] },
      ],
    })
    const missing = await rpc(runtime, "DescribeManagedLoginBrandingByClient", {
      UserPoolId: poolId,
      ClientId: clientId,
    })
    expect(missing.status).toBe(400)
    expect((await missing.json()).__type).toBe("ResourceNotFoundException")
    const created = await createBranding(runtime)
    expect(created.status).toBe(200)
    const { ManagedLoginBranding } = await created.json()
    expect(ManagedLoginBranding).toMatchObject({
      UserPoolId: poolId,
      UseCognitoProvidedValues: true,
    })
    expect(ManagedLoginBranding.ManagedLoginBrandingId).toBeString()
    const described = await (
      await rpc(runtime, "DescribeManagedLoginBrandingByClient", {
        UserPoolId: poolId,
        ClientId: clientId,
      })
    ).json()
    expect(described.ManagedLoginBranding.ManagedLoginBrandingId).toBe(
      ManagedLoginBranding.ManagedLoginBrandingId,
    )
    const again = await createBranding(runtime)
    expect((await again.json()).__type).toBe("ManagedLoginBrandingExistsException")
    // Provided values and custom settings are mutually exclusive.
    const conflicting = await rpc(runtime, "CreateManagedLoginBranding", {
      UserPoolId: poolId,
      ClientId: "other",
      UseCognitoProvidedValues: true,
      Settings: { components: {} },
    })
    expect((await conflicting.json()).__type).toBe("InvalidParameterException")
    const custom = await rpc(runtime, "CreateManagedLoginBranding", {
      UserPoolId: poolId,
      ClientId: "other",
      Settings: { components: {} },
    })
    expect(custom.status).toBe(200)
    expect((await custom.json()).ManagedLoginBranding).toMatchObject({
      UseCognitoProvidedValues: false,
      Settings: { components: {} },
    })
    const unknownClient = await createBranding(runtime, "nope")
    expect((await unknownClient.json()).__type).toBe("ResourceNotFoundException")
    const unknownDelete = await rpc(runtime, "DeleteManagedLoginBranding", {
      UserPoolId: poolId,
      ManagedLoginBrandingId: "nope",
    })
    expect((await unknownDelete.json()).__type).toBe("ResourceNotFoundException")
    // Like DescribeUserPool, the operations need IAM credentials.
    const unsigned = await rpc(
      runtime,
      "DescribeManagedLoginBrandingByClient",
      { UserPoolId: poolId, ClientId: clientId },
      false,
    )
    expect((await unsigned.json()).__type).toBe("UnrecognizedClientException")
  })

  test("3: user pool domain operations", async () => {
    const { runtime } = setup()
    const unknown = await rpc(runtime, "DescribeUserPoolDomain", { Domain: "nothing" })
    expect(unknown.status).toBe(200)
    expect(await unknown.json()).toEqual({ DomainDescription: {} })
    expect((await (await createDomain(runtime)).json()).ManagedLoginVersion).toBe(1)
    const described = await (
      await rpc(runtime, "DescribeUserPoolDomain", { Domain: "login-test" })
    ).json()
    expect(described.DomainDescription.ManagedLoginVersion).toBe(1)
    const before = counts(runtime)
    const bad = await rpc(runtime, "UpdateUserPoolDomain", {
      UserPoolId: poolId,
      Domain: "login-test",
      ManagedLoginVersion: 3,
    })
    expect((await bad.json()).__type).toBe("InvalidParameterException")
    const duplicate = await createDomain(runtime, 2, "login-test")
    expect((await duplicate.json()).__type).toBe("InvalidParameterException")
    // One domain per pool: the emulator serves one origin, so a second is an explicit error.
    const second = await createDomain(runtime, 2, "another")
    const secondBody = await second.json()
    expect(secondBody.__type).toBe("InvalidParameterException")
    expect(secondBody.message).toContain("one domain")
    const invalidName = await createDomain(runtime, 2, "Not Valid!")
    expect((await invalidName.json()).__type).toBe("InvalidParameterException")
    const unknownUpdate = await updateDomain(runtime, 2, "nothing")
    expect((await unknownUpdate.json()).__type).toBe("ResourceNotFoundException")
    expect(counts(runtime)).toEqual(before)
    expect(
      (await (await rpc(runtime, "DescribeUserPoolDomain", { Domain: "login-test" })).json())
        .DomainDescription.ManagedLoginVersion,
    ).toBe(1)
    const deleted = await rpc(runtime, "DeleteUserPoolDomain", {
      UserPoolId: poolId,
      Domain: "login-test",
    })
    expect(deleted.status).toBe(200)
    expect(
      await (await rpc(runtime, "DescribeUserPoolDomain", { Domain: "login-test" })).json(),
    ).toEqual({ DomainDescription: {} })
  })

  test("4: /oauth2/idpresponse exchanges the upstream code, sets the SSO cookie and redirects with code and state", async () => {
    const { runtime, upstream } = setup()
    const response = await federate(runtime, {
      scope: "openid email profile",
      code_challenge: challenge,
      code_challenge_method: "S256",
      nonce: "nonce-1",
    })
    expect(response.status).toBe(302)
    const target = location(response)
    expect(`${target.origin}${target.pathname}`).toBe(callback)
    expect(target.searchParams.get("state")).toBe("app-state")
    const code = target.searchParams.get("code") as string
    expect(code).toBeString()
    // The upstream code was exchanged at the configured token URL with the configured secrets.
    const exchanged = upstream.calls.find((call) => call.url === GOOGLE.tokenUrl)
    expect(exchanged?.method).toBe("POST")
    expect(Object.fromEntries(new URLSearchParams(exchanged?.body))).toEqual({
      grant_type: "authorization_code",
      code: "upstream-code",
      redirect_uri: `${origin}/oauth2/idpresponse`,
      client_id: GOOGLE.clientId,
      client_secret: GOOGLE.clientSecret,
    })
    const info = upstream.calls.find((call) => call.url === GOOGLE.userinfoUrl)
    expect(info?.authorization).toBe("Bearer upstream-access-token")
    // The SSO cookie lives for an hour (best guess: name, attributes).
    const cookie = sessionCookie(response)
    expect(cookie).toContain("Max-Age=3600")
    expect(cookie).toContain("Path=/")
    expect(cookie).toContain("HttpOnly")
    // The app redeems the code for the federated user's tokens.
    const tokens = await (await exchange(runtime, code, { code_verifier: verifier })).json()
    const id = await verify(runtime, tokens.id_token)
    expect(id["cognito:username"]).toBe("Google_google-sub-1")
    expect(id.email).toBe("grace@example.test")
    expect(id.nonce).toBe("nonce-1")
    expect(id.identities).toEqual([
      expect.objectContaining({ userId: "google-sub-1", providerName: "Google" }),
    ])
  })

  test("4: the id_token stands in when no userinfo URL is configured", async () => {
    const { runtime, upstream } = setup(
      { upstreamProviders: { Google: withoutUserinfo } },
      { userinfo: false },
    )
    const response = await federate(runtime)
    expect(response.status).toBe(302)
    expect(upstream.calls.map((call) => call.url)).toEqual([GOOGLE.tokenUrl])
    const code = location(response).searchParams.get("code") as string
    const tokens = await (await exchange(runtime, code)).json()
    expect((await verify(runtime, tokens.id_token))["cognito:username"]).toBe("Google_google-sub-1")
  })

  test("4: the SSO session lasts one hour on the mock clock", async () => {
    const { runtime } = setup()
    await managedLogin(runtime)
    const cookie = await loginCookie(runtime)
    runtime.namespaceClock().advance(59 * 60_000)
    expect(location(await authorize(runtime, {}, cookie)).searchParams.has("code")).toBe(true)
    runtime.namespaceClock().advance(2 * 60_000)
    const expired = await authorize(runtime, { prompt: "none" }, cookie)
    expect(location(expired).searchParams.get("error")).toBe("login_required")
  })

  test("4: failed callbacks change no state and set no cookie", async () => {
    const { runtime, upstream } = setup()
    const unknown = await idpCallback(runtime, { code: "c", state: "txn-unknown" })
    expect(unknown.status).toBe(400)
    expect(await unknown.text()).toContain("invalid_request")
    expect(upstream.calls).toHaveLength(0)

    // The picker's own transaction is not an upstream sign-in, and survives a stray GET.
    const picker = await authorize(runtime, { identity_provider: "COGNITO" })
    const transaction = /name="transaction" value="([^"]+)"/.exec(await picker.text())?.[1]
    expect((await idpCallback(runtime, { code: "c", state: transaction as string })).status).toBe(
      400,
    )
    expect(upstream.calls).toHaveLength(0)
    const stillUsable = await runtime.fetch(
      new Request(`${origin}/oauth2/idpresponse`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          transaction: transaction as string,
          username: "ada",
        }).toString(),
      }),
    )
    expect(location(stillUsable).searchParams.has("code")).toBe(true)

    // An upstream transaction cannot be completed through the picker's form post.
    const pending = await authorize(runtime, { identity_provider: "Google" })
    const pendingState = location(pending).searchParams.get("state") as string
    const rows = counts(runtime)
    const forged = await runtime.fetch(
      new Request(`${origin}/oauth2/idpresponse`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ transaction: pendingState, username: "ada" }).toString(),
      }),
    )
    expect(forged.status).toBe(400)
    expect(forged.headers.getSetCookie()).toEqual([])
    expect(counts(runtime)).toEqual(rows)

    // The upstream token endpoint refuses the code: back to the app with an error, no user.
    upstream.failToken = true
    const users = counts(runtime).cognito_users
    const sessions = counts(runtime).cognito_sso_sessions ?? 0
    const failed = await federate(runtime)
    const target = location(failed)
    expect(`${target.origin}${target.pathname}`).toBe(callback)
    expect(target.searchParams.get("error")).toBe("invalid_request")
    expect(target.searchParams.get("state")).toBe("app-state")
    expect(failed.headers.getSetCookie()).toEqual([])
    expect(counts(runtime).cognito_users).toBe(users)
    // Only the picker sign-in above created a session.
    expect(counts(runtime).cognito_sso_sessions ?? 0).toBe(sessions)

    // The user denied access at the upstream IdP.
    upstream.failToken = false
    const redirect = await authorize(runtime, { identity_provider: "Google" })
    const state = location(redirect).searchParams.get("state") as string
    const denied = await idpCallback(runtime, { error: "access_denied", state })
    expect(location(denied).searchParams.get("error")).toBe("access_denied")
    expect(location(denied).searchParams.get("state")).toBe("app-state")
    expect(denied.headers.getSetCookie()).toEqual([])
    // A state value is single use.
    expect((await idpCallback(runtime, { code: "c", state })).status).toBe(400)
  })

  test("5: a valid SSO cookie silently issues a code for prompt=none or no prompt", async () => {
    const { runtime, upstream } = setup()
    await managedLogin(runtime)
    const cookie = await loginCookie(runtime)
    const calls = upstream.calls.length
    for (const params of [{ prompt: "none" }, {}] as Record<string, string>[]) {
      const response = await authorize(runtime, { identity_provider: "Google", ...params }, cookie)
      expect(response.status).toBe(302)
      const target = location(response)
      expect(`${target.origin}${target.pathname}`).toBe(callback)
      expect(target.searchParams.get("state")).toBe("app-state")
      const code = target.searchParams.get("code") as string
      expect(code).toBeString()
      expect(response.headers.getSetCookie()).toEqual([])
      const tokens = await (await exchange(runtime, code)).json()
      expect((await verify(runtime, tokens.id_token))["cognito:username"]).toBe(
        "Google_google-sub-1",
      )
    }
    expect(upstream.calls).toHaveLength(calls)
  })

  test("5: prompt=none without a valid cookie answers login_required", async () => {
    const { runtime, upstream } = setup()
    await managedLogin(runtime)
    const before = counts(runtime)
    const response = await authorize(runtime, { identity_provider: "Google", prompt: "none" })
    const target = location(response)
    expect(`${target.origin}${target.pathname}`).toBe(callback)
    expect(target.searchParams.get("error")).toBe("login_required")
    expect(target.searchParams.get("state")).toBe("app-state")
    const stale = await authorize(
      runtime,
      { prompt: "none" },
      "cognito=sso-does-not-exist; other=1",
    )
    expect(location(stale).searchParams.get("error")).toBe("login_required")
    expect(counts(runtime)).toEqual(before)
    expect(upstream.calls).toHaveLength(0)
  })

  test("5: Classic (v1) ignores prompt entirely (docs: managed login only)", async () => {
    const { runtime } = setup()
    await createDomain(runtime, 1)
    const none = await authorize(runtime, { identity_provider: "Google", prompt: "none" })
    expect(`${location(none).origin}${location(none).pathname}`).toBe(GOOGLE.authorizeUrl)
    const cookie = await loginCookie(runtime)
    // A valid cookie still satisfies a plain request, and prompt=login does not bypass it on v1.
    const silent = await authorize(runtime, { prompt: "login" }, cookie)
    expect(location(silent).searchParams.has("code")).toBe(true)
  })

  test("6: prompt=login ignores the SSO cookie and requires a fresh sign-in", async () => {
    const { runtime, upstream } = setup()
    await managedLogin(runtime)
    const cookie = await loginCookie(runtime)
    const rows = counts(runtime).cognito_sso_sessions
    const redirect = await authorize(
      runtime,
      { identity_provider: "Google", prompt: "login" },
      cookie,
    )
    const target = location(redirect)
    expect(`${target.origin}${target.pathname}`).toBe(GOOGLE.authorizeUrl)
    expect(target.searchParams.get("prompt")).toBe("login")
    // The old session stays until the new sign-in completes.
    expect(counts(runtime).cognito_sso_sessions).toBe(rows)
    const calls = upstream.calls.length
    const completed = await idpCallback(
      runtime,
      { code: "upstream-code", state: target.searchParams.get("state") as string },
      cookie,
    )
    expect(upstream.calls.length).toBeGreaterThan(calls)
    const fresh = cookiePair(sessionCookie(completed))
    expect(fresh).not.toBe(cookie)
    // The new session replaced the old one: the old cookie no longer satisfies prompt=none.
    expect(counts(runtime).cognito_sso_sessions).toBe(rows)
    const old = await authorize(runtime, { prompt: "none" }, cookie)
    expect(location(old).searchParams.get("error")).toBe("login_required")
    const current = await authorize(runtime, { prompt: "none" }, fresh)
    expect(location(current).searchParams.has("code")).toBe(true)
  })

  test("7: /logout clears the SSO cookie and redirects to logout_uri; the next authorize signs in again", async () => {
    const { runtime } = setup()
    await managedLogin(runtime)
    const cookie = await loginCookie(runtime)
    expect(counts(runtime).cognito_sso_sessions).toBe(1)
    const response = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({ client_id: clientId, logout_uri: home })}`,
        { headers: { cookie } },
      ),
    )
    expect(response.status).toBe(302)
    expect(response.headers.get("location")).toBe(home)
    const cleared = sessionCookie(response)
    expect(cleared).toStartWith("cognito=;")
    expect(cleared).toContain("Max-Age=0")
    expect(cleared).toContain("1970")
    expect(counts(runtime).cognito_sso_sessions ?? 0).toBe(0)
    // The old cookie, replayed, no longer satisfies prompt=none, and Google is asked again.
    const none = await authorize(runtime, { prompt: "none" }, cookie)
    expect(location(none).searchParams.get("error")).toBe("login_required")
    const again = await authorize(runtime, { identity_provider: "Google" }, cookie)
    expect(`${location(again).origin}${location(again).pathname}`).toBe(GOOGLE.authorizeUrl)
    // Logging out without a session is not an error.
    const idle = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({ client_id: clientId, logout_uri: home })}`,
      ),
    )
    expect(idle.headers.get("location")).toBe(home)
  })

  test("7: /logout with redirect_uri signs out and sends the user to /login with the authorize parameters", async () => {
    const { runtime } = setup()
    await managedLogin(runtime)
    const cookie = await loginCookie(runtime)
    const response = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({
          client_id: clientId,
          response_type: "code",
          redirect_uri: callback,
          state: "again",
        })}`,
        { headers: { cookie } },
      ),
    )
    expect(response.status).toBe(302)
    const target = location(response)
    expect(`${target.origin}${target.pathname}`).toBe(`${origin}/login`)
    expect(target.searchParams.get("client_id")).toBe(clientId)
    expect(target.searchParams.get("response_type")).toBe("code")
    expect(target.searchParams.get("redirect_uri")).toBe(callback)
    expect(target.searchParams.get("state")).toBe("again")
    expect(target.searchParams.get("scope")).toBeString()
    expect(sessionCookie(response)).toContain("Max-Age=0")
    // logout_uri wins when both are present.
    const both = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({
          client_id: clientId,
          logout_uri: home,
          redirect_uri: callback,
          response_type: "code",
        })}`,
      ),
    )
    expect(both.headers.get("location")).toBe(home)
    // /login is the same sign-in page as /oauth2/authorize.
    const login = await runtime.fetch(new Request(target))
    expect(login.status).toBe(200)
    expect(await login.text()).toContain('data-username="ada"')
  })

  test("8: /logout with an unregistered logout_uri answers redirect_mismatch and keeps the session", async () => {
    const { runtime } = setup()
    await managedLogin(runtime)
    const cookie = await loginCookie(runtime)
    const before = counts(runtime)
    const response = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({
          client_id: clientId,
          logout_uri: "https://evil.example.test/",
        })}`,
        { headers: { cookie } },
      ),
    )
    expect(response.status).toBe(302)
    const target = location(response)
    expect(`${target.origin}${target.pathname}`).toBe(`${origin}/error`)
    expect(target.searchParams.get("error")).toBe("redirect_mismatch")
    expect(target.searchParams.get("client_id")).toBe(clientId)
    expect(response.headers.getSetCookie()).toEqual([])
    const page = await runtime.fetch(new Request(target))
    expect(page.status).toBe(400)
    expect(await page.text()).toContain("redirect_mismatch")
    // Nothing changed, and the session still works.
    expect(counts(runtime)).toEqual(before)
    expect(
      location(await authorize(runtime, { prompt: "none" }, cookie)).searchParams.has("code"),
    ).toBe(true)
    // (that silent sign-in issued one more code)
    before.cognito_hosted_grants = (before.cognito_hosted_grants as number) + 1
    // An unregistered redirect_uri is rejected the same way; so is an unknown client.
    const badRedirect = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({
          client_id: clientId,
          response_type: "code",
          redirect_uri: "https://evil.example.test/cb",
        })}`,
        { headers: { cookie } },
      ),
    )
    expect(location(badRedirect).searchParams.get("error")).toBe("redirect_mismatch")
    const unknownClient = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({ client_id: "nope", logout_uri: home })}`,
        { headers: { cookie } },
      ),
    )
    expect(location(unknownClient).searchParams.get("error")).toBe("invalid_client")
    // Neither logout_uri nor redirect_uri: an explicit error, and the session survives.
    const neither = await runtime.fetch(
      new Request(`${origin}/logout?client_id=${clientId}`, { headers: { cookie } }),
    )
    expect(location(neither).searchParams.get("error")).toBe("invalid_request")
    expect(neither.headers.getSetCookie()).toEqual([])
    expect(counts(runtime)).toEqual(before)
  })

  test("8: a client without logoutUrls accepts any web logout_uri (emulator leniency)", async () => {
    const { runtime } = setup({ appClients: [{ clientId, callbackUrls: [callback] }] })
    const response = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({ client_id: clientId, logout_uri: "https://x.example.test/bye" })}`,
      ),
    )
    expect(response.headers.get("location")).toBe("https://x.example.test/bye")
    const script = await runtime.fetch(
      new Request(
        `${origin}/logout?${new URLSearchParams({ client_id: clientId, logout_uri: "javascript:alert(1)" })}`,
      ),
    )
    expect(location(script).searchParams.get("error")).toBe("redirect_mismatch")
  })

  test("9: the implicit grant redirects with tokens in the fragment", async () => {
    const { runtime } = setup()
    await managedLogin(runtime)
    const response = await federate(runtime, {
      response_type: "token",
      prompt: "select_account",
    })
    expect(response.status).toBe(302)
    const target = location(response)
    expect(`${target.origin}${target.pathname}`).toBe(callback)
    expect(target.search).toBe("")
    const fragment = new URLSearchParams(target.hash.slice(1))
    expect([...fragment.keys()]).toEqual([
      "id_token",
      "access_token",
      "token_type",
      "expires_in",
      "state",
    ])
    expect(fragment.get("token_type")).toBe("Bearer")
    expect(fragment.get("expires_in")).toBe("3600")
    expect(fragment.get("state")).toBe("app-state")
    const id = await verify(runtime, fragment.get("id_token") as string)
    expect(id["cognito:username"]).toBe("Google_google-sub-1")
    expect(id.aud).toBe(clientId)
    const access = await verify(runtime, fragment.get("access_token") as string)
    expect(access.scope).toBe("email openid profile")
    // The upstream redirect itself still asks Google for a code, with prompt forwarded on v2.
    expect(sessionCookie(response)).toContain("Max-Age=3600")
    // And a valid cookie issues the implicit tokens silently.
    const cookie = cookiePair(sessionCookie(response))
    const silent = await authorize(runtime, { response_type: "token", prompt: "none" }, cookie)
    expect(new URLSearchParams(location(silent).hash.slice(1)).get("access_token")).toBeString()
  })

  test("9: the implicit grant omits id_token without openid and needs the client to allow it", async () => {
    const { runtime } = setup()
    const noOpenid = await federate(runtime, { response_type: "token", scope: "email" })
    const fragment = new URLSearchParams(location(noOpenid).hash.slice(1))
    expect(fragment.has("id_token")).toBe(false)
    expect(fragment.get("access_token")).toBeString()

    const codeOnly = setup({
      appClients: [{ clientId, callbackUrls: [callback], allowedOAuthFlows: ["code"] }],
    }).runtime
    const before = counts(codeOnly)
    const refused = await authorize(codeOnly, {
      response_type: "token",
      identity_provider: "Google",
    })
    const target = location(refused)
    expect(`${target.origin}${target.pathname}`).toBe(callback)
    expect(target.searchParams.get("error")).toBe("unauthorized_client")
    expect(target.searchParams.get("state")).toBe("app-state")
    expect(counts(codeOnly)).toEqual(before)

    const implicitOnly = setup({
      appClients: [{ clientId, callbackUrls: [callback], allowedOAuthFlows: ["implicit"] }],
    }).runtime
    const code = await authorize(implicitOnly, { identity_provider: "Google" })
    expect(location(code).searchParams.get("error")).toBe("unauthorized_client")
    // Other response types stay unsupported.
    const other = await authorize(runtime, { response_type: "id_token" })
    expect(location(other).searchParams.get("error")).toBe("unsupported_response_type")
  })

  test("10: without an upstream URL for Google the local account picker is unchanged", async () => {
    const { runtime } = setup({ upstreamProviders: {} })
    await managedLogin(runtime)
    const picker = await authorize(runtime, {
      identity_provider: "Google",
      prompt: "select_account",
    })
    expect(picker.status).toBe(200)
    const html = await picker.text()
    expect(html).toContain('data-username="ada"')
    const transaction = /name="transaction" value="([^"]+)"/.exec(html)?.[1] as string
    const redirect = await runtime.fetch(
      new Request(`${origin}/oauth2/idpresponse`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ transaction, username: "ada" }).toString(),
      }),
    )
    expect(location(redirect).searchParams.get("code")).toBeString()
    // The picker sign-in sets the SSO session too.
    expect(sessionCookie(redirect)).toContain("Max-Age=3600")
    // Other providers keep the picker even when Google has an upstream.
    const apple = await setup().runtime.fetch(
      new Request(
        `${origin}/oauth2/authorize?${new URLSearchParams({
          client_id: clientId,
          response_type: "code",
          redirect_uri: callback,
          identity_provider: "SignInWithApple",
        })}`,
      ),
    )
    expect(apple.status).toBe(200)
  })

  test("settings: runtime options, fixtures and the admin endpoint configure managed login and upstreams", async () => {
    const { runtime } = setup({ managedLoginVersion: 2 })
    // The option makes managed login the default: no branding, so the login page errors.
    expect((await authorize(runtime)).status).toBe(400)
    expect(
      location(
        await authorize(runtime, { identity_provider: "Google", prompt: "select_account" }),
      ).searchParams.get("prompt"),
    ).toBe("select_account")

    const admin = (method: string, body?: unknown) =>
      runtime.fetch(
        new Request(`${origin}/__admin/hosted-ui/settings`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      )
    const read = await (await admin("GET")).json()
    expect(read.managedLoginVersion).toBe(2)
    expect(read.upstreamProviders.Google).toEqual({
      authorizeUrl: GOOGLE.authorizeUrl,
      tokenUrl: GOOGLE.tokenUrl,
      userinfoUrl: GOOGLE.userinfoUrl,
      clientId: GOOGLE.clientId,
      hasSecret: true,
    })
    expect(JSON.stringify(read)).not.toContain(GOOGLE.clientSecret)
    const set = await admin("POST", {
      managedLoginVersion: 1,
      upstreamProviders: { Google: { ...GOOGLE, authorizeUrl: "https://idp2.example.test/auth" } },
    })
    expect(set.status).toBe(200)
    const target = location(
      await authorize(runtime, { identity_provider: "Google", prompt: "select_account" }),
    )
    expect(`${target.origin}${target.pathname}`).toBe("https://idp2.example.test/auth")
    expect(target.searchParams.has("prompt")).toBe(false)
    // A domain is more specific than the namespace default.
    await createDomain(runtime, 2)
    expect(
      location(
        await authorize(runtime, { identity_provider: "Google", prompt: "login" }),
      ).searchParams.get("prompt"),
    ).toBe("login")
    const invalid = await admin("POST", { managedLoginVersion: 3 })
    expect(invalid.status).toBe(400)
    const badUrl = await admin("POST", {
      upstreamProviders: { Google: { ...GOOGLE, tokenUrl: "nope" } },
    })
    expect(badUrl.status).toBe(400)
    expect((await badUrl.json()).error.message).toContain("upstreamProviders.Google.tokenUrl")
    // Removing every upstream restores the account picker.
    await admin("POST", { upstreamProviders: {} })
    expect((await authorize(runtime, { identity_provider: "Google" })).status).toBe(200)

    // Fixtures carry the same settings and validate them with field paths.
    const fixtured = createRuntime({
      poolId,
      clientId,
      fixtures: {
        users: [ada],
        managedLoginVersion: 2,
        upstreamProviders: { Google: GOOGLE },
        appClients: [
          { clientId, callbackUrls: [callback], logoutUrls: [home], allowedOAuthFlows: ["code"] },
        ],
      },
    })
    const forwarded = await authorize(fixtured, { identity_provider: "Google", prompt: "consent" })
    expect(location(forwarded).searchParams.get("prompt")).toBe("consent")
    expect(() => createRuntime({ fixtures: { users: [], managedLoginVersion: 3 as 1 } })).toThrow(
      "fixtures.managedLoginVersion",
    )
    expect(() =>
      createRuntime({
        fixtures: { users: [], upstreamProviders: { Google: { ...GOOGLE, authorizeUrl: "nope" } } },
      }),
    ).toThrow("fixtures.upstreamProviders.Google.authorizeUrl")
    expect(() =>
      createRuntime({
        fixtures: {
          users: [],
          appClients: [
            {
              clientId: "x",
              callbackUrls: [],
              allowedOAuthFlows: ["client_credentials" as "code"],
            },
          ],
        },
      }),
    ).toThrow("fixtures.appClients[0].allowedOAuthFlows[0]")
    expect(() =>
      createRuntime({
        fixtures: {
          users: [],
          appClients: [{ clientId: "x", callbackUrls: [], logoutUrls: ["nope"] }],
        },
      }),
    ).toThrow("fixtures.appClients[0].logoutUrls[0]")
  })

  test("app clients report logout URLs and flows; reset restores the configured baseline", async () => {
    const { runtime } = setup()
    const client = await (
      await rpc(runtime, "DescribeUserPoolClient", { UserPoolId: poolId, ClientId: clientId })
    ).json()
    expect(client.UserPoolClient).toMatchObject({
      LogoutURLs: [home],
      AllowedOAuthFlows: ["code", "implicit"],
      AllowedOAuthFlowsUserPoolClient: true,
    })
    await createDomain(runtime, 2)
    await createBranding(runtime)
    await runtime.reset()
    expect(
      await (await rpc(runtime, "DescribeUserPoolDomain", { Domain: "login-test" })).json(),
    ).toEqual({ DomainDescription: {} })
    const registered = await runtime.fetch(
      new Request(`${origin}/__admin/app-clients`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientId: "web",
          callbackUrls: [callback],
          logoutUrls: [home],
          allowedOAuthFlows: ["implicit"],
        }),
      }),
    )
    expect(registered.status).toBe(201)
    expect(await registered.json()).toMatchObject({
      clientId: "web",
      logoutUrls: [home],
      allowedOAuthFlows: ["implicit"],
    })
  })
})

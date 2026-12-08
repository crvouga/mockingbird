/**
 * Google profile fidelity beyond the shared OAuth flow: strict `prompt` validation, a multi-account
 * browser session, `hd` filtering, `/logout` and the Google Identity Services (GIS) script.
 * Evidence is the public vendor documentation only (no live oracle, no owned Google project):
 * https://developers.google.com/identity/openid-connect/openid-connect#authenticationuriparameters
 * https://developers.google.com/identity/oauth2/web/reference/js-reference
 */
import { describe, expect, test } from "bun:test"
import { decodeJwt } from "jose"
import { createRuntime, OAuthAPI, type Provider } from "./src/index.js"

const origin = "https://identity.test"
const callback = "https://app.test/callback"
const accounts = [
  { id: "alice", name: "Alice Admin", email: "alice@example.com", hostedDomain: "example.com" },
  { id: "bob", name: "Bob Builder", email: "bob@example.com", hostedDomain: "example.com" },
  { id: "carol", name: "Carol Consumer", email: "carol@gmail.com" },
]
const client = { id: "app", name: "App", secret: "fixture", redirectUris: [callback] }
const make = (provider: Provider = "google") =>
  new OAuthAPI({ provider, accounts, clients: [client] })

const field = (html: string, name: string) =>
  (new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "").replace(/&amp;/g, "&")

/** A browser: one cookie jar in front of the emulator, honouring `Max-Age=0`. */
class Browser {
  cookie = ""
  constructor(private readonly api: { fetch(r: Request): Promise<Response> }) {}
  async send(path: string, body?: Record<string, string>): Promise<Response> {
    const headers: Record<string, string> = this.cookie ? { cookie: this.cookie } : {}
    const response = await this.api.fetch(
      new Request(
        origin + path,
        body ? { method: "POST", headers, body: new URLSearchParams(body) } : { headers },
      ),
    )
    for (const set of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = set.split(";").map((s) => s.trim())
      this.cookie = attributes.includes("Max-Age=0") ? "" : pair
    }
    return response
  }
}

const authPath = (extra: Record<string, string> = {}) =>
  `/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: "app",
    redirect_uri: callback,
    response_type: "code",
    scope: "openid profile email",
    state: "s1",
    ...extra,
  })}`
const location = (r: Response) => new URL(r.headers.get("location") ?? "https://none.invalid")

/** Signs `accountId` in through the chooser and consent, leaving the session cookie in the jar. */
async function signIn(browser: Browser, accountId: string, extra: Record<string, string> = {}) {
  const chooser = await (
    await browser.send(authPath({ prompt: "select_account", ...extra }))
  ).text()
  const transaction = field(chooser, "transaction")
  expect(transaction).not.toBe("")
  const selected = await browser.send("/interaction", {
    transaction,
    action: "select",
    account: accountId,
  })
  const done =
    selected.status === 302
      ? selected
      : await browser.send("/interaction", { transaction, action: "allow" })
  expect(location(done).searchParams.get("code")).toBeTruthy()
  return location(done).searchParams.get("code") ?? ""
}
const exchange = (api: OAuthAPI, code: string, redirectUri = callback) =>
  api.fetch(
    new Request(`${origin}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "app",
        client_secret: "fixture",
        redirect_uri: redirectUri,
        code,
      }),
    }),
  )
const emailOf = async (api: OAuthAPI, code: string) =>
  decodeJwt(((await (await exchange(api, code)).json()) as { id_token: string }).id_token).email

describe("Google prompt validation", () => {
  test("rejects prompt=login and prompt=login select_account with invalid_request", async () => {
    const api = make()
    for (const prompt of ["login", "login select_account", "select_account login"]) {
      const response = await new Browser(api).send(authPath({ prompt }))
      expect(response.status).toBe(302)
      expect(location(response).origin + location(response).pathname).toBe(callback)
      expect(location(response).searchParams.get("error")).toBe("invalid_request")
      expect(location(response).searchParams.get("state")).toBe("s1")
    }
  })

  test("accepts empty, consent, select_account and select_account consent", async () => {
    for (const prompt of ["", "consent", "select_account", "select_account consent"]) {
      const response = await new Browser(make()).send(authPath(prompt ? { prompt } : {}))
      expect(response.status).toBe(200)
      expect(await response.text()).toContain("Choose an account")
    }
    const none = await new Browser(make()).send(authPath({ prompt: "none" }))
    expect(location(none).searchParams.get("error")).toBe("login_required")
    const mixed = await new Browser(make()).send(authPath({ prompt: "none consent" }))
    expect(location(mixed).searchParams.get("error")).toBe("invalid_request")
  })

  test("other providers keep accepting prompt=login", async () => {
    for (const provider of ["oidc", "microsoft"] as const) {
      const api = make(provider)
      const path = provider === "microsoft" ? "/oauth2/v2.0/authorize" : "/authorize"
      const params = new URLSearchParams({
        client_id: "app",
        redirect_uri: callback,
        response_type: "code",
        scope: "openid profile email",
        prompt: "login",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
      })
      const response = await api.fetch(new Request(`${origin}${path}?${params}`))
      expect(response.status).toBe(200)
      expect(await response.text()).toContain("Choose an account")
    }
  })
})

describe("Google multi-account session", () => {
  test("silently picks the last selected account, and prompt=select_account lists the jar", async () => {
    const api = make()
    const browser = new Browser(api)
    await signIn(browser, "alice")
    await signIn(browser, "bob")

    // Without prompt=select_account bob (last selected, already consented) is reused silently.
    const silent = await browser.send(authPath())
    expect(silent.status).toBe(302)
    expect(await emailOf(api, location(silent).searchParams.get("code") ?? "")).toBe(
      "bob@example.com",
    )

    // prompt=select_account shows both signed-in accounts plus "Use another account", not carol.
    const chooser = await (await browser.send(authPath({ prompt: "select_account" }))).text()
    expect(chooser).toContain('data-testid="oauth-mock-account-alice"')
    expect(chooser).toContain('data-testid="oauth-mock-account-bob"')
    expect(chooser).not.toContain('data-testid="oauth-mock-account-carol"')
    expect(chooser).toContain('data-testid="oauth-mock-use-another-account"')

    // Picking alice completes (she consented before) and becomes the active account.
    const picked = await browser.send("/interaction", {
      transaction: field(chooser, "transaction"),
      action: "select",
      account: "alice",
    })
    expect(picked.status).toBe(302)
    expect(await emailOf(api, location(picked).searchParams.get("code") ?? "")).toBe(
      "alice@example.com",
    )
    const next = await browser.send(authPath())
    expect(await emailOf(api, location(next).searchParams.get("code") ?? "")).toBe(
      "alice@example.com",
    )
  })

  test("Use another account lists every seeded account", async () => {
    const api = make()
    const browser = new Browser(api)
    await signIn(browser, "alice")
    const chooser = await (await browser.send(authPath({ prompt: "select_account" }))).text()
    expect(chooser).not.toContain('data-testid="oauth-mock-account-bob"')
    const other = await (
      await browser.send(`/interaction?transaction=${field(chooser, "transaction")}&screen=all`)
    ).text()
    for (const id of ["alice", "bob", "carol"])
      expect(other).toContain(`data-testid="oauth-mock-account-${id}"`)
  })

  test("a fresh browser still sees every seeded account", async () => {
    const chooser = await (
      await new Browser(make()).send(authPath({ prompt: "select_account" }))
    ).text()
    for (const id of ["alice", "bob", "carol"])
      expect(chooser).toContain(`data-testid="oauth-mock-account-${id}"`)
    expect(chooser).not.toContain("oauth-mock-use-another-account")
  })

  test("the admin session control seeds several signed-in accounts", async () => {
    const runtime = createRuntime({ provider: "google", accounts, clients: [client] })
    const seeded = await runtime.fetch(
      new Request(`${origin}/__admin/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accounts: ["alice", "bob"], active: "bob" }),
      }),
    )
    expect(seeded.status).toBe(201)
    const body = (await seeded.json()) as { cookie: string; accounts: string[]; active: string }
    expect(body.accounts).toEqual(["alice", "bob"])
    expect(body.active).toBe("bob")
    expect(body.cookie).toStartWith("mb_session=")
    expect(seeded.headers.get("set-cookie")).toContain(body.cookie)
    const chooser = await (
      await runtime.fetch(
        new Request(`${origin}${authPath({ prompt: "select_account" })}`, {
          headers: { cookie: body.cookie },
        }),
      )
    ).text()
    expect(chooser).toContain('data-testid="oauth-mock-account-alice"')
    expect(chooser).toContain('data-testid="oauth-mock-account-bob"')
    expect(chooser).not.toContain('data-testid="oauth-mock-account-carol"')
    const unknown = await runtime.fetch(
      new Request(`${origin}/__admin/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accounts: ["nobody"] }),
      }),
    )
    expect(unknown.status).toBe(400)
  })
})

describe("Google hd restriction", () => {
  /** Every account consents once, then a seeded session holds alice and carol with `active` last used. */
  const seeded = async (active: string) => {
    const api = make()
    for (const id of ["alice", "bob", "carol"]) await signIn(new Browser(api), id)
    const browser = new Browser(api)
    browser.cookie = api.seedSession({ accounts: ["alice", "carol"], active }, origin).cookie
    return { api, browser }
  }

  test("does not silently reuse an account outside the hosted domain", async () => {
    const { browser } = await seeded("carol")
    // Consent exists, so without hd carol is reused silently.
    expect((await browser.send(authPath())).status).toBe(302)

    const response = await browser.send(authPath({ hd: "example.com" }))
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain("Choose an account")
    expect(html).toContain('data-testid="oauth-mock-account-alice"')
    expect(html).not.toContain('data-testid="oauth-mock-account-carol"')
  })

  test("reuses an active account that belongs to the domain", async () => {
    const { api, browser } = await seeded("alice")
    const response = await browser.send(authPath({ hd: "example.com" }))
    expect(response.status).toBe(302)
    expect(await emailOf(api, location(response).searchParams.get("code") ?? "")).toBe(
      "alice@example.com",
    )
  })

  test("prompt=select_account&hd offers only matching accounts, even under Use another account", async () => {
    const { browser } = await seeded("carol")
    const chooser = await (
      await browser.send(authPath({ prompt: "select_account", hd: "example.com" }))
    ).text()
    expect(chooser).toContain('data-testid="oauth-mock-account-alice"')
    expect(chooser).not.toContain('data-testid="oauth-mock-account-carol"')
    const other = await (
      await browser.send(`/interaction?transaction=${field(chooser, "transaction")}&screen=all`)
    ).text()
    for (const id of ["alice", "bob"])
      expect(other).toContain(`data-testid="oauth-mock-account-${id}"`)
    expect(other).not.toContain('data-testid="oauth-mock-account-carol"')
  })

  test("forcing an outside account is an error and issues no code", async () => {
    const { browser } = await seeded("alice")
    const chooser = await (
      await browser.send(authPath({ prompt: "select_account", hd: "example.com" }))
    ).text()
    const forced = await browser.send("/interaction", {
      transaction: field(chooser, "transaction"),
      action: "select",
      account: "carol",
    })
    expect(forced.status).toBe(400)
    expect(forced.headers.get("location")).toBeNull()
    expect(await forced.text()).toContain("example.com")
  })

  test("hd=* offers only hosted-domain accounts and prompt=none cannot use an outside session", async () => {
    const { browser } = await seeded("carol")
    const star = await (await browser.send(authPath({ hd: "*" }))).text()
    expect(star).toContain('data-testid="oauth-mock-account-alice"')
    expect(star).not.toContain('data-testid="oauth-mock-account-carol"')
    const none = await browser.send(authPath({ hd: "example.com", prompt: "none" }))
    expect(location(none).searchParams.get("error")).toBe("login_required")
  })

  test("the ID token carries the hd claim of the chosen account", async () => {
    const api = make()
    const browser = new Browser(api)
    const code = await signIn(browser, "alice", { hd: "example.com" })
    const token = (await (await exchange(api, code)).json()) as { id_token: string }
    expect(decodeJwt(token.id_token).hd).toBe("example.com")
  })
})

describe("Google /logout", () => {
  test("clears the session so the next request does not silently reuse it", async () => {
    const api = make()
    const browser = new Browser(api)
    await signIn(browser, "alice")
    expect((await browser.send(authPath())).status).toBe(302)
    const staleCookie = browser.cookie

    const out = await browser.send("/logout")
    expect(out.status).toBe(200)
    const cleared = out.headers.getSetCookie().find((c) => c.startsWith("mb_session="))
    expect(cleared).toContain("Max-Age=0")
    expect(browser.cookie).toBe("")

    const after = await browser.send(authPath())
    expect(after.status).toBe(200)
    expect(await after.text()).toContain("Choose an account")
    // The server-side session is gone too: replaying the old cookie does not sign anyone in.
    const replay = await api.fetch(
      new Request(origin + authPath(), { headers: { cookie: staleCookie } }),
    )
    expect(replay.status).toBe(200)
  })

  test("redirects to a continue URL on a registered origin and ignores others", async () => {
    const api = make()
    const browser = new Browser(api)
    await signIn(browser, "alice")
    const registered = await browser.send(
      `/logout?continue=${encodeURIComponent("https://app.test/signed-out")}`,
    )
    expect(registered.status).toBe(302)
    expect(registered.headers.get("location")).toBe("https://app.test/signed-out")
    await signIn(browser, "alice")
    const foreign = await browser.send(
      `/logout?continue=${encodeURIComponent("https://evil.test/phish")}`,
    )
    expect(foreign.status).toBe(200)
    expect(foreign.headers.get("location")).toBeNull()
    const script = await browser.send(
      `/logout?continue=${encodeURIComponent("javascript:alert(1)")}`,
    )
    expect(script.status).toBe(200)
  })

  test("other providers do not expose /logout", async () => {
    expect((await new Browser(make("oidc")).send("/logout")).status).toBe(404)
  })
})

describe("Google Identity Services script", () => {
  type Config = Record<string, unknown>
  type Gis = {
    initCodeClient(config: Config): { requestCode(): void }
    initTokenClient(config: Config): { requestAccessToken(override?: Config): void }
  }
  const gisOf = (window: Record<string, unknown>) =>
    (window.google as { accounts: { oauth2: Gis } }).accounts.oauth2
  type Listener = (event: { source: unknown; origin: string; data: unknown }) => void
  /** Runs the served script against a fake window and records what the page would do. */
  async function page(api: OAuthAPI) {
    const response = await api.fetch(new Request(`${origin}/gsi/client`))
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("javascript")
    const source = await response.text()
    const listeners: Listener[] = []
    const intervals: (() => void)[] = []
    const opened: { url: string; popup: { closed: boolean; close(): void } }[] = []
    const window: Record<string, unknown> = {
      location: { origin: "https://app.test" },
      addEventListener: (type: string, listener: Listener) => {
        if (type === "message") listeners.push(listener)
      },
      removeEventListener: () => {},
      setInterval: (fn: () => void) => intervals.push(fn),
      clearInterval: () => {},
      open: (url: string) => {
        const popup = {
          closed: false,
          close() {
            popup.closed = true
          },
        }
        opened.push({ url, popup })
        return popup
      },
    }
    new Function("window", source)(window)
    const oauth2 = gisOf(window)
    return {
      oauth2,
      opened,
      intervals,
      /** Delivers a message to the opener the way the popup page's postMessage would. */
      post: (source: unknown, data: unknown) => {
        for (const listener of listeners) listener({ source, origin, data })
      },
    }
  }
  /** Drives the popup URL as a browser would, returning the page that posts the result. */
  async function completePopup(api: OAuthAPI, url: string, accountId: string) {
    const browser = new Browser(api)
    const target = new URL(url)
    const first = await browser.send(target.pathname + target.search)
    expect(first.status).toBe(200)
    const transaction = field(await first.text(), "transaction")
    const selected = await browser.send("/interaction", {
      transaction,
      action: "select",
      account: accountId,
    })
    const finished =
      selected.status === 200 && (await selected.clone().text()).includes('value="allow"')
        ? await browser.send("/interaction", { transaction, action: "allow" })
        : selected
    expect(finished.status).toBe(200)
    const message = /data-message="([^"]*)"/.exec(await finished.text())?.[1] ?? ""
    return JSON.parse(
      message
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&"),
    ) as Record<string, string>
  }

  test("initCodeClient opens a select_account popup and calls back with the code", async () => {
    const api = make()
    const gis = await page(api)
    const calls: unknown[] = []
    const codeClient = gis.oauth2.initCodeClient({
      client_id: "app",
      scope: "openid email profile",
      select_account: true,
      state: "xyz",
      callback: (r: unknown) => calls.push(r),
    })
    codeClient.requestCode()
    const popup = gis.opened[0]
    if (!popup) throw new Error("no popup opened")
    const url = new URL(popup.url)
    expect(url.origin + url.pathname).toBe(`${origin}/o/oauth2/v2/auth`)
    expect(url.searchParams.get("prompt")).toBe("select_account")
    expect(url.searchParams.get("client_id")).toBe("app")
    expect(url.searchParams.get("response_type")).toBe("code")
    expect(url.searchParams.get("redirect_uri")).toBe("postmessage")
    expect(url.searchParams.get("scope")).toBe("openid email profile")

    const message = await completePopup(api, popup.url, "alice")
    gis.post(popup.popup, message)
    expect(calls).toHaveLength(1)
    const response = calls[0] as { code: string; scope: string; state: string }
    expect(response.code).toBeTruthy()
    expect(response.scope).toContain("openid")
    expect(response.state).toBe("xyz")
    // The GIS code is redeemed with the magic redirect_uri.
    const redeemed = await exchange(api, response.code, "postmessage")
    expect(redeemed.status).toBe(200)
    expect(decodeJwt(((await redeemed.json()) as { id_token: string }).id_token).email).toBe(
      "alice@example.com",
    )
  })

  test("omits prompt when select_account is false or absent, and maps hint and hosted_domain", async () => {
    const gis = await page(make())
    gis.oauth2
      .initCodeClient?.({
        client_id: "app",
        scope: "openid",
        callback: () => {},
      })
      .requestCode()
    gis.oauth2
      .initCodeClient?.({
        client_id: "app",
        scope: "openid",
        select_account: false,
        hint: "alice@example.com",
        hosted_domain: "example.com",
        callback: () => {},
      })
      .requestCode()
    const [plain, hinted] = gis.opened.map((o) => new URL(o.url).searchParams)
    expect(plain?.has("prompt")).toBe(false)
    expect(hinted?.has("prompt")).toBe(false)
    expect(hinted?.get("login_hint")).toBe("alice@example.com")
    expect(hinted?.get("hd")).toBe("example.com")
  })

  test("closing the popup calls error_callback with popup_closed and never callback", async () => {
    const gis = await page(make())
    const errors: unknown[] = []
    const calls: unknown[] = []
    gis.oauth2
      .initCodeClient?.({
        client_id: "app",
        scope: "openid",
        callback: (r: unknown) => calls.push(r),
        error_callback: (e: unknown) => errors.push(e),
      })
      .requestCode()
    const opened = gis.opened[0]
    if (!opened) throw new Error("no popup opened")
    opened.popup.closed = true
    for (const tick of gis.intervals) tick()
    expect(errors).toEqual([{ type: "popup_closed" }])
    expect(calls).toEqual([])
  })

  test("ignores messages that do not come from its popup", async () => {
    const gis = await page(make())
    const calls: unknown[] = []
    gis.oauth2
      .initCodeClient?.({
        client_id: "app",
        scope: "openid",
        callback: (r: unknown) => calls.push(r),
      })
      .requestCode()
    gis.post({}, { type: "mockingbird:gsi", code: "forged" })
    expect(calls).toEqual([])
  })

  test("reports popup_failed_to_open when the browser blocks the popup", async () => {
    const source = await (await make().fetch(new Request(`${origin}/gsi/client`))).text()
    const blocked: Record<string, unknown> = {
      addEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      open: () => null,
    }
    new Function("window", source)(blocked)
    const oauth2 = gisOf(blocked)
    const errors: unknown[] = []
    oauth2
      .initTokenClient?.({
        client_id: "app",
        scope: "openid",
        callback: () => {},
        error_callback: (e: unknown) => errors.push(e),
      })
      .requestAccessToken()
    expect(errors).toEqual([{ type: "popup_failed_to_open" }])
  })

  test("initTokenClient returns an access token usable at userinfo", async () => {
    const api = make()
    const gis = await page(api)
    const calls: unknown[] = []
    gis.oauth2
      .initTokenClient?.({
        client_id: "app",
        scope: "openid email profile",
        prompt: "consent",
        callback: (r: unknown) => calls.push(r),
      })
      .requestAccessToken()
    const popup = gis.opened[0]
    if (!popup) throw new Error("no popup opened")
    const url = new URL(popup.url)
    expect(url.searchParams.get("response_type")).toBe("token")
    expect(url.searchParams.get("prompt")).toBe("consent")
    expect(url.searchParams.get("redirect_uri")).toBe("postmessage")
    const message = await completePopup(api, popup.url, "alice")
    gis.post(popup.popup, message)
    const response = calls[0] as { access_token: string; expires_in: number; scope: string }
    expect(response.access_token).toBeTruthy()
    expect(response.expires_in).toBe(3600)
    expect(response.scope).toContain("openid")
    const profile = await api.fetch(
      new Request(`${origin}/v1/userinfo`, {
        headers: { authorization: `Bearer ${response.access_token}` },
      }),
    )
    expect(((await profile.json()) as { email: string }).email).toBe("alice@example.com")
  })

  test("the script and popup flow are Google-only", async () => {
    expect((await make("oidc").fetch(new Request(`${origin}/gsi/client`))).status).toBe(404)
    const oidcPopup = await make("oidc").fetch(
      new Request(
        `${origin}/authorize?${new URLSearchParams({ client_id: "app", redirect_uri: "postmessage", response_type: "code", scope: "openid" })}`,
      ),
    )
    expect(oidcPopup.status).toBe(400)
  })
})

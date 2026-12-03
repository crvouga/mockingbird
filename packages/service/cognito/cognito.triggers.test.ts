import { expect, test } from "bun:test"
import { createRuntime } from "./src/runtime.js"

const email = "native@example.test"
const attributes = [{ Name: "email", Value: email }]
const password = "Password1"
const callback = "https://app.example.test/callback"

function setup() {
  const runtime = createRuntime({
    clientId: "client",
    appClients: [{ clientId: "client", callbackUrls: [callback] }],
    users: [{ username: "native", password, confirmed: true, attributes }],
  })
  const request = (path: string, init?: RequestInit) =>
    runtime.fetch(new Request(`http://cognito.test${path}`, init))
  const admin = (path: string, method = "GET", body?: unknown, namespace?: string) =>
    request(`/__admin/${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(namespace ? { "x-mockingbird-namespace": namespace } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const rpc = (target: string, body: object, namespace?: string) =>
    request("/", {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `AWSCognitoIdentityProviderService.${target}`,
        authorization: "AWS4-HMAC-SHA256 Credential=fixture/x",
        ...(namespace ? { "x-mockingbird-namespace": namespace } : {}),
      },
      body: JSON.stringify(body),
    })
  const auth = (username: string, candidate = password) =>
    rpc("InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH",
      AuthParameters: { USERNAME: username, PASSWORD: candidate },
    })
  return { admin, auth, rpc, request }
}

test("PreSignUp rejects native email collisions and can confirm and verify new sign-ups", async () => {
  const { admin, auth, rpc } = setup()
  expect(
    (
      await admin("triggers", "POST", [
        {
          triggerSource: "PreSignUp_SignUp",
          nativeEmailCollision: true,
          decision: "reject",
          message: "Account already exists.",
        },
        {
          triggerSource: "PreSignUp_SignUp",
          clientId: "client",
          decision: "allow",
          autoConfirmUser: true,
          autoVerifyEmail: true,
          autoVerifyPhone: true,
        },
        {
          triggerSource: "PreSignUp_AdminCreateUser",
          decision: "reject",
          message: "Invite blocked.",
        },
      ])
    ).status,
  ).toBe(204)
  const rejected = await rpc("SignUp", {
    Username: "collision",
    Password: password,
    UserAttributes: attributes,
  })
  expect(rejected.status).toBe(400)
  expect(await rejected.json()).toEqual({
    __type: "UserLambdaValidationException",
    message: "PreSignUp failed with error Account already exists..",
  })
  expect((await rpc("AdminGetUser", { Username: "collision" })).status).toBe(400)
  const signup = await rpc("SignUp", {
    Username: "new",
    Password: password,
    UserAttributes: [
      { Name: "email", Value: "new@example.test" },
      { Name: "phone_number", Value: "+12025550123" },
    ],
  })
  expect(await signup.json()).toEqual({ UserSub: expect.any(String), UserConfirmed: true })
  expect(await (await auth("new")).json()).toHaveProperty("AuthenticationResult")
  const signedUp = await (await rpc("AdminGetUser", { Username: "new" })).json()
  expect(signedUp.UserAttributes).toContainEqual({ Name: "email_verified", Value: "true" })
  expect(signedUp.UserAttributes).toContainEqual({ Name: "phone_number_verified", Value: "true" })
  expect(await (await rpc("AdminCreateUser", { Username: "invited" })).json()).toHaveProperty(
    "__type",
    "UserLambdaValidationException",
  )
  expect(await (await admin("trigger-journal")).json()).toEqual([
    { triggerSource: "PreSignUp_SignUp", decision: "reject" },
    { triggerSource: "PreSignUp_SignUp", decision: "allow" },
    { triggerSource: "PreSignUp_AdminCreateUser", decision: "reject" },
  ])
  await admin("triggers", "POST", [
    {
      triggerSource: "PreSignUp_AdminCreateUser",
      decision: "allow",
      autoConfirmUser: true,
      autoVerifyEmail: true,
    },
  ])
  const invited = await (
    await rpc("AdminCreateUser", {
      Username: "invited",
      UserAttributes: [{ Name: "email", Value: "invited@example.test" }],
      MessageAction: "SUPPRESS",
    })
  ).json()
  expect(invited.User.UserStatus).toBe("FORCE_CHANGE_PASSWORD")
  expect(invited.User.Attributes).not.toContainEqual({ Name: "email_verified", Value: "true" })
})

test("hosted first sign-in redirects trigger failures with the original state", async () => {
  const { admin, rpc, request } = setup()
  await admin("triggers", "POST", [
    {
      triggerSource: "PreSignUp_ExternalProvider",
      userAttributes: { email },
      decision: "reject",
      message: "Use Google to sign in.",
    },
  ])
  const url = new URLSearchParams({
    response_type: "code",
    client_id: "client",
    redirect_uri: callback,
    identity_provider: "Google",
    state: "saved state",
  })
  const picker = await request(`/oauth2/authorize?${url}`)
  const transaction = /name="transaction" value="([^"]+)"/.exec(await picker.text())?.[1] ?? ""
  const response = await request("/oauth2/idpresponse", {
    method: "POST",
    body: new URLSearchParams({ transaction, username: "native" }),
  })
  expect(response.headers.get("location")).toBe(
    `${callback}?error=invalid_request&error_description=PreSignUp+failed+with+error+Use+Google+to+sign+in..&state=saved+state`,
  )
  const native = await (await rpc("AdminGetUser", { Username: "native" })).json()
  const sub = native.UserAttributes.find(
    (attribute: { Name: string }) => attribute.Name === "sub",
  ).Value
  expect((await rpc("AdminGetUser", { Username: `Google_${sub}` })).status).toBe(400)
})

test("migration provisions only accepted users and supports completing a password reset", async () => {
  const { admin, auth, rpc } = setup()
  await admin("triggers", "POST", [
    {
      triggerSource: "UserMigration_Authentication",
      decision: "accept",
      password,
      userAttributes: { email: "legacy@example.test", email_verified: "true" },
    },
    {
      triggerSource: "UserMigration_ForgotPassword",
      decision: "accept",
      userAttributes: { email: "reset@example.test", email_verified: "true" },
    },
  ])
  expect(await (await auth("wrong", "WrongPassword1")).json()).toHaveProperty(
    "__type",
    "NotAuthorizedException",
  )
  expect((await rpc("AdminGetUser", { Username: "wrong" })).status).toBe(400)
  expect(await (await auth("legacy")).json()).toHaveProperty("AuthenticationResult")
  expect(await (await rpc("AdminGetUser", { Username: "legacy" })).json()).toHaveProperty(
    "UserStatus",
    "CONFIRMED",
  )
  expect(await (await rpc("ForgotPassword", { Username: "reset" })).json()).toHaveProperty(
    "CodeDeliveryDetails.DeliveryMedium",
    "EMAIL",
  )
  expect(await (await rpc("AdminGetUser", { Username: "reset" })).json()).toHaveProperty(
    "UserStatus",
    "RESET_REQUIRED",
  )
  expect(
    (
      await rpc("ConfirmForgotPassword", {
        Username: "reset",
        ConfirmationCode: "654321",
        Password: password,
      })
    ).status,
  ).toBe(200)
  expect(await (await auth("reset")).json()).toHaveProperty("AuthenticationResult")
  expect(await (await auth("native")).json()).toHaveProperty("AuthenticationResult")
  expect(await (await admin("trigger-journal")).json()).toEqual([
    { triggerSource: "UserMigration_Authentication", decision: "no_match" },
    { triggerSource: "UserMigration_Authentication", decision: "accept" },
    { triggerSource: "UserMigration_ForgotPassword", decision: "accept" },
  ])
})

test("rules validate atomically, are namespace scoped, and clear on delete or reset", async () => {
  const { admin, rpc } = setup()
  const rules = [{ triggerSource: "PreSignUp_SignUp", decision: "reject", message: "Blocked" }]
  expect((await admin("triggers", "POST", rules)).status).toBe(204)
  for (const [field, value] of [
    ["message", 42],
    ["typo", true],
  ] as const) {
    const invalid = await admin("triggers", "POST", [{ ...rules[0], [field]: value }])
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).error.message).toContain(`rules[0].${field}`)
  }
  expect(await (await admin("triggers")).json()).toEqual(rules)
  expect(await (await admin("triggers", "GET", undefined, "beta")).json()).toEqual([])
  expect(
    await (await rpc("SignUp", { Username: "beta-user", Password: password }, "beta")).json(),
  ).toHaveProperty("UserConfirmed", false)
  expect((await admin("triggers", "DELETE")).status).toBe(204)
  expect(
    await (await rpc("SignUp", { Username: "regular", Password: password })).json(),
  ).toHaveProperty("UserConfirmed", false)
  await admin("triggers", "POST", rules)
  await rpc("SignUp", { Username: "blocked", Password: password })
  expect((await admin("reset", "POST")).ok).toBe(true)
  expect(await (await admin("triggers")).json()).toEqual([])
  expect(await (await admin("trigger-journal")).json()).toEqual([])
})

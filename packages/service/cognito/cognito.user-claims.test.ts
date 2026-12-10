import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/runtime.js"

// #966 generated subs are RFC 4122 version-4 UUIDs; #967 ID tokens carry the user's attributes as
// top-level claims; #968 a seeded `sub` attribute is never listed twice.
// Evidence: AWS docs (best guess from vendor docs, not oracle-verified):
// https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-id-token.html
// https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html
const poolId = "us-east-1_fixture"
const clientId = "fixture-client"
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const seededSub = "11111111-2222-4333-8444-555555555555"
const jane = {
  username: "jane",
  password: "Synthetic1",
  confirmed: true,
  attributes: [
    { Name: "email", Value: "jane@example.test" },
    { Name: "email_verified", Value: "true" },
    { Name: "name", Value: "Jane Doe" },
    { Name: "phone_number", Value: "+14155550100" },
    { Name: "phone_number_verified", Value: "false" },
    { Name: "custom:role", Value: "member" },
    // Attributes must never override reserved claims.
    { Name: "custom:iss", Value: "kept" },
  ],
}
const seededWithSub = {
  username: "seeded",
  password: "Synthetic1",
  confirmed: true,
  sub: seededSub,
  attributes: [
    { Name: "sub", Value: seededSub },
    { Name: "email", Value: "seeded@example.test" },
  ],
}
type Runtime = ReturnType<typeof createRuntime>
const setup = () => createRuntime({ poolId, clientId, users: [jane, seededWithSub] })
const call = async (runtime: Runtime, target: string, body: Record<string, unknown>) => {
  const response = await runtime.fetch(
    new Request("http://cognito.test/", {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `AWSCognitoIdentityProviderService.${target}`,
        authorization: "AWS4-HMAC-SHA256 Credential=fixture/x",
      },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, body: await response.json() }
}
const claims = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1] as string, "base64url").toString())
const subs = (attributes: { Name: string; Value?: string }[]) =>
  attributes.filter((attribute) => attribute.Name === "sub")

describe("generated subs (#966)", () => {
  test("SignUp answers a deterministic, unique, version-4 UUID UserSub", async () => {
    const signUp = async (runtime: Runtime, username: string) =>
      (
        await call(runtime, "SignUp", {
          ClientId: clientId,
          Username: username,
          Password: "Synthetic1",
          UserAttributes: [{ Name: "email", Value: `${username}@example.test` }],
        })
      ).body.UserSub as string
    const first = setup()
    const a = await signUp(first, "first")
    const b = await signUp(first, "second")
    expect(a).toMatch(UUID_V4)
    expect(b).toMatch(UUID_V4)
    expect(a).not.toBe(b)
    expect(await signUp(setup(), "first")).toBe(a)
  })
})

describe("ID token attribute claims (#967)", () => {
  test("InitiateAuth and AdminInitiateAuth ID tokens carry standard and custom attributes", async () => {
    const runtime = setup()
    const flows = [
      await call(runtime, "InitiateAuth", {
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: clientId,
        AuthParameters: { USERNAME: "jane", PASSWORD: "Synthetic1" },
      }),
      await call(runtime, "AdminInitiateAuth", {
        UserPoolId: poolId,
        AuthFlow: "ADMIN_USER_PASSWORD_AUTH",
        ClientId: clientId,
        AuthParameters: { USERNAME: "jane", PASSWORD: "Synthetic1" },
      }),
    ]
    for (const { status, body } of flows) {
      expect(status).toBe(200)
      const id = claims(body.AuthenticationResult.IdToken)
      expect(id).toMatchObject({
        email: "jane@example.test",
        email_verified: true,
        name: "Jane Doe",
        phone_number: "+14155550100",
        phone_number_verified: false,
        "custom:role": "member",
        "custom:iss": "kept",
        "cognito:username": "jane",
        aud: clientId,
        token_use: "id",
      })
      expect(id.iss).toBe(`http://cognito.test/${poolId}`)
      // The access token keeps attributes out.
      expect(claims(body.AuthenticationResult.AccessToken).name).toBeUndefined()
    }
  })

  test("refreshed ID tokens carry the attributes, and seeded reserved names never override claims", async () => {
    const runtime = createRuntime({
      poolId,
      clientId,
      users: [
        {
          ...jane,
          attributes: [
            ...jane.attributes,
            { Name: "token_use", Value: "forged" },
            { Name: "cognito:username", Value: "forged" },
            { Name: "aud", Value: "forged" },
            { Name: "exp", Value: "1" },
          ],
        },
      ],
    })
    const signIn = await call(runtime, "InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: clientId,
      AuthParameters: { USERNAME: "jane", PASSWORD: "Synthetic1" },
    })
    const refreshed = await call(runtime, "InitiateAuth", {
      AuthFlow: "REFRESH_TOKEN_AUTH",
      ClientId: clientId,
      AuthParameters: { REFRESH_TOKEN: signIn.body.AuthenticationResult.RefreshToken },
    })
    expect(refreshed.status).toBe(200)
    for (const token of [
      signIn.body.AuthenticationResult.IdToken,
      refreshed.body.AuthenticationResult.IdToken,
    ]) {
      const id = claims(token)
      expect(id).toMatchObject({
        name: "Jane Doe",
        "custom:role": "member",
        token_use: "id",
        "cognito:username": "jane",
        aud: clientId,
      })
      expect(id.exp).toBeGreaterThan(1)
    }
  })
})

describe("a seeded sub attribute is listed once (#968)", () => {
  test("AdminGetUser, ListUsers and GetUser answer exactly one sub", async () => {
    const runtime = setup()
    const admin = await call(runtime, "AdminGetUser", { UserPoolId: poolId, Username: "seeded" })
    expect(subs(admin.body.UserAttributes)).toEqual([{ Name: "sub", Value: seededSub }])
    const list = await call(runtime, "ListUsers", { UserPoolId: poolId })
    const listed = list.body.Users.find((user: { Username: string }) => user.Username === "seeded")
    expect(subs(listed.Attributes)).toEqual([{ Name: "sub", Value: seededSub }])
    const signIn = await call(runtime, "InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: clientId,
      AuthParameters: { USERNAME: "seeded", PASSWORD: "Synthetic1" },
    })
    const self = await call(runtime, "GetUser", {
      AccessToken: signIn.body.AuthenticationResult.AccessToken,
    })
    expect(subs(self.body.UserAttributes)).toEqual([{ Name: "sub", Value: seededSub }])
  })

  test("a seeded sub attribute that disagrees with user.sub is replaced by user.sub", async () => {
    const runtime = createRuntime({
      poolId,
      clientId,
      users: [{ ...seededWithSub, attributes: [{ Name: "sub", Value: "stale" }] }],
    })
    const admin = await call(runtime, "AdminGetUser", { UserPoolId: poolId, Username: "seeded" })
    expect(subs(admin.body.UserAttributes)).toEqual([{ Name: "sub", Value: seededSub }])
  })
})

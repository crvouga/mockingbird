import { CredentialError, loadCredentials } from "@crvouga/mockingbird-credentials"
import { signature } from "../src/auth.js"
import { SinchAPI } from "../src/index.js"

try {
  const { values } = await loadCredentials(
    {
      provider: "sinch",
      fields: {
        SINCH_APPLICATION_KEY: "SINCH_APPLICATION_KEY",
        SINCH_APPLICATION_SECRET: "SINCH_APPLICATION_SECRET",
        SINCH_KEY_ID: "SINCH_KEY_ID",
        SINCH_KEY_SECRET: "SINCH_KEY_SECRET",
      },
    },
    { env: process.env },
  )
  const mock = new SinchAPI({
    settings: {
      applicationKey: values.SINCH_APPLICATION_KEY,
      applicationSecret: values.SINCH_APPLICATION_SECRET,
      keyId: values.SINCH_KEY_ID,
      keySecret: values.SINCH_KEY_SECRET,
    },
  })

  const token = new Request("https://auth.sinch.com/oauth2/token", {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${values.SINCH_KEY_ID}:${values.SINCH_KEY_SECRET}`).toString("base64")}`,
    },
    body: new URLSearchParams({ grant_type: "client_credentials" }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  })
  const statusUrl = new URL(
    `/verification/v1/verifications/reference/${crypto.randomUUID()}`,
    "https://verification.api.sinch.com",
  )
  const now = new Date().toISOString()
  const digest = await signature(
    values.SINCH_APPLICATION_SECRET,
    "GET",
    statusUrl.pathname,
    now,
    "",
    new Uint8Array(),
  )
  const status = new Request(statusUrl, {
    headers: {
      authorization: `Application ${values.SINCH_APPLICATION_KEY}:${digest}`,
      "x-timestamp": now,
    },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  })

  for (const [label, request, expected] of [
    ["client-credentials token", token, 200],
    ["unknown verification reference", status, 404],
  ] as const) {
    const [local, live] = await Promise.all([mock.fetch(request.clone()), fetch(request)])
    if (local.status !== expected || live.status !== expected) {
      throw new Error(
        `${label}: emulator HTTP ${local.status}, vendor HTTP ${live.status}, expected ${expected}`,
      )
    }
    const bodies = await Promise.all([local.json(), live.json()])
    for (const body of bodies) {
      const valid =
        expected === 200
          ? typeof body.access_token === "string" &&
            body.token_type === "Bearer" &&
            typeof body.expires_in === "number"
          : body.errorCode === 40400
      if (!valid) throw new Error(`${label}: response did not match the contract`)
    }
    console.log(`sinch parity: ${label} matched`)
  }
} catch (error) {
  if (error instanceof CredentialError) {
    console.error(`sinch parity: ${error.message}`)
    process.exit(2)
  }
  // Requests and bodies may include credentials. Only report whether the probe passed.
  console.error("sinch parity: read-only vendor comparison failed")
  process.exit(1)
}

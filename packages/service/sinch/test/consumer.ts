import { createHash, createHmac } from "node:crypto"

export const sample = {
  applicationKey: "sinch-app",
  applicationSecret: "c2luY2gtaW5zZWN1cmUtdGVzdC1vbmx5",
  keyId: "sinch-key",
  keySecret: "sinch-test-only",
}
export const START = "/verification/v1/verifications"
export const TOKEN = "/oauth2/token"
export const LOOKUP = "/v2/projects/test-project/lookups"
export const NUMBER = "+12025550123"
export const NOW = Date.parse("2026-01-01T00:00:00Z")

export const startBody = (reference: string, endpoint = NUMBER) => ({
  identity: { type: "number", endpoint },
  method: "sms",
  reference,
  smsOptions: { codeType: "Numeric", expiry: "00:05:00" },
})

export function signedHeaders(
  method: string,
  url: string,
  timestamp: string,
  type = "",
  body = "",
) {
  const canonical = [
    method,
    body ? createHash("md5").update(body).digest("base64") : "",
    type,
    `x-timestamp:${timestamp}`,
    new URL(url).pathname,
  ].join("\n")
  const digest = createHmac("sha256", Buffer.from(sample.applicationSecret, "base64"))
    .update(canonical)
    .digest("base64")
  return {
    "x-timestamp": timestamp,
    authorization: `Application ${sample.applicationKey}:${digest}`,
  }
}

export const basic = () => `Basic ${btoa(`${sample.keyId}:${sample.keySecret}`)}`

export function consumer(
  bases: { verification: string; auth: string; lookup: string },
  send: (request: Request) => Promise<Response> = fetch,
  now = () => NOW,
  headers: HeadersInit = {},
) {
  let token: string | undefined
  const signed = (method: string, path: string, body?: unknown) => {
    const url = `${bases.verification}${path}`
    const text = body === undefined ? undefined : JSON.stringify(body, null, 2)
    const type = text ? "application/json; charset=utf-8" : ""
    return send(
      new Request(url, {
        method,
        headers: {
          ...headers,
          ...signedHeaders(method, url, new Date(now()).toISOString(), type, text),
          ...(type && { "content-type": type }),
        },
        ...(text === undefined ? {} : { body: text }),
      }),
    )
  }
  const authenticate = async () => {
    const response = await send(
      new Request(`${bases.auth}${TOKEN}`, {
        method: "POST",
        headers: { ...headers, authorization: basic() },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      }),
    )
    if (response.ok) token = (await response.clone().json()).access_token
    return response
  }
  return {
    start: (reference: string, number = NUMBER) =>
      signed("POST", START, startBody(reference, number)),
    status: (reference: string) =>
      signed("GET", `${START}/reference/${encodeURIComponent(reference)}`),
    authenticate,
    lookup: async (number = NUMBER) => {
      const lookup = () =>
        send(
          new Request(`${bases.lookup}${LOOKUP}`, {
            method: "POST",
            headers: {
              ...headers,
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ number, features: ["LineType"] }),
          }),
        )
      if (!token) {
        const response = await authenticate()
        if (!response.ok) return response
      }
      const response = await lookup()
      if (response.status !== 401) return response
      token = undefined
      const refreshed = await authenticate()
      return refreshed.ok ? lookup() : refreshed
    },
  }
}

import {
  basicAuth,
  bearerToken,
  fromBase64,
  hmac,
  timingSafeEqual,
  toBase64,
} from "@crvouga/mockingbird-service"
import { md5 } from "@noble/hashes/legacy.js"

export const signature = (
  secret: string,
  method: string,
  path: string,
  timestamp: string,
  contentType: string,
  body: Uint8Array,
): Promise<string> => {
  const digest = body.length === 0 ? "" : toBase64(md5(body))
  return hmac(
    "SHA-256",
    fromBase64(secret),
    [method, digest, contentType, `x-timestamp:${timestamp}`, path].join("\n"),
    "base64",
  )
}

export const applicationAuth = (request: Request) =>
  /^Application ([^:\s]+):([^\s]+)$/i.exec(request.headers.get("authorization") ?? "")

export async function signed(
  request: Request,
  now: number,
  applicationKey: string,
  secret: string,
): Promise<boolean> {
  const auth = applicationAuth(request)
  const timestamp = request.headers.get("x-timestamp") ?? ""
  if (
    !auth?.[2] ||
    auth[1] !== applicationKey ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(timestamp) ||
    !(Math.abs(now - Date.parse(timestamp)) <= 300_000)
  )
    return false
  const expected = await signature(
    secret,
    request.method,
    new URL(request.url).pathname,
    timestamp,
    request.headers.get("content-type") ?? "",
    new Uint8Array(await request.clone().arrayBuffer()),
  )
  return timingSafeEqual(expected, auth[2])
}

export const tokenPrefix = "sinch_"

export function credential(request: Request): string | undefined {
  const bearer = bearerToken(request)
  if (!bearer?.startsWith(tokenPrefix))
    return applicationAuth(request)?.[1] ?? basicAuth(request)?.username
  const encoded = bearer.slice(tokenPrefix.length).split(".")[0]
  try {
    return encoded
      ? new TextDecoder("utf-8", { fatal: true }).decode(fromBase64(encoded))
      : undefined
  } catch {
    return undefined
  }
}

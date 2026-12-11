/** Stripe accepts a secret key as a Bearer token or the username in HTTP Basic auth. */
export const stripeCredential = (request: Request): string | undefined => {
  const authorization = request.headers.get("authorization")
  if (!authorization) return undefined
  const bearer = /^Bearer\s+(\S+)$/i.exec(authorization)
  if (bearer) return bearer[1]
  const basic = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)
  if (!basic?.[1]) return ""
  try {
    const decoded = atob(basic[1])
    const colon = decoded.indexOf(":")
    return colon < 0 ? "" : decoded.slice(0, colon)
  } catch {
    return ""
  }
}

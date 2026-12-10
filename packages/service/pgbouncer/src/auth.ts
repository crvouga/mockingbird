/**
 * Password exchanges: MD5 (`AuthenticationMD5Password`) and SCRAM-SHA-256 (RFC 5802 / RFC 7677,
 * as PostgreSQL uses it, without channel binding), both directions: the proxy verifies clients
 * and logs in to the upstream server.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto"

const md5Hex = (data: Buffer | string): string => createHash("md5").update(data).digest("hex")

/** `"md5" + md5(md5(password + user) + salt)`, the PasswordMessage body for MD5 auth. */
export const md5Password = (user: string, password: string, salt: Uint8Array): string =>
  `md5${md5Hex(Buffer.concat([Buffer.from(md5Hex(password + user)), Buffer.from(salt)]))}`

const hmac = (key: Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest()
const sha256 = (data: Buffer): Buffer => createHash("sha256").update(data).digest()
const xor = (a: Buffer, b: Buffer): Buffer => Buffer.from(a.map((byte, i) => byte ^ (b[i] ?? 0)))

const attributes = (message: string): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const part of message.split(",")) {
    const eq = part.indexOf("=")
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return out
}

const keys = (password: string, salt: Buffer, iterations: number) => {
  const salted = pbkdf2Sync(password.normalize("NFKC"), salt, iterations, 32, "sha256")
  const clientKey = hmac(salted, "Client Key")
  return { clientKey, storedKey: sha256(clientKey), serverKey: hmac(salted, "Server Key") }
}

/** The client side of SCRAM-SHA-256, used to log in to the upstream server. */
export class ScramClient {
  private readonly nonce = randomBytes(18).toString("base64")
  private clientFirstBare = ""
  private serverSignature: Buffer | undefined

  constructor(private readonly password: string) {}

  first(): string {
    this.clientFirstBare = `n=*,r=${this.nonce}`
    return `n,,${this.clientFirstBare}`
  }

  /** Answer the server-first message with the client-final message. */
  final(serverFirst: string): string {
    const attrs = attributes(serverFirst)
    const nonce = attrs.r
    const salt = attrs.s
    const iterations = Number(attrs.i)
    if (!nonce?.startsWith(this.nonce) || salt === undefined || !Number.isInteger(iterations)) {
      throw new Error("invalid SCRAM server-first message")
    }
    const { clientKey, storedKey, serverKey } = keys(
      this.password,
      Buffer.from(salt, "base64"),
      iterations,
    )
    const withoutProof = `c=biws,r=${nonce}`
    const authMessage = `${this.clientFirstBare},${serverFirst},${withoutProof}`
    const proof = xor(clientKey, hmac(storedKey, authMessage)).toString("base64")
    this.serverSignature = hmac(serverKey, authMessage)
    return `${withoutProof},p=${proof}`
  }

  /** Check the server-final message's signature. */
  verify(serverFinal: string): void {
    const signature = attributes(serverFinal).v
    if (signature === undefined || this.serverSignature === undefined) {
      throw new Error("invalid SCRAM server-final message")
    }
    const given = Buffer.from(signature, "base64")
    if (
      given.length !== this.serverSignature.length ||
      !timingSafeEqual(given, this.serverSignature)
    ) {
      throw new Error("SCRAM server signature mismatch")
    }
  }
}

/** The server side of SCRAM-SHA-256, used to verify a connecting client. */
export class ScramServer {
  private clientFirstBare = ""
  private serverFirst = ""
  private nonce = ""
  private readonly salt = randomBytes(16)
  private readonly iterations = 4096

  constructor(private readonly password: string | undefined) {}

  /** Answer client-first with server-first. */
  first(clientFirst: string): string {
    const parts = clientFirst.split(",")
    if (parts.length < 4 || (parts[0] !== "n" && parts[0] !== "y")) {
      throw new Error("malformed SCRAM message")
    }
    this.clientFirstBare = parts.slice(2).join(",")
    const clientNonce = attributes(this.clientFirstBare).r
    if (clientNonce === undefined) throw new Error("malformed SCRAM message")
    this.nonce = `${clientNonce}${randomBytes(18).toString("base64")}`
    this.serverFirst = `r=${this.nonce},s=${this.salt.toString("base64")},i=${this.iterations}`
    return this.serverFirst
  }

  /** Check client-final; returns server-final, or undefined when the proof is wrong. */
  final(clientFinal: string): string | undefined {
    const proofAt = clientFinal.lastIndexOf(",p=")
    if (proofAt < 0) throw new Error("malformed SCRAM message")
    const withoutProof = clientFinal.slice(0, proofAt)
    if (attributes(withoutProof).r !== this.nonce) return undefined
    if (this.password === undefined) return undefined
    const proof = Buffer.from(clientFinal.slice(proofAt + 3), "base64")
    const { storedKey, serverKey } = keys(this.password, this.salt, this.iterations)
    const authMessage = `${this.clientFirstBare},${this.serverFirst},${withoutProof}`
    const clientKey = xor(proof, hmac(storedKey, authMessage))
    const computed = sha256(clientKey)
    if (computed.length !== storedKey.length || !timingSafeEqual(computed, storedKey)) {
      return undefined
    }
    return `v=${hmac(serverKey, authMessage).toString("base64")}`
  }
}

export const randomSalt = (): Uint8Array => new Uint8Array(randomBytes(4))
export const randomInt32 = (): number => randomBytes(4).readInt32BE(0)

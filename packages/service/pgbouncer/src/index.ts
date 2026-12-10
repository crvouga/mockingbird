/**
 * PgBouncer (transaction pooling) emulator. The TCP proxy itself — `createPgBouncerProxy` and
 * `startPgBouncerEmulator` — is in `@crvouga/mockingbird-service-pgbouncer/proxy` (Node and
 * Bun). This entry is the portable part: the PostgreSQL v3 wire codec and the public types.
 */

export {
  CANCEL_REQUEST_CODE,
  errorResponse,
  FrameReader,
  GSSENC_REQUEST_CODE,
  type Message,
  message,
  PROTOCOL_VERSION_3,
  ProtocolError,
  parseFields,
  SSL_REQUEST_CODE,
  type StartupPacket,
  startupMessage,
} from "./protocol.ts"
export type {
  PgBouncerAuthType,
  PgBouncerEmulator,
  PgBouncerFaultPreset,
  PgBouncerOptions,
  PgBouncerProxy,
  PgBouncerStats,
  PgBouncerUpstream,
} from "./proxy.ts"

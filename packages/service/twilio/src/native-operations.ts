import { document } from "./generated/openapi.js"

// Admin operations are documented alongside the vendor API and dispatch through adminRoutes.
export const vendorDocument = {
  ...document,
  paths: Object.fromEntries(
    Object.entries(document.paths ?? {}).filter(([path]) => !path.startsWith("/__admin/")),
  ),
}

export const nativeOperationIds = [
  "FetchPhoneNumber",
  "CreateVerification",
  "FetchVerification",
  "UpdateVerification",
  "CreateVerificationCheck",
  "ListMessages",
  "CreateMessage",
  "FetchMessage",
  "FetchRecordingMedia",
  "FetchRecording",
  "DeleteRecording",
] as const
export type NativeOperationId = (typeof nativeOperationIds)[number]

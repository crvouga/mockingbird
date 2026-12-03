# Sinch SMS Verification and Number Lookup — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **4**
- supported by the emulator: **4**
- parity enabled: **4**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `StartVerification` | `POST /verification/v1/verifications` | ✅ supported | ⚠️ unsafe (opt-in) | Callback failure HTTP mapping is a best guess with no live oracle verification. Start can send a real SMS. |
| `VerificationStatusByReference` | `GET /verification/v1/verifications/reference/{reference}` | ✅ supported | ✅ | Uses the published status enum. Signature failures use an emulator-specific 403 mapping. |
| `IssueToken` | `POST /oauth2/token` | ✅ supported | ✅ | Token lifetime and invalid grant response are best guesses with no live oracle verification. |
| `LookupNumber` | `POST /v2/projects/{projectId}/lookups` | ✅ supported | ⚠️ unsafe (opt-in) | Country dialing code from vendor prose. Line fixtures and errors are best guesses with no live oracle verification. |

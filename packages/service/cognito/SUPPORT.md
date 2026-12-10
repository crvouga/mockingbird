# Amazon Cognito Identity Provider (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **11**
- supported by the emulator: **11**
- parity enabled: **1**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `CognitoRpc` | `POST /` | ✅ supported | ⚠️ unsafe (opt-in) | PreSignUp and UserMigration rule outcomes are a best guess from AWS docs, not oracle-verified. ID tokens carry the user's standard and custom:* attributes as claims (email_verified/phone_number_verified as booleans) and generated subs are UUID v4, from the AWS ID-token docs, not oracle-verified. |
| `Discovery` | `GET /{poolId}/.well-known/openid-configuration` | ✅ supported | ❌ disabled | Namespace-scoped local issuer metadata with configured public origin/prefix. |
| `Jwks` | `GET /{poolId}/.well-known/jwks.json` | ✅ supported | ❌ disabled | Namespace-scoped RS256 keys; one key signs ID tokens and another signs access tokens as in Cognito; portable snapshots retain the current pair and two prior pairs. |
| `HostedAuthorize` | `GET /oauth2/authorize` | ✅ supported | ❌ disabled | Best guess from the Cognito docs, not oracle-verified (only Classic stripping prompt before the IdP redirect is oracle-observed); browser redirect flow with an emulator-rendered account picker. |
| `HostedLogin` | `GET /login` | ✅ supported | ❌ disabled | Best guess from the Cognito docs, not oracle-verified; an alias of /oauth2/authorize. |
| `HostedLogout` | `GET /logout` | ✅ supported | ❌ disabled | Best guess from the Cognito docs, not oracle-verified; the SSO cookie name and attributes are a guess. |
| `HostedIdpCallback` | `GET /oauth2/idpresponse` | ✅ supported | ❌ disabled | Best guess from the Cognito docs, not oracle-verified; Cognito's own callback is not publicly specified. |
| `HostedIdpResponse` | `POST /oauth2/idpresponse` | ✅ supported | ❌ disabled | Emulator-only stand-in for the provider callback; best guess, not oracle-verified. |
| `HostedToken` | `POST /oauth2/token` | ✅ supported | ❌ disabled | Best guess from the Cognito docs, not oracle-verified; client_credentials is not modelled (unsupported_grant_type). |
| `HostedTokenPreflight` | `OPTIONS /oauth2/token` | ✅ supported | ❌ disabled | CORS preflight. |
| `HostedError` | `GET /error` | ✅ supported | ❌ disabled | Static error page. |

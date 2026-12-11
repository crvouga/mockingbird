# Mockingbird OAuth & Social Login — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **34**
- supported by the emulator: **34**
- parity enabled: **4**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `Discovery` | `GET /.well-known/openid-configuration` | ✅ supported | ✅ | Google, Apple and Microsoft discovery metadata is checked against their public live endpoints by scripts/parity.ts. |
| `Jwks` | `GET /jwks` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `Authorize` | `GET /authorize` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. Missing or empty response_type returns invalid_request after callback validation (RFC 6749); documentation-based best guess, not oracle-verified. |
| `InteractionPage` | `GET /interaction` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. The pages carry the documented oauth-emulator-* data-testid hooks (README, "Test hooks on the interaction pages"). |
| `Interact` | `POST /interaction` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. The pages carry the documented oauth-emulator-* data-testid hooks (README, "Test hooks on the interaction pages"). |
| `Token` | `POST /token` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. Missing or empty grant_type returns invalid_request; failed Basic authentication includes a Basic challenge. Empty profile claims are omitted, and Google ID tokens include azp=client_id. Documentation-based best guesses, not oracle-verified; see README, Protocol error and claim fidelity. |
| `UserInfo` | `GET /userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. Empty profile claims are omitted per OIDC Core 1.0; documentation-based best guess, not oracle-verified. |
| `UserInfoPost` | `POST /userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. Empty profile claims are omitted per OIDC Core 1.0; documentation-based best guess, not oracle-verified. |
| `Revoke` | `POST /revoke` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. Failed Basic authentication includes a Basic challenge (RFC 6749 and RFC 7009); documentation-based best guess, not oracle-verified. |
| `GoogleAuthorize` | `GET /o/oauth2/v2/auth` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. Google's strict prompt validation, multi-account session jar, hd filtering and the GIS postmessage popup are documentation-based (no live oracle); the unverified choices are listed in README, Google profile fidelity. |
| `GoogleLegacyAuthorize` | `GET /o/oauth2/auth` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `AppleAuthorize` | `GET /auth/authorize` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `AppleToken` | `POST /auth/token` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `AppleKeys` | `GET /auth/keys` | ✅ supported | ✅ | Apple's public signing-key contract is checked by scripts/parity.ts. |
| `GoogleKeys` | `GET /oauth2/v3/certs` | ✅ supported | ✅ | Google's public signing-key contract is checked by scripts/parity.ts. |
| `GoogleUserInfo` | `GET /v1/userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GoogleUserInfoPost` | `POST /v1/userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GoogleV3UserInfo` | `GET /oauth2/v3/userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GoogleV3UserInfoPost` | `POST /oauth2/v3/userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `AppleRevoke` | `POST /auth/revoke` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `MicrosoftAuthorize` | `GET /oauth2/v2.0/authorize` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `MicrosoftToken` | `POST /oauth2/v2.0/token` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `MicrosoftKeys` | `GET /discovery/v2.0/keys` | ✅ supported | ✅ | Microsoft's public signing-key contract is checked by scripts/parity.ts. |
| `MicrosoftUserInfo` | `GET /oidc/userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `MicrosoftUserInfoPost` | `POST /oidc/userinfo` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GitHubAuthorize` | `GET /login/oauth/authorize` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GitHubToken` | `POST /login/oauth/access_token` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GitHubUser` | `GET /user` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GitHubUserPost` | `POST /user` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GitHubEmails` | `GET /user/emails` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GitHubEmailsPost` | `POST /user/emails` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |
| `GoogleLogout` | `GET /logout` | ✅ supported | ❌ disabled | Documentation-based only (Google OpenID Connect and Google Identity Services references); there is no live oracle for interactive Google flows. Covered by protocol tests. |
| `GoogleGsiClient` | `GET /gsi/client` | ✅ supported | ❌ disabled | Documentation-based only (Google OpenID Connect and Google Identity Services references); there is no live oracle for interactive Google flows. Covered by protocol tests. |
| `Welcome` | `GET /` | ✅ supported | ❌ disabled | Interactive OAuth transactions are exercised by protocol and independent JOSE tests. |

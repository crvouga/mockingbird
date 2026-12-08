# @crvouga/mockingbird-service-cognito

> Local emulators. Real API contracts. Part of [Mockingbird](https://github.com/crvouga/mockingbird).

Stateful local emulator of Amazon Cognito User Pools for the AWS SDK and `amazon-cognito-identity-js`. It implements the authentication, user administration, group, federation (including the hosted UI's `/oauth2/authorize` and `/oauth2/token`), recovery, JWT, discovery, and JWKS surface the consumer app uses without contacting AWS.

## Install

```bash
npm install -D @crvouga/mockingbird-service-cognito
```

ESM only. Node 22+ or Bun 1.2+.

## Usage

Point `COGNITO_ENDPOINT` or the AWS SDK `endpoint` option at the served emulator. Fixture SigV4 credentials are accepted for admin operations. Public user-pool operations work without IAM credentials, matching Cognito's client-facing API.

```ts
import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider"
import { createServer } from "@crvouga/mockingbird-service-cognito/server"

// Test setup: seed the emulator and point the AWS SDK client your application uses at it.
const emulator = await createServer({
  poolId: "us-east-1_mockingbird",
  clientId: "mockingbird-client",
  users: [
    {
      username: "ada@example.test",
      password: "Password1",
      confirmed: true,
      attributes: [{ Name: "email", Value: "ada@example.test" }],
    },
  ],
})
const cognito = new CognitoIdentityProviderClient({
  endpoint: emulator.url,
  region: "us-east-1",
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})

// Application code: ordinary SDK calls.
const { AuthenticationResult } = await cognito.send(
  new InitiateAuthCommand({
    AuthFlow: "USER_PASSWORD_AUTH",
    ClientId: "mockingbird-client",
    AuthParameters: { USERNAME: "ada@example.test", PASSWORD: "Password1" },
  }),
)
// AuthenticationResult: { AccessToken, IdToken, RefreshToken, ExpiresIn, TokenType }

await emulator.close() // after the test
```

`createServer()` from `./server` is the Node adapter; `createRuntime()` takes the same options in process. The CLI is `npx mockingbird-cognito serve --port 8811 --pool-id us-east-1_mockingbird --client-id mockingbird-client`.

### AWS JSON operations

`POST /` dispatches by `X-Amz-Target` and supports SignUp, ConfirmSignUp, ResendConfirmationCode, InitiateAuth and AdminInitiateAuth (`USER_PASSWORD_AUTH` / `ADMIN_USER_PASSWORD_AUTH`, `USER_SRP_AUTH`, `REFRESH_TOKEN_AUTH`), RespondToAuthChallenge and AdminRespondToAuthChallenge (`PASSWORD_VERIFIER`, `NEW_PASSWORD_REQUIRED`), GetTokensFromRefreshToken, ForgotPassword, ConfirmForgotPassword, ChangePassword, GetUser, UpdateUserAttributes, VerifyUserAttribute, DeleteUser, GlobalSignOut, RevokeToken, AdminCreateUser, AdminSetUserPassword, AdminResetUserPassword, AdminConfirmSignUp, AdminGetUser, AdminUpdateUserAttributes, AdminDeleteUserAttributes, AdminDisableUser, AdminEnableUser, AdminDeleteUser, ListUsers, AdminLinkProviderForUser, CreateGroup, GetGroup, ListGroups, DeleteGroup, AdminAddUserToGroup, AdminRemoveUserFromGroup, AdminListGroupsForUser, ListUsersInGroup, DescribeUserPool, DescribeUserPoolClient, AdminUserGlobalSignOut, CreateUserPoolDomain, UpdateUserPoolDomain, DeleteUserPoolDomain, DescribeUserPoolDomain, CreateManagedLoginBranding, DescribeManagedLoginBrandingByClient and DeleteManagedLoginBranding. Any other target answers `UnknownOperationException`.

Responses contain SDK-consumed Cognito fields and AWS-shaped exceptions (`__type`, `message`, HTTP status, `x-amzn-requestid`). Tokens are RS256 JWTs with Cognito issuer, subject, `token_use`, timestamps and groups. The ID token adds `aud`, `cognito:username`, email and linked identities; the access token adds `client_id`, `username` and `scope`, and no user attributes, as Cognito does. Discovery and JWKS are at `/<poolId>/.well-known/openid-configuration` and `/<poolId>/.well-known/jwks.json`.

### Users, sign-in and validation (best guess, not oracle-verified)

No live user pool backs the parity harness, so these rules come from the [API reference](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/Welcome.html) (each operation's request, response and Errors sections), the [user-pool attributes guide](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html), the [user existence errors guide](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pool-managing-errors.html) and `amazon-cognito-identity-js`'s SRP client. They are a **best guess, not oracle-verified**.

- **Pool and client.** A `UserPoolId` other than the configured `poolId` answers `ResourceNotFoundException` (`User pool <id> does not exist.`), and a `ClientId` that is neither the default `clientId` nor a registered `appClients` entry answers `ResourceNotFoundException` (`User pool client <id> does not exist.`). Register every client id your application sends. A request that omits either falls back to the configured pool and default client. ListUsers, ListUsersInGroup, the group operations, DescribeUserPool and DescribeUserPoolClient need IAM credentials, like the `Admin*` operations.
- **Usernames.** Any `Username` parameter accepts the username, the user's `sub`, or a sign-in alias (`email`, plus `phone_number` when it is a username attribute). Usernames and aliases match case-insensitively (`usernameCaseSensitive: false`, the console default); pass `usernameCaseSensitive: true` for a case-sensitive pool. With `usernameAttributes: ["email"]` (and/or `"phone_number"`), SignUp and AdminCreateUser take an email (or E.164 phone) as `Username`, store it as that attribute, and generate the username, which is the `sub`; `Username` in responses and `cognito:username` / `username` in tokens are then the sub. A `Username` that is not an email in such a pool answers `InvalidParameterException` `Username should be an email.`
- **Attributes.** A malformed `email` (or `phone_number`) attribute answers `InvalidParameterException` `Invalid email address format.`. Emails are unique in the pool: creating a user whose username or email another user holds answers `UsernameExistsException`, and AdminUpdateUserAttributes or UpdateUserAttributes setting one answers `AliasExistsException`. UpdateUserAttributes that changes the caller's own `email` or `phone_number` marks it unverified and sends a verification code (`123456`, trigger `UpdateUserAttributes`), which VerifyUserAttribute accepts. Every change moves `UserLastModifiedDate`.
- **ListUsers.** `Filter` takes `attribute = "value"` or `attribute ^= "value"` on `username`, `email`, `phone_number`, `name`, `given_name`, `family_name`, `preferred_username`, `cognito:user_status`, `status` (`Enabled`/`Disabled`) or `sub`; values match exactly (usernames under the pool's case rule). Another attribute or a malformed filter answers `InvalidParameterException`. `AttributesToGet` limits the returned attributes (`[]` returns none). `Limit` must be 0–60 (0 means 60), and a `PaginationToken` the emulator did not issue answers `InvalidParameterException`.
- **AdminGetUser** returns `UserAttributes`; ListUsers, ListUsersInGroup and AdminCreateUser return `Attributes`, as in Cognito.
- **Sign-in.** `USER_SRP_AUTH` (the default flow of `amazon-cognito-identity-js`'s `authenticateUser`) answers the `PASSWORD_VERIFIER` challenge and RespondToAuthChallenge checks the SRP-6a password claim. After the password checks out, a disabled user gets `NotAuthorizedException` `User is disabled.`, a `RESET_REQUIRED` user `PasswordResetRequiredException`, a `FORCE_CHANGE_PASSWORD` user the `NEW_PASSWORD_REQUIRED` challenge (with `userAttributes`), and an unconfirmed user `UserNotConfirmedException`. AdminInitiateAuth takes `ADMIN_USER_PASSWORD_AUTH` (or `ADMIN_NO_SRP_AUTH`), `USER_SRP_AUTH` and `REFRESH_TOKEN_AUTH`; the other operation's password flow answers `Initiate Auth method not supported.`. `CUSTOM_AUTH` and `USER_AUTH` are **not modelled** and answer `InvalidParameterException` `AuthFlow <flow> is not supported by the Mockingbird Cognito emulator.` (an emulator limitation, not a Cognito error). GetTokensFromRefreshToken returns new access and ID tokens without a new refresh token (refresh-token rotation is not modelled).
- **Confirmation.** ConfirmSignUp and AdminConfirmSignUp for a user that is not `UNCONFIRMED` answer `NotAuthorizedException` `User cannot be confirmed. Current status is <status>`; ResendConfirmationCode answers `InvalidParameterException` `User is already confirmed.`
- **PreventUserExistenceErrors.** Set `preventUserExistenceErrors: true` on an app client (`appClients` or `POST /__admin/app-clients`) for Cognito's `ENABLED` setting: ForgotPassword and ResendConfirmationCode for an unknown user answer a simulated `CodeDeliveryDetails` (masked email destination, nothing delivered), and ConfirmSignUp / ConfirmForgotPassword answer `CodeMismatchException`. Without it (Cognito's `LEGACY`) they answer `UserNotFoundException`.
- **Sign-out and revocation.** GlobalSignOut and AdminUserGlobalSignOut revoke all of the user's tokens. RevokeToken revokes a refresh token and every access token issued with it (or refreshed from it); an access token answers `UnsupportedTokenTypeException`, a refresh token of another client `UnauthorizedException`, and an unknown token succeeds. AdminDisableUser revokes the user's tokens.
- **Groups.** CreateGroup creates a group (`GroupExistsException` if it exists); AdminAddUserToGroup, AdminRemoveUserFromGroup, GetGroup, DeleteGroup and ListUsersInGroup answer `ResourceNotFoundException` `Group not found.` for one that does not. Groups named in seeded users' `groups` exist from the start.
- **AdminResetUserPassword** sets `RESET_REQUIRED` and sends a reset code (`654321`, trigger `ForgotPassword`); ConfirmForgotPassword with it sets the new password and `CONFIRMED`.
- **DescribeUserPool / DescribeUserPoolClient** describe the emulator's pool (username attributes, case sensitivity, the fixed password policy) and a registered client (callback URLs, providers, scopes, `PreventUserExistenceErrors`, and its secret if it has one).

### Hosted UI: `/oauth2/authorize` and `/oauth2/token` (best guess, not oracle-verified)

The hosted-UI domain is the emulator's own origin (plus the `/__admin/ns/<name>` prefix for a non-default namespace), and discovery advertises it as `authorization_endpoint` / `token_endpoint`. Behaviour follows the Cognito developer guide ([authorization endpoint](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html), [token endpoint](https://docs.aws.amazon.com/cognito/latest/developerguide/token-endpoint.html), [ID token claims](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-id-token.html)). No live user pool backs the parity harness, so everything here is a **best guess, not oracle-verified**.

- **App clients.** `appClients: [{ clientId, callbackUrls, clientSecret?, identityProviders?, scopes?, preventUserExistenceErrors?, logoutUrls?, allowedOAuthFlows? }]` (runtime option, or `fixtures.appClients` in a fleet entry), or `POST /__admin/app-clients` at runtime (`GET` lists them; secrets are never returned). The default `clientId` exists with no callback URLs, so register the app's `redirect_uri` before using the hosted UI. `identityProviders` omitted allows every provider name; `scopes` omitted allows the five system scopes. Requested scopes the client does not allow are ignored, and no `scope` grants all allowed ones.
- **`GET /oauth2/authorize`** with `response_type=code`, `client_id`, `redirect_uri`, `state`, `scope`, `nonce`, `identity_provider` (`Google`, `SignInWithApple`, `Facebook`, `LoginWithAmazon`, an OIDC/SAML name, or `COGNITO`/absent), and optional PKCE (`code_challenge_method=S256` only). It renders an account picker of the pool's own users in place of the provider's sign-in page; choosing one posts to `/oauth2/idpresponse` and redirects to `redirect_uri?code=…&state=…`. Codes are single use and expire after five minutes.
- **Federation.** The picked user stands in for the provider account; its provider subject is the subject it is already linked under for that provider, otherwise its `sub`. A native user linked to that subject with `AdminLinkProviderForUser` signs in as itself. Otherwise the first sign-in creates the user `<Provider>_<subject>` (status `EXTERNAL_PROVIDER`, the picked user's attributes copied, an `identities` claim `{userId, providerName, providerType, issuer: null, primary: "true", dateCreated}`); later sign-ins reuse it. Federated users cannot use `USER_PASSWORD_AUTH`. With `identity_provider=COGNITO` (or absent) the picked native user signs in directly, standing in for the username/password page.
- **`POST /oauth2/token`** (form body; `client_secret_basic` or `client_secret_post` when the client has a secret): `authorization_code` returns `access_token`, `id_token` (when `openid` was granted), `refresh_token`, `token_type: "Bearer"`, `expires_in: 3600`; `refresh_token` returns new ID and access tokens without a refresh token. Tokens are signed by the pool's keys with the pool's `iss`; the access token's `scope` is the granted scope and the ID token carries the `nonce`. The refresh token is an ordinary pool refresh token: `InitiateAuth` `REFRESH_TOKEN_AUTH` accepts it (keeping its scopes), and the token endpoint accepts refresh tokens from API sign-ins. Every answer carries `Access-Control-Allow-Origin: *` and `OPTIONS` answers the CORS preflight, as the docs describe.
- **Errors.** An unknown `client_id` or unregistered `redirect_uri` redirects to the hosted UI's `/error?error=invalid_client|redirect_mismatch&client_id=…` page (HTTP 400 HTML), since there is no trusted place to send them. With a valid client and callback, a missing `response_type`, a `code_challenge` without `code_challenge_method`, or a method other than `S256` returns `redirect_uri?error=invalid_request&state=…`; an `identity_provider` the client does not support returns `error=invalid_request` with `Login option is not available. Please try another one`; Cancel on the picker returns `error=access_denied`. The token endpoint answers HTTP 400 `{"error": …}`: `invalid_client` (unknown client or wrong secret), `invalid_grant` (unknown, expired, reused or other-client code; wrong `code_verifier`; revoked, expired or other-client refresh token), `unauthorized_client` with `error_description: "invalid_redirect"` (`redirect_uri` differs from the authorization request, as the token-endpoint docs say), `invalid_request` (missing `code`, `redirect_uri` or `refresh_token`), and `unsupported_grant_type`.
- **Not modelled (explicit errors).** `idp_identifier` returns `error=invalid_request`, and `grant_type=client_credentials` returns `unsupported_grant_type` with a description saying the emulator does not model it. Managed-login branding assets and settings (stored and echoed, never rendered), `login_hint`, `/oauth2/userInfo`, real redirects to Apple/Facebook/Amazon (configure an upstream, below, or keep the picker), and attribute mapping beyond copying the picked or upstream user's claims are not modelled.
- **Implicit grant.** An app client whose `allowedOAuthFlows` includes `"implicit"` (default `["code"]`) accepts `response_type=token`; one that does not answers `error=unauthorized_client` (and an `implicit`-only client refuses `response_type=code` the same way). The sign-in redirects to `redirect_uri#id_token=…&access_token=…&token_type=Bearer&expires_in=3600&state=…` (no refresh token; `id_token` only when `openid` was granted). The docs' example spells `token_type=bearer`; this emulator answers `Bearer`, like the token endpoint. Best guess, not oracle-verified.
- **Headless control.** `POST /__admin/hosted-ui/next-account {"username":"…"}` makes the next `/oauth2/authorize` in that namespace pick that user and redirect at once, so a test completes the flow with plain `fetch`. The pick is consumed by one authorization.

### Managed login v2, upstream federation, SSO session and `/logout` (#957)

**Evidence.** Exactly one behaviour here is oracle-observed: on the Classic hosted UI (domain `ManagedLoginVersion` 1) `prompt` is **stripped** before the redirect to the upstream identity provider. Everything else below is a **best guess, not oracle-verified**, taken from the [authorization endpoint](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html), [logout endpoint](https://docs.aws.amazon.com/cognito/latest/developerguide/logout-endpoint.html) and [managed login branding](https://docs.aws.amazon.com/cognito/latest/developerguide/managed-login-branding.html) pages and the API reference for the domain and branding operations. In particular the cookie name and attributes, the missing-branding error shape, the upstream callback's error mapping and every default noted below are guesses.

- **Domain version.** `CreateUserPoolDomain` / `UpdateUserPoolDomain` take `ManagedLoginVersion` 1 (Classic hosted UI, the default) or 2 (managed login); `DescribeUserPoolDomain` returns it in `DomainDescription` (`{}` for an unknown domain, as Cognito does) and `DeleteUserPoolDomain` removes it. The emulator serves every domain at its own origin, so it models **one domain per pool**: a second `CreateUserPoolDomain` answers `InvalidParameterException` and changes nothing. The pool's domain decides the hosted-UI version; without a domain the runtime option `managedLoginVersion` (or `fixtures.managedLoginVersion`, or `POST /__admin/hosted-ui/settings {"managedLoginVersion": 2}`) does, default 1.
- **Branding.** `CreateManagedLoginBranding` (`UserPoolId`, `ClientId`, `UseCognitoProvidedValues` or `Settings`/`Assets`), `DescribeManagedLoginBrandingByClient` and `DeleteManagedLoginBranding` keep one branding per client (`ManagedLoginBrandingExistsException`, `ResourceNotFoundException`); `UseCognitoProvidedValues: true` with `Settings` or `Assets` is `InvalidParameterException`, and with neither it defaults to true. Settings and assets are stored and echoed, never rendered. Like `DescribeUserPool` these operations need IAM credentials.
- **Missing branding.** On a managed login (v2) pool, the Cognito-rendered login page (`/oauth2/authorize` or `/login` without `identity_provider`, or with a provider that has no upstream) for a client with no branding answers HTTP 400 with the hosted `/error`-style page `managed_login_branding_missing: Managed login is on, but app client <id> has no managed login branding…`, and changes no state. A federated redirect to an upstream and a silent SSO answer need no login page, so they do not need branding.
- **`prompt`.** Per the docs `prompt` exists on managed login only, so on v1 it is ignored entirely. On v2 it takes `none`, `login`, `consent` and `select_account`, space-delimited; an unknown value (or `none` combined with another) redirects to `redirect_uri` with `error=invalid_request`. `consent` and `select_account` have no effect on local sign-in. Redirects to an upstream provider forward every value **except `none`** (v2) and none at all (v1, oracle-observed).
- **Upstream OAuth federation.** `upstreamProviders: { Google: { authorizeUrl, tokenUrl, userinfoUrl?, clientId, clientSecret, scopes? } }` (runtime option, `fixtures.upstreamProviders`, or `POST /__admin/hosted-ui/settings`; `GET` redacts the secret) makes `identity_provider=Google` redirect (302) to `authorizeUrl` with `client_id` (the upstream's), `response_type=code`, `redirect_uri=<hosted UI>/oauth2/idpresponse`, `scope` (`openid email profile` unless `scopes`), `state` (an emulator transaction) and the forwarded `prompt`. The provider then calls `GET /oauth2/idpresponse?code=…&state=…`; the emulator POSTs `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id` and `client_secret` to `tokenUrl`, reads the account from `userinfoUrl` (Bearer upstream access token) or, without one, the unverified `id_token` payload, signs in the federated user exactly as the picker does (`<Provider>_<sub>`, `AdminLinkProviderForUser` links, PreSignUp rules; `email`, `email_verified`, `name`, `given_name`, `family_name`, `picture` and `phone_number` claims are copied), sets the SSO cookie, and redirects to `redirect_uri?code=…&state=…`. The `state` is single use. A provider `error=access_denied` redirects to the app with `error=access_denied`, any other provider error or a failed exchange with `error=invalid_request` and `Unable to sign in with <Provider>`, always with the original `state`, no cookie and no user created; an unknown or reused `state` answers a 400 page. A picker form post cannot complete an upstream transaction. `upstreamFetch` (runtime option) replaces the global `fetch` for these two outbound calls, so a test fakes the provider in process. A provider with no configured upstream keeps the local account picker unchanged, and the headless `next-account` pick applies to the picker only.
- **SSO session.** Every successful hosted sign-in (picker or upstream) starts a session of one hour on the namespace clock and sets `cognito=<id>; Max-Age=3600; Path=<hosted-UI path>; HttpOnly; SameSite=Lax` (plus `Secure` on an https base); the cookie name and attributes are a guess. A new sign-in replaces the request's old session. A later `/oauth2/authorize` that carries the cookie skips the sign-in and answers at once with a code (or the implicit fragment) and no new cookie; `prompt=none` without a valid cookie redirects to `redirect_uri?error=login_required&state=…`; on v2 `prompt=login` ignores the cookie and signs in again (the upstream gets `prompt=login`). Expired, unknown, logged-out or disabled-user sessions do not count. Sessions are namespace state: reset, snapshots and branches cover them.
- **`GET /logout`.** `client_id` plus `logout_uri` clears the session and cookie (`Max-Age=0`, expired `Expires`) and redirects (302) to `logout_uri`; `client_id` plus `redirect_uri` and `response_type` redirects to `/login?client_id=…&response_type=…&redirect_uri=…&scope=…` (`scope` defaults to the client's scopes; `state` and `nonce` pass through) instead, which `/login` serves like `/oauth2/authorize`. `logout_uri` wins when both are given. A client with `logoutUrls` accepts only those URLs; a client without any accepts any absolute URL except `javascript:`, `data:`, `vbscript:` and `file:` (an emulator leniency; Cognito requires registered sign-out URLs). An unknown client, unregistered `logout_uri` or `redirect_uri`, or neither of them redirects to `/error?error=invalid_client|redirect_mismatch|invalid_request&client_id=…` (HTTP 400 page) without clearing anything. Issued tokens stay valid, as the docs say; the upstream provider's own session is untouched.
- **Fixtures and controls.** App clients take `logoutUrls` and `allowedOAuthFlows` (`"code"`, `"implicit"`; `client_credentials` is refused at validation) in `appClients`, `POST /__admin/app-clients` and fixtures; `DescribeUserPoolClient` returns `LogoutURLs`, `AllowedOAuthFlows` and `AllowedOAuthFlowsUserPoolClient`. `GET /__admin/hosted-ui/settings` reads the effective `managedLoginVersion`, the redacted `upstreamProviders` and the domains; `POST` replaces `managedLoginVersion` and/or `upstreamProviders` for the namespace until reset.

### Admin and deterministic controls

- `GET/POST /__admin/users` lists redacted users or seeds one. Passwords and tokens are never returned.
- `GET /__admin/codes?username=…` returns a user's current confirmation/reset codes; without `username` it is a 400.
- `GET /__admin/outbox` lists every message Cognito delivered, oldest first (filters `to`, `since`, `limit`, `channel` = `email`/`sms`, `trigger`, `username`; `GET /__admin/outbox/:id` reads one). SignUp, ResendConfirmationCode and ForgotPassword send Cognito's default verification message (`no-reply@verificationemail.com`, subject `Your verification code`, body `Your verification code is <code>.`) to the user's `email`, or by SMS to `phone_number` when the user has no email, and `CodeDeliveryDetails` names that medium. AdminCreateUser sends the default invitation (`Your username is <username> and temporary password is <password>.`) over `DesiredDeliveryMediums` (SMS by default, email for a user without `phone_number`) unless `MessageAction` is `SUPPRESS`. Each entry has `to`, `channel`, `deliveryMedium`, `attributeName`, `username`, `trigger`, `code`, `from`, `subject`, `body` and `createdAt`. Custom message templates are not modelled. Run the [notifications harness](../../notifications/README.md) against the pool to see these on a phone and webmail screen and finish sign-up from there.
- `POST /__admin/sessions/revoke {"username":"…"}` invalidates access and refresh sessions.
- `POST /__admin/hosted-ui/next-account {"username":"…"}` picks the hosted UI's next account; `GET/POST /__admin/app-clients` lists or registers hosted-UI app clients.
- `POST /__admin/keys/rotate {"retainPrevious":true}` rotates signing keys and retains at most two prior keys. As in Cognito, ID and access tokens are signed with different keys, so the JWKS lists one key of each kind per generation and rotation replaces both (the response names them `kid` and `accessKid`). Every new key receives a fresh random UUID `kid`, independently of the virtual clock. Reset starts a fresh key ring.
- Fault presets: `throttled`, `unavailable`.

The shared runtime supplies reset, clock, snapshots, journals, metrics, faults, branches, and namespace isolation. Select namespaces through `x-mockingbird-namespace`, `/__admin/ns/<name>`, or SigV4 access-key mappings.

### Fleet fixtures and public identity endpoints

Use `fixtures: { users: [...] }` in a fleet service entry, or `options: { fixtures: "./synthetic-users.json" }` for an explicit JSON file containing the same object. The standalone CLI accepts `--fixtures ./synthetic-users.json`. Each user requires `username` and `password`; optional `sub`, `confirmed`, `enabled`, `status`, `createdAt`, attributes, groups, linked identities and inspection codes match the in-process seed fields. Invalid fields, duplicate usernames/subjects/email aliases and conflicting identities fail with field paths before readiness. Diagnostics omit values. Fixture identity objects accept Cognito identity claim fields and the supported provider-link fields, rather than arbitrary nested objects.

Fixtures form the reset baseline for every independent namespace. Importing a snapshot replaces saved state, including deleted fixture users, without reseeding. Synthetic passwords stay in private state/archives; user admin responses redact passwords, session data and inspection codes. Codes remain available only from `/__admin/codes` and the delivered messages in `/__admin/outbox`.

| Surface | Public origin and path prefix | Namespace isolation |
| --- | --- | --- |
| Unsigned `InitiateAuth` / user-pool JSON operations | Supported | Header and path carriers |
| RS256 issuer, discovery and JWKS | Supported; `publicOrigin` + `publicPath` configure the authoritative base | Advertised URLs carry the selected namespace, including header-selected requests |
| SigV4-signed AWS admin operations | Direct private listener only; signature validation through proxies is not certified | Fixture signatures remain the local test contract |
| Mockingbird admin controls / private signing material | Private listener only | Never routed by the reference public ingress |
| Hosted UI (`/oauth2/authorize`, `/login`, `/logout`, `/oauth2/idpresponse`, `/oauth2/token`, `/error`) | Supported; redirects and the picker's form use the configured public base | Header and path carriers; picker links carry the namespace prefix |

In-process callers can set `baseUrl`, and the CLI accepts `--base-url`. Fixed configuration determines advertised identity URLs; Host and forwarding headers never override it. Without explicit configuration, the direct request/mount URL supplies the origin. Replacing a fleet behind a stable public endpoint retains the issuer even when private listener ports change.

Current and retained synthetic signing keys live in namespace storage, so namespace snapshots, whole-fleet archives and restored time-travel checkpoints preserve key IDs and pre-snapshot signatures. Subsequent rotation reads the restored ring. Archives created before signing-state persistence contain no recoverable private key; they load with a fresh ring and require reauthentication. Protect portable archives as private synthetic credentials; diagnostic and user-control responses never include key material.

### Scriptable user-pool triggers

Use `POST /__admin/triggers` with a JSON array to replace the namespace's rules atomically. Rules run in array order and the first matching rule wins. `GET /__admin/triggers` returns the array, `DELETE /__admin/triggers` clears it, and namespace reset clears the rules and journal. Invalid rules return HTTP 400 with a field path such as `rules[0].message`. Use synthetic passwords, since the admin GET returns authentication migration rules as supplied.

```json
[
  {"triggerSource":"PreSignUp_SignUp","nativeEmailCollision":true,"decision":"reject","message":"Account already exists."},
  {"triggerSource":"PreSignUp_SignUp","decision":"allow","autoConfirmUser":true,"autoVerifyEmail":true},
  {"triggerSource":"PreSignUp_ExternalProvider","userAttributes":{"email":"blocked@example.test"},"decision":"reject","message":"Use Google to sign in."},
  {"triggerSource":"UserMigration_Authentication","decision":"accept","username":"legacy","password":"Password1","userAttributes":{"email":"legacy@example.test","email_verified":"true"}},
  {"triggerSource":"UserMigration_ForgotPassword","decision":"accept","username":"legacy-reset","userAttributes":{"email":"reset@example.test","email_verified":"true"}}
]
```

- All rules can match an exact `clientId`. PreSignUp applies to `PreSignUp_SignUp`, `PreSignUp_AdminCreateUser` and `PreSignUp_ExternalProvider`. It can match exact incoming `userAttributes` and use `nativeEmailCollision` to test whether a non-federated pool user holds the incoming email under the pool's case rules.
- A PreSignUp `reject` returns HTTP 400 and `UserLambdaValidationException` from SDK operations. First federated sign-in redirects to the registered callback with `error=invalid_request` and the original OAuth state. Both use `PreSignUp failed with error <message>.` and leave the pool without the rejected account.
- PreSignUp `allow` can auto-confirm a sign-up and mark its supplied email or phone verified. `AdminCreateUser` ignores the auto-confirm and auto-verify flags and retains its temporary password flow. Federated allow rules can verify supplied attributes and the account retains `EXTERNAL_PROVIDER` status. Existing alias collision rules still apply to sign-up, with no alias transfer.
- Migration rules run for unknown users on `InitiateAuth` with `USER_PASSWORD_AUTH` and on `ForgotPassword`. An optional `username` matches under the pool's case rules. Authentication also requires an exact password match and creates a `CONFIRMED` user, using the submitted password. ForgotPassword creates a `RESET_REQUIRED` user and uses the emulator's existing recovery-code delivery. The supplied `userAttributes` are stored as literal values, subject to pool validation. A nonmatching rule preserves the operation's default response.
- `GET /__admin/trigger-journal` returns ordered entries with `triggerSource` and `decision`. Entries are recorded when the source has rules, including `no_match` when none match. Rules and invocation history are scoped to each namespace.

Trigger outcomes and error text are a **best guess, not oracle-verified**. The local parity runner requires an owned AWS user pool. The behavior follows the AWS [pre sign-up trigger](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-sign-up.html), [user migration trigger](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-migrate-user.html), and [trigger error](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-working-with-lambda-triggers.html) documentation, with declarative rules and no Lambda execution.

### Deliberately not modelled

Operations outside the documented subset, custom and choice-based auth flows (`CUSTOM_AUTH`, `USER_AUTH`), refresh-token rotation, custom attributes in ListUsers filters, production quotas, real email/SMS delivery (messages are recorded in `/__admin/outbox` instead), custom message templates, MFA, Lambda execution and triggers beyond the scripting controls above, device tracking, Cognito Identity Pools, AWS billing, dashboards, and outbound vendor calls (apart from the configured upstream token and userinfo exchange) are not implemented. The hosted UI renders an emulator account picker instead of Cognito's managed login pages or the real Google/Apple pages, and only redirects to an upstream OAuth provider you configure (see Hosted UI above for the unmodelled parameters; the implicit grant is modelled, `client_credentials`, managed-login visual branding, `login_hint`, `/oauth2/userInfo`, SAML and session tracking APIs such as `ListUserSessions` are not).

## API

- `CognitoAPI`, `CognitoAPIOptions`: AWS JSON handler and options.
- `createRuntime`, `CognitoRuntime`, `CognitoRuntimeOptions`: full Mockingbird service runtime.
- `COGNITO_NAMESPACE`, `COGNITO_PRESETS`, `COGNITO_DEFAULT_SENDER`, `accessKeyCredential`: service constants and controls (`COGNITO_DEFAULT_SENDER` is the `from` address on delivered email codes).
- `CognitoAttribute`, `CognitoSeedUser`, `CognitoUser`, `CognitoFixtures`, `CognitoAppClient`, `CognitoUpstreamProvider`, `CognitoDomain`, `CognitoBranding`, `UpstreamFetch`: state, fixture and hosted-UI configuration types.
- `document`, `operationIds`, `supportedOperationIds`: generated OpenAPI metadata.
- `createServer`, `CognitoServerOptions`, `DEFAULT_PORT`, `serveTarget` from `./server`: Node HTTP adapter and CLI integration.

Official oracle: [Amazon Cognito User Pools API Reference](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/Welcome.html) and [Cognito ID token claims](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-id-token.html).

# Shopify Admin GraphQL API (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **2**
- supported by the emulator: **2**
- parity enabled: **1**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `OAuthAccessToken` | `POST /admin/oauth/access_token` | ✅ supported | ❌ disabled | Best guess from Shopify's client credentials grant docs (not live-verified): 400 unsupported_grant_type, 401 invalid_client, expires_in 86399 by default. Client assertion authentication answers an explicit emulator-limitation error. See [Shopify README](README.md#client-credentials-grant). |
| `AdminGraphql` | `POST /admin/api/{version}/graphql.json` | ✅ supported | ⚠️ unsafe (opt-in) | Parity walks create orders and webhooks in the store. Custom IDs, ORDER id definitions and read-only fulfillment orders are a best guess from Shopify 2026-10 docs. See [Shopify README](README.md#graphql-surface) for evidence and limits. |

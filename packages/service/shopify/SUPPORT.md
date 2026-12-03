# Shopify Admin GraphQL API (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **1**
- supported by the emulator: **1**
- parity enabled: **1**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `AdminGraphql` | `POST /admin/api/{version}/graphql.json` | ✅ supported | ⚠️ unsafe (opt-in) | Parity walks create orders and webhooks in the store. Custom IDs, ORDER id definitions and read-only fulfillment orders are a best guess from Shopify 2026-10 docs. See [Shopify README](README.md#graphql-surface) for evidence and limits. |

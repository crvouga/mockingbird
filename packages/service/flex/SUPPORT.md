# Flex HSA/FSA payments API (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **14**
- supported by the emulator: **14**
- parity enabled: **11**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `ListProducts` | `GET /v1/products` | ✅ supported | ✅ |  |
| `CreateProduct` | `POST /v1/products` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetProduct` | `GET /v1/products/{productId}` | ✅ supported | ✅ |  |
| `UpdateProduct` | `PATCH /v1/products/{productId}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListCheckoutSessions` | `GET /v1/checkout/sessions` | ✅ supported | ✅ |  |
| `CreateCheckoutSession` | `POST /v1/checkout/sessions` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetCheckoutSession` | `GET /v1/checkout/sessions/{sessionId}` | ✅ supported | ✅ | Expanded PaymentIntent decline details are a best guess, not oracle-verified (see README). |
| `RefundCheckoutSession` | `POST /v1/checkout/sessions/{sessionId}/refund` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CreateCustomer` | `POST /v1/customers` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetSetupIntent` | `GET /v1/setup_intents/{setupIntentId}` | ✅ supported | ✅ |  |
| `GetSubscription` | `GET /v1/subscriptions/{subscriptionId}` | ✅ supported | ✅ |  |
| `HostedCheckoutPage` | `GET /pay/{sessionId}` | ✅ supported | ❌ disabled | A browser-facing HTML page; covered by the acceptance suite, not by JSON walks. |
| `SubmitHostedCheckout` | `POST /pay/{sessionId}` | ✅ supported | ❌ disabled | Payment declines emit a signed PaymentIntent failure event. Best guess, not oracle-verified (see README). |
| `CancelHostedCheckout` | `GET /pay/{sessionId}/cancel` | ✅ supported | ❌ disabled | A browser navigation to cancel_url; covered by the acceptance suite. |

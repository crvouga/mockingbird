# Webhook collector

The Hono app accepts JSON webhooks at `POST /:service` for any lowercase service slug (letters, digits, hyphens) and stores them via an injected `WebhookStore` (for example in-memory during local Stripe CLI webhook parity).

Each event stores its service, optional `x-mockingbird-scope` or `run_id` query value, timestamp, request headers, and JSON payload. `Authorization`, `Proxy-Authorization` and `Cookie` are stored as `[redacted]`: the read API returns headers, so a credential a sender attaches is kept by name only. `GET /__admin/events?service=...&run_id=...` returns records; `GET /__admin/events/:runId?service=...` returns payloads for parity tests. When a read token is configured, reads require `Authorization: Bearer <token>`. Webhook POSTs remain unauthenticated so providers can deliver to the endpoint; signature headers are retained for verification by service-specific parity code.

Pass `{ adminPrefix: "/_control/emulator" }` as the third argument to relocate health and read APIs together. `/health` and `/events` aliases are removed.

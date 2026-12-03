# Amazon SQS (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **2**
- supported by the emulator: **2**
- parity enabled: **1**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `SqsRpc` | `POST /` | ✅ supported | ⚠️ unsafe (opt-in) | SendMessageBatch total size validation is a best guess, not oracle-verified. See README. |
| `SqsQueryQueue` | `POST /{AccountId}/{QueueName}` | ✅ supported | ❌ disabled | Query protocol is covered by package tests. SendMessageBatch total size validation is a best guess, not oracle-verified. See README. |

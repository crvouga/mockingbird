# ElevenLabs Text to Speech API (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **2**
- supported by the emulator: **2**
- parity enabled: **1**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `ConvertTextToSpeech` | `POST /v1/text-to-speech/{voice_id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `StreamTextToSpeech` | `POST /v1/text-to-speech/{voice_id}/stream` | ✅ supported | ❌ disabled | Best guess, not oracle-verified. Chunk sizing, transfer framing and faults are emulator controls. |

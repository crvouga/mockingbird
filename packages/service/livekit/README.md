# @crvouga/mockingbird-service-livekit

> **LiveKit emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/livekit).

Stateful LiveKit emulator for `livekit-server-sdk`. It serves Twirp JSON room and agent-dispatch APIs, validates genuine HS256 LiveKit grants, models participant/track/data state, exposes deterministic SIP and egress controls, and emits correctly signed lifecycle webhooks.

## Install

```bash
npm install -D @crvouga/mockingbird-service-livekit
```

ESM only. Node 22+ or Bun 1.2+.

## Usage

```ts
import { RoomServiceClient } from "livekit-server-sdk"
import { createServer } from "@crvouga/mockingbird-service-livekit/server"

// Test setup: the emulator, with the API key and secret the application signs with.
const emulator = await createServer({
  keys: { fixture: "fixture-secret-that-is-at-least-32-chars" },
})

// The application's client. Only the host changes.
const rooms = new RoomServiceClient(emulator.url, "fixture", "fixture-secret-that-is-at-least-32-chars")
const room = await rooms.createRoom({ name: "consult", emptyTimeout: 60, maxParticipants: 4 })
const listed = await rooms.listRooms() // [room]

await emulator.close()
```

Point `RoomServiceClient` at `emulator.url`. Supported RoomService calls include CreateRoom, ListRooms, DeleteRoom, UpdateRoomMetadata, ListParticipants, GetParticipant, RemoveParticipant, UpdateParticipant, MutePublishedTrack, and SendData. Room creation is idempotent by name and participant identity is unique within a room.

`AgentDispatchClient` uses the same URL and genuine `roomAdmin` JWTs for `createDispatch`, `listDispatch`, `getDispatch`, and `deleteDispatch`. Both snake_case and camelCase request fields work. A dispatch creates a missing room, starts with no assigned jobs, and preserves its agent name and opaque metadata. Lists read shared room dispatch state, with an optional dispatch-id filter; deleting a dispatch removes its membership. Deleting or expiring a room removes its dispatches. Dispatch/job timestamps are emulator-clock Unix seconds encoded as protobuf JSON strings (the SDK exposes bigint values). Tests exercise the existing 2.19.1 SDK and the reporter's exact 2.19.0 over HTTP.

## Controls

- `POST /__admin/rooms/:room/participants` joins a synthetic participant.
- `DELETE /__admin/rooms/:room/participants/:identity` disconnects it.
- `POST /__admin/rooms/:room/participants/:identity/tracks` publishes a track.
- `GET /__admin/rooms/:room/participants/:identity/inbox` inspects targeted data.
- `GET /__admin/resources` and `POST /__admin/resources/:id/transition` inspect and advance SIP/egress state.
- `POST /__admin/dispatches/:id/jobs` scripts one room job with `{status?: "JS_PENDING"|"JS_RUNNING"|"JS_SUCCESS"|"JS_FAILED", workerId?, agentId?, participantIdentity?, error?}`. First assignment creates a stable job id; later calls update it and stamp its start/end/update times. The default status is running.
- Dispatches and jobs participate in namespaces, reset, snapshots, Timeline and fault recovery alongside room state.
- Fault presets include rate limiting, network loss, and webhook duplicate/reorder/drop delivery.

Webhooks cover room, participant, track, egress, and SIP transitions. Each raw body is signed by a short-lived LiveKit access token whose `sha256` claim is accepted by the official `WebhookReceiver`.

## API

- `LiveKitAPI`, `LiveKitAPIOptions`, `LiveKitEvent`: handler and event contract.
- `LiveKitRoom`, `LiveKitParticipant`, `LiveKitTrack`, `DataMessage`, `AsyncResource`, `AgentDispatch`, `AgentJob`, `JobStatus`: durable state.
- `createRuntime`, `LiveKitRuntime`, `LiveKitRuntimeOptions`: full runtime and webhook hub.
- `LIVEKIT_NAMESPACE`, `LIVEKIT_PRESETS`: constants and fault controls.
- `document`, `operationIds`, `supportedOperationIds`: generated OpenAPI metadata.
- `createServer`, `LiveKitServerOptions`, `DEFAULT_PORT`, `serveTarget` from `./server`: Node adapter and CLI integration.

## Deliberately not modelled

Real agent worker registration, job execution, publisher dispatch, restart/deployment policies, production SFU media transport, transcoding, PSTN calls, production scaling, billing, and dashboards are not modelled. The deterministic server API and lifecycle contract is the initial fidelity boundary.

Official oracles: [LiveKit RoomService API](https://docs.livekit.io/reference/other/roomservice-api/) and [AgentDispatchService API](https://docs.livekit.io/reference/agents/agent-dispatch-service-api/).

When a participant joins through `/rtc`, a signed access token can include the SDK's
`roomConfig` claim. For a missing room it supplies `metadata`, `emptyTimeout`,
`departureTimeout` and `maxParticipants`. Each entry in `agents` creates a dispatch with
its agent name and metadata and an empty jobs list. Existing rooms keep their settings and
dispatches. A positive participant limit caps both signaling and admin joins. An omitted
configuration uses the usual defaults. A malformed configuration is refused as an invalid
join token. Configuration follows the SDK's protobuf JSON field names, including their
snake_case aliases.

Use `POST /__admin/rooms/:room/participants` with `{"token":"<join JWT>"}` to exercise the
same join in a test without signaling. Token dispatches carry `source: "token"` in
`ListDispatch`, the `livekit_dispatches` collection under `/__admin/state`, and the
`TokenAgentDispatch` journal entries. Use the existing jobs control to assign a job.
Room deletion, reset and snapshots cover these dispatches. Room creation emits one
`room_started` webhook.

This behavior is a **best guess, not oracle-verified**. The first-join rule follows
[LiveKit's dispatch documentation](https://docs.livekit.io/agents/server/agent-dispatch/).
The claim and field encoding were checked against [the LiveKit Node SDK](https://github.com/livekit/node-sdks/blob/main/packages/livekit-server-sdk/src/AccessToken.ts).
Timeout fields are stored like the corresponding CreateRoom fields.

### Opt-in signaling and media fixtures (#781)

[Signaling, worker/Node integration, controls and proof](BROWSER.md) are documented together.
The browser helper negotiates real WebRTC with the unmodified client. An async MessagePort bridge
keeps runtime state and JWT keys in a worker while the page owns peer connections. Node `createServer`
accepts an explicit WebRTC provider and attaches a real WebSocket upgrade; no provider is bundled
for production. The default server without this option still refuses `/rtc` with HTTP 501.

The tested slice includes microphone RTP counters, scripted tone/PCM audio, participant attributes,
data, transcription, text streams, RPC inbox/response, namespace snapshots, and same-participant
recovery after a signaling network-loss fault. This is SDK/protocol-based fixture compatibility,
not live-server or production-SFU parity. See the linked limits before substituting it for a real
media server.

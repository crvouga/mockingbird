import { type APIOptions, bootSqlite } from "@crvouga/mockingbird-service"
import { clearNamespace } from "@crvouga/mockingbird-sqlite"
import { DataPacket, RoomConfiguration } from "@livekit/protocol"
import { verifyJwt } from "./crypto.js"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import type { AudioInput } from "./signal-audio.js"
import {
  type AgentDispatch,
  type AgentJob,
  type AsyncResource,
  type DataMessage,
  type JobStatus,
  type LiveKitParticipant,
  type LiveKitRoom,
  LiveKitState,
  type LiveKitTrack,
} from "./state.js"

export type { LiveKitRuntime, LiveKitRuntimeOptions } from "./runtime.js"
export { createRuntime, LIVEKIT_PRESETS } from "./runtime.js"
export type {
  AgentDispatch,
  AgentJob,
  AsyncResource,
  DataMessage,
  JobStatus,
  LiveKitParticipant,
  LiveKitRoom,
  LiveKitTrack,
} from "./state.js"
export { document, operationIds, supportedOperationIds }
export const LIVEKIT_NAMESPACE = "livekit"
type Input = Record<string, unknown>
export type LiveKitEvent = {
  event: string
  id: string
  createdAt: string
  room?: Record<string, unknown>
  participant?: Record<string, unknown>
  track?: Record<string, unknown>
  egressInfo?: Record<string, unknown>
  sipCall?: Record<string, unknown>
  packet?: string
  control?: { id: string; backend: string; input: AudioInput }
}
export type LiveKitAPIOptions = APIOptions & {
  keys?: Readonly<Record<string, string>>
  onEvent?: (event: LiveKitEvent) => void
  onTokenDispatch?: (dispatch: AgentDispatch, path: string) => void
}
const record = (value: unknown): Input =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Input) : {}

type TokenRoomConfig = Partial<
  Pick<LiveKitRoom, "metadata" | "emptyTimeout" | "departureTimeout" | "maxParticipants">
> & { agents: Pick<AgentDispatch, "agentName" | "metadata">[] }

function parseRoomConfig(value: unknown): TokenRoomConfig | undefined {
  const fields = record(value)
  if (fields !== value || ("agents" in fields && !Array.isArray(fields.agents))) return undefined
  try {
    const parsed = RoomConfiguration.fromJson(
      fields as Parameters<typeof RoomConfiguration.fromJson>[0],
      {
        ignoreUnknownFields: true,
      },
    )
    if (parsed.agents.some((agent) => !agent.agentName)) return undefined
    return {
      agents: parsed.agents.map(({ agentName, metadata }) => ({ agentName, metadata })),
      ...(fields.metadata != null ? { metadata: parsed.metadata } : {}),
      ...(fields.emptyTimeout != null || fields.empty_timeout != null
        ? { emptyTimeout: parsed.emptyTimeout }
        : {}),
      ...(fields.departureTimeout != null || fields.departure_timeout != null
        ? { departureTimeout: parsed.departureTimeout }
        : {}),
      ...(fields.maxParticipants != null || fields.max_participants != null
        ? { maxParticipants: parsed.maxParticipants }
        : {}),
    }
  } catch {
    return undefined
  }
}

export class LiveKitAPI {
  readonly state: LiveKitState
  private readonly sqlite
  private readonly namespace: string
  private readonly now: () => number
  private readonly observers = new Set<(event: LiveKitEvent) => void>()
  private readonly audioBackends = new Set<string>()
  private readonly audioRequests = new Map<
    string,
    {
      resolve(value: { sid: string }): void
      reject(error: Error): void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly keys: Readonly<Record<string, string>>
  constructor(private readonly options: LiveKitAPIOptions = {}) {
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? LIVEKIT_NAMESPACE
    this.now = options.now ?? Date.now
    this.keys = options.keys ?? { fixture: "fixture-secret-that-is-at-least-32-chars" }
    this.state = new LiveKitState(this.sqlite, this.namespace)
  }
  async reset() {
    for (const request of this.audioRequests.values()) {
      clearTimeout(request.timer)
      request.reject(new Error("Runtime reset"))
    }
    this.audioRequests.clear()
    clearNamespace(this.sqlite, this.namespace)
    for (const observer of this.observers)
      observer({
        event: "emulator_reset",
        id: "reset",
        createdAt: String(Math.floor(this.now() / 1000)),
      })
  }
  private json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        "x-livekit-request-id": this.state.ids.next("req_", 20),
      },
    })
  }
  private error(code: string, msg: string, status = 400, meta: Record<string, string> = {}) {
    return this.json({ code, msg, meta }, status)
  }
  private publicRoom(room: LiveKitRoom) {
    return { ...room, creationTime: String(Math.floor(room.creationTime / 1000)) }
  }
  private publicParticipant(participant: LiveKitParticipant) {
    return {
      sid: participant.sid,
      identity: participant.identity,
      name: participant.name,
      state: "ACTIVE",
      joinedAt: String(Math.floor(participant.joinedAt / 1000)),
      metadata: participant.metadata,
      attributes: participant.attributes,
      permission: participant.permission,
      tracks: participant.tracks,
    }
  }
  private emit(event: Omit<LiveKitEvent, "id" | "createdAt">) {
    const published = {
      ...event,
      id: this.state.ids.next("EV_", 20),
      createdAt: String(Math.floor(this.now() / 1000)),
    }
    this.options.onEvent?.(published)
    for (const observer of this.observers) observer(published)
  }
  observe(listener: (event: LiveKitEvent) => void) {
    this.observers.add(listener)
    return () => {
      this.observers.delete(listener)
    }
  }
  async authorizeJoin(token: string, room?: string) {
    const claims = await verifyJwt(token, this.keys, this.now())
    if (!claims || typeof claims.sub !== "string" || !claims.sub) return undefined
    const video = record(claims.video)
    if (
      video.roomJoin !== true ||
      typeof video.room !== "string" ||
      !video.room ||
      (room && room !== video.room)
    )
      return undefined
    const roomConfig = parseRoomConfig(claims.roomConfig)
    if (claims.roomConfig !== undefined && !roomConfig) return undefined
    return {
      room: video.room,
      ...(roomConfig ? { roomConfig } : {}),
      identity: claims.sub,
      name: typeof claims.name === "string" ? claims.name : claims.sub,
      metadata: typeof claims.metadata === "string" ? claims.metadata : "",
      permission: {
        canPublish: video.canPublish !== false,
        canSubscribe: video.canSubscribe !== false,
        canPublishData: video.canPublishData !== false,
      },
    }
  }
  getRoom(name: string) {
    return this.state.rooms.get(name)
  }
  getParticipant(room: string, identity: string) {
    return this.participant(room, identity)
  }
  listParticipants(room: string) {
    return this.state.participants.list({ where: (p) => p.room === room }).map(({ value }) => value)
  }
  updateAttributes(room: string, identity: string, attributes: Record<string, string>) {
    const participant = this.participant(room, identity)
    if (!participant) return undefined
    const next = { ...participant, attributes: { ...participant.attributes } }
    for (const [key, value] of Object.entries(attributes)) {
      if (value === "") delete next.attributes[key]
      else next.attributes[key] = value
    }
    this.state.participants.insert(this.state.participantId(room, identity), next)
    this.notify({
      event: "participant_updated",
      room: { name: room },
      participant: this.publicParticipant(next),
    })
    return next
  }
  deliverPacket(room: string, identity: string, bytes: Uint8Array) {
    const sender = this.participant(room, identity)
    if (!sender || sender.permission.canPublishData === false)
      throw new Error("Participant cannot publish data")
    const packet = DataPacket.fromBinary(bytes)
    if (
      ![
        "user",
        "rpcRequest",
        "rpcResponse",
        "rpcAck",
        "streamHeader",
        "streamChunk",
        "streamTrailer",
        "transcription",
      ].includes(packet.value.case ?? "")
    )
      throw new Error("Unsupported data packet")
    packet.participantIdentity = sender.identity
    packet.participantSid = sender.sid
    if (packet.value.case === "user") {
      packet.value.value.participantSid = sender.sid
      packet.value.value.participantIdentity = sender.identity
    }
    const destinations = packet.destinationIdentities.length
      ? packet.destinationIdentities
      : packet.value.case === "user"
        ? packet.value.value.destinationIdentities
        : []
    packet.destinationIdentities = destinations
    const data = packet.value.case === "user" ? packet.value.value.payload : packet.toBinary()
    let binary = ""
    for (const byte of data) binary += String.fromCharCode(byte)
    const message: DataMessage & { packet: string; senderIdentity: string } = {
      id: this.state.ids.next("DP_", 20),
      room,
      data: btoa(binary),
      kind: packet.kind === 0 ? "RELIABLE" : "LOSSY",
      ...(packet.value.case === "user" ? { topic: packet.value.value.topic } : {}),
      packet: packet.toJsonString(),
      senderIdentity: identity,
      createdAt: this.now(),
    }
    for (const recipient of this.listParticipants(room)) {
      if (
        recipient.identity === identity ||
        recipient.permission.canSubscribe === false ||
        (destinations.length && !destinations.includes(recipient.identity))
      )
        continue
      this.state.inbox.insert(`${recipient.sid}\0${message.id}`, {
        ...message,
        participantSid: recipient.sid,
      })
    }
    this.notify({
      event: "signal_packet",
      room: { name: room },
      participant: this.publicParticipant(sender),
      packet: packet.toJsonString(),
    })
    return message
  }
  recordMedia(
    room: string,
    identity: string,
    trackSid: string,
    packetsReceived: number,
    bytesReceived: number,
  ) {
    const participant = this.participant(room, identity)
    if (!participant?.tracks.some((track) => track.sid === trackSid)) return false
    if (![packetsReceived, bytesReceived].every((value) => Number.isFinite(value) && value >= 0))
      throw new TypeError("Invalid media counters")
    this.state.media.insert(`${participant.sid}\0${trackSid}`, {
      room,
      identity,
      trackSid,
      packetsReceived,
      bytesReceived,
    })
    return true
  }
  audioBackend(id: string, enabled: boolean) {
    if (enabled) this.audioBackends.add(id)
    else this.audioBackends.delete(id)
  }
  requestAudio(room: string, identity: string, input: AudioInput) {
    const backend = this.audioBackends.values().next().value
    if (!backend) throw new Error("Audio media factory is unavailable")
    if (!this.participant(room, identity)) throw new Error("Unknown participant")
    return new Promise<{ sid: string }>((resolve, reject) => {
      const id = this.state.ids.next("AC_", 20)
      const timer = setTimeout(() => {
        this.audioRequests.delete(id)
        reject(new Error("Audio media factory timed out"))
      }, 5000)
      this.audioRequests.set(id, { resolve, reject, timer })
      this.notify({
        event: "signal_audio",
        room: { name: room },
        participant: { identity },
        control: { id, backend, input },
      })
    })
  }
  completeAudio(id: string, result: { sid: string } | { error: string }) {
    const request = this.audioRequests.get(id)
    if (!request) return
    this.audioRequests.delete(id)
    clearTimeout(request.timer)
    if ("error" in result) request.reject(new Error(result.error))
    else request.resolve(result)
  }
  unpublish(room: string, identity: string, trackSid: string) {
    const participant = this.participant(room, identity)
    const track = participant?.tracks.find((track) => track.sid === trackSid)
    if (!participant || !track) return false
    this.state.participants.insert(this.state.participantId(room, identity), {
      ...participant,
      tracks: participant.tracks.filter((track) => track.sid !== trackSid),
    })
    this.updateRoomCount(room)
    this.emit({
      event: "track_unpublished",
      room: { name: room },
      participant: this.publicParticipant(this.participant(room, identity) as LiveKitParticipant),
      track,
    })
    return true
  }
  recordConnection(
    id: string,
    room: string,
    identity: string,
    state: "open" | "reconnecting" | "closed",
  ) {
    const previous = this.state.connections.get(id)
    if (state === "closed" && !previous) return
    this.state.connections.insert(id, {
      id,
      room,
      identity,
      state,
      openedAt: previous?.openedAt ?? this.now(),
      updatedAt: this.now(),
      resumes:
        (previous?.resumes ?? 0) + (previous?.state === "reconnecting" && state === "open" ? 1 : 0),
    })
  }
  disconnectSignal(room?: string, identity?: string) {
    this.notify({
      event: "signal_disconnect",
      ...(room ? { room: { name: room } } : {}),
      ...(identity ? { participant: { identity } } : {}),
    })
  }
  private notify(event: Omit<LiveKitEvent, "id" | "createdAt">) {
    const published = {
      ...event,
      id: this.state.ids.next("EV_", 20),
      createdAt: String(Math.floor(this.now() / 1000)),
    }
    for (const observer of this.observers) observer(published)
  }
  private room(name: unknown) {
    return typeof name === "string" ? this.state.rooms.get(name) : undefined
  }
  private participant(room: unknown, identity: unknown) {
    return typeof room === "string" && typeof identity === "string"
      ? this.state.participants.get(this.state.participantId(room, identity))
      : undefined
  }
  private updateRoomCount(name: string) {
    const room = this.state.rooms.get(name)
    if (!room) return
    const participants = this.state.participants
      .list({ where: (p) => p.room === name })
      .map(({ value }) => value)
    this.state.rooms.insert(name, {
      ...room,
      numParticipants: participants.length,
      numPublishers: participants.filter((p) => p.tracks.length).length,
    })
  }
  createRoom(input: Input, tokenConfig?: TokenRoomConfig, tokenJoinPath = "/rtc") {
    const name = typeof input.name === "string" ? input.name : ""
    if (!name) return undefined
    const prior = this.state.rooms.get(name)
    if (prior) return prior
    const room: LiveKitRoom = {
      sid: this.state.ids.next("RM_", 24),
      name,
      emptyTimeout: Number(input.emptyTimeout ?? 300),
      departureTimeout: Number(input.departureTimeout ?? 20),
      maxParticipants: Number(input.maxParticipants ?? 0),
      creationTime: this.now(),
      metadata: typeof input.metadata === "string" ? input.metadata : "",
      numParticipants: 0,
      numPublishers: 0,
      activeRecording: false,
    }
    const dispatches = this.sqlite.transaction(() => {
      this.state.rooms.insert(name, room)
      return (
        tokenConfig?.agents.map((agent) =>
          this.insertDispatch(name, agent.agentName, agent.metadata, "token"),
        ) ?? []
      )
    })
    for (const dispatch of dispatches) this.options.onTokenDispatch?.(dispatch, tokenJoinPath)
    this.emit({ event: "room_started", room: this.publicRoom(room) })
    return room
  }
  join(
    roomName: string,
    input: {
      identity: string
      name?: string
      metadata?: string
      attributes?: Record<string, string>
      permission?: Record<string, boolean>
      roomConfig?: TokenRoomConfig
      tokenJoinPath?: string
    },
  ) {
    const room =
      this.state.rooms.get(roomName) ??
      this.createRoom(
        { ...input.roomConfig, name: roomName },
        input.roomConfig,
        input.tokenJoinPath,
      )
    if (!room || this.participant(roomName, input.identity)) return undefined
    if (room.maxParticipants > 0 && this.listParticipants(roomName).length >= room.maxParticipants)
      return undefined
    const participant: LiveKitParticipant & { room: string } = {
      room: roomName,
      sid: this.state.ids.next("PA_", 24),
      identity: input.identity,
      name: input.name ?? input.identity,
      metadata: input.metadata ?? "",
      attributes: input.attributes ?? {},
      joinedAt: this.now(),
      permission: {
        canSubscribe: true,
        canPublish: true,
        canPublishData: true,
        ...input.permission,
      },
      tracks: [],
    }
    this.state.participants.insert(this.state.participantId(roomName, input.identity), participant)
    this.updateRoomCount(roomName)
    this.emit({
      event: "participant_joined",
      room: this.publicRoom(this.state.rooms.get(roomName) as LiveKitRoom),
      participant: this.publicParticipant(participant),
    })
    return participant
  }
  remove(roomName: string, identity: string) {
    const participant = this.participant(roomName, identity)
    if (!participant) return undefined
    const room = this.publicRoom(this.state.rooms.get(roomName) as LiveKitRoom)
    for (const track of participant.tracks)
      this.emit({
        event: "track_unpublished",
        room,
        participant: this.publicParticipant(participant),
        track,
      })
    this.state.participants.delete(this.state.participantId(roomName, identity))
    this.updateRoomCount(roomName)
    this.emit({ event: "participant_left", room, participant: this.publicParticipant(participant) })
    return participant
  }
  deleteRoom(name: string) {
    const room = this.state.rooms.get(name)
    if (!room) return undefined
    this.notify({ event: "room_deleted", room: this.publicRoom(room) })
    for (const { value } of this.state.participants.list({ where: (p) => p.room === name }))
      this.remove(name, value.identity)
    for (const { id } of this.state.dispatches.list({
      where: (dispatch) => dispatch.room === name,
    }))
      this.state.dispatches.delete(id)
    this.state.rooms.delete(name)
    this.emit({ event: "room_finished", room: this.publicRoom(room) })
    return room
  }
  publish(
    roomName: string,
    identity: string,
    input: Partial<LiveKitTrack>,
    requirePermission = false,
  ) {
    const participant = this.participant(roomName, identity)
    if (!participant || (requirePermission && participant.permission.canPublish === false))
      return undefined
    const track: LiveKitTrack = {
      sid: input.sid ?? this.state.ids.next("TR_", 24),
      name: input.name ?? "track",
      type: input.type ?? "AUDIO",
      source: input.source ?? "MICROPHONE",
      muted: input.muted ?? false,
      ...(input.width ? { width: input.width } : {}),
      ...(input.height ? { height: input.height } : {}),
    }
    const next = { ...participant, tracks: [...participant.tracks, track] }
    this.state.participants.insert(this.state.participantId(roomName, identity), next)
    this.updateRoomCount(roomName)
    this.emit({
      event: "track_published",
      room: this.publicRoom(this.state.rooms.get(roomName) as LiveKitRoom),
      participant: this.publicParticipant(next),
      track,
    })
    return track
  }
  expireRooms() {
    for (const { value: room } of this.state.rooms.list()) {
      if (
        room.numParticipants === 0 &&
        room.emptyTimeout > 0 &&
        room.creationTime + room.emptyTimeout * 1000 <= this.now()
      )
        this.deleteRoom(room.name)
    }
  }
  transitionResource(id: string, status: string, error?: string) {
    const current = this.state.resources.get(id)
    if (!current) return undefined
    const input = { ...current.input, status, ...(error ? { error } : {}) }
    const next = { ...current, status, input, ...(error ? { error } : {}) }
    this.state.resources.insert(id, next)
    this.emit(
      current.kind === "egress"
        ? {
            event: status === "EGRESS_COMPLETE" ? "egress_ended" : "egress_updated",
            egressInfo: input,
          }
        : {
            event: status === "DISCONNECTED" ? "sip_call_ended" : "sip_call_updated",
            sipCall: input,
          },
    )
    return next
  }
  /** Script a single room job; workers and media transport are outside the mock. */
  assignJob(
    dispatchId: string,
    input: {
      status?: JobStatus
      workerId?: string
      agentId?: string
      participantIdentity?: string
      error?: string
    },
  ): AgentJob | undefined {
    const dispatch = this.state.dispatches.get(dispatchId)
    const room = dispatch && this.state.rooms.get(dispatch.room)
    if (!dispatch || !room) return undefined
    const prior = dispatch.state.jobs[0]
    const at = String(Math.floor(this.now() / 1000))
    const status = input.status ?? "JS_RUNNING"
    const job: AgentJob = {
      id: prior?.id ?? this.state.ids.next("AJ_", 24),
      dispatchId,
      type: "JT_ROOM",
      room: this.publicRoom(room),
      metadata: dispatch.metadata,
      agentName: dispatch.agentName,
      state: {
        status,
        error: input.error ?? prior?.state.error ?? "",
        startedAt:
          prior?.state.startedAt && prior.state.startedAt !== "0"
            ? prior.state.startedAt
            : status === "JS_PENDING"
              ? "0"
              : at,
        endedAt: status === "JS_SUCCESS" || status === "JS_FAILED" ? at : "0",
        updatedAt: at,
        participantIdentity: input.participantIdentity ?? prior?.state.participantIdentity ?? "",
        workerId: input.workerId ?? prior?.state.workerId ?? "",
        agentId: input.agentId ?? prior?.state.agentId ?? "",
      },
    }
    this.state.dispatches.update(dispatchId, {
      ...dispatch,
      state: { ...dispatch.state, jobs: [job] },
    })
    return job
  }

  private dispatchView(dispatch: AgentDispatch): AgentDispatch {
    const room = this.state.rooms.get(dispatch.room)
    return {
      ...dispatch,
      state: {
        ...dispatch.state,
        jobs: dispatch.state.jobs.map((job) => ({
          ...job,
          ...(room ? { room: this.publicRoom(room) } : {}),
        })),
      },
    }
  }

  private insertDispatch(room: string, agentName: string, metadata: string, source?: "token") {
    const dispatch: AgentDispatch = {
      id: this.state.ids.next("AD_", 24),
      agentName,
      room,
      metadata,
      ...(source ? { source } : {}),
      state: { jobs: [], createdAt: String(Math.floor(this.now() / 1000)), deletedAt: "0" },
    }
    this.state.dispatches.insert(dispatch.id, dispatch)
    return dispatch
  }

  private dispatchService(method: string, input: Input): Response {
    if (typeof input.room !== "string" || !input.room)
      return this.error("invalid_argument", "room is required")
    const roomName = input.room
    const dispatchId = input.dispatchId ?? input.dispatch_id
    if (dispatchId !== undefined && typeof dispatchId !== "string")
      return this.error("invalid_argument", "dispatch_id must be a string")
    if (method === "CreateDispatch") {
      const agentName = input.agentName ?? input.agent_name
      if (typeof agentName !== "string" || !agentName)
        return this.error("invalid_argument", "agent_name is required")
      if (input.metadata !== undefined && typeof input.metadata !== "string")
        return this.error("invalid_argument", "metadata must be a string")
      this.createRoom({ name: roomName })
      return this.json(
        this.dispatchView(
          this.insertDispatch(
            roomName,
            agentName,
            typeof input.metadata === "string" ? input.metadata : "",
          ),
        ),
      )
    }
    if (method === "ListDispatch")
      return this.json({
        agentDispatches: this.state.dispatches
          .list({
            order: "oldest",
            where: (dispatch) =>
              dispatch.room === roomName && (!dispatchId || dispatch.id === dispatchId),
          })
          .map(({ value }) => this.dispatchView(value)),
      })
    if (method === "DeleteDispatch") {
      if (typeof dispatchId !== "string" || !dispatchId)
        return this.error("invalid_argument", "dispatch_id is required")
      const dispatch = this.state.dispatches.get(dispatchId)
      if (!dispatch || dispatch.room !== roomName)
        return this.error("not_found", "dispatch not found", 404)
      this.state.dispatches.delete(dispatchId)
      return this.json(
        this.dispatchView({
          ...dispatch,
          state: { ...dispatch.state, deletedAt: String(Math.floor(this.now() / 1000)) },
        }),
      )
    }
    return this.error("unimplemented", `AgentDispatchService.${method} is not implemented`, 501)
  }

  private async authorize(request: Request, service: string, method: string, input: Input) {
    const raw = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
    const claims = raw ? await verifyJwt(raw, this.keys, this.now()) : undefined
    if (!claims) return undefined
    const video = record(claims.video)
    const sip = record(claims.sip)
    if (service === "SIP") return sip.admin === true || sip.call === true ? claims : undefined
    if (service === "Egress") return video.roomRecord === true ? claims : undefined
    const required =
      method === "CreateRoom" || method === "DeleteRoom"
        ? "roomCreate"
        : method === "ListRooms"
          ? "roomList"
          : "roomAdmin"
    if (video[required] !== true) return undefined
    const room = input.room ?? input.roomName
    return typeof video.room === "string" && typeof room === "string" && video.room !== room
      ? undefined
      : claims
  }
  private async roomService(method: string, input: Input) {
    if (method === "CreateRoom") {
      const room = this.createRoom(input)
      return room
        ? this.json(this.publicRoom(room))
        : this.error("invalid_argument", "room name is required")
    }
    if (method === "ListRooms") {
      this.expireRooms()
      const names = Array.isArray(input.names) ? new Set(input.names) : undefined
      const rooms = this.state.rooms
        .list({ order: "oldest", where: (r) => !names?.size || names.has(r.name) })
        .map(({ value }) => this.publicRoom(value))
      return this.json({ rooms })
    }
    if (method === "DeleteRoom")
      return typeof input.room === "string" && this.deleteRoom(input.room)
        ? this.json({})
        : this.error("not_found", "room not found", 404)
    if (method === "UpdateRoomMetadata") {
      const room = this.room(input.room)
      if (!room) return this.error("not_found", "room not found", 404)
      const next = { ...room, metadata: typeof input.metadata === "string" ? input.metadata : "" }
      this.state.rooms.insert(room.name, next)
      return this.json(this.publicRoom(next))
    }
    if (method === "ListParticipants") {
      if (!this.room(input.room)) return this.error("not_found", "room not found", 404)
      return this.json({
        participants: this.state.participants
          .list({ where: (p) => p.room === input.room, order: "oldest" })
          .map(({ value }) => this.publicParticipant(value)),
      })
    }
    if (method === "GetParticipant") {
      const participant = this.participant(input.room, input.identity)
      return participant
        ? this.json(this.publicParticipant(participant))
        : this.error("not_found", "participant not found", 404)
    }
    if (method === "RemoveParticipant")
      return typeof input.room === "string" &&
        typeof input.identity === "string" &&
        this.remove(input.room, input.identity)
        ? this.json({})
        : this.error("not_found", "participant not found", 404)
    if (method === "UpdateParticipant") {
      const participant = this.participant(input.room, input.identity)
      if (!participant || typeof input.room !== "string" || typeof input.identity !== "string")
        return this.error("not_found", "participant not found", 404)
      const next = {
        ...participant,
        ...(typeof input.metadata === "string" ? { metadata: input.metadata } : {}),
        ...(typeof input.name === "string" ? { name: input.name } : {}),
        ...(input.attributes && typeof input.attributes === "object"
          ? {
              attributes: {
                ...participant.attributes,
                ...(input.attributes as Record<string, string>),
              },
            }
          : {}),
        ...(input.permission && typeof input.permission === "object"
          ? { permission: input.permission as Record<string, boolean> }
          : {}),
      }
      this.state.participants.insert(this.state.participantId(input.room, input.identity), next)
      this.notify({
        event: "participant_updated",
        room: { name: input.room },
        participant: this.publicParticipant(next),
      })
      return this.json(this.publicParticipant(next))
    }
    if (method === "MutePublishedTrack") {
      const participant = this.participant(input.room, input.identity)
      const index = participant?.tracks.findIndex((track) => track.sid === input.trackSid) ?? -1
      if (
        !participant ||
        index < 0 ||
        typeof input.room !== "string" ||
        typeof input.identity !== "string"
      )
        return this.error("not_found", "track not found", 404)
      const track = { ...(participant.tracks[index] as LiveKitTrack), muted: input.muted === true }
      const tracks = [...participant.tracks]
      tracks[index] = track
      this.state.participants.insert(this.state.participantId(input.room, input.identity), {
        ...participant,
        tracks,
      })
      return this.json({ track })
    }
    if (method === "SendData") {
      if (typeof input.room !== "string" || !this.room(input.room))
        return this.error("not_found", "room not found", 404)
      const identities = Array.isArray(input.destinationIdentities)
        ? input.destinationIdentities
        : []
      const sids = Array.isArray(input.destinationSids) ? input.destinationSids : []
      const recipients = this.state.participants
        .list({
          where: (p) =>
            p.room === input.room &&
            ((!identities.length && !sids.length) ||
              identities.includes(p.identity) ||
              sids.includes(p.sid)),
        })
        .map(({ value }) => value)
      const message: DataMessage = {
        id: this.state.ids.next("DP_", 20),
        room: input.room,
        data: typeof input.data === "string" ? input.data : "",
        kind: typeof input.kind === "string" ? input.kind : "RELIABLE",
        ...(typeof input.topic === "string" ? { topic: input.topic } : {}),
        createdAt: this.now(),
      }
      for (const participant of recipients)
        this.state.inbox.insert(`${participant.sid}\0${message.id}`, {
          ...message,
          participantSid: participant.sid,
        })
      return this.json({})
    }
    return this.error("unimplemented", `RoomService.${method} is not implemented`, 501)
  }
  private async asyncService(service: "Egress" | "SIP", method: string, input: Input) {
    const kind = service === "Egress" ? "egress" : "sip"
    if (method.startsWith("List"))
      return this.json({
        items: this.state.resources
          .list({ where: (r) => r.kind === kind })
          .map(({ value }) => value.input),
      })
    if (method.startsWith("Stop") || method.startsWith("Delete")) {
      const id = String(
        input.egressId ?? input.sipCallId ?? input.sipTrunkId ?? input.sipDispatchRuleId ?? "",
      )
      const current = this.state.resources.get(id)
      if (!current) return this.error("not_found", `${kind} resource not found`, 404)
      const next = this.transitionResource(
        id,
        kind === "egress" ? "EGRESS_COMPLETE" : "DISCONNECTED",
      )
      return this.json(next?.input ?? {})
    }
    if (method.startsWith("Start") || method.startsWith("Create")) {
      const id = this.state.ids.next(kind === "egress" ? "EG_" : "SC_", 24)
      const roomName =
        typeof input.roomName === "string"
          ? input.roomName
          : typeof input.room === "string"
            ? input.room
            : undefined
      const output: Input =
        kind === "egress"
          ? {
              egressId: id,
              roomName: roomName ?? "",
              status: "EGRESS_STARTING",
              startedAt: String(this.now() * 1_000_000),
              ...input,
            }
          : {
              participantId: this.state.ids.next("PA_", 24),
              participantIdentity:
                typeof input.participantIdentity === "string"
                  ? input.participantIdentity
                  : `sip-${id}`,
              roomName: roomName ?? "",
              sipCallId: id,
            }
      const resource: AsyncResource = {
        id,
        kind,
        status: kind === "egress" ? "EGRESS_STARTING" : "DIALING",
        ...(roomName ? { roomName } : {}),
        input: output,
      }
      this.state.resources.insert(id, resource)
      this.emit(
        kind === "egress"
          ? { event: "egress_started", egressInfo: output }
          : { event: "sip_call_started", sipCall: output },
      )
      return this.json(output)
    }
    return this.error("unimplemented", `${service}.${method} is not implemented`, 501)
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (path === "/rtc" || path === "/rtc/validate") {
      return this.error(
        "unimplemented",
        "Mockingbird emulator limitation: LiveKit signaling and WebRTC transport are unsupported; use the Twirp APIs and synthetic participant controls",
        501,
      )
    }
    if (request.method !== "POST")
      return this.error("bad_route", "Twirp endpoints require POST", 404)
    const match = new URL(request.url).pathname.match(
      /^\/twirp\/livekit\.(RoomService|AgentDispatchService|Egress|SIP)\/([^/]+)$/,
    )
    if (!match) return this.error("bad_route", "unknown Twirp route", 404)
    const service = match[1] as "RoomService" | "AgentDispatchService" | "Egress" | "SIP"
    const method = match[2] as string
    const parsed = await request.json().catch(() => ({}))
    if (
      service === "AgentDispatchService" &&
      (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    )
      return this.error("invalid_argument", "expected a JSON object")
    const input = parsed as Input
    if (!(await this.authorize(request, service, method, input)))
      return this.error("unauthenticated", "invalid or insufficient LiveKit token", 401)
    return service === "RoomService"
      ? this.roomService(method, input)
      : service === "AgentDispatchService"
        ? this.dispatchService(method, input)
        : this.asyncService(service, method, input)
  }
}

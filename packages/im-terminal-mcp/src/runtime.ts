// Matrix terminal runtime coordinating identity, MatrixClient, CursorStore, and SyncEngine.
import { CursorStore } from './cursor-store.ts'
import { resolveStateFilePath, toPublicIdentity } from './identity.ts'
import { MatrixApiError, MatrixClient, type MatrixCreateRoomRequest } from './matrix-client.ts'
import { sanitizeUntrustedContent, sanitizeUntrustedText } from './sanitize.ts'
import { SyncEngine } from './sync-engine.ts'
import type {
  MatrixEvent,
  PublicTerminalIdentity,
  ResolvedIdentity,
  RoomInviteSummary,
  RoomMemberSummary,
  RoomSummary,
  SanitizedRoomEvent,
  TerminalConfig,
  TerminalConfigResult,
} from './types.ts'
import {
  evaluateWakeupGate,
  extractDirectRoomIds,
  extractDirectRoomIdsFromAccountData,
} from './wakeup-gate.ts'

const ROOMS_OVERVIEW_FILTER = {
  presence: { types: [] },
  account_data: { types: ['m.direct'] },
  room: {
    timeline: { limit: 0 },
    ephemeral: { types: [] },
    account_data: { types: [] },
  },
}

function extractServerName(userId: string, homeserver: string): string {
  const colonIdx = userId.indexOf(':')
  if (colonIdx > 0 && colonIdx < userId.length - 1) {
    return userId.slice(colonIdx + 1)
  }
  try {
    return new URL(homeserver).host
  } catch {
    return 'localhost'
  }
}

export class ImTerminalRuntime {
  readonly configResult: TerminalConfigResult
  private readonly client: MatrixClient | null
  private cursorStore: CursorStore | null = null
  private syncEngine: SyncEngine | null = null
  private resolvedIdentity: ResolvedIdentity | null = null

  constructor(configResult: TerminalConfigResult, options?: { fetchImpl?: typeof fetch }) {
    this.configResult = configResult
    if (configResult.configured) {
      this.client = new MatrixClient({
        homeserver: configResult.config.homeserver,
        accessToken: configResult.config.accessToken,
        fetchImpl: options?.fetchImpl,
      })
    } else {
      this.client = null
    }
  }

  getRedactionSecret(): string | null {
    return this.configResult.configured ? this.configResult.config.accessToken : null
  }

  private requireConfigured(): { config: TerminalConfig; client: MatrixClient } {
    if (!this.configResult.configured || !this.client) {
      const reason = this.configResult.configured ? 'Terminal client unavailable.' : this.configResult.reason
      const hint = this.configResult.configured ? '' : ` ${this.configResult.hint}`
      throw new Error(`${reason}${hint}`)
    }
    return { config: this.configResult.config, client: this.client }
  }

  async ensureIdentity(): Promise<{
    config: TerminalConfig
    client: MatrixClient
    identity: ResolvedIdentity
    cursorStore: CursorStore
    syncEngine: SyncEngine
  }> {
    const { config, client } = this.requireConfigured()

    if (!this.resolvedIdentity) {
      const whoami = await client.whoami()
      const userId = whoami.user_id?.trim() || config.userId
      if (!userId) {
        throw new Error('Matrix /account/whoami did not return user_id and IM_USER_ID is not set.')
      }
      const deviceId = whoami.device_id?.trim() || config.deviceId || 'default'
      this.resolvedIdentity = {
        homeserver: config.homeserver,
        userId,
        deviceId,
      }
    }

    if (!this.cursorStore) {
      const statePath = resolveStateFilePath(config, this.resolvedIdentity.userId, this.resolvedIdentity.deviceId)
      this.cursorStore = new CursorStore(statePath)
    }

    if (!this.syncEngine) {
      this.syncEngine = new SyncEngine(client, this.cursorStore, {
        subscribedAlertTypes: config.subscribedAlertTypes,
        taskEventTypes: config.taskEventTypes,
        resultEventTypes: config.resultEventTypes,
        authorizedTaskSenders: config.authorizedTaskSenders,
      })
    }

    return {
      config,
      client,
      identity: this.resolvedIdentity,
      cursorStore: this.cursorStore,
      syncEngine: this.syncEngine,
    }
  }

  async resolveRoomId(roomIdOrAlias: string): Promise<string> {
    const { client } = this.requireConfigured()
    if (roomIdOrAlias.startsWith('#')) {
      const resolved = await client.resolveRoomAlias(roomIdOrAlias)
      if (!resolved.room_id) {
        throw new Error(`Could not resolve room alias "${roomIdOrAlias}".`)
      }
      return resolved.room_id
    }
    return roomIdOrAlias
  }

  async whoami(): Promise<PublicTerminalIdentity> {
    if (!this.configResult.configured) {
      return toPublicIdentity({
        connected: false,
        configured: false,
        reason: this.configResult.reason,
        hint: this.configResult.hint,
      })
    }
    const { identity, cursorStore } = await this.ensureIdentity()
    const nextBatch = await cursorStore.getNextBatch(identity.userId, identity.deviceId)
    return toPublicIdentity({
      connected: true,
      configured: true,
      homeserver: identity.homeserver,
      userId: identity.userId,
      deviceId: identity.deviceId,
      nextBatch,
      stateFile: cursorStore.getFilePath(),
    })
  }

  async listRooms(options?: { includeMembers?: boolean }): Promise<{
    ok: true
    spaces: RoomSummary[]
    rooms: RoomSummary[]
    invites: RoomInviteSummary[]
    trustBoundary: 'untrusted-external-im'
  }> {
    const { client, identity, cursorStore } = await this.ensureIdentity()
    const includeMembers = options?.includeMembers !== false

    // Non-advancing filtered sync retrieves joined rooms, spaces, `m.direct` account data,
    // and pending invites without modifying the device's saved next_batch cursor.
    const overview = await client.sync({
      timeoutMs: 0,
      filter: ROOMS_OVERVIEW_FILTER,
    })

    const directRoomIds = extractDirectRoomIdsFromAccountData(overview.account_data?.events) ?? new Set<string>()
    await cursorStore.setDirectRoomIds(identity.userId, directRoomIds)

    const spaces: RoomSummary[] = []
    const rooms: RoomSummary[] = []

    const joined = overview.rooms?.join ?? {}
    for (const [roomId, roomData] of Object.entries(joined)) {
      const stateEvents = roomData.state?.events ?? []
      let name: string | null = null
      let topic: string | null = null
      let canonicalAlias: string | null = null
      let isSpace = false
      const childRoomIds: string[] = []
      const stateMembers: RoomMemberSummary[] = []

      for (const ev of stateEvents) {
        if (ev.type === 'm.room.create' && ev.content?.type === 'm.space') {
          isSpace = true
        } else if (ev.type === 'm.room.name' && typeof ev.content?.name === 'string') {
          name = sanitizeUntrustedText(ev.content.name)
        } else if (ev.type === 'm.room.topic' && typeof ev.content?.topic === 'string') {
          topic = sanitizeUntrustedText(ev.content.topic)
        } else if (ev.type === 'm.room.canonical_alias' && typeof ev.content?.alias === 'string') {
          canonicalAlias = ev.content.alias
        } else if (ev.type === 'm.space.child' && typeof ev.state_key === 'string' && ev.state_key.length > 0) {
          const via = ev.content?.via
          if (Array.isArray(via) && via.length > 0) {
            childRoomIds.push(ev.state_key)
          }
        } else if (ev.type === 'm.room.member' && ev.content?.membership === 'join' && typeof ev.state_key === 'string') {
          stateMembers.push({
            userId: ev.state_key,
            displayName: typeof ev.content?.displayname === 'string' ? sanitizeUntrustedText(ev.content.displayname) : null,
          })
        }
      }

      let members: RoomMemberSummary[] | undefined
      if (includeMembers) {
        if (stateMembers.length > 0) {
          members = stateMembers
        } else {
          try {
            const joinedMembers = await client.getJoinedMembers(roomId)
            members = Object.entries(joinedMembers.joined ?? {}).map(([uid, info]) => ({
              userId: uid,
              displayName: typeof info?.display_name === 'string' ? sanitizeUntrustedText(info.display_name) : null,
            }))
          } catch {
            members = []
          }
        }
      }

      const summaryCount = roomData.summary?.['m.joined_member_count']
      const memberCount =
        typeof summaryCount === 'number' ? summaryCount : members ? members.length : null

      const summary: RoomSummary = {
        roomId,
        name,
        topic,
        canonicalAlias,
        isSpace,
        isDirect: !isSpace && directRoomIds.has(roomId),
        childRoomIds,
        memberCount,
        ...(includeMembers ? { members } : {}),
      }

      if (isSpace) spaces.push(summary)
      else rooms.push(summary)
    }

    const invites: RoomInviteSummary[] = []
    const invited = overview.rooms?.invite ?? {}
    for (const [roomId, invData] of Object.entries(invited)) {
      const stateEvents = invData.invite_state?.events ?? []
      let name: string | null = null
      let isSpace = false
      let inviter: string | null = null
      for (const ev of stateEvents) {
        if (ev.type === 'm.room.name' && typeof ev.content?.name === 'string') {
          name = sanitizeUntrustedText(ev.content.name)
        } else if (ev.type === 'm.room.create' && ev.content?.type === 'm.space') {
          isSpace = true
        } else if (ev.type === 'm.room.member' && ev.content?.membership === 'invite' && typeof ev.sender === 'string') {
          inviter = ev.sender
        }
      }
      invites.push({ roomId, name, isSpace, inviter })
    }

    return {
      ok: true,
      spaces,
      rooms,
      invites,
      trustBoundary: 'untrusted-external-im',
    }
  }

  async readRoom(params: {
    roomId: string
    limit?: number
    from?: string
    dir?: 'b' | 'f'
    eventTypes?: string[]
  }): Promise<{
    ok: true
    roomId: string
    dir: 'b' | 'f'
    order: 'chronological'
    start: string | null
    end: string | null
    events: SanitizedRoomEvent[]
    trustBoundary: 'untrusted-external-im'
  }> {
    const { client, identity, cursorStore, syncEngine } = await this.ensureIdentity()
    const roomId = await this.resolveRoomId(params.roomId)
    const dir = params.dir ?? 'b'
    const limit = params.limit !== undefined ? Math.max(1, Math.floor(params.limit)) : 50

    let res
    try {
      res = await client.getRoomMessages(roomId, {
        from: params.from,
        dir,
        limit,
      })
    } catch (err) {
      // Fallback for older homeservers requiring an explicit `from` token on /messages.
      if (!params.from && err instanceof MatrixApiError && err.errcode === 'M_MISSING_PARAM') {
        const overview = await client.sync({ timeoutMs: 0, filter: ROOMS_OVERVIEW_FILTER })
        const fallbackFrom = overview.rooms?.join?.[roomId]?.timeline?.prev_batch ?? overview.next_batch
        res = await client.getRoomMessages(roomId, {
          from: fallbackFrom,
          dir,
          limit,
        })
      } else {
        throw err
      }
    }

    const rawChunk: MatrixEvent[] = Array.isArray(res.chunk) ? res.chunk : []
    const chronological = dir === 'b' ? [...rawChunk].reverse() : rawChunk
    const typeFilter = params.eventTypes && params.eventTypes.length > 0 ? new Set(params.eventTypes) : null
    const handledIds = await cursorStore.getHandledEventIds(identity.userId)
    const directContent = await client.getAccountData(identity.userId, 'm.direct')
    const directRoomIds = extractDirectRoomIds(directContent)
    await cursorStore.setDirectRoomIds(identity.userId, directRoomIds)
    const gateCtx = syncEngine.buildGateContext(identity.userId, handledIds, directRoomIds)

    const events: SanitizedRoomEvent[] = []
    for (const raw of chronological) {
      if (typeFilter && !typeFilter.has(raw.type)) continue
      const eventWithRoom = raw.room_id ? raw : { ...raw, room_id: roomId }
      events.push({
        eventId: raw.event_id,
        roomId,
        type: raw.type,
        sender: raw.sender,
        originServerTs: typeof raw.origin_server_ts === 'number' ? raw.origin_server_ts : null,
        content: sanitizeUntrustedContent(raw.content ?? {}),
        untrusted: true,
        wakeup: evaluateWakeupGate(eventWithRoom, gateCtx),
      })
    }

    return {
      ok: true,
      roomId,
      dir,
      order: 'chronological',
      start: res.start ?? null,
      end: res.end ?? null,
      events,
      trustBoundary: 'untrusted-external-im',
    }
  }

  async sendEvent(params: {
    roomId: string
    body?: string
    msgtype?: 'm.text' | 'm.notice'
    mentions?: string[]
    eventType?: string
    content?: Record<string, unknown>
    txnId?: string
    replyToEventId?: string
    ackEventId?: string
  }): Promise<{
    ok: true
    roomId: string
    eventId: string
    eventType: string
    txnId: string
    ackedEventId: string | null
  }> {
    const { client, identity, cursorStore } = await this.ensureIdentity()
    const roomId = await this.resolveRoomId(params.roomId)
    const eventType = params.eventType?.trim() || 'm.room.message'

    const payload: Record<string, unknown> = params.content ? { ...params.content } : {}

    if (eventType === 'm.room.message') {
      const body = params.body ?? (typeof payload.body === 'string' ? payload.body : undefined)
      if (!body || body.trim().length === 0) {
        throw new Error('Sending m.room.message requires a non-empty "body" parameter.')
      }
      payload.msgtype = params.msgtype ?? (typeof payload.msgtype === 'string' ? payload.msgtype : 'm.text')
      payload.body = body
      if (params.mentions && params.mentions.length > 0) {
        payload['m.mentions'] = { user_ids: [...new Set(params.mentions)] }
      } else if (payload['m.mentions'] === undefined) {
        // Explicit empty m.mentions prevents accidental legacy mention triggering on plain replies.
        payload['m.mentions'] = {}
      }
    } else {
      if (params.body !== undefined && payload.body === undefined) {
        payload.body = params.body
      }
      if (Object.keys(payload).length === 0) {
        throw new Error(`Sending custom event "${eventType}" requires a non-empty "content" object (or "body").`)
      }
      if (params.mentions && params.mentions.length > 0) {
        payload['m.mentions'] = { user_ids: [...new Set(params.mentions)] }
      }
    }

    if (params.replyToEventId) {
      payload['m.relates_to'] = {
        ...(typeof payload['m.relates_to'] === 'object' && payload['m.relates_to'] !== null
          ? (payload['m.relates_to'] as Record<string, unknown>)
          : {}),
        'm.in_reply_to': { event_id: params.replyToEventId },
      }
    }

    const sent = await client.sendEvent(roomId, eventType, payload, params.txnId)

    let ackedEventId: string | null = null
    if (params.ackEventId) {
      await cursorStore.markHandled(identity.userId, [params.ackEventId])
      ackedEventId = params.ackEventId
    }

    return {
      ok: true,
      roomId,
      eventId: sent.event_id,
      eventType,
      txnId: sent.txnId,
      ackedEventId,
    }
  }

  async manageRoom(params: {
    action: 'create' | 'join' | 'invite' | 'leave' | 'link_space_child'
    name?: string
    topic?: string
    isSpace?: boolean
    visibility?: 'private' | 'public'
    preset?: 'private_chat' | 'trusted_private_chat' | 'public_chat'
    invite?: string[]
    roomAliasName?: string
    isDirect?: boolean
    parentSpaceId?: string
    roomId?: string
    roomIdOrAlias?: string
    userId?: string
    spaceId?: string
    via?: string[]
    reason?: string
  }): Promise<Record<string, unknown>> {
    const { client, identity } = await this.ensureIdentity()

    switch (params.action) {
      case 'create': {
        const req: MatrixCreateRoomRequest = {
          visibility: params.visibility ?? 'private',
          preset: params.preset ?? 'private_chat',
        }
        if (params.name) req.name = params.name
        if (params.topic) req.topic = params.topic
        if (params.invite && params.invite.length > 0) req.invite = params.invite
        if (params.roomAliasName) req.room_alias_name = params.roomAliasName
        if (params.isDirect !== undefined) req.is_direct = params.isDirect
        if (params.isSpace) req.creation_content = { type: 'm.space' }

        const created = await client.createRoom(req)

        if (params.parentSpaceId) {
          const parentSpaceId = await this.resolveRoomId(params.parentSpaceId)
          const serverName = extractServerName(identity.userId, identity.homeserver)
          await client.sendStateEvent(parentSpaceId, 'm.space.child', created.room_id, {
            via: [serverName],
          })
        }

        return {
          ok: true,
          action: 'create',
          roomId: created.room_id,
          isSpace: Boolean(params.isSpace),
          parentSpaceId: params.parentSpaceId ?? null,
        }
      }

      case 'join': {
        const target = params.roomIdOrAlias || params.roomId
        if (!target) {
          throw new Error('im_room_manage action "join" requires "roomIdOrAlias" (or "roomId").')
        }
        const joined = await client.joinRoom(target)
        return {
          ok: true,
          action: 'join',
          roomId: joined.room_id,
        }
      }

      case 'invite': {
        if (!params.roomId) throw new Error('im_room_manage action "invite" requires "roomId".')
        if (!params.userId) throw new Error('im_room_manage action "invite" requires "userId".')
        const roomId = await this.resolveRoomId(params.roomId)
        await client.inviteUser(roomId, params.userId, params.reason)
        return {
          ok: true,
          action: 'invite',
          roomId,
          userId: params.userId,
        }
      }

      case 'leave': {
        if (!params.roomId) throw new Error('im_room_manage action "leave" requires "roomId".')
        const roomId = await this.resolveRoomId(params.roomId)
        await client.leaveRoom(roomId, params.reason)
        return {
          ok: true,
          action: 'leave',
          roomId,
        }
      }

      case 'link_space_child': {
        if (!params.spaceId) throw new Error('im_room_manage action "link_space_child" requires "spaceId".')
        if (!params.roomId) throw new Error('im_room_manage action "link_space_child" requires "roomId".')
        const spaceId = await this.resolveRoomId(params.spaceId)
        const roomId = await this.resolveRoomId(params.roomId)
        const via =
          params.via && params.via.length > 0
            ? params.via
            : [extractServerName(identity.userId, identity.homeserver)]
        await client.sendStateEvent(spaceId, 'm.space.child', roomId, { via })
        return {
          ok: true,
          action: 'link_space_child',
          spaceId,
          roomId,
          via,
        }
      }

      default:
        throw new Error(
          `Unsupported im_room_manage action "${String(params.action)}". Expected one of: create, join, invite, leave, link_space_child.`,
        )
    }
  }

  async waitEvents(params: {
    timeoutMs?: number
    onlyActionable?: boolean
    roomIds?: string[]
    includeInvites?: boolean
    markHandledEventIds?: string[]
    autoMarkHandled?: boolean
  }): Promise<Record<string, unknown>> {
    const { identity, cursorStore, syncEngine } = await this.ensureIdentity()

    if (params.markHandledEventIds && params.markHandledEventIds.length > 0) {
      await cursorStore.markHandled(identity.userId, params.markHandledEventIds)
    }

    let resolvedRoomIds: string[] | undefined
    if (params.roomIds && params.roomIds.length > 0) {
      resolvedRoomIds = await Promise.all(params.roomIds.map((r) => this.resolveRoomId(r)))
    }

    const result = await syncEngine.waitForEvents({
      userId: identity.userId,
      deviceId: identity.deviceId,
      timeoutMs: params.timeoutMs,
      onlyActionable: params.onlyActionable,
      roomIds: resolvedRoomIds,
      includeInvites: params.includeInvites,
      autoMarkHandled: params.autoMarkHandled,
    })

    return {
      ok: true,
      ...result,
      trustBoundary: 'untrusted-external-im',
    }
  }
}

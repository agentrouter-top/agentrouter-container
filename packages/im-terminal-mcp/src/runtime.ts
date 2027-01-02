// Matrix terminal runtime coordinating identity, MatrixClient, CursorStore, SyncEngine,
// pre-send freshness guard, queued multi-message reply, media inbox, and watcher lock.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { CursorStore } from './cursor-store.ts'
import {
  buildRoomMetaMap,
  loadTopologyFile,
  resolveStateFilePath,
  resolveTopologyRoomTarget,
  toPublicIdentity,
} from './identity.ts'
import { MatrixApiError, MatrixClient, type MatrixCreateRoomRequest } from './matrix-client.ts'
import { enrichEventsWithMedia } from './media-inbox.ts'
import { sanitizeUntrustedContent, sanitizeUntrustedText } from './sanitize.ts'
import { SyncEngine } from './sync-engine.ts'
import type {
  BackfilledRoomInfo,
  MatrixEvent,
  PublicTerminalIdentity,
  ResolvedIdentity,
  RoomInviteSummary,
  RoomMemberSummary,
  RoomMeta,
  RoomSummary,
  SanitizedRoomEvent,
  SendEventResult,
  SendSingleSuccessResult,
  SentSegmentInfo,
  TerminalConfig,
  TerminalConfigResult,
} from './types.ts'
import { evaluateWakeupGate, extractDirectRoomIds, extractDirectRoomIdsFromAccountData } from './wakeup-gate.ts'
import { isProcessAlive, WatcherLockGuard, type WatcherSupersededInfo } from './watcher-lock.ts'

export const FRESHNESS_WINDOW_LIMIT = 20
export const DEFAULT_SEGMENT_DELAY_MS = 800
export const DEFAULT_WATCH_SYNC_TIMEOUT_MS = 25_000

const ROOMS_OVERVIEW_FILTER = {
  presence: { types: [] },
  account_data: { types: ['m.direct'] },
  room: {
    timeline: { limit: 0 },
    ephemeral: { types: [] },
    account_data: { types: [] },
  },
}

export interface SendEventParams {
  roomId: string
  body?: string
  messages?: string[]
  msgtype?: 'm.text' | 'm.notice'
  mentions?: string[]
  eventType?: string
  content?: Record<string, unknown>
  txnId?: string
  replyToEventId?: string
  ackEventId?: string
  expectedLatestEventId?: string
  force?: boolean
  segmentDelayMs?: number
  signal?: AbortSignal
}

export interface CheckUnreadResult {
  status: 'signal' | 'empty'
  mode: 'check_unread'
  userId: string
  count: number
  nextBatch: string
  events: SanitizedRoomEvent[]
  backfilledRooms: BackfilledRoomInfo[]
}

export type WatchSignalsResult =
  | {
      status: 'signal'
      userId: string
      count: number
      nextBatch: string
      events: SanitizedRoomEvent[]
      backfilledRooms: BackfilledRoomInfo[]
    }
  | ({ status: 'superseded' } & WatcherSupersededInfo)
  | {
      status: 'locked'
      holder_pid: number | null
      holder_started_at_utc: string | null
      hint: string
    }
  | { status: 'aborted' | 'timeout' }

export type ReplyCommandResult =
  | {
      ok: true
      status: 'replied'
      roomId: string
      ackEventId: string | null
      outcome: string
      resultEventId: string | null
      messageEventId: string
      sentCount: number
      sentEvents: SentSegmentInfo[]
    }
  | Extract<SendEventResult, { ok: false }>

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

function formatUtcIso(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/u, 'Z')
}

function makeDeterministicTxnId(prefix: string, parts: ReadonlyArray<string>): string {
  const h = createHash('sha256')
  for (const part of parts) {
    h.update(part)
    h.update('\0')
  }
  return `${prefix}-${h.digest('hex').slice(0, 24)}`
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isResultType(eventType: string, resultTypes: ReadonlySet<string>): boolean {
  if (resultTypes.has(eventType)) return true
  for (const base of resultTypes) {
    if (eventType.startsWith(`${base}.`)) return true
  }
  return false
}

function isPeerConversationalEvent(
  event: MatrixEvent,
  selfUserId: string,
  taskTypes: ReadonlySet<string>,
  resultTypes: ReadonlySet<string>,
): boolean {
  if (!event || typeof event !== 'object') return false
  if (event.sender === selfUserId) return false
  if (event.state_key !== undefined) return false
  if (isResultType(event.type, resultTypes)) return false
  return event.type === 'm.room.message' || taskTypes.has(event.type)
}

export class ImTerminalRuntime {
  readonly configResult: TerminalConfigResult
  private readonly client: MatrixClient | null
  private cursorStore: CursorStore | null = null
  private syncEngine: SyncEngine | null = null
  private resolvedIdentity: ResolvedIdentity | null = null
  private topologyCache: Record<string, unknown> | null = null
  private roomMetaCache: Map<string, RoomMeta> | null = null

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

  private getTopologyAndMeta(config: TerminalConfig): {
    topology: Record<string, unknown>
    roomMetaMap: Map<string, RoomMeta>
    extraDirectRoomIds: Set<string>
  } {
    if (!this.topologyCache) {
      this.topologyCache = config.topologyFile ? loadTopologyFile(config.topologyFile) : {}
      this.roomMetaCache = buildRoomMetaMap(this.topologyCache)
    }
    const roomMetaMap = this.roomMetaCache ?? new Map<string, RoomMeta>()
    const extraDirectRoomIds = new Set<string>()
    for (const meta of roomMetaMap.values()) {
      if (meta.isDirect) extraDirectRoomIds.add(meta.roomId)
    }
    return { topology: this.topologyCache, roomMetaMap, extraDirectRoomIds }
  }

  async ensureIdentity(signal?: AbortSignal): Promise<{
    config: TerminalConfig
    client: MatrixClient
    identity: ResolvedIdentity
    cursorStore: CursorStore
    syncEngine: SyncEngine
    roomMetaMap: Map<string, RoomMeta>
  }> {
    const { config, client } = this.requireConfigured()
    const { roomMetaMap, extraDirectRoomIds } = this.getTopologyAndMeta(config)

    if (!this.resolvedIdentity) {
      const whoami = await client.whoami(signal)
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
        ignoreRecoveredAlerts: config.ignoreRecoveredAlerts,
        ignoreDevAlerts: config.ignoreDevAlerts,
        wakingAlertSeverities: config.wakingAlertSeverities,
        mediaDir: config.mediaDir,
        redactionSecret: config.accessToken,
        roomMetaMap,
        extraDirectRoomIds,
      })
    }

    return {
      config,
      client,
      identity: this.resolvedIdentity,
      cursorStore: this.cursorStore,
      syncEngine: this.syncEngine,
      roomMetaMap,
    }
  }

  async resolveRoomId(roomIdOrAlias: string): Promise<string> {
    const { config, client } = this.requireConfigured()
    const trimmed = roomIdOrAlias.trim()
    if (!trimmed) {
      throw new Error('Missing room identifier (expected !roomId, #alias, or topology shortcut).')
    }
    if (trimmed.startsWith('!')) return trimmed

    const { topology } = this.getTopologyAndMeta(config)
    const fromTopology = resolveTopologyRoomTarget(trimmed, topology)
    if (fromTopology) return fromTopology

    if (trimmed.startsWith('#')) {
      const resolved = await client.resolveRoomAlias(trimmed)
      if (!resolved.room_id) {
        throw new Error(`Could not resolve room alias "${trimmed}".`)
      }
      return resolved.room_id
    }
    return trimmed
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

  private async fetchRecentRoomMessages(
    client: MatrixClient,
    roomId: string,
    limit: number,
    options?: { from?: string; dir?: 'b' | 'f'; signal?: AbortSignal },
  ) {
    const dir = options?.dir ?? 'b'
    try {
      return await client.getRoomMessages(roomId, {
        from: options?.from,
        dir,
        limit,
        signal: options?.signal,
      })
    } catch (err) {
      // Fallback for older homeservers requiring an explicit `from` token on /messages.
      // Uses a non-advancing filtered sync and NEVER touches CursorStore.
      if (!options?.from && err instanceof MatrixApiError && err.errcode === 'M_MISSING_PARAM') {
        const overview = await client.sync({
          timeoutMs: 0,
          filter: ROOMS_OVERVIEW_FILTER,
          signal: options?.signal,
        })
        const fallbackFrom = overview.rooms?.join?.[roomId]?.timeline?.prev_batch ?? overview.next_batch
        return await client.getRoomMessages(roomId, {
          from: fallbackFrom,
          dir,
          limit,
          signal: options?.signal,
        })
      }
      throw err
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

    const res = await this.fetchRecentRoomMessages(client, roomId, limit, {
      from: params.from,
      dir,
    })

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

  /**
   * Read-only Pre-send Freshness Guard.
   * Fetches the latest 20 room events via `GET /rooms/{roomId}/messages?dir=b&limit=20`
   * WITHOUT advancing the global `/sync` cursor. Ignores self-sent events, state events,
   * and `top.agentrouter.result` events; aborts if any peer conversational message
   * (`m.room.message` or `top.agentrouter.task`) arrived after `expectedLatestEventId`,
   * or if `expectedLatestEventId` fell out of the 20-event window.
   */
  private async checkRoomFreshness(params: {
    roomId: string
    expectedLatestEventId: string
    signal?: AbortSignal
  }): Promise<
    | { fresh: true }
    | {
        fresh: false
        actualLatestEventId: string | null
        newEvents: SanitizedRoomEvent[]
        baselineOutOfWindow: boolean
      }
  > {
    const { config, client, identity, cursorStore, syncEngine, roomMetaMap } = await this.ensureIdentity(
      params.signal,
    )

    const res = await this.fetchRecentRoomMessages(client, params.roomId, FRESHNESS_WINDOW_LIMIT, {
      dir: 'b',
      signal: params.signal,
    })

    const rawChunk: MatrixEvent[] = Array.isArray(res.chunk) ? res.chunk : []
    const chronological = [...rawChunk].reverse()
    const taskTypes = new Set(config.taskEventTypes)
    const resultTypes = new Set(config.resultEventTypes)

    const baselineIdx = chronological.findIndex((ev) => ev.event_id === params.expectedLatestEventId)
    const baselineOutOfWindow = baselineIdx === -1

    let peerNewRaw: MatrixEvent[]
    if (baselineOutOfWindow) {
      peerNewRaw = chronological.filter((ev) =>
        isPeerConversationalEvent(ev, identity.userId, taskTypes, resultTypes),
      )
    } else {
      const afterBaseline = chronological.slice(baselineIdx + 1)
      peerNewRaw = afterBaseline.filter((ev) =>
        isPeerConversationalEvent(ev, identity.userId, taskTypes, resultTypes),
      )
      if (peerNewRaw.length === 0) {
        return { fresh: true }
      }
    }

    const handledIds = await cursorStore.getHandledEventIds(identity.userId)
    const directRoomIds = await syncEngine.resolveDirectRoomIds(
      identity.userId,
      undefined,
      params.signal,
      true,
    )
    const gateCtx = syncEngine.buildGateContext(identity.userId, handledIds, directRoomIds)
    const meta = roomMetaMap.get(params.roomId)

    const newEvents: SanitizedRoomEvent[] = peerNewRaw.map((raw) => {
      const eventWithRoom = raw.room_id ? raw : { ...raw, room_id: params.roomId }
      const item: SanitizedRoomEvent = {
        eventId: raw.event_id,
        roomId: params.roomId,
        type: raw.type,
        sender: raw.sender,
        originServerTs: typeof raw.origin_server_ts === 'number' ? raw.origin_server_ts : null,
        content: sanitizeUntrustedContent(raw.content ?? {}),
        untrusted: true,
        wakeup: evaluateWakeupGate(eventWithRoom, gateCtx),
      }
      if (meta) {
        if (meta.domain) item.domain = meta.domain
        if (meta.roomName) item.roomName = meta.roomName
        if (meta.roomAlias) item.roomAlias = meta.roomAlias
      }
      return item
    })

    if (config.mediaDir && newEvents.length > 0) {
      await enrichEventsWithMedia(newEvents, {
        downloader: client,
        mediaDir: config.mediaDir,
        signal: params.signal,
        redactionSecret: config.accessToken,
      })
    }

    const actualLatestEventId =
      peerNewRaw[peerNewRaw.length - 1]?.event_id ??
      chronological[chronological.length - 1]?.event_id ??
      null

    return {
      fresh: false,
      actualLatestEventId,
      newEvents,
      baselineOutOfWindow,
    }
  }

  async sendEvent(
    params: SendEventParams & { expectedLatestEventId?: undefined; messages?: undefined },
  ): Promise<SendSingleSuccessResult>
  async sendEvent(params: SendEventParams): Promise<SendEventResult>
  async sendEvent(params: SendEventParams): Promise<SendEventResult> {
    const { client, identity, cursorStore } = await this.ensureIdentity(params.signal)
    const roomId = await this.resolveRoomId(params.roomId)
    const eventType = params.eventType?.trim() || 'm.room.message'
    const force = Boolean(params.force)

    // Queued multi-message reply path.
    if (params.messages !== undefined) {
      if (eventType !== 'm.room.message') {
        throw new Error('Queued "messages" reply is only supported for eventType "m.room.message".')
      }
      if (typeof params.body === 'string' && params.body.trim().length > 0) {
        throw new Error('Specify either "body" or "messages" in im_send, not both.')
      }
      if (!Array.isArray(params.messages) || params.messages.length === 0) {
        throw new Error('Parameter "messages" must be a non-empty array of non-empty strings.')
      }
      const segments = params.messages.map((s) => (typeof s === 'string' ? s : ''))
      if (segments.some((s) => s.trim().length === 0)) {
        throw new Error('Every segment in "messages" must be a non-empty string.')
      }

      const segmentDelayMs =
        params.segmentDelayMs !== undefined && Number.isFinite(params.segmentDelayMs)
          ? Math.max(0, Math.floor(params.segmentDelayMs))
          : DEFAULT_SEGMENT_DELAY_MS
      const baseTxnId = params.txnId?.trim() || `im-${Date.now()}-${randomUUID()}`
      const msgtype =
        params.msgtype ??
        (typeof params.content?.msgtype === 'string' ? params.content.msgtype : 'm.text')

      let currentBaseline = params.expectedLatestEventId?.trim() || undefined
      const sentEvents: SentSegmentInfo[] = []

      for (let i = 0; i < segments.length; i += 1) {
        const segmentBody = segments[i]!

        if (i > 0 && segmentDelayMs > 0) {
          await sleepAbortable(segmentDelayMs, params.signal)
          if (params.signal?.aborted) {
            throw new Error('Queued multi-message send aborted by signal.')
          }
        }

        if (!force && currentBaseline) {
          const check = await this.checkRoomFreshness({
            roomId,
            expectedLatestEventId: currentBaseline,
            signal: params.signal,
          })
          if (!check.fresh) {
            if (i === 0) {
              return {
                ok: false,
                status: 'stale_conversation',
                roomId,
                expectedLatestEventId: currentBaseline,
                actualLatestEventId: check.actualLatestEventId,
                newEvents: check.newEvents,
                hint: check.baselineOutOfWindow
                  ? 'Baseline event fell out of the latest 20 room events. Read newEvents and retry with the new expectedLatestEventId (or pass force: true).'
                  : 'New peer message(s) arrived after expectedLatestEventId. Read newEvents before replying, then retry with the latest eventId (or pass force: true).',
              }
            }
            return {
              ok: false,
              status: 'interrupted',
              roomId,
              sentCount: sentEvents.length,
              sentEvents,
              unsentSegments: segments.slice(i),
              expectedLatestEventId: currentBaseline,
              actualLatestEventId: check.actualLatestEventId,
              newEvents: check.newEvents,
              hint: `Peer interrupted after ${sentEvents.length} of ${segments.length} segment(s). Read newEvents and adjust or re-send unsentSegments with the updated expectedLatestEventId.`,
            }
          }
        }

        const segPayload: Record<string, unknown> = params.content ? { ...params.content } : {}
        segPayload.msgtype = msgtype
        segPayload.body = segmentBody
        if (i === 0 && params.mentions && params.mentions.length > 0) {
          segPayload['m.mentions'] = { user_ids: [...new Set(params.mentions)] }
        } else if (i > 0 || segPayload['m.mentions'] === undefined) {
          segPayload['m.mentions'] = {}
        }
        if (i === 0 && params.replyToEventId) {
          segPayload['m.relates_to'] = {
            ...(typeof segPayload['m.relates_to'] === 'object' && segPayload['m.relates_to'] !== null
              ? (segPayload['m.relates_to'] as Record<string, unknown>)
              : {}),
            'm.in_reply_to': { event_id: params.replyToEventId },
          }
        }

        const segTxnId = `${baseTxnId}-p${i}`
        const sent = await client.sendEvent(roomId, 'm.room.message', segPayload, segTxnId)
        sentEvents.push({
          index: i,
          eventId: sent.event_id,
          txnId: sent.txnId,
          body: segmentBody,
        })
        currentBaseline = sent.event_id
      }

      let ackedEventId: string | null = null
      if (params.ackEventId) {
        await cursorStore.markHandled(identity.userId, [params.ackEventId])
        ackedEventId = params.ackEventId
      }

      return {
        ok: true,
        status: 'sent',
        roomId,
        eventType: 'm.room.message',
        sentCount: sentEvents.length,
        sentEvents,
        eventId: sentEvents[sentEvents.length - 1]!.eventId,
        txnId: baseTxnId,
        ackedEventId,
      }
    }

    // Single-event path.
    const payload: Record<string, unknown> = params.content ? { ...params.content } : {}

    if (eventType === 'm.room.message') {
      const body = params.body ?? (typeof payload.body === 'string' ? payload.body : undefined)
      if (!body || body.trim().length === 0) {
        throw new Error('Sending m.room.message requires a non-empty "body" parameter (or "messages" array).')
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

    const expectedLatest = params.expectedLatestEventId?.trim()
    if (!force && expectedLatest) {
      const check = await this.checkRoomFreshness({
        roomId,
        expectedLatestEventId: expectedLatest,
        signal: params.signal,
      })
      if (!check.fresh) {
        return {
          ok: false,
          status: 'stale_conversation',
          roomId,
          expectedLatestEventId: expectedLatest,
          actualLatestEventId: check.actualLatestEventId,
          newEvents: check.newEvents,
          hint: check.baselineOutOfWindow
            ? 'Baseline event fell out of the latest 20 room events. Read newEvents and retry with the new expectedLatestEventId (or pass force: true).'
            : 'New peer message(s) arrived after expectedLatestEventId. Read newEvents before replying, then retry with the latest eventId (or pass force: true).',
        }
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
    signal?: AbortSignal
  }): Promise<Record<string, unknown>> {
    const { identity, cursorStore, syncEngine } = await this.ensureIdentity(params.signal)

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
      signal: params.signal,
    })

    return {
      ok: true,
      ...result,
      trustBoundary: 'untrusted-external-im',
    }
  }

  /**
   * One-shot check for unread actionable signals (CLI `check-unread`).
   * With `peek: true`, reads without advancing cursor or marking handled.
   */
  async checkUnread(params?: {
    peek?: boolean
    roomIds?: string[]
    signal?: AbortSignal
  }): Promise<CheckUnreadResult> {
    const { identity, syncEngine } = await this.ensureIdentity(params?.signal)
    let resolvedRoomIds: string[] | undefined
    if (params?.roomIds && params.roomIds.length > 0) {
      resolvedRoomIds = await Promise.all(params.roomIds.map((r) => this.resolveRoomId(r)))
    }

    const peek = Boolean(params?.peek)
    const round = await syncEngine.syncOnce({
      userId: identity.userId,
      deviceId: identity.deviceId,
      timeoutMs: 0,
      onlyActionable: true,
      roomIds: resolvedRoomIds,
      includeInvites: false,
      peek,
      autoMarkHandled: !peek,
      signal: params?.signal,
    })

    return {
      status: round.actionableEvents.length > 0 ? 'signal' : 'empty',
      mode: 'check_unread',
      userId: identity.userId,
      count: round.actionableEvents.length,
      nextBatch: round.nextBatch,
      events: round.actionableEvents,
      backfilledRooms: round.backfilledRooms,
    }
  }

  /**
   * Single-shot zero-token long-poll signal watcher with single-instance lock preemption
   * (CLI `watch [--takeover] [--include-backlog] [--timeout-ms ...]`).
   */
  async watchSignals(params?: {
    takeover?: boolean
    includeBacklog?: boolean
    timeoutMs?: number
    maxWaitMs?: number
    lockFile?: string | null
    lockPollMs?: number
    maxErrors?: number
    roomIds?: string[]
    signal?: AbortSignal
    isAliveFn?: (pid: unknown) => boolean
  }): Promise<WatchSignalsResult> {
    const { config } = this.requireConfigured()

    // Determine lock file path: explicit arg > config.lockFile > derived from stateFile.
    const effectiveLockFile =
      params?.lockFile !== undefined
        ? params.lockFile
        : config.lockFile ?? (config.stateFile ? `${config.stateFile}.lock` : null)

    let lockGuard: WatcherLockGuard | null = null
    if (effectiveLockFile) {
      const acquired = WatcherLockGuard.acquire({
        lockFile: effectiveLockFile,
        takeover: Boolean(params?.takeover),
        userId: config.userId ?? '',
        pid: process.pid,
        isAliveFn: params?.isAliveFn ?? isProcessAlive,
      })
      if (!acquired.acquired) {
        return {
          status: 'locked',
          holder_pid: acquired.holder.pid || null,
          holder_started_at_utc: acquired.holder.started_at_utc || null,
          hint: 'Pass --takeover to supersede the existing watcher.',
        }
      }
      lockGuard = acquired.guard
    }

    const abortController = new AbortController()
    let timedOut = false
    let maxWaitTimer: ReturnType<typeof setTimeout> | null = null

    const onOuterAbort = (): void => abortController.abort()
    if (params?.signal) {
      if (params.signal.aborted) abortController.abort()
      else params.signal.addEventListener('abort', onOuterAbort, { once: true })
    }

    if (params?.maxWaitMs !== undefined && Number.isFinite(params.maxWaitMs) && params.maxWaitMs > 0) {
      maxWaitTimer = setTimeout(() => {
        timedOut = true
        abortController.abort()
      }, Math.floor(params.maxWaitMs))
      if (typeof maxWaitTimer.unref === 'function') maxWaitTimer.unref()
    }

    const checkSuperseded = (): WatcherSupersededInfo | null => {
      if (!lockGuard) return null
      return lockGuard.checkNow(() => abortController.abort())
    }

    try {
      lockGuard?.startWatching(() => abortController.abort(), params?.lockPollMs ?? 250)

      const supersededBeforeInit = checkSuperseded()
      if (supersededBeforeInit) return { status: 'superseded', ...supersededBeforeInit }
      if (abortController.signal.aborted) return { status: timedOut ? 'timeout' : 'aborted' }

      let identity: ResolvedIdentity
      let cursorStore: CursorStore
      let syncEngine: SyncEngine
      let resolvedRoomIds: string[] | undefined

      try {
        const ctx = await this.ensureIdentity(abortController.signal)
        identity = ctx.identity
        cursorStore = ctx.cursorStore
        syncEngine = ctx.syncEngine

        if (params?.roomIds && params.roomIds.length > 0) {
          resolvedRoomIds = await Promise.all(params.roomIds.map((r) => this.resolveRoomId(r)))
        }
      } catch (err) {
        const supOnInitErr = checkSuperseded()
        if (supOnInitErr) return { status: 'superseded', ...supOnInitErr }
        if (abortController.signal.aborted) return { status: timedOut ? 'timeout' : 'aborted' }
        throw err
      }

      const syncTimeoutMs =
        params?.timeoutMs !== undefined && Number.isFinite(params.timeoutMs)
          ? Math.max(0, Math.floor(params.timeoutMs))
          : DEFAULT_WATCH_SYNC_TIMEOUT_MS
      const maxErrors = Math.max(1, Math.floor(params?.maxErrors ?? 20))

      // Initial anchor sync when no cursor exists yet: avoids replaying old history unless --include-backlog.
      const existingNextBatch = await cursorStore.getNextBatch(identity.userId, identity.deviceId)
      if (!existingNextBatch) {
        const sup = checkSuperseded()
        if (sup) return { status: 'superseded', ...sup }

        const includeBacklog = Boolean(params?.includeBacklog)
        let initRound
        try {
          initRound = await syncEngine.syncOnce({
            userId: identity.userId,
            deviceId: identity.deviceId,
            timeoutMs: 0,
            onlyActionable: true,
            roomIds: resolvedRoomIds,
            includeInvites: false,
            autoMarkHandled: includeBacklog,
            enrichMedia: includeBacklog ? 'auto' : 'none',
            signal: abortController.signal,
          })
        } catch (err) {
          const supOnAnchorErr = checkSuperseded()
          if (supOnAnchorErr) return { status: 'superseded', ...supOnAnchorErr }
          if (abortController.signal.aborted) return { status: timedOut ? 'timeout' : 'aborted' }
          throw err
        }

        const supAfterInit = checkSuperseded()
        if (supAfterInit) return { status: 'superseded', ...supAfterInit }

        if (includeBacklog && initRound.actionableEvents.length > 0) {
          return {
            status: 'signal',
            userId: identity.userId,
            count: initRound.actionableEvents.length,
            nextBatch: initRound.nextBatch,
            events: initRound.actionableEvents,
            backfilledRooms: initRound.backfilledRooms,
          }
        }
      }

      // Continuous zero-output long-poll loop until >= 1 actionable signal arrives or superseded.
      let consecutiveErrors = 0
      while (true) {
        const supBefore = checkSuperseded()
        if (supBefore) return { status: 'superseded', ...supBefore }
        if (abortController.signal.aborted) return { status: timedOut ? 'timeout' : 'aborted' }

        let round
        try {
          round = await syncEngine.syncOnce({
            userId: identity.userId,
            deviceId: identity.deviceId,
            timeoutMs: syncTimeoutMs,
            onlyActionable: true,
            roomIds: resolvedRoomIds,
            includeInvites: false,
            autoMarkHandled: true,
            signal: abortController.signal,
          })
          consecutiveErrors = 0
        } catch (err) {
          const supOnErr = checkSuperseded()
          if (supOnErr) return { status: 'superseded', ...supOnErr }
          if (abortController.signal.aborted) return { status: timedOut ? 'timeout' : 'aborted' }

          if (
            err instanceof MatrixApiError &&
            (err.status === 401 || err.status === 403 || err.errcode === 'M_UNKNOWN_TOKEN')
          ) {
            throw err
          }
          consecutiveErrors += 1
          if (consecutiveErrors >= maxErrors) {
            throw err
          }
          const backoffMs = Math.min(15_000, 1000 * 2 ** Math.min(consecutiveErrors - 1, 4))
          await sleepAbortable(backoffMs, abortController.signal)
          continue
        }

        const supAfter = checkSuperseded()
        if (supAfter) return { status: 'superseded', ...supAfter }

        if (round.actionableEvents.length > 0) {
          return {
            status: 'signal',
            userId: identity.userId,
            count: round.actionableEvents.length,
            nextBatch: round.nextBatch,
            events: round.actionableEvents,
            backfilledRooms: round.backfilledRooms,
          }
        }
      }
    } finally {
      if (maxWaitTimer) clearTimeout(maxWaitTimer)
      if (params?.signal) params.signal.removeEventListener('abort', onOuterAbort)
      lockGuard?.release()
    }
  }

  /**
   * High-level CLI `reply` command supporting room shortcuts, freshness guard,
   * queued multi-message reply, and optional companion `top.agentrouter.result` receipt.
   */
  async reply(params: {
    room: string
    body?: string
    messages?: string[]
    ackEventId?: string
    expectedLatestEventId?: string
    force?: boolean
    segmentDelayMs?: number
    withResult?: boolean
    msgtype?: 'm.text' | 'm.notice'
    outcome?: string
    mentions?: string[]
    txnId?: string
    signal?: AbortSignal
  }): Promise<ReplyCommandResult> {
    const { identity } = await this.ensureIdentity(params.signal)
    const roomId = await this.resolveRoomId(params.room)
    const outcome = params.outcome?.trim() || 'ok'
    const shouldEmitResult = params.withResult !== undefined ? params.withResult : Boolean(params.ackEventId)
    const msgtype = params.msgtype ?? (shouldEmitResult ? 'm.notice' : 'm.text')

    const segments =
      params.messages && params.messages.length > 0
        ? params.messages
        : typeof params.body === 'string' && params.body.trim().length > 0
          ? [params.body]
          : []

    if (segments.length === 0) {
      throw new Error('Reply requires at least one non-empty --body or --messages-file entry.')
    }

    const nonce = params.ackEventId || `${Date.now()}-${randomBytes(4).toString('hex')}`
    const baseMsgTxnId =
      params.txnId?.trim() || makeDeterministicTxnId('im-msg', [roomId, nonce, ...segments])

    // Send message segment(s) first so freshness failures emit 0 PUT /send and
    // mid-queue interruptions never emit a premature "ok" result event.
    const sendRes =
      segments.length > 1
        ? await this.sendEvent({
            roomId,
            messages: segments,
            msgtype,
            mentions: params.mentions,
            replyToEventId: params.ackEventId,
            ackEventId: params.ackEventId,
            expectedLatestEventId: params.expectedLatestEventId,
            force: params.force,
            segmentDelayMs: params.segmentDelayMs,
            txnId: baseMsgTxnId,
            signal: params.signal,
          })
        : await this.sendEvent({
            roomId,
            body: segments[0],
            msgtype,
            mentions: params.mentions,
            replyToEventId: params.ackEventId,
            ackEventId: params.ackEventId,
            expectedLatestEventId: params.expectedLatestEventId,
            force: params.force,
            txnId: baseMsgTxnId,
            signal: params.signal,
          })

    if (!sendRes.ok) {
      return sendRes
    }

    let resultEventId: string | null = null
    if (shouldEmitResult) {
      const summary = segments.join('\n').slice(0, 2000)
      const resTxnId = makeDeterministicTxnId('im-res', [roomId, nonce, outcome, summary])
      const resultRes = await this.sendEvent({
        roomId,
        eventType: 'top.agentrouter.result',
        content: {
          status: outcome,
          ack_event_id: params.ackEventId || null,
          summary,
          responded_by: identity.userId,
          responded_at_utc: formatUtcIso(),
        },
        txnId: resTxnId,
        force: true,
        signal: params.signal,
      })
      if (resultRes.ok) {
        resultEventId = resultRes.eventId
      }
    }

    const sentEvents: SentSegmentInfo[] =
      'sentEvents' in sendRes
        ? sendRes.sentEvents
        : [
            {
              index: 0,
              eventId: sendRes.eventId,
              txnId: sendRes.txnId,
              body: segments[0]!,
            },
          ]

    return {
      ok: true,
      status: 'replied',
      roomId,
      ackEventId: params.ackEventId || null,
      outcome,
      resultEventId,
      messageEventId: sendRes.eventId,
      sentCount: sentEvents.length,
      sentEvents,
    }
  }
}

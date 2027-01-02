// Matrix /sync cursor engine with automatic timeline.limited offline gap backfill,
// unified alert filtering, and optional authenticated media download into IM_MEDIA_DIR.
import type { CursorStore } from './cursor-store.ts'
import type { MatrixClient } from './matrix-client.ts'
import { enrichEventsWithMedia } from './media-inbox.ts'
import { sanitizeUntrustedContent, sanitizeUntrustedText } from './sanitize.ts'
import type {
  BackfilledRoomInfo,
  MatrixAccountDataEvent,
  MatrixEvent,
  MatrixInvitedRoomSync,
  RoomInviteSummary,
  RoomMeta,
  SanitizedRoomEvent,
} from './types.ts'
import {
  evaluateWakeupGate,
  extractDirectRoomIds,
  extractDirectRoomIdsFromAccountData,
  type WakeupGateContext,
} from './wakeup-gate.ts'

export interface SyncWaitOptions {
  userId: string
  deviceId: string
  timeoutMs?: number
  onlyActionable?: boolean
  roomIds?: string[]
  includeInvites?: boolean
  autoMarkHandled?: boolean
  /** Read-only poll: do not persist next_batch, directRoomsByUser, or handledEventIds. */
  peek?: boolean
  /** When set, download media attachments for returned events into IM_MEDIA_DIR (`default: 'auto'`). */
  enrichMedia?: 'auto' | 'none'
  signal?: AbortSignal
}

export interface SyncWaitResult {
  timedOut: boolean
  nextBatch: string
  events: SanitizedRoomEvent[]
  invites: RoomInviteSummary[]
  backfilledRooms: BackfilledRoomInfo[]
  stats: {
    totalReceived: number
    actionableCount: number
    suppressedCount: number
  }
}

export interface SyncEngineConfig {
  subscribedAlertTypes: string[]
  taskEventTypes: string[]
  resultEventTypes: string[]
  authorizedTaskSenders?: string[]
  ignoreRecoveredAlerts?: boolean
  ignoreDevAlerts?: boolean
  wakingAlertSeverities?: string[] | null
  mediaDir?: string
  redactionSecret?: string | null
  roomMetaMap?: ReadonlyMap<string, RoomMeta>
  extraDirectRoomIds?: ReadonlySet<string>
}

function extractInviteSummary(roomId: string, inviteSync: MatrixInvitedRoomSync): RoomInviteSummary {
  const events = inviteSync.invite_state?.events ?? []
  let name: string | null = null
  let isSpace = false
  let inviter: string | null = null

  for (const ev of events) {
    if (ev.type === 'm.room.name' && typeof ev.content?.name === 'string') {
      name = sanitizeUntrustedText(ev.content.name)
    } else if (ev.type === 'm.room.create' && ev.content?.type === 'm.space') {
      isSpace = true
    } else if (ev.type === 'm.room.member' && ev.content?.membership === 'invite' && typeof ev.sender === 'string') {
      inviter = ev.sender
    }
  }
  return { roomId, name, isSpace, inviter }
}

function dedupeChronological(events: MatrixEvent[]): MatrixEvent[] {
  const seen = new Set<string>()
  const result: MatrixEvent[] = []
  for (const ev of events) {
    if (ev.event_id) {
      if (seen.has(ev.event_id)) continue
      seen.add(ev.event_id)
    }
    result.push(ev)
  }
  return result
}

function buildRoomScope(roomIds?: string[]): { scope?: string; normalizedRoomIds?: string[] } {
  if (!roomIds || roomIds.length === 0) return {}
  const sorted = [...new Set(roomIds)].sort()
  return {
    scope: `rooms:${sorted.join(',')}`,
    normalizedRoomIds: sorted,
  }
}

export class SyncEngine {
  private readonly client: MatrixClient
  private readonly cursorStore: CursorStore
  private readonly subscribedAlertTypes: ReadonlySet<string>
  private readonly taskEventTypes: ReadonlySet<string>
  private readonly resultEventTypes: ReadonlySet<string>
  private readonly authorizedTaskSenders?: ReadonlySet<string>
  private readonly ignoreRecoveredAlerts: boolean
  private readonly ignoreDevAlerts: boolean
  private readonly wakingAlertSeverities: ReadonlySet<string> | null
  private readonly mediaDir?: string
  private readonly redactionSecret?: string | null
  private readonly roomMetaMap: ReadonlyMap<string, RoomMeta>
  private readonly extraDirectRoomIds: ReadonlySet<string>
  private syncQueue: Promise<void> = Promise.resolve()

  constructor(client: MatrixClient, cursorStore: CursorStore, config: SyncEngineConfig) {
    this.client = client
    this.cursorStore = cursorStore
    this.subscribedAlertTypes = new Set(config.subscribedAlertTypes)
    this.taskEventTypes = new Set(config.taskEventTypes)
    this.resultEventTypes = new Set(config.resultEventTypes)
    this.authorizedTaskSenders =
      config.authorizedTaskSenders && config.authorizedTaskSenders.length > 0
        ? new Set(config.authorizedTaskSenders)
        : undefined
    this.ignoreRecoveredAlerts = config.ignoreRecoveredAlerts !== false
    this.ignoreDevAlerts = config.ignoreDevAlerts !== false
    this.wakingAlertSeverities =
      config.wakingAlertSeverities === null
        ? null
        : config.wakingAlertSeverities && config.wakingAlertSeverities.length > 0
          ? new Set(config.wakingAlertSeverities.map((s) => s.trim().toUpperCase()).filter(Boolean))
          : config.wakingAlertSeverities === undefined
            ? new Set(['CRITICAL', 'HIGH'])
            : null
    this.mediaDir = config.mediaDir
    this.redactionSecret = config.redactionSecret
    this.roomMetaMap = config.roomMetaMap ?? new Map()
    this.extraDirectRoomIds = config.extraDirectRoomIds ?? new Set()
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.syncQueue.then(fn, fn)
    this.syncQueue = next.then(
      () => {},
      () => {},
    )
    return next
  }

  buildGateContext(
    userId: string,
    handledEventIds: ReadonlySet<string>,
    directRoomIds?: ReadonlySet<string>,
  ): WakeupGateContext {
    return {
      selfUserId: userId,
      handledEventIds,
      directRoomIds,
      subscribedAlertTypes: this.subscribedAlertTypes,
      taskEventTypes: this.taskEventTypes,
      resultEventTypes: this.resultEventTypes,
      authorizedTaskSenders: this.authorizedTaskSenders,
      ignoreRecoveredAlerts: this.ignoreRecoveredAlerts,
      ignoreDevAlerts: this.ignoreDevAlerts,
      wakingAlertSeverities: this.wakingAlertSeverities,
    }
  }

  /**
   * Maintain per-user `m.direct` room IDs from `/sync` `account_data`, persisting across
   * incremental sync rounds and hydrating from `/account_data/m.direct` if not yet cached.
   */
  async resolveDirectRoomIds(
    userId: string,
    accountDataEvents?: ReadonlyArray<MatrixAccountDataEvent>,
    signal?: AbortSignal,
    peek = false,
  ): Promise<Set<string>> {
    const mergeExtra = (base: Set<string>): Set<string> => {
      const merged = new Set(base)
      for (const extra of this.extraDirectRoomIds) merged.add(extra)
      return merged
    }

    const fromSync = extractDirectRoomIdsFromAccountData(accountDataEvents)
    if (fromSync !== null) {
      const merged = mergeExtra(fromSync)
      if (!peek) await this.cursorStore.setDirectRoomIds(userId, merged)
      return merged
    }

    const cached = await this.cursorStore.getDirectRoomIds(userId)
    if (cached !== null) {
      return mergeExtra(cached)
    }

    const directContent = await this.client.getAccountData(userId, 'm.direct', signal)
    const hydrated = mergeExtra(extractDirectRoomIds(directContent))
    if (!peek) await this.cursorStore.setDirectRoomIds(userId, hydrated)
    return hydrated
  }

  /**
   * Backfill all events missed between `previousNextBatch` and `prevBatch` when
   * `/sync` reports `timeline.limited === true`.
   * Returns events in chronological (oldest -> newest) order.
   * Per Matrix Client-Server API v3, an empty `chunk` does not end pagination while
   * `end` continues advancing toward `previousNextBatch`.
   */
  async backfillRoomGap(
    roomId: string,
    prevBatch: string,
    previousNextBatch: string,
    signal?: AbortSignal,
  ): Promise<MatrixEvent[]> {
    const backwardChunks: MatrixEvent[][] = []
    const seenCursors = new Set<string>()
    let cursor = prevBatch

    while (cursor && !seenCursors.has(cursor)) {
      seenCursors.add(cursor)
      const page = await this.client.getRoomMessages(roomId, {
        from: cursor,
        to: previousNextBatch,
        dir: 'b',
        limit: 100,
        signal,
      })

      if (Array.isArray(page.chunk) && page.chunk.length > 0) {
        backwardChunks.push(page.chunk)
      }

      if (!page.end || page.end === cursor || page.end === previousNextBatch || seenCursors.has(page.end)) {
        break
      }
      cursor = page.end
    }

    // `dir=b` yields newest-first pages; flatten then reverse to restore oldest -> newest order.
    return backwardChunks.flat().reverse()
  }

  /**
   * Perform a single Matrix /sync round, serialized per SyncEngine instance to prevent
   * concurrent cursor/handled-set races, backfilling any `timeline.limited` rooms
   * before atomically advancing the scoped `next_batch` cursor.
   *
   * When `roomIds` is set, uses a room-scoped cursor (seeded from the device global
   * cursor on first use) and never advances the device's global `next_batch`, so events
   * in other rooms are never silently dropped.
   */
  syncOnce(options: SyncWaitOptions): Promise<{
    nextBatch: string
    allEvents: SanitizedRoomEvent[]
    actionableEvents: SanitizedRoomEvent[]
    invites: RoomInviteSummary[]
    backfilledRooms: BackfilledRoomInfo[]
  }> {
    return this.runSerialized(() => this.executeSyncOnce(options))
  }

  private async executeSyncOnce(options: SyncWaitOptions): Promise<{
    nextBatch: string
    allEvents: SanitizedRoomEvent[]
    actionableEvents: SanitizedRoomEvent[]
    invites: RoomInviteSummary[]
    backfilledRooms: BackfilledRoomInfo[]
  }> {
    const { scope, normalizedRoomIds } = buildRoomScope(options.roomIds)
    const roomFilter = normalizedRoomIds ? new Set(normalizedRoomIds) : null

    const previousNextBatch = scope
      ? ((await this.cursorStore.getNextBatch(options.userId, options.deviceId, scope)) ??
        (await this.cursorStore.getNextBatch(options.userId, options.deviceId)))
      : await this.cursorStore.getNextBatch(options.userId, options.deviceId)

    const syncFilter = normalizedRoomIds ? { room: { rooms: normalizedRoomIds } } : undefined

    const syncResp = await this.client.sync({
      since: previousNextBatch ?? undefined,
      timeoutMs: options.timeoutMs ?? 0,
      filter: syncFilter,
      signal: options.signal,
    })

    const handledIds = await this.cursorStore.getHandledEventIds(options.userId)
    const directRoomIds = await this.resolveDirectRoomIds(
      options.userId,
      syncResp.account_data?.events,
      options.signal,
      Boolean(options.peek),
    )
    const gateCtx = this.buildGateContext(options.userId, handledIds, directRoomIds)

    const allEvents: SanitizedRoomEvent[] = []
    const actionableEvents: SanitizedRoomEvent[] = []
    const backfilledRooms: BackfilledRoomInfo[] = []

    const joinedRooms = syncResp.rooms?.join ?? {}
    for (const [roomId, roomSync] of Object.entries(joinedRooms)) {
      if (roomFilter && !roomFilter.has(roomId)) continue

      let meta = this.roomMetaMap.get(roomId)
      if (!meta) {
        const stateEvents = roomSync.state?.events ?? []
        let roomName: string | null = null
        let roomAlias: string | null = null
        for (const se of stateEvents) {
          if (se.type === 'm.room.name' && typeof se.content?.name === 'string') {
            roomName = sanitizeUntrustedText(se.content.name)
          } else if (se.type === 'm.room.canonical_alias' && typeof se.content?.alias === 'string') {
            roomAlias = se.content.alias
          }
        }
        if (roomName || roomAlias || directRoomIds.has(roomId)) {
          meta = {
            domain: directRoomIds.has(roomId) ? 'dm' : null,
            roomId,
            roomName,
            roomAlias,
            isDirect: directRoomIds.has(roomId),
          }
        }
      }

      const timeline = roomSync.timeline
      const timelineEvents = timeline?.events ?? []
      let mergedRawEvents: MatrixEvent[] = timelineEvents

      // When resuming from an existing cursor and Matrix reports a truncated timeline,
      // backfill the exact gap via prev_batch before advancing next_batch.
      if (timeline?.limited === true && previousNextBatch && timeline.prev_batch) {
        const backfilled = await this.backfillRoomGap(
          roomId,
          timeline.prev_batch,
          previousNextBatch,
          options.signal,
        )
        if (backfilled.length > 0) {
          backfilledRooms.push({ roomId, backfilledCount: backfilled.length })
          mergedRawEvents = [...backfilled, ...timelineEvents]
        }
      }

      const ordered = dedupeChronological(mergedRawEvents)
      for (const raw of ordered) {
        const eventWithRoom = raw.room_id ? raw : { ...raw, room_id: roomId }
        const decision = evaluateWakeupGate(eventWithRoom, gateCtx)
        const sanitized: SanitizedRoomEvent = {
          eventId: raw.event_id,
          roomId,
          type: raw.type,
          sender: raw.sender,
          originServerTs: typeof raw.origin_server_ts === 'number' ? raw.origin_server_ts : null,
          content: sanitizeUntrustedContent(raw.content ?? {}),
          untrusted: true,
          wakeup: decision,
        }
        if (meta) {
          if (meta.domain) sanitized.domain = meta.domain
          if (meta.roomName) sanitized.roomName = meta.roomName
          if (meta.roomAlias) sanitized.roomAlias = meta.roomAlias
        }
        allEvents.push(sanitized)
        if (decision.actionable) {
          actionableEvents.push(sanitized)
        }
      }
    }

    const invites: RoomInviteSummary[] = []
    if (options.includeInvites !== false) {
      const invitedRooms = syncResp.rooms?.invite ?? {}
      for (const [roomId, inviteSync] of Object.entries(invitedRooms)) {
        if (roomFilter && !roomFilter.has(roomId)) continue
        invites.push(extractInviteSummary(roomId, inviteSync))
      }
    }

    // Download media attachments for selected events when IM_MEDIA_DIR is configured.
    if (this.mediaDir && options.enrichMedia !== 'none') {
      const targets = options.onlyActionable === false ? allEvents : actionableEvents
      if (targets.length > 0) {
        await enrichEventsWithMedia(targets, {
          downloader: this.client,
          mediaDir: this.mediaDir,
          signal: options.signal,
          redactionSecret: this.redactionSecret,
        })
      }
    }

    // Commit next_batch ONLY after all gap backfills succeeded (zero-loss guarantee).
    if (!options.peek && syncResp.next_batch) {
      await this.cursorStore.setNextBatch(options.userId, options.deviceId, syncResp.next_batch, scope)
    }

    if (!options.peek && options.autoMarkHandled && actionableEvents.length > 0) {
      await this.cursorStore.markHandled(
        options.userId,
        actionableEvents.map((e) => e.eventId),
      )
    }

    return {
      nextBatch: syncResp.next_batch,
      allEvents,
      actionableEvents,
      invites,
      backfilledRooms,
    }
  }

  /**
   * Long-poll Matrix /sync until matching events arrive or `timeoutMs` elapses.
   * When `onlyActionable` is true (default), non-actionable noise is silently absorbed
   * in Node.js (0 LLM tokens) and waiting continues within the remaining timeout budget.
   */
  async waitForEvents(options: SyncWaitOptions): Promise<SyncWaitResult> {
    const onlyActionable = options.onlyActionable !== false
    const totalTimeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? 25_000))
    const deadline = Date.now() + totalTimeoutMs

    let totalReceived = 0
    let actionableCount = 0
    let suppressedCount = 0
    const { scope } = buildRoomScope(options.roomIds)
    let latestNextBatch =
      (scope ? await this.cursorStore.getNextBatch(options.userId, options.deviceId, scope) : null) ??
      (await this.cursorStore.getNextBatch(options.userId, options.deviceId)) ??
      ''
    const allBackfilled: BackfilledRoomInfo[] = []

    while (true) {
      const remainingMs = totalTimeoutMs === 0 ? 0 : Math.max(0, deadline - Date.now())
      const round = await this.syncOnce({
        ...options,
        onlyActionable,
        timeoutMs: remainingMs,
      })

      latestNextBatch = round.nextBatch || latestNextBatch
      totalReceived += round.allEvents.length
      actionableCount += round.actionableEvents.length
      suppressedCount += round.allEvents.length - round.actionableEvents.length
      allBackfilled.push(...round.backfilledRooms)

      const selectedEvents = onlyActionable ? round.actionableEvents : round.allEvents
      const hasResult = selectedEvents.length > 0 || round.invites.length > 0

      if (hasResult) {
        return {
          timedOut: false,
          nextBatch: latestNextBatch,
          events: selectedEvents,
          invites: round.invites,
          backfilledRooms: allBackfilled,
          stats: { totalReceived, actionableCount, suppressedCount },
        }
      }

      if (totalTimeoutMs === 0 || Date.now() >= deadline || options.signal?.aborted) {
        return {
          timedOut: true,
          nextBatch: latestNextBatch,
          events: [],
          invites: [],
          backfilledRooms: allBackfilled,
          stats: { totalReceived, actionableCount, suppressedCount },
        }
      }
    }
  }
}

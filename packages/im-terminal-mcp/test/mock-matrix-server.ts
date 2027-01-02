// Lightweight local HTTP Matrix Client-Server API v3 mock server for contract tests.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { MatrixEvent } from '../src/types.ts'

export interface MockUserToken {
  accessToken: string
  userId: string
  deviceId: string
}

interface MockRoom {
  roomId: string
  name?: string
  topic?: string
  canonicalAlias?: string
  isSpace: boolean
  members: Map<string, 'join' | 'invite' | 'leave'>
  state: MatrixEvent[]
  timeline: Array<{ seq: number; event: MatrixEvent }>
  txnIndex: Map<string, string>
}

interface SyncWaiter {
  resolve: () => void
  timer: ReturnType<typeof setTimeout>
}

interface MockMediaEntry {
  bytes: Buffer
  contentType: string
  omitContentLength?: boolean
}

export class MockMatrixServer {
  private server: Server | null = null
  private baseUrl = ''
  private seq = 0
  private roomCounter = 0
  private eventCounter = 0
  private readonly tokens = new Map<string, MockUserToken>()
  private readonly rooms = new Map<string, MockRoom>()
  private readonly aliases = new Map<string, string>()
  private readonly accountData = new Map<string, Map<string, { seq: number; content: Record<string, unknown> }>>()
  private readonly media = new Map<string, MockMediaEntry>()
  private readonly waiters = new Set<SyncWaiter>()

  /** Request audit log for verifying exact Matrix HTTP calls (e.g. 0 PUT /send on stale abort). */
  readonly requestLog: Array<{ method: string; pathname: string; search: string; auth: string | null }> = []

  /** Configurable max events returned inline by /sync before setting timeline.limited=true. */
  syncTimelineLimit = 10
  /** When true, omit `room_id` on `/sync` timeline events (matching real Matrix/Tuwunel wire format). */
  omitSyncTimelineRoomId = false
  /** Test fault-injection hook: fail next N /messages requests with 503. */
  failNextMessagesCount = 0
  /** Test hook: return an empty chunk with a valid advancing `end` token on next N /messages requests. */
  injectEmptyMessagesPageCount = 0
  /** Test hook: return this status code (e.g. 404 or 405) on v1.11 media download to test v3 fallback. */
  v1MediaErrorStatus: number | null = null

  registerToken(entry: MockUserToken): void {
    this.tokens.set(entry.accessToken, entry)
  }

  registerMedia(
    serverName: string,
    mediaId: string,
    entry: { bytes: Buffer; contentType: string; omitContentLength?: boolean },
  ): string {
    this.media.set(`${serverName}/${mediaId}`, entry)
    return `mxc://${serverName}/${mediaId}`
  }

  clearRequestLog(): void {
    this.requestLog.length = 0
  }

  setAccountData(userId: string, eventType: string, content: Record<string, unknown>): void {
    let byType = this.accountData.get(userId)
    if (!byType) {
      byType = new Map()
      this.accountData.set(userId, byType)
    }
    this.seq += 1
    byType.set(eventType, { seq: this.seq, content })
    this.notifyWaiters()
  }

  getUrl(): string {
    return this.baseUrl
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        this.sendJson(res, 500, {
          errcode: 'M_UNKNOWN',
          error: err instanceof Error ? err.message : String(err),
        })
      })
    })
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address() as AddressInfo
    this.baseUrl = `http://127.0.0.1:${addr.port}`
    return this.baseUrl
  }

  async stop(): Promise<void> {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    this.waiters.clear()
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()))
      this.server = null
    }
  }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) {
      clearTimeout(waiter.timer)
      this.waiters.delete(waiter)
      waiter.resolve()
    }
  }

  private nextEventId(): string {
    this.eventCounter += 1
    return `$ev_${this.eventCounter}`
  }

  private appendTimelineEvent(room: MockRoom, event: MatrixEvent): number {
    this.seq += 1
    room.timeline.push({ seq: this.seq, event })
    this.notifyWaiters()
    return this.seq
  }

  private authenticate(req: IncomingMessage): MockUserToken | null {
    const auth = req.headers.authorization
    if (!auth || !auth.startsWith('Bearer ')) return null
    const token = auth.slice('Bearer '.length).trim()
    return this.tokens.get(token) ?? null
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    if (!raw) return {}
    return JSON.parse(raw) as Record<string, unknown>
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    })
    res.end(payload)
  }

  private buildSyncPayload(
    user: MockUserToken,
    sinceSeq: number,
    timelineLimit: number,
    allowedRooms?: Set<string> | null,
    allowedAccountDataTypes?: Set<string> | null,
  ) {
    const join: Record<string, unknown> = {}
    const invite: Record<string, unknown> = {}

    for (const room of this.rooms.values()) {
      if (allowedRooms && !allowedRooms.has(room.roomId)) continue
      const membership = room.members.get(user.userId)
      if (membership === 'join') {
        const newer = room.timeline.filter((item) => item.seq > sinceSeq)
        const limited = timelineLimit > 0 && newer.length > timelineLimit
        const slice = timelineLimit === 0 ? [] : limited ? newer.slice(-timelineLimit) : newer
        const firstSliceSeq = slice[0]?.seq ?? this.seq + 1
        const prevBatchSeq = limited ? firstSliceSeq - 1 : sinceSeq

        const joinedMembers = [...room.members.entries()].filter(([, m]) => m === 'join')
        join[room.roomId] = {
          state: { events: room.state },
          timeline: {
            events: slice.map((item) => {
              if (!this.omitSyncTimelineRoomId) return item.event
              const { room_id: _omitted, ...rest } = item.event
              return rest
            }),
            limited,
            prev_batch: `s${prevBatchSeq}`,
          },
          summary: {
            'm.joined_member_count': joinedMembers.length,
          },
        }
      } else if (membership === 'invite') {
        const inviteState = room.state.filter(
          (e) =>
            e.type === 'm.room.name' ||
            e.type === 'm.room.create' ||
            (e.type === 'm.room.member' && e.state_key === user.userId),
        )
        invite[room.roomId] = {
          invite_state: { events: inviteState },
        }
      }
    }

    const accountDataEvents: Array<{ type: string; content: Record<string, unknown> }> = []
    const userAccountData = this.accountData.get(user.userId)
    if (userAccountData) {
      for (const [type, entry] of userAccountData.entries()) {
        if (allowedAccountDataTypes && !allowedAccountDataTypes.has(type)) continue
        if (sinceSeq === 0 || entry.seq > sinceSeq) {
          accountDataEvents.push({ type, content: entry.content })
        }
      }
    }

    return {
      next_batch: `s${this.seq}`,
      account_data: { events: accountDataEvents },
      rooms: { join, invite, leave: {} },
    }
  }

  private hasUpdatesForUser(user: MockUserToken, sinceSeq: number): boolean {
    for (const room of this.rooms.values()) {
      const membership = room.members.get(user.userId)
      if (membership === 'join' && room.timeline.some((item) => item.seq > sinceSeq)) {
        return true
      }
      if (membership === 'invite' && this.seq > sinceSeq) {
        return true
      }
    }
    return false
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl)
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    this.requestLog.push({
      method,
      pathname,
      search: url.search,
      auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
    })

    const user = this.authenticate(req)
    if (!user) {
      this.sendJson(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token' })
      return
    }

    // GET /_matrix/client/v1/media/download/:server/:mediaId (Matrix v1.11 authenticated media)
    const v1MediaMatch = pathname.match(/^\/_matrix\/client\/v1\/media\/download\/([^/]+)\/([^/]+)$/)
    if (method === 'GET' && v1MediaMatch) {
      if (this.v1MediaErrorStatus !== null) {
        this.sendJson(res, this.v1MediaErrorStatus, {
          errcode: this.v1MediaErrorStatus === 405 ? 'M_UNRECOGNIZED' : 'M_NOT_FOUND',
          error: `Simulated v1 media HTTP ${this.v1MediaErrorStatus}`,
        })
        return
      }
      const key = `${decodeURIComponent(v1MediaMatch[1]!)}/${decodeURIComponent(v1MediaMatch[2]!)}`
      const entry = this.media.get(key)
      if (!entry) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: 'Media not found' })
        return
      }
      const headers: Record<string, string | number> = {
        'Content-Type': entry.contentType,
      }
      if (!entry.omitContentLength) {
        headers['Content-Length'] = entry.bytes.byteLength
      }
      res.writeHead(200, headers)
      res.end(entry.bytes)
      return
    }

    // GET /_matrix/media/v3/download/:server/:mediaId (legacy fallback media endpoint)
    const v3MediaMatch = pathname.match(/^\/_matrix\/media\/v3\/download\/([^/]+)\/([^/]+)$/)
    if (method === 'GET' && v3MediaMatch) {
      const key = `${decodeURIComponent(v3MediaMatch[1]!)}/${decodeURIComponent(v3MediaMatch[2]!)}`
      const entry = this.media.get(key)
      if (!entry) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: 'Media not found' })
        return
      }
      const headers: Record<string, string | number> = {
        'Content-Type': entry.contentType,
      }
      if (!entry.omitContentLength) {
        headers['Content-Length'] = entry.bytes.byteLength
      }
      res.writeHead(200, headers)
      res.end(entry.bytes)
      return
    }

    // GET /_matrix/client/v3/account/whoami
    if (method === 'GET' && pathname === '/_matrix/client/v3/account/whoami') {
      this.sendJson(res, 200, { user_id: user.userId, device_id: user.deviceId })
      return
    }

    // GET / PUT /_matrix/client/v3/user/:userId/account_data/:type
    const accountDataMatch = pathname.match(/^\/_matrix\/client\/v3\/user\/([^/]+)\/account_data\/([^/]+)$/)
    if (accountDataMatch) {
      const targetUserId = decodeURIComponent(accountDataMatch[1]!)
      const eventType = decodeURIComponent(accountDataMatch[2]!)
      if (targetUserId !== user.userId) {
        this.sendJson(res, 403, { errcode: 'M_FORBIDDEN', error: 'Cannot access another user account_data' })
        return
      }
      if (method === 'GET') {
        const entry = this.accountData.get(user.userId)?.get(eventType)
        if (!entry) {
          this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: `Account data ${eventType} not found` })
          return
        }
        this.sendJson(res, 200, entry.content)
        return
      }
      if (method === 'PUT') {
        const content = await this.readBody(req)
        this.setAccountData(user.userId, eventType, content)
        this.sendJson(res, 200, {})
        return
      }
    }

    // GET /_matrix/client/v3/joined_rooms
    if (method === 'GET' && pathname === '/_matrix/client/v3/joined_rooms') {
      const joined_rooms = [...this.rooms.values()]
        .filter((r) => r.members.get(user.userId) === 'join')
        .map((r) => r.roomId)
      this.sendJson(res, 200, { joined_rooms })
      return
    }

    // GET /_matrix/client/v3/directory/room/:alias
    const aliasMatch = pathname.match(/^\/_matrix\/client\/v3\/directory\/room\/([^/]+)$/)
    if (method === 'GET' && aliasMatch) {
      const alias = decodeURIComponent(aliasMatch[1]!)
      const roomId = this.aliases.get(alias)
      if (!roomId) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: `Room alias ${alias} not found` })
        return
      }
      this.sendJson(res, 200, { room_id: roomId, servers: ['test.local'] })
      return
    }

    // POST /_matrix/client/v3/createRoom
    if (method === 'POST' && pathname === '/_matrix/client/v3/createRoom') {
      const body = await this.readBody(req)
      this.roomCounter += 1
      const roomId = `!room${this.roomCounter}:test.local`
      const creationContent =
        body.creation_content && typeof body.creation_content === 'object'
          ? (body.creation_content as Record<string, unknown>)
          : {}
      const isSpace = creationContent.type === 'm.space'

      const room: MockRoom = {
        roomId,
        name: typeof body.name === 'string' ? body.name : undefined,
        topic: typeof body.topic === 'string' ? body.topic : undefined,
        isSpace,
        members: new Map([[user.userId, 'join']]),
        state: [],
        timeline: [],
        txnIndex: new Map(),
      }

      const now = Date.now()
      room.state.push({
        event_id: this.nextEventId(),
        type: 'm.room.create',
        sender: user.userId,
        state_key: '',
        origin_server_ts: now,
        content: { creator: user.userId, ...creationContent },
      })
      room.state.push({
        event_id: this.nextEventId(),
        type: 'm.room.member',
        sender: user.userId,
        state_key: user.userId,
        origin_server_ts: now,
        content: { membership: 'join', displayname: user.userId },
      })
      if (room.name) {
        room.state.push({
          event_id: this.nextEventId(),
          type: 'm.room.name',
          sender: user.userId,
          state_key: '',
          origin_server_ts: now,
          content: { name: room.name },
        })
      }
      if (room.topic) {
        room.state.push({
          event_id: this.nextEventId(),
          type: 'm.room.topic',
          sender: user.userId,
          state_key: '',
          origin_server_ts: now,
          content: { topic: room.topic },
        })
      }
      if (typeof body.room_alias_name === 'string' && body.room_alias_name.trim()) {
        const alias = `#${body.room_alias_name.trim()}:test.local`
        room.canonicalAlias = alias
        this.aliases.set(alias, roomId)
        room.state.push({
          event_id: this.nextEventId(),
          type: 'm.room.canonical_alias',
          sender: user.userId,
          state_key: '',
          origin_server_ts: now,
          content: { alias },
        })
      }
      if (Array.isArray(body.invite)) {
        for (const target of body.invite) {
          if (typeof target === 'string' && target.trim()) {
            room.members.set(target.trim(), 'invite')
            room.state.push({
              event_id: this.nextEventId(),
              type: 'm.room.member',
              sender: user.userId,
              state_key: target.trim(),
              origin_server_ts: now,
              content: { membership: 'invite' },
            })
          }
        }
      }

      this.rooms.set(roomId, room)
      this.seq += 1
      this.notifyWaiters()
      this.sendJson(res, 200, { room_id: roomId })
      return
    }

    // POST /_matrix/client/v3/join/:roomIdOrAlias
    const joinMatch = pathname.match(/^\/_matrix\/client\/v3\/join\/([^/]+)$/)
    if (method === 'POST' && joinMatch) {
      const target = decodeURIComponent(joinMatch[1]!)
      const roomId = target.startsWith('#') ? this.aliases.get(target) : target
      const room = roomId ? this.rooms.get(roomId) : undefined
      if (!room) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: `Room ${target} not found` })
        return
      }
      room.members.set(user.userId, 'join')
      room.state = room.state.filter((e) => !(e.type === 'm.room.member' && e.state_key === user.userId))
      room.state.push({
        event_id: this.nextEventId(),
        type: 'm.room.member',
        sender: user.userId,
        state_key: user.userId,
        origin_server_ts: Date.now(),
        content: { membership: 'join', displayname: user.userId },
      })
      this.seq += 1
      this.notifyWaiters()
      this.sendJson(res, 200, { room_id: room.roomId })
      return
    }

    // POST /_matrix/client/v3/rooms/:roomId/invite
    const inviteMatch = pathname.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/invite$/)
    if (method === 'POST' && inviteMatch) {
      const roomId = decodeURIComponent(inviteMatch[1]!)
      const room = this.rooms.get(roomId)
      if (!room) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: 'Room not found' })
        return
      }
      const body = await this.readBody(req)
      const targetUser = String(body.user_id ?? '')
      room.members.set(targetUser, 'invite')
      room.state.push({
        event_id: this.nextEventId(),
        type: 'm.room.member',
        sender: user.userId,
        state_key: targetUser,
        origin_server_ts: Date.now(),
        content: { membership: 'invite' },
      })
      this.seq += 1
      this.notifyWaiters()
      this.sendJson(res, 200, {})
      return
    }

    // POST /_matrix/client/v3/rooms/:roomId/leave
    const leaveMatch = pathname.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/leave$/)
    if (method === 'POST' && leaveMatch) {
      const roomId = decodeURIComponent(leaveMatch[1]!)
      const room = this.rooms.get(roomId)
      if (!room) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: 'Room not found' })
        return
      }
      room.members.set(user.userId, 'leave')
      this.seq += 1
      this.sendJson(res, 200, {})
      return
    }

    // GET /_matrix/client/v3/rooms/:roomId/joined_members
    const membersMatch = pathname.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/joined_members$/)
    if (method === 'GET' && membersMatch) {
      const roomId = decodeURIComponent(membersMatch[1]!)
      const room = this.rooms.get(roomId)
      if (!room) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: 'Room not found' })
        return
      }
      const joined: Record<string, { display_name: string }> = {}
      for (const [uid, status] of room.members.entries()) {
        if (status === 'join') joined[uid] = { display_name: uid }
      }
      this.sendJson(res, 200, { joined })
      return
    }

    // PUT /_matrix/client/v3/rooms/:roomId/state/:eventType/:stateKey
    const stateMatch = pathname.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/state\/([^/]+)\/([^/]*)$/)
    if (method === 'PUT' && stateMatch) {
      const roomId = decodeURIComponent(stateMatch[1]!)
      const eventType = decodeURIComponent(stateMatch[2]!)
      const stateKey = decodeURIComponent(stateMatch[3]!)
      const room = this.rooms.get(roomId)
      if (!room) {
        this.sendJson(res, 404, { errcode: 'M_NOT_FOUND', error: 'Room not found' })
        return
      }
      const content = await this.readBody(req)
      const eventId = this.nextEventId()
      const stateEvent: MatrixEvent = {
        event_id: eventId,
        room_id: roomId,
        type: eventType,
        state_key: stateKey,
        sender: user.userId,
        origin_server_ts: Date.now(),
        content,
      }
      room.state = room.state.filter((e) => !(e.type === eventType && (e.state_key ?? '') === stateKey))
      room.state.push(stateEvent)
      this.appendTimelineEvent(room, stateEvent)
      this.sendJson(res, 200, { event_id: eventId })
      return
    }

    // PUT /_matrix/client/v3/rooms/:roomId/send/:eventType/:txnId
    const sendMatch = pathname.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/send\/([^/]+)\/([^/]+)$/)
    if (method === 'PUT' && sendMatch) {
      const roomId = decodeURIComponent(sendMatch[1]!)
      const eventType = decodeURIComponent(sendMatch[2]!)
      const txnId = decodeURIComponent(sendMatch[3]!)
      const room = this.rooms.get(roomId)
      if (!room || room.members.get(user.userId) !== 'join') {
        this.sendJson(res, 403, { errcode: 'M_FORBIDDEN', error: 'User not in room' })
        return
      }
      const txnKey = `${user.userId}::${user.deviceId}::${txnId}`
      const existingEventId = room.txnIndex.get(txnKey)
      if (existingEventId) {
        this.sendJson(res, 200, { event_id: existingEventId })
        return
      }
      const content = await this.readBody(req)
      const eventId = this.nextEventId()
      room.txnIndex.set(txnKey, eventId)
      this.appendTimelineEvent(room, {
        event_id: eventId,
        room_id: roomId,
        type: eventType,
        sender: user.userId,
        origin_server_ts: Date.now(),
        content,
      })
      this.sendJson(res, 200, { event_id: eventId })
      return
    }

    // GET /_matrix/client/v3/rooms/:roomId/messages
    const messagesMatch = pathname.match(/^\/_matrix\/client\/v3\/rooms\/([^/]+)\/messages$/)
    if (method === 'GET' && messagesMatch) {
      if (this.failNextMessagesCount > 0) {
        this.failNextMessagesCount -= 1
        this.sendJson(res, 503, { errcode: 'M_UNKNOWN', error: 'Injected backfill failure' })
        return
      }
      const roomId = decodeURIComponent(messagesMatch[1]!)
      const room = this.rooms.get(roomId)
      if (!room || room.members.get(user.userId) !== 'join') {
        this.sendJson(res, 403, { errcode: 'M_FORBIDDEN', error: 'User not in room' })
        return
      }
      const dir = url.searchParams.get('dir') === 'f' ? 'f' : 'b'
      const limit = Math.max(1, Number(url.searchParams.get('limit') ?? 50))
      const fromParam = url.searchParams.get('from')
      const toParam = url.searchParams.get('to')
      const parseTok = (tok: string | null): number | null => {
        if (!tok) return null
        const m = tok.match(/(\d+)$/)
        if (!m) return null
        const n = Number(m[1])
        return Number.isFinite(n) ? n : null
      }

      const fromSeq = parseTok(fromParam)
      const toSeq = parseTok(toParam)

      if (dir === 'b') {
        const upper = fromSeq ?? this.seq
        const lower = toSeq ?? 0
        if (this.injectEmptyMessagesPageCount > 0 && upper > lower) {
          const step = this.injectEmptyMessagesPageCount
          this.injectEmptyMessagesPageCount -= 1
          this.sendJson(res, 200, {
            start: fromParam ?? `s${upper}`,
            end: `empty_${step}_s${upper}`,
            chunk: [],
          })
          return
        }
        const matching = room.timeline
          .filter((item) => item.seq <= upper && item.seq > lower)
          .reverse()
        const page = matching.slice(0, limit)
        const lastItem = page[page.length - 1]
        const end = lastItem ? `s${lastItem.seq - 1}` : `s${lower}`
        this.sendJson(res, 200, {
          start: `s${upper}`,
          end,
          chunk: page.map((item) => item.event),
        })
        return
      } else {
        const lower = fromSeq ?? 0
        const upper = toSeq ?? this.seq
        const matching = room.timeline.filter((item) => item.seq > lower && item.seq <= upper)
        const page = matching.slice(0, limit)
        const lastItem = page[page.length - 1]
        const end = lastItem ? `s${lastItem.seq}` : `s${upper}`
        this.sendJson(res, 200, {
          start: `s${lower}`,
          end,
          chunk: page.map((item) => item.event),
        })
        return
      }
    }

    // GET /_matrix/client/v3/sync
    if (method === 'GET' && pathname === '/_matrix/client/v3/sync') {
      const sinceParam = url.searchParams.get('since')
      const sinceSeq = sinceParam ? Number(sinceParam.replace(/^s/, '')) : 0
      const timeoutMs = Math.max(0, Number(url.searchParams.get('timeout') ?? 0))
      let timelineLimit = this.syncTimelineLimit
      let allowedRooms: Set<string> | null = null
      let allowedAccountDataTypes: Set<string> | null = null
      const filterParam = url.searchParams.get('filter')
      if (filterParam) {
        try {
          const parsedFilter = JSON.parse(filterParam) as {
            account_data?: { types?: string[] }
            room?: { timeline?: { limit?: number }; rooms?: string[] }
          }
          if (typeof parsedFilter.room?.timeline?.limit === 'number') {
            timelineLimit = parsedFilter.room.timeline.limit
          }
          if (Array.isArray(parsedFilter.room?.rooms) && parsedFilter.room.rooms.length > 0) {
            allowedRooms = new Set(parsedFilter.room.rooms)
          }
          if (Array.isArray(parsedFilter.account_data?.types)) {
            allowedAccountDataTypes = new Set(parsedFilter.account_data.types)
          }
        } catch {
          // ignore malformed filter in mock
        }
      }

      if (sinceParam && timeoutMs > 0 && !this.hasUpdatesForUser(user, sinceSeq)) {
        await new Promise<void>((resolve) => {
          const waiter: SyncWaiter = {
            resolve,
            timer: setTimeout(() => {
              this.waiters.delete(waiter)
              resolve()
            }, timeoutMs),
          }
          this.waiters.add(waiter)
        })
      }

      this.sendJson(
        res,
        200,
        this.buildSyncPayload(user, sinceSeq, timelineLimit, allowedRooms, allowedAccountDataTypes),
      )
      return
    }

    this.sendJson(res, 404, { errcode: 'M_UNRECOGNIZED', error: `Unhandled ${method} ${pathname}` })
  }
}

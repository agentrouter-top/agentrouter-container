// Pure Node 24 native fetch client for Matrix Client-Server API v3 (and v1.11 authenticated media).
import { randomUUID } from 'node:crypto'
import { MAX_MEDIA_BYTES, parseMxcUri } from './media-inbox.ts'
import { redactSecret } from './sanitize.ts'
import type {
  MatrixDownloadedMedia,
  MatrixEvent,
  MatrixJoinedMembersResponse,
  MatrixMessagesResponse,
  MatrixSyncResponse,
  MatrixWhoAmIResponse,
} from './types.ts'

export class MatrixApiError extends Error {
  readonly status: number
  readonly errcode: string | null
  readonly endpoint: string

  constructor(params: { status: number; errcode: string | null; message: string; endpoint: string }) {
    super(params.message)
    this.name = 'MatrixApiError'
    this.status = params.status
    this.errcode = params.errcode
    this.endpoint = params.endpoint
  }
}

export interface MatrixSyncOptions {
  since?: string
  timeoutMs?: number
  filter?: string | Record<string, unknown>
  fullState?: boolean
  signal?: AbortSignal
}

export interface MatrixMessagesOptions {
  from?: string
  to?: string
  dir?: 'b' | 'f'
  limit?: number
  filter?: string | Record<string, unknown>
  signal?: AbortSignal
}

export interface MatrixDownloadMediaOptions {
  maxBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface MatrixCreateRoomRequest {
  name?: string
  topic?: string
  visibility?: 'public' | 'private'
  preset?: 'private_chat' | 'trusted_private_chat' | 'public_chat'
  invite?: string[]
  is_direct?: boolean
  room_alias_name?: string
  creation_content?: Record<string, unknown>
  initial_state?: Array<{ type: string; state_key: string; content: Record<string, unknown> }>
}

async function readResponseBytesCapped(
  response: Response,
  maxBytes: number,
  abortController: AbortController,
): Promise<Buffer> {
  const declaredRaw = response.headers?.get?.('content-length')
  if (declaredRaw !== null && declaredRaw !== undefined && declaredRaw.trim().length > 0) {
    const declaredLen = Number(declaredRaw)
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`Matrix media exceeds max size (${maxBytes} bytes).`)
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            abortController.abort()
            throw new Error(`Matrix media exceeds max size (${maxBytes} bytes).`)
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        }
      }
      return Buffer.concat(chunks, total)
    } finally {
      reader.releaseLock()
    }
  }

  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.byteLength > maxBytes) {
    throw new Error(`Matrix media exceeds max size (${maxBytes} bytes).`)
  }
  return bytes
}

export class MatrixClient {
  readonly homeserver: string
  private readonly accessToken: string
  private readonly fetchImpl: typeof fetch

  constructor(options: { homeserver: string; accessToken: string; fetchImpl?: typeof fetch }) {
    this.homeserver = options.homeserver.replace(/\/+$/, '')
    this.accessToken = options.accessToken
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private async request<T>(
    method: string,
    apiPath: string,
    options?: {
      query?: Record<string, string | number | boolean | undefined>
      body?: unknown
      signal?: AbortSignal
    },
  ): Promise<T> {
    const url = new URL(`${this.homeserver}${apiPath}`)
    if (options?.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v))
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.accessToken}`,
      Accept: 'application/json',
    }
    let bodyText: string | undefined
    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      bodyText = JSON.stringify(options.body)
    }

    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: bodyText,
        signal: options?.signal,
      })
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      const safeMsg = redactSecret(rawMsg, this.accessToken)
      throw new MatrixApiError({
        status: 0,
        errcode: 'NETWORK_ERROR',
        endpoint: apiPath,
        message: `Matrix ${method} ${apiPath} network error: ${safeMsg}`,
      })
    }

    const rawText = await response.text()
    let parsed: unknown = null
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText)
      } catch {
        parsed = null
      }
    }

    if (!response.ok) {
      const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
      const errcode = typeof errObj?.errcode === 'string' ? errObj.errcode : null
      const serverMsg =
        typeof errObj?.error === 'string'
          ? errObj.error
          : rawText.slice(0, 200) || response.statusText || 'Unknown error'
      const safeMsg = redactSecret(
        `Matrix ${method} ${apiPath} failed (${response.status}${errcode ? ` ${errcode}` : ''}): ${serverMsg}`,
        this.accessToken,
      )
      throw new MatrixApiError({
        status: response.status,
        errcode,
        endpoint: apiPath,
        message: safeMsg,
      })
    }

    return (parsed ?? {}) as T
  }

  async whoami(signal?: AbortSignal): Promise<MatrixWhoAmIResponse> {
    return this.request<MatrixWhoAmIResponse>('GET', '/_matrix/client/v3/account/whoami', { signal })
  }

  async getAccountData(
    userId: string,
    eventType: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await this.request<Record<string, unknown>>(
        'GET',
        `/_matrix/client/v3/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent(eventType)}`,
        { signal },
      )
    } catch (err) {
      if (err instanceof MatrixApiError && err.status === 404) {
        return null
      }
      throw err
    }
  }

  async sync(options: MatrixSyncOptions = {}): Promise<MatrixSyncResponse> {
    const filterParam =
      options.filter === undefined
        ? undefined
        : typeof options.filter === 'string'
          ? options.filter
          : JSON.stringify(options.filter)

    return this.request<MatrixSyncResponse>('GET', '/_matrix/client/v3/sync', {
      query: {
        since: options.since,
        timeout: options.timeoutMs !== undefined ? Math.max(0, Math.floor(options.timeoutMs)) : undefined,
        filter: filterParam,
        full_state: options.fullState ? 'true' : undefined,
      },
      signal: options.signal,
    })
  }

  async getRoomMessages(roomId: string, options: MatrixMessagesOptions = {}): Promise<MatrixMessagesResponse> {
    const filterParam =
      options.filter === undefined
        ? undefined
        : typeof options.filter === 'string'
          ? options.filter
          : JSON.stringify(options.filter)

    return this.request<MatrixMessagesResponse>(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        query: {
          from: options.from,
          to: options.to,
          dir: options.dir ?? 'b',
          limit: options.limit,
          filter: filterParam,
        },
        signal: options.signal,
      },
    )
  }

  async getJoinedRooms(signal?: AbortSignal): Promise<{ joined_rooms: string[] }> {
    return this.request<{ joined_rooms: string[] }>('GET', '/_matrix/client/v3/joined_rooms', { signal })
  }

  async getJoinedMembers(roomId: string, signal?: AbortSignal): Promise<MatrixJoinedMembersResponse> {
    return this.request<MatrixJoinedMembersResponse>(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`,
      { signal },
    )
  }

  async getRoomState(roomId: string, signal?: AbortSignal): Promise<MatrixEvent[]> {
    return this.request<MatrixEvent[]>(
      'GET',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`,
      { signal },
    )
  }

  async sendEvent(
    roomId: string,
    eventType: string,
    content: Record<string, unknown>,
    txnId?: string,
  ): Promise<{ event_id: string; txnId: string }> {
    const resolvedTxnId = txnId?.trim() || `im-${Date.now()}-${randomUUID()}`
    const res = await this.request<{ event_id: string }>(
      'PUT',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(eventType)}/${encodeURIComponent(resolvedTxnId)}`,
      { body: content },
    )
    return { event_id: res.event_id, txnId: resolvedTxnId }
  }

  async sendStateEvent(
    roomId: string,
    eventType: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<{ event_id: string }> {
    return this.request<{ event_id: string }>(
      'PUT',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(eventType)}/${encodeURIComponent(stateKey)}`,
      { body: content },
    )
  }

  async createRoom(body: MatrixCreateRoomRequest): Promise<{ room_id: string }> {
    return this.request<{ room_id: string }>('POST', '/_matrix/client/v3/createRoom', { body })
  }

  async joinRoom(roomIdOrAlias: string): Promise<{ room_id: string }> {
    return this.request<{ room_id: string }>(
      'POST',
      `/_matrix/client/v3/join/${encodeURIComponent(roomIdOrAlias)}`,
      { body: {} },
    )
  }

  async inviteUser(roomId: string, userId: string, reason?: string): Promise<void> {
    const body: Record<string, unknown> = { user_id: userId }
    if (reason) body.reason = reason
    await this.request<Record<string, unknown>>(
      'POST',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`,
      { body },
    )
  }

  async leaveRoom(roomId: string, reason?: string): Promise<void> {
    const body: Record<string, unknown> = reason ? { reason } : {}
    await this.request<Record<string, unknown>>(
      'POST',
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`,
      { body },
    )
  }

  async resolveRoomAlias(roomAlias: string): Promise<{ room_id: string; servers?: string[] }> {
    return this.request<{ room_id: string; servers?: string[] }>(
      'GET',
      `/_matrix/client/v3/directory/room/${encodeURIComponent(roomAlias)}`,
    )
  }

  /**
   * Download authenticated Matrix media (`mxc://server/mediaId`).
   * Uses Matrix v1.11 `/_matrix/client/v1/media/download/:server/:mediaId` first,
   * falling back to legacy `/_matrix/media/v3/download/:server/:mediaId` on 404/405.
   * Enforces a hard size cap (default 20 MiB).
   */
  async downloadMedia(
    mxcUrl: string,
    options: MatrixDownloadMediaOptions = {},
  ): Promise<MatrixDownloadedMedia> {
    const parsed = parseMxcUri(mxcUrl)
    if (!parsed) {
      throw new Error('Invalid mxc:// media URI.')
    }

    const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES
    const timeoutMs = Math.max(1000, Math.floor(options.timeoutMs ?? 20_000))
    const encodedServer = encodeURIComponent(parsed.server)
    const encodedMediaId = encodeURIComponent(parsed.mediaId)

    const endpoints = [
      `/_matrix/client/v1/media/download/${encodedServer}/${encodedMediaId}`,
      `/_matrix/media/v3/download/${encodedServer}/${encodedMediaId}`,
    ]

    let lastStatus = 0
    let lastEndpoint = endpoints[0]!

    for (let i = 0; i < endpoints.length; i += 1) {
      const endpoint = endpoints[i]!
      lastEndpoint = endpoint
      const reqController = new AbortController()
      const onOuterAbort = (): void => reqController.abort()
      if (options.signal) {
        if (options.signal.aborted) reqController.abort()
        else options.signal.addEventListener('abort', onOuterAbort, { once: true })
      }
      const timer = setTimeout(() => reqController.abort(new Error('Matrix media download timeout')), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      try {
        let response: Response
        try {
          response = await this.fetchImpl(`${this.homeserver}${endpoint}`, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${this.accessToken}`,
            },
            signal: reqController.signal,
          })
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err)
          const safeMsg = redactSecret(rawMsg, this.accessToken)
          throw new MatrixApiError({
            status: 0,
            errcode: 'NETWORK_ERROR',
            endpoint,
            message: `Matrix GET ${endpoint} network error: ${safeMsg}`,
          })
        }

        if (response.ok) {
          const bytes = await readResponseBytesCapped(response, maxBytes, reqController)
          const contentType = response.headers?.get?.('content-type') ?? null
          const lenHeader = response.headers?.get?.('content-length')
          const parsedLen = lenHeader !== null && lenHeader !== undefined ? Number(lenHeader) : NaN
          return {
            bytes,
            contentType,
            contentLength: Number.isFinite(parsedLen) ? parsedLen : bytes.byteLength,
            endpoint,
          }
        }

        lastStatus = response.status
        await response.body?.cancel?.().catch(() => {})
        if (i === 0 && (response.status === 404 || response.status === 405)) {
          continue
        }
        throw new MatrixApiError({
          status: response.status,
          errcode: null,
          endpoint,
          message: redactSecret(`Matrix media download failed (${response.status}) on ${endpoint}`, this.accessToken),
        })
      } finally {
        clearTimeout(timer)
        if (options.signal) options.signal.removeEventListener('abort', onOuterAbort)
      }
    }

    throw new MatrixApiError({
      status: lastStatus,
      errcode: null,
      endpoint: lastEndpoint,
      message: redactSecret(`Matrix media download failed (${lastStatus})`, this.accessToken),
    })
  }
}

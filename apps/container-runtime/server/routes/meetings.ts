// Customer Meeting Capture & Long-Audio Ingest HTTP Routes:
// Mounted identically under `/api/container/v1/projects/:id/meetings*` AND V5 alias `/api/projects/:id/meetings*`.
// Enforces authenticated non-guest customer access, strict tenant AuthZ (`getProjectOrThrow`),
// binary magic-byte validation, idempotent chunk upload, presigned direct imports, and non-PII telemetry.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError } from '../errors.ts'
import {
  decodeHeaderValue,
  decodePathParam,
  headerStr,
  readJsonBody,
  readRawBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const MULTIPART_OVERHEAD_BYTES = 512 * 1024

function parseOptionalNumberHeader(req: IncomingMessage, name: string): number | undefined {
  const raw = headerStr(req, name)?.trim()
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) {
    throw new HttpError(400, 'invalid_header', `Invalid numeric header: ${name}`)
  }
  return num
}

function parseOptionalNonNegQueryNum(url: URL, key: string): number | undefined {
  const raw = url.searchParams.get(key)?.trim()
  if (!raw) return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) {
    throw new HttpError(400, 'invalid_query', `Invalid numeric query parameter: ${key}`)
  }
  return num
}

async function readMeetingChunkPayload(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{
  bytes: Uint8Array
  idempotencyKey: string
  expectedSha256?: string
  durationMs?: number
  offsetMs?: number
  peakRms?: number
  sampleRate?: number
  channels?: number
  filename?: string
  mimeType?: string
}> {
  const contentType = headerStr(req, 'content-type') ?? ''
  const rawContentLength = headerStr(req, 'content-length')?.trim()
  const declaredBytes =
    rawContentLength !== undefined && rawContentLength !== '' ? Number(rawContentLength) : NaN

  if (contentType.toLowerCase().startsWith('multipart/form-data')) {
    const limit = maxBytes + MULTIPART_OVERHEAD_BYTES
    if (Number.isFinite(declaredBytes) && declaredBytes > limit) {
      throw new HttpError(413, 'payload_too_large', `Audio chunk exceeds maximum size (${maxBytes} bytes)`)
    }
    const rawBody = await readRawBody(req, limit)
    let form: FormData
    try {
      form = await new Response(Buffer.from(rawBody), {
        headers: { 'content-type': contentType },
      }).formData()
    } catch {
      throw new HttpError(400, 'invalid_multipart', 'Failed to parse multipart/form-data audio chunk')
    }
    const fileEntry = form.get('file')
    if (!fileEntry || typeof fileEntry === 'string') {
      throw new HttpError(400, 'empty_audio', 'Multipart audio upload requires a "file" field')
    }
    const arrayBuf = await fileEntry.arrayBuffer()
    if (arrayBuf.byteLength === 0) {
      throw new HttpError(400, 'empty_audio', 'Audio chunk cannot be empty')
    }
    if (arrayBuf.byteLength > maxBytes) {
      throw new HttpError(413, 'payload_too_large', `Audio chunk exceeds maximum size (${maxBytes} bytes)`)
    }

    const strField = (k: string): string | undefined => {
      const v = form.get(k)
      return typeof v === 'string' && v.trim() ? v.trim() : undefined
    }
    const numField = (k: string): number | undefined => {
      const s = strField(k)
      if (!s) return undefined
      const n = Number(s)
      return Number.isFinite(n) && n >= 0 ? n : undefined
    }

    const idempotencyKey =
      headerStr(req, 'x-idempotency-key')?.trim() || strField('idempotencyKey') || ''
    const expectedSha256 =
      headerStr(req, 'x-chunk-sha256')?.trim() ||
      headerStr(req, 'x-sandbox-sha256')?.trim() ||
      strField('sha256')
    const filename =
      decodeHeaderValue(
        headerStr(req, 'x-chunk-filename') ??
          headerStr(req, 'x-sandbox-filename') ??
          headerStr(req, 'x-audio-filename') ??
          '',
      ).trim() ||
      strField('filename') ||
      (typeof (fileEntry as File).name === 'string' ? (fileEntry as File).name.trim() : undefined)
    const mimeType =
      headerStr(req, 'x-sandbox-mime-type')?.trim() ||
      strField('mimeType') ||
      (typeof fileEntry.type === 'string' && fileEntry.type.trim() ? fileEntry.type.trim() : undefined)

    return {
      bytes: new Uint8Array(arrayBuf),
      idempotencyKey,
      expectedSha256,
      durationMs: parseOptionalNumberHeader(req, 'x-chunk-duration-ms') ?? numField('durationMs'),
      offsetMs: parseOptionalNumberHeader(req, 'x-chunk-offset-ms') ?? numField('offsetMs'),
      peakRms: parseOptionalNumberHeader(req, 'x-chunk-peak-rms') ?? numField('peakRms'),
      sampleRate: parseOptionalNumberHeader(req, 'x-chunk-sample-rate') ?? numField('sampleRate'),
      channels: parseOptionalNumberHeader(req, 'x-chunk-channels') ?? numField('channels'),
      filename,
      mimeType,
    }
  }

  if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
    throw new HttpError(413, 'payload_too_large', `Audio chunk exceeds maximum size (${maxBytes} bytes)`)
  }
  const bytes = await readRawBody(req, maxBytes)
  if (bytes.byteLength === 0) {
    throw new HttpError(400, 'empty_audio', 'Audio chunk cannot be empty')
  }

  const idempotencyKey = headerStr(req, 'x-idempotency-key')?.trim() || ''
  const expectedSha256 =
    headerStr(req, 'x-chunk-sha256')?.trim() || headerStr(req, 'x-sandbox-sha256')?.trim()
  const filename =
    decodeHeaderValue(
      headerStr(req, 'x-chunk-filename') ??
        headerStr(req, 'x-sandbox-filename') ??
        headerStr(req, 'x-audio-filename') ??
        '',
    ).trim() || undefined
  const mimeType =
    headerStr(req, 'x-sandbox-mime-type')?.trim() ||
    (contentType && !contentType.toLowerCase().startsWith('application/octet-stream')
      ? contentType.split(';')[0]?.trim()
      : undefined)

  return {
    bytes,
    idempotencyKey,
    expectedSha256,
    durationMs: parseOptionalNumberHeader(req, 'x-chunk-duration-ms'),
    offsetMs: parseOptionalNumberHeader(req, 'x-chunk-offset-ms'),
    peakRms: parseOptionalNumberHeader(req, 'x-chunk-peak-rms'),
    sampleRate: parseOptionalNumberHeader(req, 'x-chunk-sample-rate'),
    channels: parseOptionalNumberHeader(req, 'x-chunk-channels'),
    filename,
    mimeType,
  }
}

export async function tryRouteProjectMeetings(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (rest !== '/meetings' && !rest.startsWith('/meetings/')) {
    return false
  }

  // Strictly block anonymous guest accounts on long-audio meeting capture & ASR endpoints
  if (customer.isGuest) {
    throw new HttpError(
      403,
      'guest_forbidden',
      '请先登录正式账号后再使用会议录音与音频转写功能',
    )
  }

  const { config, store } = ctx
  const { access, identity, subject, isGuest, isExplicitOperator } = customer

  const sendMeetingEntitlementBlocked = (
    featureKey: 'meetingCaptureEnabled' | 'meetingCaptureMaxMinutes',
    resolved: Awaited<ReturnType<typeof store.resolveAccountEntitlements>>,
    decision: Awaited<ReturnType<typeof store.evaluateAccountEntitlement>>['decision'],
    extra: Record<string, unknown> = {},
  ) => {
    sendJson(res, 403, {
      error: 'entitlement_required',
      code: 'entitlement_required',
      featureKey,
      currentPlanId: resolved.planId,
      currentPlanName: resolved.planName,
      requiredPlanId: decision.requiredPlanId,
      requiredPlanName: decision.requiredPlanName,
      upgradeSuggested: decision.upgradeSuggested,
      message: store.formatEntitlementBlockedMessage(decision),
      ...extra,
    })
  }

  // 1. GET /meetings/estimate
  if (method === 'GET' && rest === '/meetings/estimate') {
    const durationSec = parseOptionalNonNegQueryNum(url, 'durationSec')
    const bytes = parseOptionalNonNegQueryNum(url, 'bytes')
    const estimate = await store.meetings.getEstimate(projectId, access, {
      asrEnabled: config.asrEnabled,
      durationSec,
      bytes,
    })
    const { resolved: enabledResolved, decision: enabledDecision } =
      await store.evaluateAccountEntitlement({
        subject,
        isGuest,
        isExplicitOperator,
        key: 'meetingCaptureEnabled',
      })
    const capMinRaw = enabledResolved.values.meetingCaptureMaxMinutes
    const capMin =
      !isExplicitOperator && typeof capMinRaw === 'number' && Number.isFinite(capMinRaw) && capMinRaw > 0
        ? Math.floor(capMinRaw)
        : 0
    const effectiveMaxSessionDurationSec =
      capMin > 0 ? Math.min(estimate.maxSessionDurationSec, capMin * 60) : estimate.maxSessionDurationSec
    sendJson(res, 200, {
      ...estimate,
      enabled: estimate.enabled && enabledDecision.allowed,
      maxSessionDurationSec: effectiveMaxSessionDurationSec,
      ...(capMin > 0 ? { entitlementMaxMinutes: capMin } : {}),
      ...(!enabledDecision.allowed
        ? {
            entitlementBlocked: true,
            upgradeTarget: enabledResolved.upgradeTargets.meetingCaptureEnabled ?? null,
          }
        : {}),
    })
    return true
  }

  // 2. GET /meetings (list sessions)
  if (method === 'GET' && rest === '/meetings') {
    const rawStatus = url.searchParams.get('status')?.trim().toLowerCase() || 'all'
    const filter =
      rawStatus === 'active' || rawStatus === 'completed' || rawStatus === 'all'
        ? rawStatus
        : 'all'
    const sessions = await store.meetings.listSessions(projectId, access, filter)
    sendJson(res, 200, { sessions })
    return true
  }

  // 3. POST /meetings (create session)
  if (method === 'POST' && rest === '/meetings') {
    const body = await readJsonBody(req, 64 * 1024)
    const { resolved: enabledRes, decision: enabledDec } = await store.evaluateAccountEntitlement({
      subject,
      isGuest,
      isExplicitOperator,
      key: 'meetingCaptureEnabled',
    })
    if (!enabledDec.allowed) {
      sendMeetingEntitlementBlocked('meetingCaptureEnabled', enabledRes, enabledDec)
      return true
    }
    const rawObj =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null
    const expectedSec =
      typeof rawObj?.expectedDurationSec === 'number' && Number.isFinite(rawObj.expectedDurationSec)
        ? rawObj.expectedDurationSec
        : 0
    const capMinRaw = enabledRes.values.meetingCaptureMaxMinutes
    const capMin =
      !isExplicitOperator && typeof capMinRaw === 'number' && Number.isFinite(capMinRaw) && capMinRaw > 0
        ? Math.floor(capMinRaw)
        : 0
    if (capMin > 0 && expectedSec > capMin * 60) {
      const { resolved: capRes, decision: capDec } = await store.evaluateAccountEntitlement({
        subject,
        isGuest,
        isExplicitOperator,
        key: 'meetingCaptureMaxMinutes',
        currentUsage: Math.ceil(expectedSec / 60),
      })
      sendMeetingEntitlementBlocked('meetingCaptureMaxMinutes', capRes, capDec, {
        maxMinutes: capMin,
        requestedDurationSec: expectedSec,
      })
      return true
    }
    const created = await store.meetings.createSession(projectId, access, body, {
      asrEnabled: config.asrEnabled,
    })
    sendJson(res, 201, {
      session: created.session,
      segments: created.session.segments,
      bookmarks: created.session.bookmarks,
      chunks: created.session.chunks,
    })
    return true
  }

  // 4. PUT /meetings/:sessionId/chunks/:seq (idempotent audio chunk upload)
  const chunkMatch = rest.match(/^\/meetings\/([^/]+)\/chunks\/(\d+)$/)
  if (method === 'PUT' && chunkMatch) {
    const sessionId = decodePathParam(chunkMatch[1]!)
    const seq = Number(chunkMatch[2]!)
    const { resolved: enabledRes, decision: enabledDec } = await store.evaluateAccountEntitlement({
      subject,
      isGuest,
      isExplicitOperator,
      key: 'meetingCaptureEnabled',
    })
    if (!enabledDec.allowed) {
      sendMeetingEntitlementBlocked('meetingCaptureEnabled', enabledRes, enabledDec)
      return true
    }
    const cfg = store.meetings.getConfig()
    const maxCap = Math.max(cfg.liveCapture.maxChunkBytes, cfg.fileImport.maxFileBytes)
    const payload = await readMeetingChunkPayload(req, maxCap)
    const capMinRaw = enabledRes.values.meetingCaptureMaxMinutes
    const capMin =
      !isExplicitOperator && typeof capMinRaw === 'number' && Number.isFinite(capMinRaw) && capMinRaw > 0
        ? Math.floor(capMinRaw)
        : 0
    if (capMin > 0) {
      const existingSession = await store.meetings.getSessionDetail(projectId, sessionId, access)
      const chunkSec =
        payload.durationMs !== undefined && Number.isFinite(payload.durationMs)
          ? payload.durationMs / 1000
          : 0
      const capSec = capMin * 60
      if (
        existingSession.actualAudioSeconds >= capSec ||
        (chunkSec > 0 && existingSession.actualAudioSeconds + chunkSec > capSec)
      ) {
        const pausedSession = await store.meetings.pauseSessionForEntitlementCap(projectId, sessionId)
        const { resolved: capRes, decision: capDec } = await store.evaluateAccountEntitlement({
          subject,
          isGuest,
          isExplicitOperator,
          key: 'meetingCaptureMaxMinutes',
          currentUsage: Math.max(capMin, Math.ceil((existingSession.actualAudioSeconds + chunkSec) / 60)),
        })
        sendMeetingEntitlementBlocked('meetingCaptureMaxMinutes', capRes, capDec, {
          maxMinutes: capMin,
          actualAudioSeconds: existingSession.actualAudioSeconds,
          asrPausedReason: 'entitlement_duration_cap',
          ...(pausedSession ? { session: pausedSession } : {}),
        })
        return true
      }
    }
    try {
      const result = await store.meetings.ingestChunk(projectId, sessionId, seq, access, {
        ...payload,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        entitlementMaxMinutes: capMin,
      })
      if (!result.deduplicated) {
        await store.recordProjectTrafficAsync(projectId, { fileBytesIn: payload.bytes.byteLength })
      }
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    } catch (err) {
      if (err instanceof HttpError && err.code === 'entitlement_required') {
        const attemptedSec = Number(err.details?.attemptedDurationSec ?? 0)
        const actualSec = Number(err.details?.actualAudioSeconds ?? 0)
        const { resolved: capRes, decision: capDec } = await store.evaluateAccountEntitlement({
          subject,
          isGuest,
          isExplicitOperator,
          key: 'meetingCaptureMaxMinutes',
          currentUsage: Math.max(capMin, Math.ceil(Math.max(attemptedSec, actualSec) / 60)),
        })
        const pausedSession = await store.meetings
          .getSessionDetail(projectId, sessionId, access)
          .catch(() => null)
        sendMeetingEntitlementBlocked('meetingCaptureMaxMinutes', capRes, capDec, {
          maxMinutes: capMin,
          actualAudioSeconds: actualSec,
          asrPausedReason: 'entitlement_duration_cap',
          ...(pausedSession ? { session: pausedSession } : {}),
        })
        return true
      }
      throw err
    }
  }

  // 5. POST /meetings/:sessionId/import-presign
  const presignMatch = rest.match(/^\/meetings\/([^/]+)\/import-presign$/)
  if (method === 'POST' && presignMatch) {
    const sessionId = decodePathParam(presignMatch[1]!)
    const body = await readJsonBody(req, 64 * 1024)
    const { resolved: enabledRes, decision: enabledDec } = await store.evaluateAccountEntitlement({
      subject,
      isGuest,
      isExplicitOperator,
      key: 'meetingCaptureEnabled',
    })
    if (!enabledDec.allowed) {
      sendMeetingEntitlementBlocked('meetingCaptureEnabled', enabledRes, enabledDec)
      return true
    }
    const rawObj =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null
    const durMs =
      typeof rawObj?.durationMs === 'number' && Number.isFinite(rawObj.durationMs)
        ? rawObj.durationMs
        : 0
    const capMinRaw = enabledRes.values.meetingCaptureMaxMinutes
    const capMin =
      !isExplicitOperator && typeof capMinRaw === 'number' && Number.isFinite(capMinRaw) && capMinRaw > 0
        ? Math.floor(capMinRaw)
        : 0
    if (capMin > 0 && durMs > capMin * 60 * 1000) {
      const { resolved: capRes, decision: capDec } = await store.evaluateAccountEntitlement({
        subject,
        isGuest,
        isExplicitOperator,
        key: 'meetingCaptureMaxMinutes',
        currentUsage: Math.ceil(durMs / 60_000),
      })
      sendMeetingEntitlementBlocked('meetingCaptureMaxMinutes', capRes, capDec, {
        maxMinutes: capMin,
        requestedDurationMs: durMs,
      })
      return true
    }
    const result = await store.meetings.createImportPresign(projectId, sessionId, access, body, {
      sessionSecret: config.sessionSecret,
      expiresInSeconds: config.storage.s3?.presignExpiresSeconds,
      maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    sendJson(res, 200, result)
    return true
  }

  // 6. POST /meetings/:sessionId/import-complete
  const completeMatch = rest.match(/^\/meetings\/([^/]+)\/import-complete$/)
  if (method === 'POST' && completeMatch) {
    const sessionId = decodePathParam(completeMatch[1]!)
    const body = await readJsonBody(req, 64 * 1024)
    const { resolved: enabledRes, decision: enabledDec } = await store.evaluateAccountEntitlement({
      subject,
      isGuest,
      isExplicitOperator,
      key: 'meetingCaptureEnabled',
    })
    if (!enabledDec.allowed) {
      sendMeetingEntitlementBlocked('meetingCaptureEnabled', enabledRes, enabledDec)
      return true
    }
    const capMinRaw = enabledRes.values.meetingCaptureMaxMinutes
    const capMin =
      !isExplicitOperator && typeof capMinRaw === 'number' && Number.isFinite(capMinRaw) && capMinRaw > 0
        ? Math.floor(capMinRaw)
        : 0
    try {
      const result = await store.meetings.completeImportPresign(projectId, sessionId, access, body, {
        sessionSecret: config.sessionSecret,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        entitlementMaxMinutes: capMin,
      })
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: result.chunk.bytes })
      sendJson(res, 201, {
        chunk: result.chunk,
        session: result.session,
        segments: result.session.segments,
        bookmarks: result.session.bookmarks,
        chunks: result.session.chunks,
      })
      return true
    } catch (err) {
      if (err instanceof HttpError && err.code === 'entitlement_required') {
        const attemptedSec = Number(err.details?.attemptedDurationSec ?? 0)
        const actualSec = Number(err.details?.actualAudioSeconds ?? 0)
        const { resolved: capRes, decision: capDec } = await store.evaluateAccountEntitlement({
          subject,
          isGuest,
          isExplicitOperator,
          key: 'meetingCaptureMaxMinutes',
          currentUsage: Math.max(capMin, Math.ceil(Math.max(attemptedSec, actualSec) / 60)),
        })
        const pausedSession = await store.meetings
          .getSessionDetail(projectId, sessionId, access)
          .catch(() => null)
        sendMeetingEntitlementBlocked('meetingCaptureMaxMinutes', capRes, capDec, {
          maxMinutes: capMin,
          actualAudioSeconds: actualSec,
          asrPausedReason: 'entitlement_duration_cap',
          ...(pausedSession ? { session: pausedSession } : {}),
        })
        return true
      }
      throw err
    }
  }

  // 7. POST /meetings/:sessionId/bookmarks
  const bookmarkCreateMatch = rest.match(/^\/meetings\/([^/]+)\/bookmarks$/)
  if (method === 'POST' && bookmarkCreateMatch) {
    const sessionId = decodePathParam(bookmarkCreateMatch[1]!)
    const body = await readJsonBody(req, 64 * 1024)
    const result = await store.meetings.createBookmark(projectId, sessionId, access, body)
    sendJson(res, result.deduplicated ? 200 : 201, result)
    return true
  }

  // 8. DELETE /meetings/:sessionId/bookmarks/:bookmarkId
  const bookmarkDelMatch = rest.match(/^\/meetings\/([^/]+)\/bookmarks\/([^/]+)$/)
  if (method === 'DELETE' && bookmarkDelMatch) {
    const sessionId = decodePathParam(bookmarkDelMatch[1]!)
    const bookmarkId = decodePathParam(bookmarkDelMatch[2]!)
    const result = await store.meetings.deleteBookmark(projectId, sessionId, bookmarkId, access)
    sendJson(res, 200, result)
    return true
  }

  // 9. POST /meetings/:sessionId/finalize
  const finalizeMatch = rest.match(/^\/meetings\/([^/]+)\/finalize$/)
  if (method === 'POST' && finalizeMatch) {
    const sessionId = decodePathParam(finalizeMatch[1]!)
    const body = await readJsonBody(req, 64 * 1024)
    const result = await store.meetings.finalizeSession(projectId, sessionId, access, body)
    sendJson(res, result.alreadyFinalized ? 200 : 202, {
      session: result.session,
      segments: result.session.segments,
      bookmarks: result.session.bookmarks,
      chunks: result.session.chunks,
    })
    return true
  }

  // 10. POST /meetings/:sessionId/handoff
  const handoffMatch = rest.match(/^\/meetings\/([^/]+)\/handoff$/)
  if (method === 'POST' && handoffMatch) {
    const sessionId = decodePathParam(handoffMatch[1]!)
    const body = await readJsonBody(req, 64 * 1024)
    const result = await store.meetings.handoffSession(
      projectId,
      sessionId,
      access,
      identity.name ?? null,
      body,
    )
    sendJson(res, result.deduplicated ? 200 : 201, {
      session: result.session,
      event: result.event,
      handoffEventSeq: result.handoffEventSeq,
      deduplicated: result.deduplicated,
    })
    return true
  }

  // 11. POST /meetings/:sessionId/retry
  const retryMatch = rest.match(/^\/meetings\/([^/]+)\/retry$/)
  if (method === 'POST' && retryMatch) {
    const sessionId = decodePathParam(retryMatch[1]!)
    const body = await readJsonBody(req, 64 * 1024)
    const { resolved: enabledRes, decision: enabledDec } = await store.evaluateAccountEntitlement({
      subject,
      isGuest,
      isExplicitOperator,
      key: 'meetingCaptureEnabled',
    })
    if (!enabledDec.allowed) {
      sendMeetingEntitlementBlocked('meetingCaptureEnabled', enabledRes, enabledDec)
      return true
    }
    const capMinRaw = enabledRes.values.meetingCaptureMaxMinutes
    const capMin =
      !isExplicitOperator && typeof capMinRaw === 'number' && Number.isFinite(capMinRaw) && capMinRaw > 0
        ? Math.floor(capMinRaw)
        : 0
    try {
      const result = await store.meetings.retrySession(projectId, sessionId, access, body, {
        entitlementMaxMinutes: capMin,
      })
      sendJson(res, 200, {
        session: result.session,
        requeuedChunks: result.requeuedChunks,
        segments: result.session.segments,
        bookmarks: result.session.bookmarks,
        chunks: result.session.chunks,
      })
      return true
    } catch (err) {
      if (err instanceof HttpError && err.code === 'entitlement_required') {
        const actualSec = Number(err.details?.actualAudioSeconds ?? 0)
        const { resolved: capRes, decision: capDec } = await store.evaluateAccountEntitlement({
          subject,
          isGuest,
          isExplicitOperator,
          key: 'meetingCaptureMaxMinutes',
          currentUsage: Math.max(capMin, Math.ceil(actualSec / 60)),
        })
        const pausedSession = await store.meetings
          .getSessionDetail(projectId, sessionId, access)
          .catch(() => null)
        sendMeetingEntitlementBlocked('meetingCaptureMaxMinutes', capRes, capDec, {
          maxMinutes: capMin,
          actualAudioSeconds: actualSec,
          asrPausedReason: 'entitlement_duration_cap',
          ...(pausedSession ? { session: pausedSession } : {}),
        })
        return true
      }
      throw err
    }
  }

  // 12. GET / PATCH / DELETE /meetings/:sessionId
  const sessionMatch = rest.match(/^\/meetings\/([^/]+)$/)
  if (sessionMatch) {
    const sessionId = decodePathParam(sessionMatch[1]!)
    if (method === 'GET') {
      const session = await store.meetings.getSessionDetail(projectId, sessionId, access)
      sendJson(res, 200, {
        session,
        segments: session.segments,
        bookmarks: session.bookmarks,
        chunks: session.chunks,
      })
      return true
    }
    if (method === 'PATCH') {
      const body = await readJsonBody(req, 64 * 1024)
      const result = await store.meetings.patchSession(projectId, sessionId, access, body)
      sendJson(res, 200, {
        session: result.session,
        reRenderedTranscript: result.reRenderedTranscript,
        segments: result.session.segments,
        bookmarks: result.session.bookmarks,
        chunks: result.session.chunks,
      })
      return true
    }
    if (method === 'DELETE') {
      const result = await store.meetings.cancelSession(projectId, sessionId, access)
      sendJson(res, 200, result)
      return true
    }
  }

  throw new HttpError(404, 'not_found', `Route not found: ${method} /projects/${projectId}${rest}`)
}

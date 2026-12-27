import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { gzip as zlibGzip } from 'node:zlib'
import { resolveProjectEffectiveReleaseMode } from '../config.ts'
import { isActiveOrScriptableDownload } from '../domains/artifacts/html-sandbox.ts'
import { mergeAutoReleaseSubjectsFromOverrides } from '../domains/operator/operator-overrides-query.ts'
import {
  buildExportDocxFilename,
  extractMarkdownTitle,
  isDocxFile,
  isMarkdownOrTextFile,
  markdownToDocxBuffer,
} from '../docx-export.ts'
import { HttpError } from '../errors.ts'
import type { ProjectAccessContext } from '../domains/shared/types.ts'
import type { RouteContext, SseCleanupFn, SseCleanupOptions } from './helpers.ts'

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

export function contentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

export function contentDispositionInline(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'media'
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

const LIVE_TEAM_BOARD_TASK_TYPES = new Set([
  'swarm_board',
  'swarm_board_post',
  'swarm_board_snapshot',
  'swarm_post',
  'swarm_snapshot',
  'swarm_live',
])

export function isLiveTeamBoardSseEvent(evt: unknown): boolean {
  if (!evt || typeof evt !== 'object') return false
  const payload = (evt as { payload?: Record<string, unknown> }).payload
  if (!payload || typeof payload !== 'object') return false
  const kind = typeof payload.kind === 'string' ? payload.kind : ''
  if (LIVE_TEAM_BOARD_TASK_TYPES.has(kind)) return true
  if (kind === 'team_activity') {
    const tt = typeof payload.taskType === 'string' ? payload.taskType : ''
    return LIVE_TEAM_BOARD_TASK_TYPES.has(tt)
  }
  return false
}

export function openSseStream(
  ctx: RouteContext,
  projectId: string,
  initialAfterSeq: number,
  req: IncomingMessage,
  res: ServerResponse,
  access?: ProjectAccessContext,
  initialDeliveryReleaseMode: 'auto' | 'manual_release' = 'auto',
  projectOwnerSubject?: string,
  liveTeamBoardEntitled = true,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  })
  res.write(`: connected ${projectId}\n\n`)
  const buildHash = typeof ctx.getBuildHash === 'function' ? ctx.getBuildHash() : ''
  res.write(`event: server_hello\ndata: ${JSON.stringify({ projectId, buildHash })}\n\n`)

  let lastSentSeq = Math.max(0, initialAfterSeq)
  let initialSynced = false
  let closed = false
  let draining = false
  let drainRequested = false
  let pendingSseBytesOut = 0
  let sseTrafficTimer: ReturnType<typeof setTimeout> | null = null
  let unregisterDeferredFlush: (() => void) | null = null

  const flushSseTraffic = () => {
    if (sseTrafficTimer) {
      clearTimeout(sseTrafficTimer)
      sseTrafficTimer = null
    }
    if (unregisterDeferredFlush) {
      unregisterDeferredFlush()
      unregisterDeferredFlush = null
    }
    const bytesToFlush = pendingSseBytesOut
    if (bytesToFlush > 0) {
      pendingSseBytesOut = 0
      ctx.store.recordProjectTraffic(projectId, { bridgeEventsBytesOut: bytesToFlush })
    }
  }

  const scheduleSseTrafficFlush = (delayMs = 1000) => {
    if (sseTrafficTimer) return
    sseTrafficTimer = setTimeout(() => {
      sseTrafficTimer = null
      flushSseTraffic()
    }, delayMs)
    sseTrafficTimer.unref?.()
  }

  const writeSseFrame = (frame: string) => {
    res.write(frame)
    pendingSseBytesOut += Buffer.byteLength(frame, 'utf8')
    if (!closed) {
      scheduleSseTrafficFlush(1000)
    }
  }

  const isCustomerNonOperator = Boolean(access && !access.isExplicitOperator)
  let manualReleaseActive = initialDeliveryReleaseMode === 'manual_release'

  const isWorkingAnnotationForCustomer = async (annotation: unknown): Promise<boolean> => {
    if (!isCustomerNonOperator || !manualReleaseActive) return false
    const rec = annotation && typeof annotation === 'object' ? (annotation as Record<string, unknown>) : null
    const anchor =
      rec?.anchor && typeof rec.anchor === 'object' ? (rec.anchor as Record<string, unknown>) : null
    const targetKind = String(anchor?.targetKind ?? rec?.targetKind ?? '')
    const targetId = String(anchor?.targetId ?? rec?.targetId ?? '')
    if (targetKind !== 'file' || !targetId) return false
    try {
      const { rows } = await ctx.store.pool.query(
        `SELECT area FROM sandbox_files WHERE id = $1 AND project_id = $2`,
        [targetId, projectId],
      )
      return String(rows[0]?.area ?? '') === 'working'
    } catch {
      return true
    }
  }

  const drain = async () => {
    if (closed) return
    if (draining) {
      drainRequested = true
      return
    }
    draining = true
    try {
      while (!closed) {
        drainRequested = false
        const page = await ctx.store.getEvents(projectId, {
          afterSeq: lastSentSeq,
          limit: 100,
          expectedSubject: access,
        })
        for (const evt of page.events) {
          if (closed) break
          if (evt.seq > lastSentSeq) {
            lastSentSeq = evt.seq
            if (isCustomerNonOperator && !liveTeamBoardEntitled && isLiveTeamBoardSseEvent(evt)) {
              continue
            }
            writeSseFrame(`id: ${evt.seq}\nevent: project_event\ndata: ${JSON.stringify(evt)}\n\n`)
          }
        }
        if (page.lastSeq > lastSentSeq) {
          lastSentSeq = page.lastSeq
        }
        if (!page.hasMore && !drainRequested) {
          if (!initialSynced && !closed) {
            initialSynced = true
            writeSseFrame(
              `event: sse_synced\ndata: ${JSON.stringify({ projectId, lastSeq: lastSentSeq })}\n\n`,
            )
          }
          break
        }
      }
    } catch {
      // Transient DB errors will retry on the next poll tick unless closed.
    } finally {
      draining = false
    }
  }

  let lastStoredReleaseMode: string = initialDeliveryReleaseMode ?? 'auto'
  const onReleaseMode = (mode: unknown) => {
    lastStoredReleaseMode = typeof mode === 'string' ? mode : 'auto'
    void mergeAutoReleaseSubjectsFromOverrides(
      ctx.store.pool,
      projectOwnerSubject ? [projectOwnerSubject] : [],
      ctx.config.autoReleaseSubjects,
    )
      .then((effectiveSet) => {
        if (closed) return
        manualReleaseActive =
          resolveProjectEffectiveReleaseMode(
            lastStoredReleaseMode,
            projectOwnerSubject,
            effectiveSet,
          ) === 'manual_release'
      })
      .catch(() => {})
  }
  const onAutoReleaseOverride = (overrideVal: unknown) => {
    if (closed || !projectOwnerSubject) return
    if (overrideVal === true) {
      manualReleaseActive = false
      return
    }
    void ctx.store.pool
      .query(`SELECT delivery_release_mode FROM projects WHERE id = $1 LIMIT 1`, [projectId])
      .then((r) => {
        if (closed) return
        const storedMode = r.rows[0]?.delivery_release_mode
          ? String(r.rows[0].delivery_release_mode)
          : lastStoredReleaseMode
        lastStoredReleaseMode = storedMode
        const effectiveSet = new Set<string>(ctx.config.autoReleaseSubjects)
        if (overrideVal === false) effectiveSet.delete(projectOwnerSubject)
        manualReleaseActive =
          resolveProjectEffectiveReleaseMode(storedMode, projectOwnerSubject, effectiveSet) ===
          'manual_release'
      })
      .catch(() => {})
  }
  const onNudge = () => {
    void drain()
  }
  const onStudioStatus = (studioStatus: unknown) => {
    if (closed) return
    if (isCustomerNonOperator && manualReleaseActive) return
    try {
      writeSseFrame(`event: studio_status\ndata: ${JSON.stringify({ projectId, studioStatus })}\n\n`)
    } catch {
      cleanup()
    }
  }
  const onUsageStatus = (usageSummary: unknown) => {
    if (closed) return
    try {
      writeSseFrame(`event: usage_status\ndata: ${JSON.stringify({ projectId, usageSummary })}\n\n`)
    } catch {
      cleanup()
    }
  }
  const onAnnotationEvent = (annotation: unknown) => {
    if (closed) return
    if (!isCustomerNonOperator || !manualReleaseActive) {
      try {
        writeSseFrame(`event: annotation_event\ndata: ${JSON.stringify({ projectId, annotation })}\n\n`)
      } catch {
        cleanup()
      }
      return
    }
    void (async () => {
      if (closed || (await isWorkingAnnotationForCustomer(annotation))) return
      try {
        writeSseFrame(`event: annotation_event\ndata: ${JSON.stringify({ projectId, annotation })}\n\n`)
      } catch {
        cleanup()
      }
    })()
  }
  const onCanvasFocus = (focusPayload: unknown) => {
    if (closed) return
    if (isCustomerNonOperator && manualReleaseActive) {
      const rec =
        focusPayload && typeof focusPayload === 'object'
          ? (focusPayload as Record<string, unknown>)
          : null
      if (rec?.area === 'working') return
    }
    try {
      writeSseFrame(`event: canvas_focus\ndata: ${JSON.stringify(focusPayload)}\n\n`)
    } catch {
      cleanup()
    }
  }
  const onArtifactUpserted = (rawPayload: unknown) => {
    if (closed) return
    const rec =
      rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : null
    const art =
      rec?.artifact && typeof rec.artifact === 'object'
        ? (rec.artifact as Record<string, unknown>)
        : null
    if (isCustomerNonOperator && manualReleaseActive) {
      if (art?.area === 'working') return
      void (async () => {
        if (closed) return
        try {
          const safeCounts = await ctx.store.artifacts.computeCounts(projectId, true)
          if (closed) return
          writeSseFrame(
            `event: artifact_upserted\ndata: ${JSON.stringify({ ...(rec ?? {}), counts: safeCounts })}\n\n`,
          )
        } catch {
          // ignore transient count error
        }
      })()
      return
    }
    try {
      writeSseFrame(`event: artifact_upserted\ndata: ${JSON.stringify(rawPayload)}\n\n`)
    } catch {
      cleanup()
    }
  }
  const onArtifactArchived = (rawPayload: unknown) => {
    if (closed) return
    const rec =
      rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : null
    if (isCustomerNonOperator && manualReleaseActive) {
      if (rec?.area === 'working') return
      void (async () => {
        if (closed) return
        try {
          const safeCounts = await ctx.store.artifacts.computeCounts(projectId, true)
          if (closed) return
          const { area: _area, ...publicRec } = rec ?? {}
          writeSseFrame(
            `event: artifact_archived\ndata: ${JSON.stringify({ ...publicRec, counts: safeCounts })}\n\n`,
          )
        } catch {
          // ignore transient count error
        }
      })()
      return
    }
    try {
      writeSseFrame(`event: artifact_archived\ndata: ${JSON.stringify(rawPayload)}\n\n`)
    } catch {
      cleanup()
    }
  }
  const onMeetingSessionUpdated = (payload: unknown) => {
    if (closed) return
    try {
      writeSseFrame(`event: meeting_session_updated\ndata: ${JSON.stringify(payload)}\n\n`)
    } catch {
      cleanup()
    }
  }
  const onMeetingChunkTranscribed = (payload: unknown) => {
    if (closed) return
    try {
      writeSseFrame(`event: meeting_chunk_transcribed\ndata: ${JSON.stringify(payload)}\n\n`)
    } catch {
      cleanup()
    }
  }
  const onMeetingSessionFinalized = (payload: unknown) => {
    if (closed) return
    try {
      writeSseFrame(`event: meeting_session_finalized\ndata: ${JSON.stringify(payload)}\n\n`)
    } catch {
      cleanup()
    }
  }
  const eventChannel = `project:${projectId}`
  const studioChannel = `studio_status:${projectId}`
  const usageChannel = `usage_status:${projectId}`
  const annotationChannel = `annotation:${projectId}`
  const canvasFocusChannel = `canvas_focus:${projectId}`
  const artifactUpsertedChannel = `artifact_upserted:${projectId}`
  const artifactArchivedChannel = `artifact_archived:${projectId}`
  const meetingUpdatedChannel = `meeting_session_updated:${projectId}`
  const meetingChunkChannel = `meeting_chunk_transcribed:${projectId}`
  const meetingFinalizedChannel = `meeting_session_finalized:${projectId}`
  const releaseModeChannel = `release_mode:${projectId}`
  const autoReleaseOverrideChannel = projectOwnerSubject
    ? `auto_release_override:${projectOwnerSubject}`
    : null
  ctx.store.eventsBus.on(eventChannel, onNudge)
  ctx.store.eventsBus.on(studioChannel, onStudioStatus)
  ctx.store.eventsBus.on(usageChannel, onUsageStatus)
  ctx.store.eventsBus.on(annotationChannel, onAnnotationEvent)
  ctx.store.eventsBus.on(canvasFocusChannel, onCanvasFocus)
  ctx.store.eventsBus.on(artifactUpsertedChannel, onArtifactUpserted)
  ctx.store.eventsBus.on(artifactArchivedChannel, onArtifactArchived)
  ctx.store.eventsBus.on(meetingUpdatedChannel, onMeetingSessionUpdated)
  ctx.store.eventsBus.on(meetingChunkChannel, onMeetingChunkTranscribed)
  ctx.store.eventsBus.on(meetingFinalizedChannel, onMeetingSessionFinalized)
  ctx.store.eventsBus.on(releaseModeChannel, onReleaseMode)
  if (autoReleaseOverrideChannel) {
    ctx.store.eventsBus.on(autoReleaseOverrideChannel, onAutoReleaseOverride)
  }

  const pollTimer = setInterval(() => {
    void drain()
  }, ctx.config.ssePollIntervalMs)
  pollTimer.unref?.()

  const keepaliveTimer = setInterval(() => {
    if (closed) return
    try {
      res.write(': keepalive\n\n')
    } catch {
      cleanup()
    }
  }, ctx.config.sseKeepaliveIntervalMs)
  keepaliveTimer.unref?.()

  const cleanup: SseCleanupFn = (options = false) => {
    if (closed) return
    const opts: SseCleanupOptions =
      typeof options === 'boolean' ? { immediate: options } : (options ?? {})
    const immediate = Boolean(opts.immediate || opts.restarting)
    if (opts.restarting) {
      const retryMs =
        typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0
          ? Math.round(opts.retryMs)
          : 300
      const reason =
        typeof opts.reason === 'string' && opts.reason.trim()
          ? opts.reason.trim()
          : 'rolling_update'
      try {
        res.write(
          `event: server_restarting\ndata: ${JSON.stringify({ reason, retryMs })}\n\n`,
        )
      } catch {
        // ignore broken pipe during graceful shutdown
      }
    }
    closed = true
    clearInterval(pollTimer)
    clearInterval(keepaliveTimer)
    if (immediate) {
      flushSseTraffic()
    } else if (pendingSseBytesOut > 0) {
      if (sseTrafficTimer) {
        clearTimeout(sseTrafficTimer)
        sseTrafficTimer = null
      }
      unregisterDeferredFlush = ctx.store.registerDeferredTrafficFlush(flushSseTraffic)
      scheduleSseTrafficFlush(1000)
    }
    ctx.store.eventsBus.off(eventChannel, onNudge)
    ctx.store.eventsBus.off(studioChannel, onStudioStatus)
    ctx.store.eventsBus.off(usageChannel, onUsageStatus)
    ctx.store.eventsBus.off(annotationChannel, onAnnotationEvent)
    ctx.store.eventsBus.off(canvasFocusChannel, onCanvasFocus)
    ctx.store.eventsBus.off(artifactUpsertedChannel, onArtifactUpserted)
    ctx.store.eventsBus.off(artifactArchivedChannel, onArtifactArchived)
    ctx.store.eventsBus.off(meetingUpdatedChannel, onMeetingSessionUpdated)
    ctx.store.eventsBus.off(meetingChunkChannel, onMeetingChunkTranscribed)
    ctx.store.eventsBus.off(meetingFinalizedChannel, onMeetingSessionFinalized)
    ctx.store.eventsBus.off(releaseModeChannel, onReleaseMode)
    if (autoReleaseOverrideChannel) {
      ctx.store.eventsBus.off(autoReleaseOverrideChannel, onAutoReleaseOverride)
    }
    ctx.activeSseCleanups.delete(cleanup)
    try {
      res.end()
    } catch {
      // ignore
    }
  }

  ctx.activeSseCleanups.add(cleanup)
  req.on('close', () => cleanup(false))
  res.on('close', () => cleanup(false))

  void drain()
}

export async function serveDocxExportResponse(
  res: ServerResponse,
  method: string,
  meta: { filename: string; mimeType: string; sha256: string; version?: string | null },
  bytes: Uint8Array,
  onBeforeSend?: (bytesOut: number) => Promise<void>,
): Promise<number> {
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

  if (isDocxFile(meta.filename, meta.mimeType)) {
    const outBytes = method === 'HEAD' ? 0 : bytes.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(200, {
      'Content-Type': docxMime,
      'Content-Length': String(bytes.byteLength),
      'X-Content-Sha256': meta.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(meta.filename),
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(bytes))
    return outBytes
  }

  if (isMarkdownOrTextFile(meta.filename, meta.mimeType)) {
    const markdown = Buffer.from(bytes).toString('utf8')
    const title = extractMarkdownTitle(markdown, meta.filename)
    const docxBuf = await markdownToDocxBuffer({
      markdown,
      title,
      version: meta.version ?? undefined,
    })
    const exportName = buildExportDocxFilename(meta.filename)
    const outBytes = method === 'HEAD' ? 0 : docxBuf.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(200, {
      'Content-Type': docxMime,
      'Content-Length': String(docxBuf.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(exportName),
      'Cache-Control': 'no-store',
    })
    res.end(method === 'HEAD' ? undefined : docxBuf)
    return outBytes
  }

  throw new HttpError(
    400,
    'unsupported_export_source',
    `File "${meta.filename}" cannot be exported to Word (.docx)`,
  )
}

const gzipAsync = promisify(zlibGzip)
const GZIP_MIN_BYTES = 1024
const DOWNLOAD_CACHE_CONTROL = 'private, max-age=300, must-revalidate'

function isCompressibleDownloadMime(rawMime: string): boolean {
  const mime = String(rawMime || '').split(';')[0]?.trim().toLowerCase() || ''
  if (!mime) return false
  if (mime.startsWith('text/')) return true
  return (
    mime === 'application/json' ||
    mime.endsWith('+json') ||
    mime === 'image/svg+xml' ||
    mime === 'application/xml' ||
    mime === 'application/javascript'
  )
}

function matchesIfNoneMatch(headerVal: string | undefined, etag: string): boolean {
  if (!headerVal) return false
  const trimmed = headerVal.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  const normTarget = etag.replace(/^W\//i, '').trim()
  for (const part of trimmed.split(',')) {
    const candidate = part.trim().replace(/^W\//i, '').trim()
    if (candidate && candidate === normTarget) return true
  }
  return false
}

export async function serveByteStreamWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  url: URL,
  meta: { filename: string; mimeType: string; sha256: string },
  bytes: Uint8Array,
  onBeforeSend?: (bytesOut: number) => Promise<void>,
): Promise<number> {
  const total = bytes.byteLength
  const sha256 = String(meta.sha256 || '').trim()
  const etag = sha256 ? `"${sha256}"` : ''
  // Central defense-in-depth: active/scriptable files (.html/.htm/.xhtml/.svg/.xml)
  // MUST NEVER render inline on download endpoints (/files, /external-refs, /personal-space, /shares).
  const isScriptable = isActiveOrScriptableDownload(meta.filename, meta.mimeType)
  const effectiveMimeType = isScriptable ? 'application/octet-stream' : meta.mimeType
  const forceDownload = isScriptable || url.searchParams.get('download') === '1'
  const forceInline = !isScriptable && url.searchParams.get('inline') === '1'
  const useInline =
    !forceDownload && (forceInline || effectiveMimeType.toLowerCase().startsWith('audio/'))
  const disposition = useInline
    ? contentDispositionInline(meta.filename)
    : contentDisposition(meta.filename)
  const sandboxCspHeader: Record<string, string> =
    isScriptable && !res.getHeader('Content-Security-Policy')
      ? { 'Content-Security-Policy': 'sandbox' }
      : {}

  const rangeHeader = readHeader(req, 'range')?.trim()
  if (rangeHeader) {
    const rangeMatch = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i)
    if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2])) {
      res.writeHead(416, {
        'Content-Range': `bytes */${total}`,
        'Accept-Ranges': 'bytes',
      })
      res.end()
      return 0
    }
    const startStr = rangeMatch[1]!
    const endStr = rangeMatch[2]!
    let start: number
    let end: number
    if (!startStr && endStr) {
      const suffix = Number(endStr)
      if (!Number.isInteger(suffix) || suffix <= 0 || total === 0) {
        res.writeHead(416, {
          'Content-Range': `bytes */${total}`,
          'Accept-Ranges': 'bytes',
        })
        res.end()
        return 0
      }
      start = Math.max(0, total - suffix)
      end = total - 1
    } else {
      start = Number(startStr)
      end = endStr ? Number(endStr) : total - 1
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      total === 0 ||
      start < 0 ||
      start >= total ||
      end < start
    ) {
      res.writeHead(416, {
        'Content-Range': `bytes */${total}`,
        'Accept-Ranges': 'bytes',
      })
      res.end()
      return 0
    }

    const clampedEnd = Math.min(end, total - 1)
    const slice = bytes.subarray(start, clampedEnd + 1)
    const outBytes = method === 'HEAD' ? 0 : slice.byteLength
    if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
    res.writeHead(206, {
      'Content-Type': effectiveMimeType,
      'Content-Length': String(slice.byteLength),
      'Content-Range': `bytes ${start}-${clampedEnd}/${total}`,
      'Accept-Ranges': 'bytes',
      'X-Content-Sha256': meta.sha256,
      ...(etag ? { ETag: etag } : {}),
      ...sandboxCspHeader,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': disposition,
    })
    res.end(method === 'HEAD' ? undefined : Buffer.from(slice))
    return outBytes
  }

  const compressible = isCompressibleDownloadMime(effectiveMimeType)
  const presetCacheControl = res.getHeader('Cache-Control')
  const hasPresetNoStore =
    presetCacheControl !== undefined &&
    String(presetCacheControl).toLowerCase().includes('no-store')
  const effectiveCacheControl =
    presetCacheControl !== undefined ? String(presetCacheControl) : DOWNLOAD_CACHE_CONTROL

  if (etag && !hasPresetNoStore && (method === 'GET' || method === 'HEAD')) {
    const ifNoneMatch = readHeader(req, 'if-none-match')
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': effectiveCacheControl,
        'X-Content-Sha256': sha256,
        ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      })
      res.end()
      return 0
    }
  }

  const acceptEncoding = readHeader(req, 'accept-encoding') || ''
  const clientAcceptsGzip = /\bgzip\b/i.test(acceptEncoding)
  let payloadBuf: Buffer = Buffer.from(bytes)
  let gzipped = false

  if (compressible && clientAcceptsGzip && total > GZIP_MIN_BYTES) {
    try {
      const compressed = await gzipAsync(payloadBuf, { level: 6 })
      if (compressed.byteLength < payloadBuf.byteLength) {
        payloadBuf = compressed
        gzipped = true
      }
    } catch {
      // Fallback to uncompressed bytes if zlib fails
    }
  }

  const outBytes = method === 'HEAD' ? 0 : payloadBuf.byteLength
  if (onBeforeSend && outBytes > 0) await onBeforeSend(outBytes)
  res.writeHead(200, {
    'Content-Type': effectiveMimeType,
    'Content-Length': String(payloadBuf.byteLength),
    'Accept-Ranges': 'bytes',
    'Cache-Control': effectiveCacheControl,
    ...(etag && !hasPresetNoStore ? { ETag: etag } : {}),
    ...(gzipped ? { 'Content-Encoding': 'gzip' } : {}),
    ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
    ...sandboxCspHeader,
    'X-Content-Sha256': meta.sha256,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': disposition,
  })
  res.end(method === 'HEAD' ? undefined : payloadBuf)
  return outBytes
}

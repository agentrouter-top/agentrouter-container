// Decoders for V5 S2-D turn traces and 7x4 lifecycle process events.

import {
  defaultV5ProcessVerb,
  normalizeKind,
  normalizeStatus,
  normalizeTurnTraceStats,
  parseOptionalMs,
  sanitizeActivityText,
  sanitizeThoughtExcerpt,
  V5_KIND_SET,
  V5_STATUS_SET,
} from './sanitize-and-format.js'

function extractCanvasFocusMeta(target, summary, scopeTail) {
  let page = null
  const pMatch = String(scopeTail || '').match(/^p(\d+)$/i)
  if (pMatch) {
    const pNum = Number(pMatch[1])
    if (Number.isInteger(pNum) && pNum > 0) page = pNum
  }
  const bookMatch = String(summary || '').match(/《([^》]+)》\s*(.*)$/)
  const basename = sanitizeActivityText(target || bookMatch?.[1] || '')
  const trailingSection = sanitizeActivityText(bookMatch?.[2] || '')
  let view = 'doc'
  if (!basename) {
    if (/专家白板|白板/.test(summary)) view = 'swarm'
    else if (/个人资料|个人空间/.test(summary)) view = 'personal'
    else if (/项目简报|简报/.test(summary)) view = 'brief'
  } else if (/^readme\.md$/i.test(basename)) {
    view = 'brief'
  }
  return { basename, section: trailingSection || null, page, view }
}

export function decodeV5TurnTraceEvent(frame, sanitize = sanitizeActivityText) {
  if (!frame || typeof frame !== 'object') return null

  if (frame.traceId && Array.isArray(frame.rows)) {
    const traceId = String(frame.traceId)
    const lane =
      String(frame.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(traceId)
        ? 'worker'
        : 'frontdesk'
    const rows = frame.rows
      .map((r, i) =>
        decodeV5ProcessEvent(
          {
            ...r,
            eventId: r?.eventId || r?.id || `${traceId}_${i}`,
            turnKey: r?.turnKey || frame.turnKey || '',
            lane: r?.lane || lane,
          },
          sanitize,
        ),
      )
      .filter(Boolean)
    const stats = normalizeTurnTraceStats(frame.stats)
    return {
      traceId,
      turnKey: String(frame.turnKey || ''),
      lane,
      rows,
      ...(stats ? { stats } : {}),
      updatedAt: String(frame.updatedAt || ''),
      seq: Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0,
    }
  }

  const p = frame.payload && typeof frame.payload === 'object' ? frame.payload : frame
  const envelopeKind = String(p.kind || '')
  const effectiveKind = envelopeKind === 'team_activity' ? String(p.taskType || '') : envelopeKind
  if (effectiveKind !== 'turn_trace') return null

  let parsed = Array.isArray(p.rows) ? p : null
  if (!parsed && typeof p.summary === 'string') {
    try {
      const cand = JSON.parse(p.summary)
      if (cand && typeof cand === 'object' && Array.isArray(cand.rows)) parsed = cand
    } catch {
      return null
    }
  }
  if (!parsed || !Array.isArray(parsed.rows)) return null

  const seq = Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0
  const traceId = String(p.dispatchId || p.traceId || frame.id || `trace_${seq || Date.now()}`)
  const lane =
    String(p.lane || frame.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(traceId)
      ? 'worker'
      : 'frontdesk'
  const turnKey = String(parsed.turnKey || p.waveId || p.turnKey || '')
  const createdAt = String(frame.createdAt || p.updatedAt || '')

  const rows = parsed.rows
    .map((r, i) => {
      if (!r || typeof r !== 'object') return null
      if (r.elided === true || r.kind === 'elided') {
        return decodeV5ProcessEvent(
          {
            eventId: String(r.id || r.eventId || `elided_${traceId}_${i}`),
            turnKey,
            kind: 'elided',
            status: 'elided',
            elided: true,
            elidedCount: r.elidedCount,
            summary: r.summary,
          },
          sanitize,
        )
      }
      return decodeV5ProcessEvent(
        {
          eventId: String(r.id || r.eventId || `${traceId}_${i}`),
          turnKey,
          kind: normalizeKind(r.kind),
          status: normalizeStatus(r.status),
          verb: r.verb,
          target: r.target || '',
          summary: r.summary || r.target || '',
          durationMs: r.durationMs ?? null,
          startedAt: r.startedAt || createdAt,
          updatedAt: r.updatedAt || createdAt,
          targetFileId: r.targetFileId || null,
          basename: r.basename || null,
          section: r.section || null,
          page: r.page ?? null,
          canvasView: r.canvasView || null,
          resumable: Boolean(r.resumable),
          seq,
        },
        sanitize,
      )
    })
    .filter(Boolean)

  const stats = normalizeTurnTraceStats(parsed.stats || p.stats)
  return {
    traceId,
    turnKey,
    lane,
    rows,
    ...(stats ? { stats } : {}),
    updatedAt: createdAt,
    seq,
  }
}

export function decodeV5ProcessEvent(frame, sanitize = sanitizeActivityText) {
  if (!frame || typeof frame !== 'object') return null
  const clean = (v) => sanitizeActivityText(sanitize(v || ''))

  if (frame.elided === true || frame.kind === 'elided') {
    const summaryText = clean(frame.summary || '')
    const elidedText = clean(frame.elidedText || summaryText.replace(/^…\s*/, ''))
    return {
      eventId: String(frame.eventId || 'elided_row'),
      turnKey: String(frame.turnKey || ''),
      kind: 'elided',
      status: 'elided',
      elided: true,
      elidedCount: Number.isFinite(Number(frame.elidedCount)) ? Number(frame.elidedCount) : 0,
      verb: '',
      target: '',
      summary: summaryText || (elidedText ? `… ${elidedText}` : '…'),
      elidedText: elidedText || summaryText.replace(/^…\s*/, ''),
      durationMs: null,
      startedAt: '',
      updatedAt: '',
      targetFileId: null,
      section: null,
      page: null,
      canvasView: null,
      basename: null,
      resumable: false,
      retryLocalId: null,
      seq: 0,
    }
  }

  if (frame.eventId && V5_KIND_SET.has(frame.kind) && V5_STATUS_SET.has(frame.status)) {
    const kind = frame.kind
    const status = frame.status
    const verb = clean(frame.verb) || defaultV5ProcessVerb(kind, status)
    const target = clean(frame.target || '')
    const summary =
      kind === 'thought'
        ? sanitizeThoughtExcerpt(frame.summary || frame.target || frame.fullText || '', sanitize, 140)
        : clean(frame.summary || frame.fullText || '')
    const canvasMeta = kind === 'canvas_focus' ? extractCanvasFocusMeta(target, summary, '') : null
    const eventId = String(frame.eventId)
    const lane =
      String(frame.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
        ? 'worker'
        : 'frontdesk'
    return {
      eventId,
      turnKey: String(frame.turnKey || ''),
      lane,
      kind,
      status,
      verb,
      target,
      summary,
      durationMs: parseOptionalMs(frame.durationMs),
      startedAt: String(frame.startedAt || frame.updatedAt || ''),
      updatedAt: String(frame.updatedAt || frame.startedAt || ''),
      targetFileId: frame.targetFileId || null,
      section: frame.section || canvasMeta?.section || null,
      page: frame.page ?? canvasMeta?.page ?? null,
      canvasView: frame.canvasView || canvasMeta?.view || null,
      basename: frame.basename || canvasMeta?.basename || target || null,
      resumable: Boolean(frame.resumable),
      retryLocalId: frame.retryLocalId || null,
      seq: Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0,
    }
  }

  const p = frame.payload && typeof frame.payload === 'object' ? frame.payload : frame
  const envelopeKind = String(p.kind || '')
  const isTeamActivity = envelopeKind === 'team_activity'
  const effectiveKind = isTeamActivity ? String(p.taskType || '') : envelopeKind

  const supported =
    effectiveKind === 'cli_thought' ||
    effectiveKind === 'process_event' ||
    effectiveKind === 'cli_action' ||
    effectiveKind === 'canvas_focus' ||
    effectiveKind === 'feedback'
  if (!supported) return null

  const seq = Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0
  const eventId = String(
    p.dispatchId || p.eventId || p.thoughtId || p.actionId || frame.id || `pe_${seq || Date.now()}`,
  )
  const lane =
    String(p.lane || frame.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
      ? 'worker'
      : 'frontdesk'
  const createdAt = String(frame.createdAt || p.updatedAt || p.timestamp || p.startedAt || '')
  const parts = String(p.targetScope || '').split('|')
  const has4Part = parts.length >= 4 && V5_STATUS_SET.has(parts[1])

  let kind
  let status
  let verb
  let durationMs = null
  let scopeTail = ''

  if (effectiveKind === 'cli_thought') {
    kind = 'thought'
    status = has4Part ? parts[1] : normalizeStatus(p.status)
    verb = (has4Part && clean(parts[2])) || defaultV5ProcessVerb('thought', status)
    durationMs = has4Part
      ? parseOptionalMs(parts[3])
      : parseOptionalMs(p.durationMs ?? p.targetScope)
  } else if (has4Part) {
    kind = normalizeKind(parts[0], effectiveKind)
    status = parts[1]
    verb = clean(parts[2]) || defaultV5ProcessVerb(kind, status)
    scopeTail = parts[3]
    durationMs = parseOptionalMs(parts[3])
  } else if (!isTeamActivity && effectiveKind === 'process_event') {
    kind = normalizeKind(p.processKind, effectiveKind)
    status = normalizeStatus(p.status)
    verb = clean(p.verb) || defaultV5ProcessVerb(kind, status)
    durationMs = parseOptionalMs(p.durationMs)
  } else {
    kind = normalizeKind(parts[0] || p.category, effectiveKind)
    status = normalizeStatus(p.status)
    verb = clean(parts[1] || p.verb) || defaultV5ProcessVerb(kind, status)
    scopeTail = parts[2] || ''
    durationMs = parseOptionalMs(parts[2] ?? p.durationMs)
  }

  const target = clean(isTeamActivity ? p.targetSection : p.target || p.targetSection)
  const summary =
    kind === 'thought'
      ? sanitizeThoughtExcerpt(isTeamActivity ? p.targetSection || p.summary : p.summary || p.fullText, sanitize, 140)
      : clean(p.summary || target)
  const startedAt =
    p.startedAt ||
    (durationMs !== null && Number.isFinite(Date.parse(createdAt))
      ? new Date(Date.parse(createdAt) - durationMs).toISOString()
      : createdAt)
  const canvasMeta = kind === 'canvas_focus' ? extractCanvasFocusMeta(target, summary, scopeTail) : null

  return {
    eventId,
    turnKey: String(p.waveId || p.turnKey || ''),
    lane,
    kind,
    status,
    verb,
    target,
    summary,
    durationMs,
    startedAt,
    updatedAt: createdAt,
    targetFileId: p.targetFileId || null,
    section: p.section || canvasMeta?.section || null,
    page: p.page ?? canvasMeta?.page ?? null,
    canvasView: p.view || canvasMeta?.view || null,
    basename: canvasMeta?.basename || target || null,
    resumable: Boolean(p.resumable || (status === 'failed' && kind === 'thought')),
    retryLocalId: p.retryLocalId || null,
    seq,
  }
}

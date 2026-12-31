// S2-D DOM Reconciliation, Dirty-Check Signatures, Event Filtering & Decode Caches

import {
  decodeV5ProcessEvent,
  decodeV5TurnTraceEvent,
} from '../../kit/elements/cli-activity-stream.js'

export function sameChildElements(parent, desired) {
  const existing = parent.childNodes || []
  if (existing.length !== desired.length) return false
  for (let i = 0; i < desired.length; i += 1) {
    if (existing[i] !== desired[i]) return false
  }
  return true
}

export function reconcileChildren(parent, desired) {
  if (sameChildElements(parent, desired)) return false
  if (typeof parent.insertBefore !== 'function') {
    parent.replaceChildren(...desired)
    return true
  }
  const desiredSet = new Set(desired)
  for (const child of Array.from(parent.childNodes)) {
    if (!desiredSet.has(child)) {
      parent.removeChild(child)
    }
  }
  for (let i = 0; i < desired.length; i += 1) {
    const node = desired[i]
    const cur = parent.childNodes[i] || null
    if (cur !== node) {
      parent.insertBefore(node, cur)
    }
  }
  return true
}

export function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

export function isSyntheticGapEventId(eventId) {
  return /^gap_/i.test(String(eventId || ''))
}

export function isGenericAnchorContext(ctx) {
  const s = String(ctx || '').trim()
  if (!s) return true
  return (
    s === '推进当前处理步骤' ||
    s === '当前项目资料' ||
    s === '正在整合分析结果并规划下一步…' ||
    s === '正在推进当前任务…'
  )
}

export function canvasFocusRowsMatch(a, b) {
  if (!a || !b || a.kind !== 'canvas_focus' || b.kind !== 'canvas_focus') return false
  const targetA = String(a.basename || a.targetFileId || a.target || a.canvasView || '')
    .trim()
    .toLowerCase()
  const targetB = String(b.basename || b.targetFileId || b.target || b.canvasView || '')
    .trim()
    .toLowerCase()
  if (!targetA || !targetB || targetA !== targetB) return false
  const secA = String(a.section || '').trim().toLowerCase()
  const secB = String(b.section || '').trim().toLowerCase()
  if (secA && secB && secA !== secB) return false
  if (a.page != null && b.page != null && Number(a.page) !== Number(b.page)) return false
  return true
}

export function mergeStandaloneRowsIntoTrace(traceRows, standaloneRows) {
  if (!Array.isArray(standaloneRows) || standaloneRows.length === 0) {
    return traceRows
  }
  const hasFeedbackInTrace = traceRows.some((r) => r && r.kind === 'feedback')
  const focusRowsSeen = traceRows.filter((r) => r && r.kind === 'canvas_focus')
  const seenEventIds = new Set(traceRows.map((r) => r?.eventId).filter(Boolean))
  const extras = []
  let addedFeedback = hasFeedbackInTrace
  for (const row of standaloneRows) {
    if (!row || !row.eventId || seenEventIds.has(row.eventId)) continue
    if (row.kind === 'feedback') {
      if (addedFeedback) continue
      addedFeedback = true
    } else if (row.kind === 'canvas_focus') {
      if (focusRowsSeen.some((existing) => canvasFocusRowsMatch(existing, row))) continue
      focusRowsSeen.push(row)
    }
    seenEventIds.add(row.eventId)
    extras.push(row)
  }
  if (extras.length === 0) return traceRows
  return [...traceRows, ...extras]
}

export const S2D_TEAM_ACTIVITY_TASK_TYPES = new Set([
  'turn_trace',
  'cli_thought',
  'cli_action',
  'process_event',
  'canvas_focus',
  'feedback',
])

export const S2D_DIRECT_PROCESS_KINDS = new Set([
  'cli_thought',
  'cli_action',
  'process_event',
  'canvas_focus',
  'feedback',
])

export function isWorkerEventLike(payload, evt) {
  const lane = String(payload?.lane || evt?.lane || '').trim().toLowerCase()
  if (lane === 'worker') return true
  const id = String(
    payload?.dispatchId || payload?.traceId || payload?.eventId || evt?.id || '',
  )
  return /^(?:trace_wk_|wk_)/i.test(id)
}

export function isIgnorableByFrontdeskS2d(evt) {
  if (!evt || typeof evt !== 'object') return true
  const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
  const kind = String(payload.kind || '')
  if (kind === 'text' || kind === 'card' || kind === 'card_response' || kind === 'annotation_batch') return false
  if (kind === 'file_updated') {
    return isWorkerEventLike(payload, evt)
  }
  if (kind === 'team_activity') {
    const taskType = String(payload.taskType || '')
    if (!S2D_TEAM_ACTIVITY_TASK_TYPES.has(taskType)) return true
    return isWorkerEventLike(payload, evt)
  }
  if (kind === 'turn_trace' || S2D_DIRECT_PROCESS_KINDS.has(kind)) {
    return isWorkerEventLike(payload, evt)
  }
  return true
}

export function settledCompactSignature(compactSummary) {
  const f = compactSummary?.focusRow
  const fSig = f
    ? `${f.eventId || ''}|${f.basename || ''}|${f.canvasView || ''}|${f.targetFileId || ''}|${f.section || ''}|${f.page ?? ''}`
    : ''
  return `${compactSummary?.text || ''}\u0000${fSig}`
}

export function processRowRenderSig(row) {
  if (!row) return ''
  if (row.elided || row.kind === 'elided') {
    return `elided|${row.eventId || ''}|${row.elidedCount || 0}|${row.elidedText || row.summary || ''}`
  }
  return [
    row.eventId || '',
    row.kind || '',
    row.status || '',
    row.verb || '',
    row.target || '',
    row.summary || '',
    row.status === 'running' ? (row.startedAt || '') : (row.durationMs ?? ''),
    row.basename || '',
    row.section || '',
    row.page ?? '',
    row.canvasView || '',
    row.targetFileId || '',
  ].join('\u0000')
}

export function computeStatsSig(st) {
  if (!st || typeof st !== 'object') return ''
  return `${st.total || 0},${st.read || 0},${st.command || 0},${st.search || 0},${st.write || 0},${st.collab || 0},${st.other || 0}`
}

export function computeFrontdeskTracesSig(turnTracesById) {
  if (!turnTracesById || typeof turnTracesById !== 'object') return ''
  let sig = ''
  for (const [k, tr] of Object.entries(turnTracesById)) {
    if (!tr || typeof tr !== 'object') continue
    const tid = String(tr.traceId || k)
    if (String(tr.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(tid)) {
      continue
    }
    const rows = Array.isArray(tr.rows) ? tr.rows : []
    let rowSig = ''
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]
      if (!r) continue
      rowSig += `${r.eventId || r.id || i}:${r.kind || ''}:${r.status || ''}:${r.verb || ''}:${r.summary || ''}:${r.durationMs ?? ''};`
    }
    sig += `${tid}|${tr.seq || 0}|${tr.updatedAt || ''}|${computeStatsSig(tr.stats)}|${rowSig}\u0001`
  }
  return sig
}

export function computeFrontdeskProcessRowsSig(processRowsById, processRowOrder) {
  if (!processRowsById || typeof processRowsById !== 'object') return ''
  const order =
    Array.isArray(processRowOrder) && processRowOrder.length > 0
      ? processRowOrder
      : Object.keys(processRowsById)
  let sig = ''
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i]
    const r = processRowsById[id]
    if (!r || typeof r !== 'object') continue
    const eid = String(r.eventId || id)
    if (String(r.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eid)) {
      continue
    }
    sig += `${eid}|${r.kind || ''}|${r.status || ''}|${r.verb || ''}|${r.target || ''}|${r.summary || ''}|${r.durationMs ?? ''}|${r.updatedAt || ''}\u0001`
  }
  return sig
}

export function computeFailedMessagesSig(failedMessages) {
  if (!Array.isArray(failedMessages) || failedMessages.length === 0) return ''
  let sig = ''
  for (let i = 0; i < failedMessages.length; i += 1) {
    const f = failedMessages[i]
    if (!f) continue
    sig += `${f.localId || i}|${f.retrying ? '1' : '0'}|${f.errorMessage || ''}|${f.body || ''}\u0001`
  }
  return sig
}

export function computeCompactionInputSig(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return ''
  let sig = `${rows.length}\u0001`
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (!r) continue
    sig += `${r.eventId || ''}|${r.kind || ''}|${r.status || ''}|${r.verb || ''}|${r.target || ''}|${r.summary || ''}|${r.durationMs ?? ''}|${r.seq || 0}\u0001`
  }
  return sig
}

export function createDecodeCaches() {
  let decodedProcessCache = new WeakMap()
  let decodedTurnTraceCache = new WeakMap()

  function decodeProcessCached(raw) {
    if (!raw || typeof raw !== 'object') return null
    const p = raw.payload && typeof raw.payload === 'object' ? raw.payload : raw
    const status = p.status ?? ''
    const verb = p.verb ?? ''
    const target = p.target ?? p.targetSection ?? ''
    const summary = p.summary ?? ''
    const updatedAt = p.updatedAt ?? raw.createdAt ?? ''
    const durationMs = p.durationMs ?? ''
    const cached = decodedProcessCache.get(raw)
    if (
      cached &&
      cached.status === status &&
      cached.verb === verb &&
      cached.target === target &&
      cached.summary === summary &&
      cached.updatedAt === updatedAt &&
      cached.durationMs === durationMs
    ) {
      return cached.decoded
    }
    const decoded = decodeV5ProcessEvent(raw)
    decodedProcessCache.set(raw, {
      status,
      verb,
      target,
      summary,
      updatedAt,
      durationMs,
      decoded,
    })
    return decoded
  }

  function decodeTurnTraceCached(raw) {
    if (!raw || typeof raw !== 'object') return null
    const p = raw.payload && typeof raw.payload === 'object' ? raw.payload : raw
    const seq = raw.seq ?? 0
    const updatedAt = raw.updatedAt ?? raw.createdAt ?? p.updatedAt ?? ''
    const rows = Array.isArray(raw.rows) ? raw.rows : Array.isArray(p.rows) ? p.rows : null
    const rowsLen = rows ? rows.length : -1
    const tailRow = rows && rows.length > 0 ? rows[rows.length - 1] : null
    const tailStatus = tailRow ? `${tailRow.status || ''}|${tailRow.verb || ''}|${tailRow.summary || ''}` : ''
    const summaryStr = typeof p.summary === 'string' ? p.summary : ''
    const statsTotal = raw.stats?.total ?? p.stats?.total ?? -1
    const cached = decodedTurnTraceCache.get(raw)
    if (
      cached &&
      cached.seq === seq &&
      cached.updatedAt === updatedAt &&
      cached.rowsLen === rowsLen &&
      cached.tailStatus === tailStatus &&
      cached.summaryStr === summaryStr &&
      cached.statsTotal === statsTotal
    ) {
      return cached.decoded
    }
    const decoded = decodeV5TurnTraceEvent(raw)
    decodedTurnTraceCache.set(raw, {
      seq,
      updatedAt,
      rowsLen,
      tailStatus,
      summaryStr,
      statsTotal,
      decoded,
    })
    return decoded
  }

  function reset() {
    decodedProcessCache = new WeakMap()
    decodedTurnTraceCache = new WeakMap()
  }

  return {
    decodeProcessCached,
    decodeTurnTraceCached,
    reset,
  }
}

export function createSyncDeltaTracker() {
  let hasSyncedOnce = false
  let lastEventsRef = null
  let lastEventsCount = 0
  let lastEventsTailRef = null
  let lastSyncRunning = false
  let lastSyncTurnStartedAt = ''
  let lastSyncActiveHeadline = ''
  let lastSyncActiveStatsSig = ''
  let lastSyncFailedSig = ''
  let lastSyncTracesSig = ''
  let lastSyncProcessRowsSig = ''
  let lastSyncTurnHealthSig = ''
  let lastSyncQuotaSig = ''
  let lastSyncProjectTitle = ''
  let lastSyncLoading = false
  let lastSyncMutationVersion = -1

  function invalidate() {
    hasSyncedOnce = false
    lastEventsRef = null
    lastEventsCount = 0
    lastEventsTailRef = null
  }

  function buildSnapshot({
    evList,
    runningNow,
    turnStartedAt,
    activeHeadline,
    activeStats,
    failedMessages,
    turnTracesById,
    processRowsById,
    processRowOrder,
    turnHealth,
    quotaStatus,
    projectTitle,
    isLoading,
    localMutationVersion,
  }) {
    const turnHealthSig = turnHealth
      ? `${turnHealth.executorOnline !== false ? '1' : '0'}|${turnHealth.isStalled ? '1' : '0'}|${turnHealth.lastServerHeartbeatAtMs ?? ''}|${turnHealth.lastConfirmedStep || ''}`
      : ''
    return {
      evList,
      runningNow,
      turnStartedAt: String(turnStartedAt || ''),
      activeHeadline: String(activeHeadline || ''),
      activeStatsSig: computeStatsSig(activeStats),
      failedSig: computeFailedMessagesSig(failedMessages),
      tracesSig: computeFrontdeskTracesSig(turnTracesById),
      processRowsSig: computeFrontdeskProcessRowsSig(processRowsById, processRowOrder),
      turnHealthSig,
      quotaSig: quotaStatus ? [
        quotaStatus.state, quotaStatus.monthlyPassOnly, quotaStatus.hasSharedBalance,
        quotaStatus.sharedBalanceCny, quotaStatus.storeTopUpUrl, quotaStatus.storeCheckoutUrl,
      ].join('\u0000') : '',
      projectTitle: String(projectTitle || ''),
      isLoading: Boolean(isLoading),
      localMutationVersion,
    }
  }

  // O(delta) fast-path skip: when only non-Frontdesk/worker/background events were appended
  // (or redundant syncFromState() calls fired with identical state), do ZERO work & ZERO DOM touches!
  function canSkip(snap) {
    const evList = snap.evList
    if (
      !hasSyncedOnce ||
      evList !== lastEventsRef ||
      evList.length < lastEventsCount ||
      (lastEventsCount !== 0 && evList[lastEventsCount - 1] !== lastEventsTailRef) ||
      snap.runningNow !== lastSyncRunning ||
      snap.turnStartedAt !== lastSyncTurnStartedAt ||
      snap.activeHeadline !== lastSyncActiveHeadline ||
      snap.activeStatsSig !== lastSyncActiveStatsSig ||
      snap.failedSig !== lastSyncFailedSig ||
      snap.tracesSig !== lastSyncTracesSig ||
      snap.processRowsSig !== lastSyncProcessRowsSig ||
      snap.turnHealthSig !== lastSyncTurnHealthSig ||
      snap.quotaSig !== lastSyncQuotaSig ||
      snap.projectTitle !== lastSyncProjectTitle ||
      snap.isLoading !== lastSyncLoading ||
      snap.localMutationVersion !== lastSyncMutationVersion
    ) {
      return false
    }
    for (let k = lastEventsCount; k < evList.length; k += 1) {
      if (!isIgnorableByFrontdeskS2d(evList[k])) return false
    }
    lastEventsCount = evList.length
    lastEventsTailRef = evList.length > 0 ? evList[evList.length - 1] : null
    return true
  }

  function commit(snap) {
    hasSyncedOnce = true
    lastEventsRef = snap.evList
    lastEventsCount = snap.evList.length
    lastEventsTailRef = snap.evList.length > 0 ? snap.evList[snap.evList.length - 1] : null
    lastSyncRunning = snap.runningNow
    lastSyncTurnStartedAt = snap.turnStartedAt
    lastSyncActiveHeadline = snap.activeHeadline
    lastSyncActiveStatsSig = snap.activeStatsSig
    lastSyncFailedSig = snap.failedSig
    lastSyncTracesSig = snap.tracesSig
    lastSyncProcessRowsSig = snap.processRowsSig
    lastSyncTurnHealthSig = snap.turnHealthSig
    lastSyncQuotaSig = snap.quotaSig
    lastSyncProjectTitle = snap.projectTitle
    lastSyncLoading = snap.isLoading
    lastSyncMutationVersion = snap.localMutationVersion
  }

  return { invalidate, buildSnapshot, canSkip, commit }
}


// Pure state, telemetry, milestone, and heartbeat derivation helpers for V5 Stream (`v5-stream`).

import {
  formatEffortStatsSummary,
  normalizeTurnTraceStats,
} from '../../kit/elements/cli-activity-stream.js'
import { isManualReleaseProject, state } from '../../modules/state.js'

export const MANUAL_RELEASE_WAIT_TEXT =
  '项目处于人工放行托管模式，消息已安全送达，等待团队放行后开始处理'

export const R1_AUTO_COOLDOWN_MS = 86_400_000
export const R1_COOLDOWN_STORAGE_KEY = 'xuzhang.v5.r1AutoCooldownAt.v1'
export const RATED_MILESTONE_STORAGE_KEY = 'xuzhang.v5.ratedMilestones.v1'
export const HONEST_WAITING_LABEL = '等待服务端进展…'

export function resolveDeliveryMilestoneKey(projectId, project, events) {
  const pid = String(projectId || project?.id || '')
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const evt = list[i]
    if (!evt || typeof evt !== 'object') continue
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : null
    if (!payload) continue
    const cardType = String(payload.card?.type || '').trim()
    const isDeliverableBundle = payload.kind === 'card' && cardType === 'deliverable_bundle'
    const isDeliverableMilestone =
      payload.kind === 'deliverable' ||
      payload.milestone === 'deliverable' ||
      Boolean(payload.deliverableId) ||
      cardType === 'deliverable'
    if (isDeliverableBundle || isDeliverableMilestone) {
      const stableId = String(
        payload.cardId ||
          evt.id ||
          payload.deliverableId ||
          payload.milestoneId ||
          (evt.seq != null ? `seq_${evt.seq}` : ''),
      ).trim()
      if (stableId) {
        return `${pid}:deliverable:${stableId}`
      }
    }
  }
  const status = String(project?.status || '').trim()
  return status ? `${pid}:status:${status}` : ''
}

export function isWorkerTrace(trace) {
  if (!trace || typeof trace !== 'object') return false
  if (String(trace.lane || '').trim().toLowerCase() === 'worker') return true
  return /^trace_wk_/i.test(String(trace.traceId || ''))
}

export function isWorkerProcessRow(row) {
  if (!row || typeof row !== 'object') return false
  if (String(row.lane || '').trim().toLowerCase() === 'worker') return true
  return /^(?:trace_wk_|wk_)/i.test(String(row.eventId || row.id || ''))
}

export function isGapRunningRow(row) {
  return Boolean(row && /^gap_/i.test(String(row.eventId || row.id || '')))
}

export function resolveItemSeq(row, trace = null) {
  const traceSeq =
    trace && trace.seq !== undefined && trace.seq !== null && Number.isFinite(Number(trace.seq))
      ? Number(trace.seq)
      : 0
  const rowSeq =
    row && row.seq !== undefined && row.seq !== null && Number.isFinite(Number(row.seq))
      ? Number(row.seq)
      : 0
  return Math.max(traceSeq, rowSeq)
}

export function isEligibleCurrentTurnRunningRow(row, itemSeq, latestTurn, awaitingFrontdesk) {
  if (!row || row.status !== 'running') return false
  // Scope strictly to the current customer turn (`seq >= latestTurn.seq`) so zombie historical
  // traces/rows from prior turns can never poison future turns.
  if (latestTurn.seq >= 0 && itemSeq > 0 && itemSeq < latestTurn.seq) {
    return false
  }
  // Once Frontdesk has already replied to the latest customer turn and is not awaiting,
  // ignore any running row emitted at/before the reply, AND ignore synthetic `gap_*` or pure
  // `thought` rows post-reply (allowing ONLY genuine post-reply concrete tool steps).
  if (latestTurn.repliedByFrontdesk && !awaitingFrontdesk) {
    if (isGapRunningRow(row) || row.kind === 'thought') {
      return false
    }
    if (latestTurn.latestReplySeq >= 0 && itemSeq <= latestTurn.latestReplySeq) {
      return false
    }
  }
  return true
}

export function collectRunningTraceRows(turnTracesById, s = state) {
  const out = []
  if (!turnTracesById || typeof turnTracesById !== 'object') return out
  const latestTurn = findLatestCustomerTurn(s?.events)
  const awaitingFrontdesk = Boolean(s?.awaitingFrontdesk)
  const traces = Object.values(turnTracesById)
    .filter((trace) => Boolean(trace && !isWorkerTrace(trace) && Array.isArray(trace.rows)))
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
  for (const trace of traces) {
    for (const row of trace.rows) {
      if (isEligibleCurrentTurnRunningRow(row, resolveItemSeq(row, trace), latestTurn, awaitingFrontdesk)) {
        out.push(row)
      }
    }
  }
  return out
}

export function hasRunningProcessRow(rowsById, turnTracesById, s = state) {
  if (collectRunningTraceRows(turnTracesById, s).length > 0) return true
  if (!rowsById || typeof rowsById !== 'object') return false
  const latestTurn = findLatestCustomerTurn(s?.events)
  const awaitingFrontdesk = Boolean(s?.awaitingFrontdesk)
  for (const row of Object.values(rowsById)) {
    if (
      row &&
      !isWorkerProcessRow(row) &&
      isEligibleCurrentTurnRunningRow(row, resolveItemSeq(row), latestTurn, awaitingFrontdesk)
    ) {
      return true
    }
  }
  return false
}

export function hasActiveBackgroundWorkers(s = state) {
  const specs = Array.isArray(s?.studioStatus?.specialists) ? s.studioStatus.specialists : []
  if (
    specs.some(
      (sp) =>
        sp &&
        (sp.state === 'working' ||
          sp.state === 'running' ||
          sp.state === 'queued' ||
          sp.state === 'reviewing'),
    )
  ) {
    return true
  }
  const bgTasks = Array.isArray(s?.backgroundTasks) ? s.backgroundTasks : []
  if (
    bgTasks.some(
      (t) => t && t.primitive !== 'cron' && (t.state === 'running' || t.state === 'waiting'),
    )
  ) {
    return true
  }
  const traces = s?.s2dTurnTracesById
  if (traces && typeof traces === 'object') {
    for (const tr of Object.values(traces)) {
      if (
        tr &&
        isWorkerTrace(tr) &&
        Array.isArray(tr.rows) &&
        tr.rows.some((r) => r && r.status === 'running')
      ) {
        return true
      }
    }
  }
  return false
}

export function findLatestCustomerTurn(events) {
  if (!Array.isArray(events)) {
    return { seq: -1, createdAt: null, ms: null, repliedByFrontdesk: false, latestReplySeq: -1 }
  }
  let sawAgentReply = false
  let latestReplySeq = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]
    if (!evt || typeof evt !== 'object') continue
    const kind = evt.payload?.kind
    const evtSeq =
      evt.seq !== undefined && evt.seq !== null && Number.isFinite(Number(evt.seq))
        ? Number(evt.seq)
        : i
    if (
      evt.actor?.role === 'agent' &&
      (kind === 'text' || kind === 'annotation_resolution' || kind === 'card')
    ) {
      sawAgentReply = true
      if (latestReplySeq < 0 || evtSeq > latestReplySeq) {
        latestReplySeq = evtSeq
      }
    } else if (
      evt.actor?.role === 'customer' &&
      (kind === 'text' ||
        kind === 'annotation_batch' ||
        (kind === 'card_response' && evt.payload?.action !== 'accept'))
    ) {
      const createdAt =
        typeof evt.createdAt === 'string' && evt.createdAt.trim() ? evt.createdAt.trim() : null
      const ms = createdAt && Number.isFinite(Date.parse(createdAt)) ? Date.parse(createdAt) : null
      return {
        seq: evtSeq,
        createdAt,
        ms,
        repliedByFrontdesk: sawAgentReply,
        latestReplySeq,
      }
    }
  }
  return { seq: -1, createdAt: null, ms: null, repliedByFrontdesk: false, latestReplySeq: -1 }
}

export function isManualReleaseWaiting(s = state) {
  if (!isManualReleaseProject(s?.activeProject)) return false
  const events = Array.isArray(s?.events) ? s.events : []
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]
    if (!evt || typeof evt !== 'object') continue
    const kind = evt.payload?.kind
    if (
      evt.actor?.role === 'agent' &&
      (kind === 'text' || kind === 'annotation_resolution' || kind === 'card')
    ) {
      return false
    }
    if (
      evt.actor?.role === 'customer' &&
      (kind === 'text' || kind === 'annotation_batch' || kind === 'card_response')
    ) {
      return true
    }
  }
  return false
}

export function isStudioStatusFrontdeskRunning(s = state) {
  if (isManualReleaseProject(s?.activeProject)) return false
  if (s?.studioStatus?.state !== 'running') return false
  const latestTurn = findLatestCustomerTurn(s.events)
  // Once Frontdesk has already posted its reply to the latest customer message and is not awaiting,
  // `studioStatus.state === 'running'` only reflects background worker execution (A3-L1).
  if (latestTurn.repliedByFrontdesk && !s.awaitingFrontdesk) return false
  if (hasActiveBackgroundWorkers(s) && !s.awaitingFrontdesk) return false
  return true
}

export function deriveActiveTurnStats(s = state) {
  const traces = s?.s2dTurnTracesById
  if (!traces || typeof traces !== 'object') return null
  const list = Object.values(traces).filter((t) => Boolean(t && !isWorkerTrace(t)))
  if (list.length === 0) return null

  const latestTurn = findLatestCustomerTurn(s?.events)
  const awaitingFrontdesk = Boolean(s?.awaitingFrontdesk)

  // 1. Prefer any current-turn Frontdesk trace that explicitly has an eligible running row (latest by seq)
  const runningTraces = list.filter(
    (t) =>
      Array.isArray(t.rows) &&
      t.rows.some((r) =>
        isEligibleCurrentTurnRunningRow(r, resolveItemSeq(r, t), latestTurn, awaitingFrontdesk),
      ),
  )
  if (runningTraces.length > 0) {
    runningTraces.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
    const latestRunning = runningTraces[runningTraces.length - 1]
    return normalizeTurnTraceStats(latestRunning?.stats)
  }

  // 2. Otherwise match the Frontdesk trace belonging to the current in-flight turn (after latest customer msg)
  if (latestTurn.repliedByFrontdesk && !awaitingFrontdesk) {
    return null
  }
  const eligible = list.filter((t) => {
    const tSeq = Number.isFinite(Number(t.seq)) ? Number(t.seq) : 0
    if (latestTurn.seq > 0 && tSeq > 0 && tSeq < latestTurn.seq) return false
    return Boolean(t.stats && Number(t.stats.total) > 0)
  })
  if (eligible.length === 0) return null
  eligible.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
  return normalizeTurnTraceStats(eligible[eligible.length - 1]?.stats)
}

export function deriveHeartbeatMessage(s = state, activeStats = deriveActiveTurnStats(s)) {
  const latestTurn = findLatestCustomerTurn(s?.events)
  const awaitingFrontdesk = Boolean(s?.awaitingFrontdesk)
  const runningTraceRows = collectRunningTraceRows(s.s2dTurnTracesById, s)
  const latestRunningTrace =
    runningTraceRows.length > 0 ? runningTraceRows[runningTraceRows.length - 1] : null

  let latestRunningLegacy = null
  const order = Array.isArray(s.s2dProcessRowOrder) ? s.s2dProcessRowOrder : []
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const row = s.s2dProcessRowsById?.[order[i]]
    if (
      row &&
      !isWorkerProcessRow(row) &&
      isEligibleCurrentTurnRunningRow(row, resolveItemSeq(row), latestTurn, awaitingFrontdesk)
    ) {
      latestRunningLegacy = row
      break
    }
  }

  const activeRow = latestRunningTrace || latestRunningLegacy
  const effortSummary = formatEffortStatsSummary(activeStats)

  if (effortSummary) {
    const prefixVerb =
      activeRow && !isGapRunningRow(activeRow) && activeRow.verb
        ? activeRow.verb
        : '正在推进'
    return `${prefixVerb} · ${effortSummary}`
  }

  if (activeRow && !isGapRunningRow(activeRow)) {
    const ctx = activeRow.summary || activeRow.target || ''
    if (ctx) return `${activeRow.verb || '正在处理'} · ${ctx}`
    if (activeRow.verb) return `${activeRow.verb}…`
  }
  if (isStudioStatusFrontdeskRunning(s) && s.studioStatus?.currentTaskSummary) {
    return String(s.studioStatus.currentTaskSummary)
  }
  return HONEST_WAITING_LABEL
}

export function deriveHeartbeatStartTime(s = state) {
  const latestTurn = findLatestCustomerTurn(s.events)
  const awaitingFrontdesk = Boolean(s?.awaitingFrontdesk)
  const minValidMs = latestTurn.ms !== null ? latestTurn.ms - 2000 : null

  const candidates = []
  const pushValid = (iso) => {
    if (typeof iso !== 'string' || !iso.trim()) return
    const ms = Date.parse(iso.trim())
    if (!Number.isFinite(ms)) return
    // Strictly clamp to the latest customer turn so stale timestamps from prior turns
    // can NEVER hijack the current turn timer.
    if (minValidMs !== null && ms < minValidMs) return
    candidates.push({ iso: iso.trim(), ms })
  }

  pushValid(s.coordinatorReceiptState?.startedAt)
  if (isStudioStatusFrontdeskRunning(s)) {
    pushValid(s.studioStatus?.startedAt)
  }

  if (!latestTurn.repliedByFrontdesk && latestTurn.createdAt) {
    pushValid(latestTurn.createdAt)
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.ms - b.ms)
    return candidates[0].iso
  }

  const runningTraceRows = collectRunningTraceRows(s.s2dTurnTracesById, s)
  for (const row of runningTraceRows) {
    pushValid(row.startedAt)
  }
  const order = Array.isArray(s.s2dProcessRowOrder) ? s.s2dProcessRowOrder : []
  for (let i = 0; i < order.length; i += 1) {
    const row = s.s2dProcessRowsById?.[order[i]]
    if (
      row &&
      !isWorkerProcessRow(row) &&
      isEligibleCurrentTurnRunningRow(row, resolveItemSeq(row), latestTurn, awaitingFrontdesk)
    ) {
      pushValid(row.startedAt)
    }
  }
  if (candidates.length > 0) {
    candidates.sort((a, b) => a.ms - b.ms)
    return candidates[0].iso
  }
  return null
}

export function dispatchXuZhangEvent(win, name, detail) {
  if (!win || typeof win.dispatchEvent !== 'function') return false
  try {
    const evt =
      typeof CustomEvent === 'function'
        ? new CustomEvent(name, { detail })
        : { type: name, detail }
    return win.dispatchEvent(evt)
  } catch {
    return false
  }
}

// Honest turn freshness, real server heartbeat tracking & executor liveness helpers (`v5-stream`).
// Zero fake progress theater: detects >=45s silence or offline executor deterministically.

import { state } from '../../modules/state.js'
import { isWorkerEventLike, parseTimestampMs } from './s2d-sync-helpers.js'
import {
  findLatestCustomerTurn,
  isGapRunningRow,
  isWorkerProcessRow,
  isWorkerTrace,
  resolveItemSeq,
} from './stream-turn-state.js'

export const STALL_THRESHOLD_MS = 45_000
export const HONEST_WAITING_COPY = '等待服务端进展…'

const REAL_PROGRESS_EVENT_KINDS = new Set([
  'turn_trace',
  'process_event',
  'cli_thought',
  'cli_action',
  'tool_activity',
  'coordinator_receipt',
  'canvas_focus',
  'file_updated',
])

function readMaxValidMs(candidates, minValidMs) {
  let latest = null
  for (const raw of candidates) {
    const ms = parseTimestampMs(raw)
    if (ms === null) continue
    if (minValidMs !== null && ms < minValidMs) continue
    if (latest === null || ms > latest) latest = ms
  }
  return latest
}

/**
 * Returns authoritative executor online flag (`false` only when explicitly reported offline
 * by server/SSE/project telemetry; defaults to `true` when absent).
 */
export function deriveExecutorOnline(s = state) {
  if (!s || typeof s !== 'object') return true
  if (s.executorOnline === false) return false
  if (s.studioStatus?.executorOnline === false) return false
  if (s.activeProject?.executorOnline === false) return false
  if (s.chatProject?.executorOnline === false) return false
  return true
}

/**
 * Extracts the latest REAL server-side progress timestamp (ms) for the current customer turn.
 * Ignores local optimistic receipts (`inFlight: true`) and background worker traces (`lane: 'worker'`).
 */
export function deriveLastServerHeartbeatAt(s = state) {
  if (!s || typeof s !== 'object') return null
  const latestTurn = findLatestCustomerTurn(s.events)
  const minValidMs = latestTurn.ms !== null ? latestTurn.ms - 2000 : null
  const candidates = []

  // 1. Authoritative server-pushed freshness timestamps
  candidates.push(
    s.lastTurnProgressAt,
    s.studioStatus?.lastTurnProgressAt,
    s.activeProject?.lastTurnProgressAt,
    s.chatProject?.lastTurnProgressAt,
  )

  // 2. Real server SSE coordinator_receipt (NEVER local optimistic inFlight stub)
  const receipt = s.coordinatorReceiptState
  if (receipt && typeof receipt === 'object' && !receipt.inFlight) {
    candidates.push(receipt.updatedAt, receipt.createdAt, receipt.startedAt)
  }

  // 3. Current-turn Frontdesk turn_trace snapshots
  const traces = s.s2dTurnTracesById
  if (traces && typeof traces === 'object') {
    for (const tr of Object.values(traces)) {
      if (!tr || isWorkerTrace(tr)) continue
      const tSeq = Number.isFinite(Number(tr.seq)) ? Number(tr.seq) : 0
      if (latestTurn.seq >= 0 && tSeq > 0 && tSeq < latestTurn.seq) continue
      candidates.push(tr.updatedAt)
      if (Array.isArray(tr.rows)) {
        for (const r of tr.rows) {
          if (!r || isGapRunningRow(r)) continue
          candidates.push(r.updatedAt, r.startedAt)
        }
      }
    }
  }

  // 4. Current-turn Frontdesk process rows
  const rows = s.s2dProcessRowsById
  if (rows && typeof rows === 'object') {
    for (const r of Object.values(rows)) {
      if (!r || isWorkerProcessRow(r) || isGapRunningRow(r)) continue
      const rSeq = resolveItemSeq(r)
      if (latestTurn.seq >= 0 && rSeq > 0 && rSeq < latestTurn.seq) continue
      candidates.push(r.updatedAt, r.startedAt)
    }
  }

  // 5. Real Frontdesk progress events in the event log belonging to the current turn
  const evList = Array.isArray(s.events) ? s.events : []
  for (let i = evList.length - 1; i >= 0; i -= 1) {
    const evt = evList[i]
    if (!evt || typeof evt !== 'object') continue
    const evtSeq = Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : i
    if (latestTurn.seq >= 0 && evtSeq < latestTurn.seq) break
    const p = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
    const rawKind = String(p.kind || '')
    const effKind = rawKind === 'team_activity' ? String(p.taskType || '') : rawKind
    if (!REAL_PROGRESS_EVENT_KINDS.has(effKind)) continue
    if (isWorkerEventLike(p, evt)) continue
    candidates.push(evt.createdAt, p.updatedAt)
  }

  return readMaxValidMs(candidates, minValidMs)
}

/**
 * Returns the latest real non-gap backend step label for the current turn, or `''` if none.
 */
export function deriveLastConfirmedStep(s = state) {
  if (!s || typeof s !== 'object') return ''
  const latestTurn = findLatestCustomerTurn(s.events)
  let best = null
  let bestScore = -1

  const consider = (row, seqFallback = 0) => {
    if (!row || row.elided || row.kind === 'elided' || isGapRunningRow(row)) return
    const rSeq = resolveItemSeq(row) || seqFallback
    if (latestTurn.seq >= 0 && rSeq > 0 && rSeq < latestTurn.seq) return
    const verb = String(row.verb || '').trim()
    const ctx = String(row.summary || row.target || '').trim()
    const label = verb && ctx && !ctx.startsWith(verb) ? `${verb} · ${ctx}` : ctx || verb
    if (!label) return
    const ts = parseTimestampMs(row.updatedAt || row.startedAt) || 0
    const score = rSeq * 1e12 + ts
    if (score >= bestScore) {
      bestScore = score
      best = label
    }
  }

  const traces = s.s2dTurnTracesById
  if (traces && typeof traces === 'object') {
    for (const tr of Object.values(traces)) {
      if (!tr || isWorkerTrace(tr) || !Array.isArray(tr.rows)) continue
      const tSeq = Number.isFinite(Number(tr.seq)) ? Number(tr.seq) : 0
      if (latestTurn.seq >= 0 && tSeq > 0 && tSeq < latestTurn.seq) continue
      for (const r of tr.rows) consider(r, tSeq)
    }
  }

  const order = Array.isArray(s.s2dProcessRowOrder) ? s.s2dProcessRowOrder : []
  for (const id of order) {
    const r = s.s2dProcessRowsById?.[id]
    if (!r || isWorkerProcessRow(r)) continue
    consider(r)
  }

  if (best) return best
  const receiptSum =
    s.coordinatorReceiptState && !s.coordinatorReceiptState.inFlight
      ? String(s.coordinatorReceiptState.summary || '').trim()
      : ''
  if (receiptSum) return receiptSum
  return ''
}

export function formatStallNoticeText({
  isOffline = false,
  silentMs = 0,
  stallThresholdMs = STALL_THRESHOLD_MS,
} = {}) {
  if (isOffline) {
    return '执行端暂时离线，当前处理可能出现异常（已自动通知平台排查）'
  }
  const thresholdSec = Math.max(1, Math.floor(stallThresholdMs / 1000))
  const silentSec = Math.max(thresholdSec, Math.floor(Math.max(0, silentMs) / 1000))
  return `已超过 ${silentSec} 秒未收到进展，当前处理可能出现异常（已自动通知平台排查）`
}

export function deriveTurnHealthState(
  s = state,
  { nowMs = Date.now(), turnStartedAtMs = null, stallThresholdMs = STALL_THRESHOLD_MS } = {},
) {
  const executorOnline = deriveExecutorOnline(s)
  const lastServerHeartbeatAtMs = deriveLastServerHeartbeatAt(s)
  const latestTurn = findLatestCustomerTurn(s?.events)
  const effectiveStartMs =
    (typeof turnStartedAtMs === 'number' && Number.isFinite(turnStartedAtMs)
      ? turnStartedAtMs
      : null) ??
    latestTurn.ms ??
    nowMs

  const elapsedMs = Math.max(0, nowMs - effectiveStartMs)
  const silentRefMs =
    lastServerHeartbeatAtMs !== null
      ? Math.max(effectiveStartMs, lastServerHeartbeatAtMs)
      : effectiveStartMs
  const silentMs = Math.max(0, nowMs - silentRefMs)
  const isOffline = !executorOnline
  const isStalled = isOffline || silentMs >= stallThresholdMs
  const lastConfirmedStep = deriveLastConfirmedStep(s)
  const noticeText = isStalled
    ? formatStallNoticeText({ isOffline, silentMs, stallThresholdMs })
    : ''

  return {
    executorOnline,
    isOffline,
    isStalled,
    elapsedMs,
    silentMs,
    lastServerHeartbeatAtMs,
    lastConfirmedStep,
    noticeText,
  }
}

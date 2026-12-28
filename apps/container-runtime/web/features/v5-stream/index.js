// XuZhang V5 FE-4 Orchestrator (`web/features/v5-stream/index.js`).
// Composes all 7 Right-40% Pure-White Stream & Bottom Dock components into the disjoint
// `#v5-stream-root` mount anchors (`v5-sse-whisper-mount`, `v5-s2d-stream-mount`,
// `v5-dock-layer2-mount`, `v5-c3-composer-mount`, `v5-a3-console-mount`) with real persistence,
// real SSE reconnect, real Q3 enqueue/auto-dispatch/steer, real R1 1–5 rating, real Stop/Abort,
// and A3-L1 Swarm-only clickability.

import * as api from '../../modules/api.js'
import {
  formatEffortStatsSummary,
  normalizeTurnTraceStats,
} from '../../kit/elements/cli-activity-stream.js'
import {
  enqueueQueuedMessage,
  getChatProjectId,
  getQueuedMessagesForProject,
  hydrateQueuedMessages,
  isManualReleaseProject,
  isProjectClosed,
  isProjectQuotaBlocked,
  removeQueuedMessage,
  setActiveLeftTab,
  setActiveSpace,
  state,
} from '../../modules/state.js'
import { sanitizeCustomerText } from '../../modules/team-ops.js'
import { createA3Console } from './a3-console.js'
import { createC3Composer } from './c3-composer.js'
import {
  CHAT_FIRST_CONFIRM_CUE,
  COLLABORATION_MODE_AUTONOMOUS,
  createChatModeControl,
  normalizeCollaborationMode,
} from './chat-mode-control.js'
import { createEl, getDocument } from './dom-svg.js'
import { createHeartbeatTips } from './heartbeat-tips.js'
import { createQ3Queue } from './q3-queue.js'
import { createR1InlineRating } from './r1-inline-rating.js'
import { createRegionCaptureController } from './region-capture.js'
import { createS2dStream } from './s2d-stream.js'
import { createSlashPalette, parseLeadingSlashCommand } from './slash-palette.js'
import { createSseWhisperBar } from './sse-whisper-bar.js'

export const MANUAL_RELEASE_WAIT_TEXT =
  '项目处于人工放行托管模式，消息已安全送达，等待团队放行后开始处理'

export const R1_AUTO_COOLDOWN_MS = 86_400_000
export const R1_COOLDOWN_STORAGE_KEY = 'xuzhang.v5.r1AutoCooldownAt.v1'
export const RATED_MILESTONE_STORAGE_KEY = 'xuzhang.v5.ratedMilestones.v1'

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

function isWorkerTrace(trace) {
  if (!trace || typeof trace !== 'object') return false
  if (String(trace.lane || '').trim().toLowerCase() === 'worker') return true
  return /^trace_wk_/i.test(String(trace.traceId || ''))
}

function isWorkerProcessRow(row) {
  if (!row || typeof row !== 'object') return false
  if (String(row.lane || '').trim().toLowerCase() === 'worker') return true
  return /^(?:trace_wk_|wk_)/i.test(String(row.eventId || row.id || ''))
}

function isGapRunningRow(row) {
  return Boolean(row && /^gap_/i.test(String(row.eventId || row.id || '')))
}

function resolveItemSeq(row, trace = null) {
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

function isEligibleCurrentTurnRunningRow(row, itemSeq, latestTurn, awaitingFrontdesk) {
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

function collectRunningTraceRows(turnTracesById, s = state) {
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

function hasRunningProcessRow(rowsById, turnTracesById, s = state) {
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

function hasActiveBackgroundWorkers(s = state) {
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

function findLatestCustomerTurn(events) {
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

function isManualReleaseWaiting(s = state) {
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

function isStudioStatusFrontdeskRunning(s = state) {
  if (isManualReleaseProject(s?.activeProject)) return false
  if (s?.studioStatus?.state !== 'running') return false
  const latestTurn = findLatestCustomerTurn(s.events)
  // Once Frontdesk has already posted its reply to the latest customer message and is not awaiting,
  // `studioStatus.state === 'running'` only reflects background worker execution (A3-L1).
  if (latestTurn.repliedByFrontdesk && !s.awaitingFrontdesk) return false
  if (hasActiveBackgroundWorkers(s) && !s.awaitingFrontdesk) return false
  return true
}

function deriveActiveTurnStats(s = state) {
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

function deriveHeartbeatMessage(s = state, activeStats = deriveActiveTurnStats(s)) {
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

  if (activeRow) {
    const ctx = activeRow.summary || activeRow.target || ''
    if (ctx) return `${activeRow.verb || '正在处理'} · ${ctx}`
    if (activeRow.verb) return `${activeRow.verb}…`
  }
  if (isStudioStatusFrontdeskRunning(s) && s.studioStatus?.currentTaskSummary) {
    return String(s.studioStatus.currentTaskSummary)
  }
  return '正在思考…'
}

function deriveHeartbeatStartTime(s = state) {
  const latestTurn = findLatestCustomerTurn(s.events)
  const awaitingFrontdesk = Boolean(s?.awaitingFrontdesk)
  const minValidMs = latestTurn.ms !== null ? latestTurn.ms - 2000 : null

  const candidates = []
  const pushValid = (iso) => {
    if (typeof iso !== 'string' || !iso.trim()) return
    const ms = Date.parse(iso.trim())
    if (!Number.isFinite(ms)) return
    // Strictly clamp to the latest customer turn so stale timestamps from prior turns
    // (e.g. 56 minutes earlier!) can NEVER hijack the current turn timer!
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

function dispatchXuZhangEvent(win, name, detail) {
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

export function createV5StreamDock({
  rootEl = null,
  sseMountEl = null,
  streamMountEl = null,
  layer2MountEl = null,
  composerMountEl = null,
  consoleMountEl = null,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  storageOverride = undefined,
  submitRating = (payload) => api.submitExperienceRating(payload),
  transcribeVoice = (projectId, blob, opts) => api.transcribeProjectVoice(projectId, blob, opts),
  updateCollaborationMode = (projectId, mode) => api.updateProjectCollaborationMode(projectId, mode),
  onVoiceNotice = null,
  onSendMessage = null,
  onRespondCard = null,
  onSteerQueued = null,
  onStopGeneration = null,
  onFilesPicked = null,
  onRemoveFile = null,
  onCaptureClick = null,
  onLowRatingSubmitted = null,
  onCanvasFocus = null,
  onReloadForUpdate = null,
  onShowToast = null,
  fetchImpl = null,
  getIsSending = () => false,
  getFailedMessages = () => [],
  nowFn = () => Date.now(),
  recoveredCollapseMs,
  thanksCollapseMs,
  brailleTickMs,
  tipRotateMs,
} = {}) {
  const d = getDocument(doc)
  if (!d) return null

  const root = rootEl || d.getElementById?.('v5-stream-root') || null
  const sseMount = sseMountEl || d.getElementById?.('v5-sse-whisper-mount') || null
  const streamMount = streamMountEl || d.getElementById?.('v5-s2d-stream-mount') || null
  const layer2Mount = layer2MountEl || d.getElementById?.('v5-dock-layer2-mount') || null
  const composerMount = composerMountEl || d.getElementById?.('v5-c3-composer-mount') || null
  const consoleMount = consoleMountEl || d.getElementById?.('v5-a3-console-mount') || null

  if (!sseMount && !streamMount && !layer2Mount && !composerMount && !consoleMount) {
    return null
  }

  if (root) {
    root.classList.add('v5-stream-root')
  }
  if (layer2Mount) {
    layer2Mount.classList.add('v5-dock-layer2-host')
    layer2Mount.replaceChildren()
  }

  // BP-2 Floating Porcelain Island Header (40px, horizontally aligned with Center Island header!)
  let islandHeadEl = null
  let islandDotEl = null
  let islandMetaEl = null
  let islandPillEl = null
  let ownedIslandHead = false

  if (root) {
    islandHeadEl = d.getElementById?.('v5-stream-island-head') || null
    if (!islandHeadEl) {
      islandHeadEl = createEl(d, 'header', 'v5-stream-island-head')
      islandHeadEl.id = 'v5-stream-island-head'
      islandHeadEl.setAttribute('aria-label', '项目主对话标题栏')

      const leftGroup = createEl(d, 'div', 'v5-stream-head-l')
      islandDotEl = createEl(d, 'span', 'v5-stream-head-dot')
      islandDotEl.setAttribute('aria-hidden', 'true')
      const titleEl = createEl(d, 'span', 'v5-stream-head-title', '项目主对话')
      const sepEl = createEl(d, 'span', 'v5-stream-head-sep', '·')
      sepEl.setAttribute('aria-hidden', 'true')
      const subEl = createEl(d, 'span', 'v5-stream-head-sub', '协同执行')
      leftGroup.append(islandDotEl, titleEl, sepEl, subEl)

      const rightGroup = createEl(d, 'div', 'v5-stream-head-r')
      islandMetaEl = createEl(d, 'span', 'v5-stream-head-meta', '新会话')
      islandMetaEl.id = 'v5-stream-head-meta'
      islandPillEl = createEl(d, 'span', 'v5-stream-head-pill is-hidden', '')
      islandPillEl.id = 'v5-stream-head-pill'
      rightGroup.append(islandMetaEl, islandPillEl)

      islandHeadEl.append(leftGroup, rightGroup)
      if (typeof root.insertBefore === 'function' && root.firstChild) {
        root.insertBefore(islandHeadEl, root.firstChild)
      } else if (typeof root.prepend === 'function') {
        root.prepend(islandHeadEl)
      } else {
        root.appendChild(islandHeadEl)
      }
      ownedIslandHead = true
    } else {
      islandDotEl = islandHeadEl.querySelector?.('.v5-stream-head-dot') || null
      islandMetaEl = islandHeadEl.querySelector?.('.v5-stream-head-meta') || null
      islandPillEl = islandHeadEl.querySelector?.('.v5-stream-head-pill') || null
    }
  }

  function countCustomerTurns(events) {
    if (!Array.isArray(events)) return 0
    let count = 0
    for (const evt of events) {
      if (evt?.payload?.kind === 'text' && evt?.actor?.role === 'customer') {
        count += 1
      }
    }
    return count
  }

  function hasPendingInteractiveCard(events) {
    if (!Array.isArray(events)) return false
    const respondedIds = new Set()
    for (const evt of events) {
      const p = evt?.payload
      if (p?.kind === 'card_response' && p.cardId) {
        respondedIds.add(p.cardId)
      }
    }
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const p = events[i]?.payload
      if (
        p?.kind === 'card' &&
        (p.status === 'open' || p.status === 'pending') &&
        (!p.cardId || !respondedIds.has(p.cardId))
      ) {
        return true
      }
    }
    return false
  }

  let lastHeaderSig = ''

  function syncIslandHeader({ running, queuedCount, manualReleaseWaiting = false }) {
    if (!islandHeadEl) return
    const turns = countCustomerTurns(state.events)
    const reconnecting = state.sseConnectionState === 'reconnecting'
    const pendingCard = !running && hasPendingInteractiveCard(state.events)
    const nextSig = `${turns}|${running ? '1' : '0'}|${reconnecting ? '1' : '0'}|${pendingCard ? '1' : '0'}|${queuedCount}|${manualReleaseWaiting ? '1' : '0'}`
    if (nextSig === lastHeaderSig) return
    lastHeaderSig = nextSig

    if (islandDotEl) {
      islandDotEl.classList.toggle('is-running', Boolean(running && !reconnecting))
      islandDotEl.classList.toggle('is-reconnecting', Boolean(reconnecting))
    }
    if (islandMetaEl) {
      const nextMeta = turns > 0 ? `${turns} 轮` : '新会话'
      if (islandMetaEl.textContent !== nextMeta) islandMetaEl.textContent = nextMeta
    }
    if (islandPillEl) {
      let pillText = ''
      let pillTone = ''
      if (reconnecting) {
        pillText = '重连中'
        pillTone = 'is-warn'
      } else if (manualReleaseWaiting) {
        pillText = '待团队放行'
        pillTone = 'is-pending'
      } else if (running) {
        pillText = queuedCount > 0 ? `执行中 · 待发 ${queuedCount}` : '执行中'
        pillTone = 'is-running'
      } else if (pendingCard) {
        pillText = '待确认'
        pillTone = 'is-pending'
      } else if (queuedCount > 0) {
        pillText = `待发 ${queuedCount}`
        pillTone = 'is-running'
      }
      if (islandPillEl.textContent !== pillText) islandPillEl.textContent = pillText
      islandPillEl.classList.toggle('is-hidden', !pillText)
      islandPillEl.classList.toggle('is-running', pillTone === 'is-running')
      islandPillEl.classList.toggle('is-pending', pillTone === 'is-pending')
      islandPillEl.classList.toggle('is-warn', pillTone === 'is-warn')
    }
  }

  let wasRunning = false
  let activeTurnStartedAtIso = null
  let lastCustomerTurnSeq = -1
  let userStoppedTurn = false
  let drainingQueue = false
  let lastProjectId = getChatProjectId(state)
  let lastRatedMilestoneKey = ''
  let activeRatingHint = { active: false, phase: 'hidden', placeholder: null, followup: false }

  function emitCanvasFocus(focusPayload) {
    const projectId = focusPayload?.projectId || getChatProjectId(state)
    const view = focusPayload?.view || (focusPayload?.fileId || focusPayload?.basename ? 'doc' : 'brief')
    const detail = {
      focusId: focusPayload?.focusId || `foc_ui_${nowFn()}`,
      projectId,
      view,
      fileId: focusPayload?.fileId || null,
      path: focusPayload?.path || focusPayload?.basename || null,
      basename: focusPayload?.basename || null,
      section: focusPayload?.section || null,
      page: focusPayload?.page ?? null,
      issuedAt: new Date(nowFn()).toISOString(),
    }
    if (view === 'personal') {
      setActiveSpace('personal', state)
    } else {
      setActiveSpace('repo', state)
      setActiveLeftTab(view, state)
    }
    dispatchXuZhangEvent(win, 'xuzhang:canvas-focus', detail)
    onCanvasFocus?.(detail)
    a3Console?.setSwarmActive(state.activeSpace === 'repo' && state.activeLeftTab === 'swarm')
  }

  let lastR1CooldownAtMs = 0

  function resolveStorage() {
    if (storageOverride !== undefined) return storageOverride
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null
    } catch {
      return null
    }
  }

  function isR1GlobalCooldownActive() {
    const now = Number(nowFn())
    if (!Number.isFinite(now)) return false
    let lastAt = lastR1CooldownAtMs
    const store = resolveStorage()
    if (store && typeof store.getItem === 'function') {
      try {
        const raw = store.getItem(R1_COOLDOWN_STORAGE_KEY)
        const parsed = raw ? Number(raw) : 0
        if (Number.isFinite(parsed) && parsed > lastAt) {
          lastAt = parsed
        }
      } catch {
        // ignore storage read errors
      }
    }
    return lastAt > 0 && now - lastAt < R1_AUTO_COOLDOWN_MS
  }

  function recordR1GlobalCooldown() {
    const now = Number(nowFn())
    if (!Number.isFinite(now)) return
    lastR1CooldownAtMs = now
    const store = resolveStorage()
    if (!store || typeof store.setItem !== 'function') return
    try {
      store.setItem(R1_COOLDOWN_STORAGE_KEY, String(now))
    } catch {
      // ignore storage write errors
    }
  }

  function hasRatedMilestone(key) {
    if (!key) return false
    if (key === lastRatedMilestoneKey) return true
    const store = resolveStorage()
    if (!store || typeof store.getItem !== 'function') return false
    try {
      const raw = store.getItem(RATED_MILESTONE_STORAGE_KEY)
      const list = raw ? JSON.parse(raw) : []
      return Array.isArray(list) && list.includes(key)
    } catch {
      return false
    }
  }

  function rememberRatedMilestone(key) {
    if (!key) return
    lastRatedMilestoneKey = key
    const store = resolveStorage()
    if (!store || typeof store.setItem !== 'function') return
    try {
      const raw = typeof store.getItem === 'function' ? store.getItem(RATED_MILESTONE_STORAGE_KEY) : null
      const list = raw ? JSON.parse(raw) : []
      const next = Array.isArray(list) ? list.filter((k) => k !== key) : []
      next.push(key)
      store.setItem(RATED_MILESTONE_STORAGE_KEY, JSON.stringify(next.slice(-40)))
    } catch {
      // ignore storage write errors
    }
  }

  function isComposerDisabled() {
    const proj = state.activeProject
    if (!proj) return false
    return Boolean(proj.purgedAt || isProjectClosed(proj) || isProjectQuotaBlocked(proj))
  }

  function isFrontdeskActiveRaw() {
    if (state.sseCatchingUp) return false
    if (isManualReleaseProject(state.activeProject)) return false
    if (isComposerDisabled()) return false
    return Boolean(
      getIsSending() ||
        state.awaitingFrontdesk ||
        isStudioStatusFrontdeskRunning(state) ||
        hasRunningProcessRow(state.s2dProcessRowsById, state.s2dTurnTracesById, state),
    )
  }

  function isEngineRunning() {
    if (userStoppedTurn || state.sseCatchingUp) return false
    return isFrontdeskActiveRaw()
  }

  // 1. Whisper SSE Reconnect Bar + Porcelain Version-Update Whisper
  const sseBar = sseMount
    ? createSseWhisperBar({
        mountEl: sseMount,
        doc: d,
        win,
        onReconnectNow: () => state.closeSse?.reconnectNow?.(),
        onReloadForUpdate:
          typeof onReloadForUpdate === 'function'
            ? onReloadForUpdate
            : () => win?.location?.reload?.(),
        ...(recoveredCollapseMs !== undefined ? { recoveredCollapseMs } : {}),
      })
    : null
  if (
    sseBar &&
    state.availableUpdateBuildHash &&
    state.availableUpdateBuildHash !== state.runtimeBuildHash
  ) {
    sseBar.showUpdateAvailable({
      currentBuildHash: state.runtimeBuildHash,
      latestBuildHash: state.availableUpdateBuildHash,
    })
  }

  // 2. S2-D Pure-White Zero-Box Stream (F1 Focus Turns + Smooth Settle-Collapse + Porcelain Decision Strip)
  const s2dStream = streamMount
    ? createS2dStream({
        mountEl: streamMount,
        doc: d,
        win,
        fetchImpl,
        onShowToast,
        nowFn,
        sanitizeAgentText: (raw) =>
          sanitizeCustomerText(raw, {
            definition: state.definition,
            stripMdExt: true,
          }),
        onCanvasFocus: (focusDetail) => emitCanvasFocus(focusDetail),
        onRespondCard: async (cardId, payload) => {
          const res = await onRespondCard?.(cardId, payload)
          syncFromState()
          return res
        },
        onQuickOptionSelect: async (promptText) => {
          const text = String(promptText || '').trim()
          if (!text) return
          userStoppedTurn = false
          if (isEngineRunning()) {
            enqueueQueuedMessage(
              {
                projectId: getChatProjectId(state),
                body: text,
                quote: null,
              },
              storageOverride,
              state,
            )
            syncFromState()
            return
          }
          await onSendMessage?.(text, { quote: null })
          syncFromState()
        },
      })
    : null

  // 3. Layer 2a: Live 85ms Braille Heartbeat + T1 4.6s GPU Rotating Tips
  const heartbeat = layer2Mount
    ? createHeartbeatTips({
        mountEl: layer2Mount,
        doc: d,
        nowFn,
        ...(brailleTickMs !== undefined ? { brailleTickMs } : {}),
        ...(tipRotateMs !== undefined ? { tipRotateMs } : {}),
      })
    : null

  // 3b. Layer 2m: Honest `manual_release` Waiting Strip (never spins fake "正在思考…")
  let manualReleaseWhisperEl = null
  if (layer2Mount) {
    manualReleaseWhisperEl = createEl(d, 'div', 'v5-manual-release-whisper is-collapsed')
    manualReleaseWhisperEl.setAttribute('role', 'status')
    manualReleaseWhisperEl.setAttribute('aria-live', 'polite')
    const mrDot = createEl(d, 'span', 'v5-mr-dot')
    mrDot.setAttribute('aria-hidden', 'true')
    const mrText = createEl(d, 'span', 'v5-mr-text', MANUAL_RELEASE_WAIT_TEXT)
    manualReleaseWhisperEl.append(mrDot, mrText)
    layer2Mount.appendChild(manualReleaseWhisperEl)
  }

  // 4. Layer 2b: Q3 Persistent Message Queue (3 unmistakable micro-icons: send-now, pencil edit, delete)
  const q3Queue = layer2Mount
    ? createQ3Queue({
        mountEl: layer2Mount,
        doc: d,
        onSendNow: (item) => {
          userStoppedTurn = false
          removeQueuedMessage(item.id, storageOverride, state)
          syncFromState()
          if (typeof onSteerQueued === 'function') {
            void onSteerQueued(item)
          } else {
            void onSendMessage?.(item.body, { prioritySteer: true, quote: item.quote })
          }
        },
        onEdit: (item) => {
          removeQueuedMessage(item.id, storageOverride, state)
          c3Composer?.setValue(item.body, { focus: true })
          const legacyInput = d.getElementById?.('chat-input')
          if (legacyInput) {
            legacyInput.value = item.body
          }
          syncFromState()
        },
        onDelete: (item) => {
          removeQueuedMessage(item.id, storageOverride, state)
          syncFromState()
        },
      })
    : null

  // 5. Layer 2c: R1 1-Step Inline 1–5 Experience Rating (Idle Only — NEVER hijacks C3!)
  const r1Rating = layer2Mount
    ? createR1InlineRating({
        mountEl: layer2Mount,
        doc: d,
        win,
        submitRating,
        getProjectId: () => getChatProjectId(state),
        canNotifyFrontdeskOnLowRating: () =>
          !isManualReleaseProject(state.activeProject) &&
          !isComposerDisabled() &&
          !isEngineRunning(),
        onLowRatingSubmitted: (detail) => {
          dispatchXuZhangEvent(win, 'xuzhang:low-rating-followup', detail)
          onLowRatingSubmitted?.(detail)
        },
        onRatingSubmitted: () => {
          recordR1GlobalCooldown()
        },
        onDismissed: () => {
          recordR1GlobalCooldown()
        },
        ...(thanksCollapseMs !== undefined ? { thanksCollapseMs } : {}),
        onComposerHintChange: (hint) => {
          activeRatingHint = hint
          // Strictly pass `hint.placeholder ?? null` so clearing R1 always clears `customPlaceholder`!
          c3Composer?.update({
            placeholder: hint.placeholder ?? null,
            followup: false,
          })
        },
        onClearComposer: () => {
          c3Composer?.setValue('')
          const legacyInput = d.getElementById?.('chat-input')
          if (legacyInput) legacyInput.value = ''
        },
      })
    : null

  let slashPalette = null

  // 6. C3 Soft Alabaster Pill Composer (Zero leading `+`, Zero-jump Stop ■ <-> Send/Queue ↑ orb)
  async function handleComposerSubmit(rawText) {
    const trimmed = String(rawText || '').trim()

    // 1) R1 Rating Intercept (1-5 -> Step 2 zero S2-D pollution; anything else -> instant vanish & send!)
    if (r1Rating) {
      const r1Outcome = await r1Rating.interceptComposerSubmit(trimmed)
      if (r1Outcome.handled) {
        return r1Outcome
      }
    }

    // 1b) Layer 1 Slash Command Allowlist Intercept (blocks unknown `/xxx`, handles `/feedback` locally)
    const slashCheck = slashPalette
      ? slashPalette.validateBeforeSubmit(trimmed)
      : (() => {
          const parsed = parseLeadingSlashCommand(trimmed)
          if (!parsed) return { allowed: true, blocked: false, slashCommand: null, localAction: null }
          if (parsed.kind === 'blocked') {
            return { allowed: false, blocked: true, command: parsed.cmd, slashCommand: null, localAction: null }
          }
          return {
            allowed: true,
            blocked: false,
            command: parsed.cmd,
            slashCommand: parsed.id,
            localAction: parsed.localOnly ? 'feedback' : null,
          }
        })()

    if (!slashCheck.allowed) {
      return { handled: true, blocked: true, command: slashCheck.command }
    }
    if (slashCheck.localAction === 'feedback') {
      c3Composer?.setValue('')
      const legacyInput = d.getElementById?.('chat-input')
      if (legacyInput) legacyInput.value = ''
      r1Rating?.trigger({ trigger: 'slash_feedback' })
      c3Composer?.focus()
      syncFromState()
      return { handled: true, localAction: 'feedback' }
    }

    const slashCommand = slashCheck.slashCommand || null
    const pendingFiles = Array.isArray(state.composerPendingFiles) ? state.composerPendingFiles : []
    if (!trimmed && pendingFiles.length === 0) return { handled: false }

    userStoppedTurn = false
    const activeQuote = state.activeQuote ? { ...state.activeQuote } : null

    // 2) Running engine -> Enqueue cleanly into Q3 (persisted in localStorage via state.js!)
    if (isEngineRunning() && trimmed && pendingFiles.length === 0) {
      const entry = enqueueQueuedMessage(
        {
          projectId: getChatProjectId(state),
          body: trimmed,
          quote: activeQuote,
        },
        storageOverride,
        state,
      )
      state.activeQuote = null
      c3Composer?.setValue('')
      const legacyInput = d.getElementById?.('chat-input')
      if (legacyInput) legacyInput.value = ''
      syncFromState()
      return { queued: true, entry }
    }

    // 3) Idle -> dispatch immediately via real send handler (including active quote & slashCommand!)
    state.activeQuote = null
    c3Composer?.setValue('')
    const legacyInput = d.getElementById?.('chat-input')
    if (legacyInput) legacyInput.value = ''
    await onSendMessage?.(trimmed, {
      quote: activeQuote,
      ...(slashCommand ? { slashCommand } : {}),
    })
    syncFromState()
    return { sent: true, ...(slashCommand ? { slashCommand } : {}) }
  }

  function handleStopRequest() {
    userStoppedTurn = true
    const nowIso = new Date(nowFn()).toISOString()

    // Patch any currently running Frontdesk S2-D process row(s) IN-PLACE to crimson stopped fault
    if (state.s2dTurnTracesById && typeof state.s2dTurnTracesById === 'object') {
      for (const trace of Object.values(state.s2dTurnTracesById)) {
        if (!trace || isWorkerTrace(trace) || !Array.isArray(trace.rows)) continue
        for (const row of trace.rows) {
          if (row && row.status === 'running') {
            row.status = 'failed'
            row.verb = '本轮生成已停止'
            row.summary = '已由用户停止'
            row.updatedAt = nowIso
          }
        }
      }
    }
    if (state.s2dProcessRowsById && typeof state.s2dProcessRowsById === 'object') {
      for (const row of Object.values(state.s2dProcessRowsById)) {
        if (row && !isWorkerProcessRow(row) && row.status === 'running') {
          row.status = 'failed'
          row.verb = '本轮生成已停止'
          row.summary = '已由用户停止'
          row.updatedAt = nowIso
        }
      }
    }

    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
    if (state.studioStatus?.state === 'running') {
      state.studioStatus = { ...state.studioStatus, state: 'idle', updatedAt: nowIso }
    }

    onStopGeneration?.()
    dispatchXuZhangEvent(win, 'xuzhang:stream-stop', {
      projectId: getChatProjectId(state),
      stoppedAt: nowIso,
    })
    syncFromState()
  }

  let c3Composer = null
  let chatModeControl = null
  let savingCollaborationMode = false

  function getActiveCollaborationMode() {
    return normalizeCollaborationMode(state.activeProject?.collaborationMode)
  }

  function applyProjectCollaborationModeToState(projectId, mode, updatedProject = null) {
    const normalized = normalizeCollaborationMode(updatedProject?.collaborationMode ?? mode)
    if (state.activeProject && String(state.activeProject.id) === String(projectId)) {
      state.activeProject = updatedProject
        ? { ...state.activeProject, ...updatedProject, collaborationMode: normalized }
        : { ...state.activeProject, collaborationMode: normalized }
    }
    if (Array.isArray(state.projects)) {
      state.projects = state.projects.map((p) =>
        p && String(p.id) === String(projectId)
          ? { ...p, ...(updatedProject || {}), collaborationMode: normalized }
          : p,
      )
    }
    return normalized
  }

  async function handleCollaborationModeChange(nextMode, { sendConfirmCue = false } = {}) {
    const pid = getChatProjectId(state)
    const targetMode = normalizeCollaborationMode(nextMode)
    if (!pid || savingCollaborationMode) return false
    const prevMode = getActiveCollaborationMode()
    if (prevMode === targetMode && !sendConfirmCue) return true

    savingCollaborationMode = true
    applyProjectCollaborationModeToState(pid, targetMode)
    syncFromState()
    try {
      const res = await updateCollaborationMode(pid, targetMode)
      const persistedMode = applyProjectCollaborationModeToState(
        pid,
        res?.collaborationMode ?? targetMode,
        res?.project ?? null,
      )
      savingCollaborationMode = false
      dispatchXuZhangEvent(win, 'xuzhang:collaboration-mode-changed', {
        projectId: pid,
        mode: persistedMode,
      })
      syncFromState()

      if (sendConfirmCue && persistedMode === COLLABORATION_MODE_AUTONOMOUS && !isComposerDisabled()) {
        userStoppedTurn = false
        if (isEngineRunning()) {
          enqueueQueuedMessage(
            {
              projectId: pid,
              body: CHAT_FIRST_CONFIRM_CUE,
              quote: null,
            },
            storageOverride,
            state,
          )
        } else {
          await onSendMessage?.(CHAT_FIRST_CONFIRM_CUE, { quote: null })
        }
        syncFromState()
      }
      return true
    } catch (err) {
      savingCollaborationMode = false
      applyProjectCollaborationModeToState(pid, prevMode)
      syncFromState()
      const msg =
        (err && typeof err.message === 'string' && err.message.trim()) ||
        '切换协作模式失败，请稍后重试'
      onShowToast?.(msg, 'error', 3600)
      return false
    }
  }

  const regionCapture = composerMount
    ? createRegionCaptureController({
        doc: d,
        win,
        onCapturedFile: (file, meta) => {
          if (!file) return
          if (typeof file === 'object' && meta && typeof meta === 'object') {
            try {
              if (meta.previewUrl && !file.previewUrl) file.previewUrl = meta.previewUrl
              if (Number(meta.width) > 0 && !file.width) file.width = meta.width
              if (Number(meta.height) > 0 && !file.height) file.height = meta.height
            } catch {
              // ignore non-extensible File instances
            }
          }
          if (typeof onFilesPicked === 'function') {
            onFilesPicked([file], meta)
          } else {
            if (!Array.isArray(state.composerPendingFiles)) state.composerPendingFiles = []
            state.composerPendingFiles.push(file)
          }
          syncFromState()
          c3Composer?.focus()
        },
      })
    : null

  const resolvedCaptureClick =
    onCaptureClick === false
      ? null
      : typeof onCaptureClick === 'function'
        ? onCaptureClick
        : regionCapture
          ? () => regionCapture.open()
          : null

  c3Composer = composerMount
    ? createC3Composer({
        mountEl: composerMount,
        doc: d,
        win,
        voiceEnabled: Boolean(state.me?.voiceTranscribeEnabled && getChatProjectId(state)),
        getVoiceProjectId: () => getChatProjectId(state),
        onTranscribeVoice: transcribeVoice,
        onVoiceNotice,
        onSubmit: handleComposerSubmit,
        onStop: handleStopRequest,
        onKeyDown: (e) => Boolean(slashPalette?.handleKeyDown(e)),
        onInputChange: (val) => {
          slashPalette?.syncFromText(val, { enabled: c3Composer?.getTone() === 'project' })
        },
        onToneChange: () => {
          syncFromState()
        },
        onEscape: () => Boolean(r1Rating?.handleEscape()),
        onCaptureClick: resolvedCaptureClick,
        onFilesPicked: (picked) => {
          onFilesPicked?.(picked)
          syncFromState()
        },
        onRemoveFile: (idx, file) => {
          onRemoveFile?.(idx, file)
          syncFromState()
        },
        onClearQuote: () => {
          state.activeQuote = null
          dispatchXuZhangEvent(win, 'ar:quote-cleared', {})
          syncFromState()
        },
      })
    : null

  chatModeControl = c3Composer
    ? createChatModeControl({
        bannerMountEl: c3Composer.chatModeBannerSlotEl,
        toggleMountEl: c3Composer.chatModeBarSlotEl,
        doc: d,
        mode: getActiveCollaborationMode(),
        disabled: isComposerDisabled() || !getChatProjectId(state),
        saving: savingCollaborationMode,
        visible: Boolean(getChatProjectId(state)) && c3Composer.getTone() === 'project',
        onSelectMode: (nextMode) => handleCollaborationModeChange(nextMode),
        onConfirmAlign: () =>
          handleCollaborationModeChange(COLLABORATION_MODE_AUTONOMOUS, { sendConfirmCue: true }),
      })
    : null

  slashPalette = c3Composer
    ? createSlashPalette({
        anchorEl: c3Composer.anchorEl,
        whisperMountEl: c3Composer.whisperHostEl,
        doc: d,
        onSelectCommand: (item) => {
          if (item.localOnly) {
            c3Composer.setValue('', { focus: true })
            const legacyInput = d.getElementById?.('chat-input')
            if (legacyInput) legacyInput.value = ''
            r1Rating?.trigger({ trigger: 'slash_feedback' })
            syncFromState()
            return
          }
          const current = String(c3Composer.getValue() || '')
          const rest = current.replace(/^\/[a-zA-Z0-9_:-]*\s*/, '')
          const nextValue = rest ? `${item.cmd} ${rest}` : `${item.cmd} `
          c3Composer.setValue(nextValue, { focus: true })
          const legacyInput = d.getElementById?.('chat-input')
          if (legacyInput) legacyInput.value = nextValue
        },
        onFeedbackAction: () => {
          c3Composer.setValue('', { focus: true })
          const legacyInput = d.getElementById?.('chat-input')
          if (legacyInput) legacyInput.value = ''
          r1Rating?.trigger({ trigger: 'slash_feedback' })
          syncFromState()
        },
      })
    : null

  // 7. A3-L1 Multi-Primitive Single-Line Live-Action Console
  const a3Console = consoleMount
    ? createA3Console({
        mountEl: consoleMount,
        doc: d,
        win,
        nowFn,
        onOpenSwarm: (task) => {
          emitCanvasFocus({
            focusId: `foc_swarm_${task?.taskId || nowFn()}`,
            projectId: getChatProjectId(state),
            view: 'swarm',
          })
        },
      })
    : null

  async function drainNextQueuedMessage() {
    if (drainingQueue || userStoppedTurn || isEngineRunning()) return false
    const pid = getChatProjectId(state)
    const items = getQueuedMessagesForProject(pid, state.queuedMessages)
    if (items.length === 0) return false
    const next = items[0]
    drainingQueue = true
    try {
      removeQueuedMessage(next.id, storageOverride, state)
      syncFromState({ skipDrain: true })
      await onSendMessage?.(next.body, { fromQueue: true, quote: next.quote })
      return true
    } finally {
      drainingQueue = false
      syncFromState()
    }
  }

  let pendingSyncRafId = null
  const scheduleRaf =
    typeof win?.requestAnimationFrame === 'function'
      ? (cb) => win.requestAnimationFrame(cb)
      : null
  const cancelRaf =
    typeof win?.cancelAnimationFrame === 'function'
      ? (id) => win.cancelAnimationFrame(id)
      : null

  function cancelPendingStateSync() {
    if (pendingSyncRafId !== null) {
      cancelRaf?.(pendingSyncRafId)
      pendingSyncRafId = null
    }
  }

  function scheduleCoalescedStateSync() {
    if (!scheduleRaf) {
      syncFromState()
      return
    }
    if (pendingSyncRafId !== null) return
    pendingSyncRafId = scheduleRaf(() => {
      pendingSyncRafId = null
      syncFromState()
    })
  }

  function syncFromState({ skipDrain = false } = {}) {
    cancelPendingStateSync()
    const pid = getChatProjectId(state)
    if (pid !== lastProjectId) {
      lastProjectId = pid
      userStoppedTurn = false
      wasRunning = false
      activeTurnStartedAtIso = null
      lastCustomerTurnSeq = -1
      c3Composer?.voiceDictation?.cancelActive?.()
    }

    const latestCustomer = findLatestCustomerTurn(state.events)
    if (latestCustomer.seq !== lastCustomerTurnSeq) {
      lastCustomerTurnSeq = latestCustomer.seq
      activeTurnStartedAtIso = null
    }

    const running = isEngineRunning()
    if (running && (!activeTurnStartedAtIso || !wasRunning)) {
      const candidate = deriveHeartbeatStartTime(state)
      activeTurnStartedAtIso =
        candidate && Number.isFinite(Date.parse(candidate))
          ? candidate
          : new Date(nowFn()).toISOString()
    } else if (!running) {
      activeTurnStartedAtIso = null
    }

    const queued = getQueuedMessagesForProject(pid, state.queuedMessages)
    const manualReleaseWaiting = isManualReleaseWaiting(state)
    const activeStats = running ? deriveActiveTurnStats(state) : null
    const heartbeatMessage = deriveHeartbeatMessage(state, activeStats)

    syncIslandHeader({ running, queuedCount: queued.length, manualReleaseWaiting })

    // Sync S2-D pure-white stream (hold steady during SSE catch-up so replayed historical working
    // trace rows never flash 6h live timers before `sse_synced` settles the final tail state)
    if (!state.sseCatchingUp) {
      s2dStream?.sync({
        projectId: pid,
        events: state.events,
        processRowsById: state.s2dProcessRowsById,
        processRowOrder: state.s2dProcessRowOrder,
        turnTracesById: state.s2dTurnTracesById,
        failedMessages: getFailedMessages(),
        isRunning: running,
        turnStartedAt: activeTurnStartedAtIso,
        activeStats,
        activeHeadline: heartbeatMessage,
      })
    }

    // Sync Layer 2a: Heartbeat + T1 Rotating Tips (running ONLY -> collapses to 0px when settled)
    heartbeat?.update({
      running,
      message: heartbeatMessage,
      startedAt: activeTurnStartedAtIso,
    })

    // Sync Layer 2m: Honest `manual_release` waiting strip (never spins fake heartbeat!)
    if (manualReleaseWhisperEl) {
      manualReleaseWhisperEl.classList.toggle('is-collapsed', !manualReleaseWaiting)
    }

    // Sync Layer 2b: Q3 Queue
    q3Queue?.render(queued, { visible: queued.length > 0 })

    // Sync Layer 2c: R1 Rating (STRICT mutual exclusion: NEVER overlaps active Heartbeat or Q3!)
    r1Rating?.syncVisibilityContext({
      isRunning: running,
      queuedCount: queued.length,
    })

    if (layer2Mount) {
      const hasAnyLayer2 =
        running ||
        manualReleaseWaiting ||
        queued.length > 0 ||
        (r1Rating && r1Rating.getPhase() !== 'hidden')
      layer2Mount.classList.toggle('is-quiet', !hasAnyLayer2)
    }

    // Sync C3 Pill Composer & Chat-First Alignment Mode Control
    const activeCollaborationMode = getActiveCollaborationMode()
    const composerDisabled = isComposerDisabled()
    c3Composer?.update({
      running,
      disabled: composerDisabled,
      voiceEnabled: Boolean(state.me?.voiceTranscribeEnabled && pid),
      placeholder: activeRatingHint.active ? activeRatingHint.placeholder : null,
      followup: Boolean(activeRatingHint.followup),
      files: state.composerPendingFiles || [],
      quote: state.activeQuote || null,
      collaborationMode: activeCollaborationMode,
    })

    chatModeControl?.update({
      mode: activeCollaborationMode,
      disabled: composerDisabled || !pid,
      saving: savingCollaborationMode,
      visible: Boolean(pid) && (!c3Composer || c3Composer.getTone() === 'project'),
    })

    // Sync A3-L1 Console (hold steady during SSE catch-up to avoid flashing stale running clocks)
    if (!state.sseCatchingUp) {
      a3Console?.render(state.backgroundTasks || [], {
        swarmActive: state.activeSpace === 'repo' && state.activeLeftTab === 'swarm',
        swarmPostCount: state.swarmBoardState?.postCount || 0,
      })
    }

    // Detect Running -> Settled Idle transition
    const justSettled = wasRunning && !running
    wasRunning = running

    if (justSettled && !userStoppedTurn) {
      if (!skipDrain && queued.length > 0) {
        void drainNextQueuedMessage()
      } else if (
        queued.length === 0 &&
        !isComposerDisabled() &&
        !isManualReleaseProject(state.activeProject) &&
        r1Rating?.getPhase() === 'hidden' &&
        (state.activeProject?.status === 'delivered' || state.activeProject?.status === 'completed')
      ) {
        const milestoneKey = resolveDeliveryMilestoneKey(pid, state.activeProject, state.events)
        if (milestoneKey && !hasRatedMilestone(milestoneKey) && !isR1GlobalCooldownActive()) {
          rememberRatedMilestone(milestoneKey)
          r1Rating?.trigger({ trigger: 'milestone_idle' })
        }
      }
    }
  }

  // Listen to V5 cross-module events on window (coalesced to <= 1 render per animation frame)
  const handleStateSync = () => {
    // If fresh Frontdesk running activity arrived after a stop, allow new live state cleanly
    if (userStoppedTurn && isFrontdeskActiveRaw()) {
      userStoppedTurn = false
    }
    scheduleCoalescedStateSync()
  }
  const handleCanvasOrSpaceChange = () => {
    a3Console?.setSwarmActive(state.activeSpace === 'repo' && state.activeLeftTab === 'swarm')
  }
  const handleQuoteToChat = (evt) => {
    const detail = evt?.detail && typeof evt.detail === 'object' ? evt.detail : null
    if (!detail || (!detail.selectedText && !detail.filename && !detail.sectionTitle && !detail.moduleId)) {
      return
    }
    state.activeQuote = {
      fileId: detail.fileId || '',
      filename: detail.filename || '当前文档',
      sectionTitle: detail.sectionTitle || '',
      selectedText: String(detail.selectedText || '').replace(/\s+/g, ' ').trim(),
      spaceScope:
        detail.spaceScope === 'shared_customer' || detail.spaceScope === 'shared_studio'
          ? detail.spaceScope
          : 'project',
      ...(detail.previewProjectId ? { previewProjectId: String(detail.previewProjectId) } : {}),
      ...(detail.previewProjectTitle ? { previewProjectTitle: String(detail.previewProjectTitle) } : {}),
      ...(detail.moduleId ? { moduleId: String(detail.moduleId) } : {}),
      ...(detail.modulePath ? { modulePath: String(detail.modulePath) } : {}),
    }
    syncFromState()
    if (streamMount && Number.isFinite(streamMount.scrollHeight)) {
      const dist = streamMount.scrollHeight - streamMount.scrollTop - streamMount.clientHeight
      if (dist <= 180) streamMount.scrollTop = streamMount.scrollHeight
    }
    c3Composer?.focus()
  }
  const handleSseStatusForHeader = () => {
    const pid = getChatProjectId(state)
    const queued = getQueuedMessagesForProject(pid, state.queuedMessages)
    syncIslandHeader({
      running: isEngineRunning(),
      queuedCount: queued.length,
      manualReleaseWaiting: isManualReleaseWaiting(state),
    })
  }
  win?.addEventListener?.('xuzhang:v5-state-sync', handleStateSync)
  win?.addEventListener?.('xuzhang:canvas-focus', handleCanvasOrSpaceChange)
  win?.addEventListener?.('xuzhang:preview-space-change', handleCanvasOrSpaceChange)
  win?.addEventListener?.('xuzhang:quote-to-chat', handleQuoteToChat)
  win?.addEventListener?.('xuzhang:sse-status', handleSseStatusForHeader)

  // Hydrate persisted queue on mount and perform initial render
  hydrateQueuedMessages(storageOverride, state)
  syncFromState({ skipDrain: true })

  function destroy() {
    cancelPendingStateSync()
    win?.removeEventListener?.('xuzhang:v5-state-sync', handleStateSync)
    win?.removeEventListener?.('xuzhang:canvas-focus', handleCanvasOrSpaceChange)
    win?.removeEventListener?.('xuzhang:preview-space-change', handleCanvasOrSpaceChange)
    win?.removeEventListener?.('xuzhang:quote-to-chat', handleQuoteToChat)
    win?.removeEventListener?.('xuzhang:sse-status', handleSseStatusForHeader)
    if (ownedIslandHead && islandHeadEl) {
      if (typeof islandHeadEl.remove === 'function') {
        islandHeadEl.remove()
      } else if (islandHeadEl.parentNode && typeof islandHeadEl.parentNode.removeChild === 'function') {
        islandHeadEl.parentNode.removeChild(islandHeadEl)
      }
      islandHeadEl = null
    }
    sseBar?.destroy()
    s2dStream?.destroy()
    heartbeat?.destroy()
    q3Queue?.destroy()
    r1Rating?.destroy()
    regionCapture?.destroy()
    slashPalette?.destroy()
    chatModeControl?.destroy()
    c3Composer?.destroy()
    a3Console?.destroy()
  }

  const instance = {
    sseBar,
    s2dStream,
    heartbeat,
    manualReleaseWhisperEl,
    q3Queue,
    r1Rating,
    regionCapture,
    slashPalette,
    chatModeControl,
    c3Composer,
    a3Console,
    syncFromState,
    setCollaborationMode: (nextMode, opts) => handleCollaborationModeChange(nextMode, opts),
    drainNextQueuedMessage,
    handleComposerSubmit,
    handleStopRequest,
    showBlockedSlashWhisper: (cmd) => slashPalette?.showBlockedWhisper(cmd),
    setOnCaptureClick: (fn) => c3Composer?.setOnCaptureClick(fn),
    interceptComposerSubmit: (rawText) =>
      r1Rating ? r1Rating.interceptComposerSubmit(rawText) : Promise.resolve({ handled: false, dismissed: false }),
    triggerInlineRating: (detail) => r1Rating?.trigger(detail),
    isEngineRunning,
    isManualReleaseWaiting: () => isManualReleaseWaiting(state),
    markStoppedLatch: () => {
      userStoppedTurn = true
    },
    clearStoppedLatch: () => {
      userStoppedTurn = false
    },
    destroy,
  }

  if (win) {
    win.__v5Stream = instance
  }

  return instance
}

/**
 * Mount FE-4 V5 Stream & Dock into the live workroom context (`ctx`).
 * Idempotent: returns existing mounted instance when already attached.
 */
export function mountV5StreamDock(ctx, opts = {}) {
  if (!ctx) return null
  if (ctx.v5Stream) return ctx.v5Stream

  const d = getDocument(opts.doc)
  if (!d) return null
  const hasMount = Boolean(
    d.getElementById?.('v5-stream-root') ||
      d.getElementById?.('v5-s2d-stream-mount') ||
      d.getElementById?.('v5-c3-composer-mount'),
  )
  if (!hasMount) return null

  const dock = createV5StreamDock({
    ...opts,
    doc: d,
    onReloadForUpdate:
      typeof opts.onReloadForUpdate === 'function'
        ? opts.onReloadForUpdate
        : typeof ctx.reloadPreservingWorkspaceState === 'function'
          ? (...args) => ctx.reloadPreservingWorkspaceState(...args)
          : null,
    getIsSending: () => Boolean(ctx.sendingMessage),
    getFailedMessages: () =>
      typeof ctx.getFailedMessagesForCurrentView === 'function'
        ? ctx.getFailedMessagesForCurrentView()
        : [],
    onSendMessage: (body, sendOpts = {}) => ctx.handleSendTextMessage?.(body, sendOpts),
    onRespondCard: (cardId, payload) => ctx.handleRespondCard?.(cardId, payload),
    onShowToast:
      typeof opts.onShowToast === 'function'
        ? opts.onShowToast
        : typeof ctx.showToast === 'function'
          ? (msg, tone, ms) => ctx.showToast(msg, tone, ms)
          : null,
    onSteerQueued: (item) =>
      ctx.steerQueuedMessage
        ? ctx.steerQueuedMessage(item)
        : ctx.handleSendTextMessage?.(item.body, { prioritySteer: true, quote: item.quote }),
    onStopGeneration: () => ctx.stopCurrentGeneration?.(),
    onLowRatingSubmitted: ({ rating, projectId, ratingEventId }) => {
      if (!projectId || Number(rating) > 3) return
      void api
        .apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/rating-followup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rating: Number(rating),
            ...(ratingEventId ? { ratingEventId: String(ratingEventId) } : {}),
          }),
        })
        .then((res) => {
          if (res?.event) {
            ctx.applyIncomingProjectEvent?.(res.event)
            ctx.renderTimeline?.()
          }
        })
        .catch(() => {})
    },
    onFilesPicked: (picked) => {
      if (!Array.isArray(state.composerPendingFiles)) state.composerPendingFiles = []
      state.composerPendingFiles.push(...picked)
      ctx.renderComposerAttachments?.()
    },
    onRemoveFile: (idx) => {
      if (Array.isArray(state.composerPendingFiles)) {
        state.composerPendingFiles.splice(idx, 1)
        ctx.renderComposerAttachments?.()
      }
    },
  })

  if (dock) {
    ctx.v5Stream = dock
  }
  return dock
}

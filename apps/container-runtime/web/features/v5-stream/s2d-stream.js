// Component #2: S2-D Pure-White Zero-Box Stream + 7×4 In-Place Lifecycle
// (`polish-13-state-lifecycle-and-tips.html`, `art-swarm-hybrid.png`, `edge-01-resilience-reconnect-stop.png`).
// - Pure #FFFFFF ground top to bottom: ZERO boxes/cards/bubbles around turns, process logs, warnings, or answers!
// - ZERO click-to-expand on process rows, ZERO fake `定位/下载` file cards!
// - Every process row is keyed strictly by `eventId` and updated IN-PLACE across 4 states.

import {
  decodeV5ProcessEvent,
  formatSettledTurnCompactSummary,
  sanitizeActivityText,
} from '../../kit/elements/cli-activity-stream.js'
import { createEl, getDocument } from './dom-svg.js'
import { extractDesignComparisonSpec } from './iga-comparison-card.js'
import { extractQaStepperSpec } from './qa-stepper.js'
import { createDecisionRenderer } from './s2d-decision-renderer.js'
import { extractCardDecisionSpec, extractQuickOptionsSpec } from './s2d-decision-specs.js'
import { renderEditorialMarkdown } from './s2d-editorial-render.js'
import {
  LIVE_ANCHOR_PHASES,
  LIVE_ANCHOR_PHASE_MS,
  LIVE_ANCHOR_STALL_MS,
  LIVE_ANCHOR_WAITING_TEXT,
  createLiveAnchorController,
} from './s2d-live-anchor.js'
import { compactS2dProcessRows } from './s2d-process-compaction.js'
import { createRailRenderer } from './s2d-rail-renderer.js'
import {
  createDecodeCaches,
  createSyncDeltaTracker,
  reconcileChildren,
  sameChildElements,
} from './s2d-sync-helpers.js'
import {
  collectStreamSegments,
  groupSegmentsIntoTurns,
  prepareRailDisplayRows,
} from './s2d-timeline-builder.js'
import { createTurnReconciler } from './s2d-turn-reconciler.js'

export {
  formatSettledTurnCompactSummary,
  extractQaStepperSpec,
  extractDesignComparisonSpec,
  extractQuickOptionsSpec,
  extractCardDecisionSpec,
  LIVE_ANCHOR_PHASE_MS,
  LIVE_ANCHOR_PHASES,
  LIVE_ANCHOR_STALL_MS,
  LIVE_ANCHOR_WAITING_TEXT,
  renderEditorialMarkdown,
  compactS2dProcessRows,
}

const COLD_WELCOME_COPY =
  '你好，可以直接告诉我你想启动什么项目——不需要先传资料；手头有现成文件也可以随时拖进左侧「个人空间」。'

export function createS2dStream({
  mountEl,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  fetchImpl = null,
  onShowToast = null,
  onCanvasFocus = null,
  onOpenFileDrawer = null,
  onQuoteMessage = null,
  onCopyMessage = null,
  onRespondCard = null,
  onQuickOptionSelect = null,
  sanitizeAgentText = (raw) => sanitizeActivityText(raw),
  nowFn = () => Date.now(),
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  mountEl.classList.add('v5-s2d-stream-host')
  const streamEl = createEl(d, 'div', 'v5-s2d-stream')
  mountEl.replaceChildren(streamEl)

  // Strict in-place registries: DOM nodes keyed by eventId / message key so updates NEVER duplicate rows
  const processNodesById = new Map() // eventId -> HTMLElement (.v5-p-row)
  const processRowSigById = new Map() // eventId -> last rendered signature (prevents no-op replaceChildren!)
  const compactedRailCache = new Map() // railKey -> { sig, rows }
  const agentNodesByKey = new Map() // key -> HTMLElement (.v5-open-ans)
  const agentBodyByKey = new Map() // key -> rawBody (skips repeated sanitize on cached replies)
  const agentQuickOptsByKey = new Map() // key -> extracted quickOptions spec | null
  const agentComparisonByKey = new Map() // key -> extracted design_comparison spec | null
  const cardSpecCacheByKey = new Map() // key -> { evtRef, status, spec }
  const postReplyAnchoredTraceIds = new Set() // sticky post-reply trace placement (0 teleport on settle!)

  let activeRailEl = null
  let currentProjectId = null
  let localMutationVersion = 0
  const flashTimersByEl = new Map()

  function clearFlashTimers() {
    for (const [el, tid] of flashTimersByEl.entries()) {
      clearTimeout(tid)
      el?.classList?.remove?.('is-quote-flash')
    }
    flashTimersByEl.clear()
  }

  function jumpToMessageSeq(targetSeq) {
    const seqNum = Number(targetSeq)
    if (!Number.isFinite(seqNum) || seqNum <= 0) return false
    const target = streamEl.querySelector?.(`[data-event-seq="${seqNum}"]`) || null
    if (!target) return false
    if (typeof target.scrollIntoView === 'function') {
      try {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      } catch {
        target.scrollIntoView()
      }
    }
    const prevTimer = flashTimersByEl.get(target)
    if (prevTimer) clearTimeout(prevTimer)
    target.classList.remove('is-quote-flash')
    void target.offsetHeight
    target.classList.add('is-quote-flash')
    const tid = setTimeout(() => {
      target.classList.remove('is-quote-flash')
      flashTimersByEl.delete(target)
    }, 1450)
    flashTimersByEl.set(target, tid)
    return true
  }

  function handleCopyMessage(text) {
    const clean = String(text || '').trim()
    if (!clean) return
    if (typeof onCopyMessage === 'function') {
      onCopyMessage(clean)
      return
    }
    const navClip =
      win?.navigator?.clipboard || (typeof navigator !== 'undefined' ? navigator.clipboard : null)
    if (navClip && typeof navClip.writeText === 'function') {
      Promise.resolve(navClip.writeText(clean))
        .then(() => onShowToast?.('已复制', 'info', 1800))
        .catch(() => onShowToast?.('已复制', 'info', 1800))
      return
    }
    onShowToast?.('已复制', 'info', 1800)
  }

  function handleOpenPreviewDrawer(detail) {
    if (typeof onOpenFileDrawer === 'function') {
      onOpenFileDrawer(detail)
    } else if (typeof onCanvasFocus === 'function') {
      onCanvasFocus({
        view: detail?.fileId || detail?.filename ? 'doc' : 'brief',
        fileId: detail?.fileId || null,
        path: detail?.path || detail?.filename || null,
        basename: detail?.filename || null,
        section: detail?.section || null,
      })
    }
  }

  const decodeCaches = createDecodeCaches()
  const deltaTracker = createSyncDeltaTracker()
  const liveAnchorCtrl = createLiveAnchorController({ doc: d, nowFn, processNodesById })
  const decisionRenderer = createDecisionRenderer({
    doc: d,
    win,
    fetchImpl,
    onShowToast,
    onRespondCard,
    onQuickOptionSelect,
    sanitizeAgentText,
    getProjectId: () => currentProjectId,
    onLocalMutation: () => {
      localMutationVersion += 1
    },
  })
  const railRenderer = createRailRenderer({
    doc: d,
    onCanvasFocus,
    processNodesById,
    processRowSigById,
    compactedRailCache,
  })
  const turnReconciler = createTurnReconciler({ doc: d, agentNodesByKey })

  function ensureRail() {
    if (activeRailEl && activeRailEl.parentNode === streamEl) {
      return activeRailEl
    }
    const rail = createEl(d, 'div', 'v5-s2d-rail-wrap')
    streamEl.appendChild(rail)
    activeRailEl = rail
    return rail
  }

  function clearColdPlaceholder() {
    streamEl.classList.remove('is-cold')
    const cold = streamEl.querySelector?.('.v5-s2d-cold')
    if (cold && cold.parentNode) {
      cold.parentNode.removeChild(cold)
    }
  }

  function renderColdState() {
    streamEl.classList.add('is-cold')
    streamEl.replaceChildren(createEl(d, 'div', 'v5-s2d-cold', COLD_WELCOME_COPY))
    activeRailEl = null
  }

  function clearAllRegistries() {
    clearFlashTimers()
    liveAnchorCtrl.reset()
    railRenderer.reset()
    decisionRenderer.reset()
    turnReconciler.reset()
    decodeCaches.reset()
    deltaTracker.invalidate()
    processNodesById.clear()
    processRowSigById.clear()
    compactedRailCache.clear()
    agentNodesByKey.clear()
    agentBodyByKey.clear()
    agentQuickOptsByKey.clear()
    agentComparisonByKey.clear()
    cardSpecCacheByKey.clear()
    postReplyAnchoredTraceIds.clear()
    activeRailEl = null
  }

  function upsertProcessRow(rawRow) {
    const decoded = decodeV5ProcessEvent(rawRow)
    if (!decoded || !decoded.eventId) return null

    deltaTracker.invalidate()
    clearColdPlaceholder()

    const rowOpts = { doc: d, nowMs: nowFn(), onCanvasFocus }
    const existing = processNodesById.get(decoded.eventId)
    if (existing) {
      railRenderer.ensureProcessRowElement(decoded, rowOpts)
      liveAnchorCtrl.ensureTimer()
      return existing
    }

    const rail = ensureRail()
    const created = railRenderer.ensureProcessRowElement(decoded, rowOpts)
    if (created) {
      rail.appendChild(created)
      liveAnchorCtrl.ensureTimer()
    }
    return created
  }

  function reset(projectId = null) {
    clearAllRegistries()
    currentProjectId = projectId
    renderColdState()
  }

  /**
   * Synchronize the full S2-D stream:
   * - Primary path: renders daemon-folded `turn_trace` snapshots directly (pure display, zero re-folding).
   * - Pure-animation live anchor: while `isRunning === true`, guarantees EXACTLY ONE smooth animated
   *   `.v5-p-row.st-active.v5-p-live-anchor` at the bottom of the active rail.
   * - Legacy fallback: compacts older persisted raw `cli_thought`/`cli_action` Postgres rows & attaches
   *   post-reply same-turn teardown events into the pre-reply rail.
   * - Strict in-place DOM node identity by `eventId` (zero timer/shimmer churn).
   */
  function sync({
    projectId = null,
    projectTitle = '',
    events = [],
    processRowsById = {},
    processRowOrder = [],
    turnTracesById = {},
    failedMessages = [],
    isRunning = false,
    turnStartedAt = null,
    activeStats = null,
    activeHeadline = '',
    turnHealth = null,
  } = {}) {
    if (projectId !== currentProjectId) {
      reset(projectId)
    }

    const evList = Array.isArray(events) ? events : []
    const runningNow = Boolean(isRunning)
    const snapshot = deltaTracker.buildSnapshot({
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
      projectTitle,
      localMutationVersion,
    })
    if (deltaTracker.canSkip(snapshot)) return

    // Lazy scroll-proximity reader: NEVER reads `mountEl.scrollHeight` until the first actual DOM mutation!
    let wasNearBottomCached = null
    let domMutated = false
    const markBeforeDomMutation = () => {
      if (wasNearBottomCached === null) {
        wasNearBottomCached =
          mountEl.scrollHeight - mountEl.scrollTop - mountEl.clientHeight <= 260 ||
          mountEl.scrollHeight <= mountEl.clientHeight
      }
      domMutated = true
    }
    const reconcileTracked = (parent, desired) => {
      if (sameChildElements(parent, desired)) return false
      markBeforeDomMutation()
      return reconcileChildren(parent, desired)
    }

    const { segments, cardResponsesByCardId, activeTrailingRailSeg } = collectStreamSegments({
      evList,
      turnTracesById,
      processRowsById,
      processRowOrder,
      failedMessages,
      runningNow,
      decodeProcessCached: decodeCaches.decodeProcessCached,
      decodeTurnTraceCached: decodeCaches.decodeTurnTraceCached,
      sanitizeAgentText,
      agentNodesByKey,
      agentBodyByKey,
      agentQuickOptsByKey,
      agentComparisonByKey,
      cardSpecCacheByKey,
      postReplyAnchoredTraceIds,
    })

    if (segments.length === 0 && !runningNow) {
      liveAnchorCtrl.remove()
      processNodesById.clear()
      processRowSigById.clear()
      railRenderer.clearSettledCompact()
      renderColdState()
      liveAnchorCtrl.stopTimer()
      deltaTracker.commit(snapshot)
      return
    }

    if (streamEl.classList.contains('is-cold')) {
      streamEl.classList.remove('is-cold')
    }
    const nowMs = nowFn()
    const rowOpts = { doc: d, nowMs, onCanvasFocus }

    const { turns, railOwnerTurn, latestTurnIdx } = groupSegmentsIntoTurns(segments)
    const { preparedRails, foldedActiveStep, trailingTraceStats } = prepareRailDisplayRows({
      segments,
      railOwnerTurn,
      runningNow,
      activeTrailingRailSeg,
      compactedRailCache,
    })

    const preSettleHeightByRailEl = railRenderer.capturePreSettleHeights()
    if (!runningNow) {
      liveAnchorCtrl.handoffOnSettle(preparedRails, processRowSigById)
    }

    const { desiredTurnEls, hasNewOpenCard, lastRailEl } = turnReconciler.reconcileTurns({
      turns,
      latestTurnIdx,
      evList,
      cardResponsesByCardId,
      preparedRails,
      runningNow,
      activeTrailingRailSeg,
      preSettleHeightByRailEl,
      rowOpts,
      liveAnchorCtrl,
      turnStartedAt,
      foldedActiveStep,
      activeStats,
      trailingTraceStats,
      activeHeadline,
      nowMs,
      currentProjectId,
      projectTitle,
      turnHealth,
      onJumpToSeq: jumpToMessageSeq,
      onQuoteMessage,
      onCopyMessage: handleCopyMessage,
      onOpenPreviewDrawer: handleOpenPreviewDrawer,
      decisionRenderer,
      railRenderer,
      markBeforeDomMutation,
      reconcileTracked,
    })

    reconcileTracked(streamEl, desiredTurnEls)
    activeRailEl = lastRailEl
    deltaTracker.commit(snapshot)

    liveAnchorCtrl.ensureTimer()
    if ((hasNewOpenCard || (wasNearBottomCached && domMutated)) && Number.isFinite(mountEl.scrollHeight)) {
      mountEl.scrollTop = mountEl.scrollHeight
    }
  }

  function destroy() {
    clearAllRegistries()
    mountEl.replaceChildren()
  }

  renderColdState()

  return {
    el: streamEl,
    sync,
    upsertProcessRow,
    reset,
    jumpToMessageSeq,
    isLiveAnchorStalled: () => liveAnchorCtrl.isStalled(),
    getLiveAnchorElement: () => liveAnchorCtrl.getElement(),
    getProcessRowElement: (eventId) =>
      processNodesById.get(eventId) ||
      (liveAnchorCtrl.getCarriedEventId() === eventId ? liveAnchorCtrl.getElement() : null),
    getProcessRowCount: () => processNodesById.size + (liveAnchorCtrl.hasAnchor() ? 1 : 0),
    destroy,
  }
}

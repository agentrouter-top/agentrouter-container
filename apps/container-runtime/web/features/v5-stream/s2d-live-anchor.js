// S2-D Persistent Live Anchor & Honest Stall Notice Controller
// - ZERO fake 4.5s "正在思考…" phrase carousel!
// - While active & fresh (<45s since real backend progress and executor online): renders real
//   backend step & live elapsed duration cleanly in-place (zero spinner/sheen reset).
// - Once >=45s without real backend progress OR executor offline: switches IN-PLACE to a calm,
//   honest minimalist status notice (no spinning theater, no over-engineered action card).

import {
  createS2dProcessRow,
  formatEffortStatsSummary,
  formatProcessDuration,
} from '../../kit/elements/cli-activity-stream.js'
import { createEl } from './dom-svg.js'
import { stripLeadingVerbText } from './s2d-process-compaction.js'
import { isGenericAnchorContext, isSyntheticGapEventId } from './s2d-sync-helpers.js'
import {
  HONEST_WAITING_COPY,
  STALL_THRESHOLD_MS,
  formatStallNoticeText,
} from './stream-turn-health.js'
import { createClockIconSvg } from './v6-message-widgets.js'

export const LIVE_ANCHOR_STALL_MS = STALL_THRESHOLD_MS
export const LIVE_ANCHOR_WAITING_TEXT = HONEST_WAITING_COPY
export const LIVE_ANCHOR_PHASE_MS = STALL_THRESHOLD_MS
// Preserved as a single static honest label (zero rotating fake phrase carousel!)
export const LIVE_ANCHOR_PHASES = Object.freeze([HONEST_WAITING_COPY])

export function createLiveAnchorController({ doc, nowFn, processNodesById }) {
  let liveAnchor = null
  let timerInterval = null

  function createPersistentLiveAnchor(startedAtMs) {
    const startIso = new Date(startedAtMs).toISOString()
    const el = createS2dProcessRow(
      {
        eventId: '__v5_live_anchor__',
        kind: 'thought',
        status: 'running',
        verb: '处理中',
        summary: HONEST_WAITING_COPY,
        startedAt: startIso,
      },
      { doc, nowMs: nowFn() },
    )
    el.classList.add('v5-p-live-anchor')
    el.dataset.liveAnchor = 'true'
    el.dataset.stallState = 'fresh'

    const glyphWrap = el.querySelector('.v5-p-glyph')
    const spinSvg = el.querySelector('.v5-spin-svg')
    const verbEl = el.querySelector('.v5-p-verb')
    const durEl = el.querySelector('[data-live-timer="true"]')
    const shimmerBox = el.querySelector('.v5-shimmer-box')
    const shimmerTxtEl = el.querySelector('.v5-shimmer-txt')
    const lineEl = el.querySelector('.v5-p-line')

    const clockSvg = createClockIconSvg(doc, 14)
    clockSvg.classList.add('v6-stall-clock', 'hidden')
    glyphWrap?.appendChild(clockSvg)

    const stallTextEl = createEl(doc, 'span', 'v6-stall-notice-txt hidden', '')
    lineEl?.appendChild(stallTextEl)

    const stallStepEl = createEl(doc, 'div', 'v6-stall-last-step hidden', '')
    el.appendChild(stallStepEl)

    return {
      el,
      spinSvg,
      clockSvg,
      verbEl,
      durEl,
      shimmerBox,
      shimmerTxtEl,
      stallTextEl,
      stallStepEl,
      startedAtMs,
      lastServerHeartbeatAtMs: null,
      executorOnline: true,
      stallThresholdMs: STALL_THRESHOLD_MS,
      lastConfirmedStep: '',
      carriedEventId: null,
      effortSummary: '',
      shortContext: '',
      hasConcreteStep: false,
      isStalled: false,
      isOffline: false,
    }
  }

  function composeActiveShimmerText(anchor) {
    if (anchor.effortSummary) {
      if (anchor.hasConcreteStep && anchor.shortContext) {
        return `${anchor.effortSummary} · ${anchor.shortContext}`
      }
      return anchor.effortSummary
    }
    if (anchor.hasConcreteStep && anchor.shortContext) {
      return /^\(.*\)$/.test(anchor.shortContext) ? anchor.shortContext : `(${anchor.shortContext})`
    }
    return HONEST_WAITING_COPY
  }

  function applyStallPresentation(anchor, nowMs) {
    const silentRefMs =
      anchor.lastServerHeartbeatAtMs !== null
        ? Math.max(anchor.startedAtMs, anchor.lastServerHeartbeatAtMs)
        : anchor.startedAtMs
    const silentMs = Math.max(0, nowMs - silentRefMs)
    const isOffline = anchor.executorOnline === false
    const isStalled = isOffline || silentMs >= anchor.stallThresholdMs

    anchor.isOffline = isOffline
    anchor.isStalled = isStalled
    const nextState = isOffline ? 'offline' : isStalled ? 'stalled' : 'fresh'
    if (anchor.el.dataset.stallState !== nextState) {
      anchor.el.dataset.stallState = nextState
      anchor.el.classList.toggle('is-stalled', isStalled)
      anchor.el.classList.toggle('is-offline', isOffline)
      anchor.el.classList.toggle('st-active', !isStalled)
      anchor.el.classList.toggle('st-warn', isStalled)
    }

    if (isStalled) {
      anchor.spinSvg?.classList.add('hidden')
      anchor.clockSvg?.classList.remove('hidden')
      anchor.verbEl?.classList.add('hidden')
      anchor.durEl?.classList.add('hidden')
      anchor.shimmerBox?.classList.add('hidden')
      if (anchor.stallTextEl) {
        anchor.stallTextEl.classList.remove('hidden')
        const notice = formatStallNoticeText({
          isOffline,
          silentMs,
          stallThresholdMs: anchor.stallThresholdMs,
        })
        if (anchor.stallTextEl.textContent !== notice) {
          anchor.stallTextEl.textContent = notice
        }
      }
      if (anchor.stallStepEl) {
        const hasStep = Boolean(anchor.lastConfirmedStep)
        anchor.stallStepEl.classList.toggle('hidden', !hasStep)
        const stepCopy = hasStep ? `最后进展：${anchor.lastConfirmedStep}` : ''
        if (anchor.stallStepEl.textContent !== stepCopy) {
          anchor.stallStepEl.textContent = stepCopy
        }
      }
      return
    }

    anchor.spinSvg?.classList.remove('hidden')
    anchor.clockSvg?.classList.add('hidden')
    anchor.verbEl?.classList.remove('hidden')
    anchor.durEl?.classList.remove('hidden')
    anchor.shimmerBox?.classList.remove('hidden')
    anchor.stallTextEl?.classList.add('hidden')
    anchor.stallStepEl?.classList.add('hidden')
  }

  function update({
    startedAtMs,
    activeStep = null,
    activeStats = null,
    lastServerHeartbeatAtMs = null,
    executorOnline = true,
    lastConfirmedStep = '',
    stallThresholdMs = STALL_THRESHOLD_MS,
    nowMs = nowFn(),
  }) {
    if (!liveAnchor) {
      liveAnchor = createPersistentLiveAnchor(startedAtMs)
    } else if (Number.isFinite(startedAtMs)) {
      liveAnchor.startedAtMs = startedAtMs
    }

    const startIso = new Date(liveAnchor.startedAtMs).toISOString()
    if (liveAnchor.el.dataset.startedAt !== startIso) {
      liveAnchor.el.dataset.startedAt = startIso
    }

    const isGap = Boolean(activeStep && isSyntheticGapEventId(activeStep.eventId))
    const hasConcreteStep = Boolean(activeStep && !isGap)
    liveAnchor.hasConcreteStep = hasConcreteStep
    liveAnchor.carriedEventId = hasConcreteStep ? activeStep.eventId : null
    liveAnchor.lastServerHeartbeatAtMs =
      typeof lastServerHeartbeatAtMs === 'number' && Number.isFinite(lastServerHeartbeatAtMs)
        ? lastServerHeartbeatAtMs
        : null
    liveAnchor.executorOnline = executorOnline !== false
    liveAnchor.stallThresholdMs =
      typeof stallThresholdMs === 'number' && stallThresholdMs > 0
        ? stallThresholdMs
        : STALL_THRESHOLD_MS
    liveAnchor.lastConfirmedStep = String(lastConfirmedStep || '').trim()

    const nextEventId = hasConcreteStep ? activeStep.eventId : '__v5_live_anchor__'
    const nextKind = hasConcreteStep ? activeStep.kind : 'thought'
    if (liveAnchor.el.dataset.eventId !== nextEventId) {
      liveAnchor.el.dataset.eventId = nextEventId
    }
    if (liveAnchor.el.dataset.processKind !== nextKind) {
      liveAnchor.el.dataset.processKind = nextKind
    }
    if (liveAnchor.el.dataset.processStatus !== 'running') {
      liveAnchor.el.dataset.processStatus = 'running'
    }

    const verb = hasConcreteStep && activeStep.verb ? activeStep.verb : '正在推进'
    let shortContext = ''
    if (hasConcreteStep) {
      const stripped = stripLeadingVerbText(
        activeStep.verb,
        activeStep.summary || activeStep.target || '',
      )
      if (!isGenericAnchorContext(stripped)) {
        shortContext = stripped
      }
    }

    const effortSummary = formatEffortStatsSummary(activeStats)
    const elapsedMs = Math.max(0, nowMs - liveAnchor.startedAtMs)

    liveAnchor.effortSummary = effortSummary
    liveAnchor.shortContext = shortContext

    if (liveAnchor.verbEl && liveAnchor.verbEl.textContent !== verb) {
      liveAnchor.verbEl.textContent = verb
    }
    if (liveAnchor.durEl) {
      liveAnchor.durEl.textContent = formatProcessDuration(elapsedMs, { live: true })
    }
    const nextShimmer = composeActiveShimmerText(liveAnchor)
    if (liveAnchor.shimmerTxtEl && liveAnchor.shimmerTxtEl.textContent !== nextShimmer) {
      liveAnchor.shimmerTxtEl.textContent = nextShimmer
    }

    applyStallPresentation(liveAnchor, nowMs)
    return liveAnchor.el
  }

  function remove() {
    if (!liveAnchor) return
    if (liveAnchor.el.parentNode) {
      liveAnchor.el.parentNode.removeChild(liveAnchor.el)
    }
    liveAnchor = null
  }

  // On running -> settled transition, preserve DOM node identity if the carried backend eventId
  // is now rendered as a settled/failed row; otherwise remove the live anchor cleanly.
  function handoffOnSettle(preparedRails, processRowSigById) {
    if (!liveAnchor) return
    const carriedId = liveAnchor.carriedEventId
    let handoffMatch = false
    if (carriedId && !processNodesById.has(carriedId)) {
      for (const rows of preparedRails.values()) {
        if (rows.some((r) => r && r.eventId === carriedId)) {
          handoffMatch = true
          break
        }
      }
    }
    if (handoffMatch && carriedId) {
      processNodesById.set(carriedId, liveAnchor.el)
      processRowSigById.delete(carriedId)
      liveAnchor = null
    } else {
      remove()
    }
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval)
      timerInterval = null
    }
  }

  function tickRunningTimers() {
    const now = nowFn()
    let anyRunning = false
    if (liveAnchor) {
      anyRunning = true
      const elapsedMs = Math.max(0, now - liveAnchor.startedAtMs)
      if (liveAnchor.durEl) {
        const nextDur = formatProcessDuration(elapsedMs, { live: true })
        if (liveAnchor.durEl.textContent !== nextDur) {
          liveAnchor.durEl.textContent = nextDur
        }
      }
      applyStallPresentation(liveAnchor, now)
    }
    for (const rowEl of processNodesById.values()) {
      if (!rowEl.parentNode || rowEl.dataset?.processStatus !== 'running') continue
      anyRunning = true
      const startedAt = rowEl.dataset?.startedAt
      const durEl = rowEl.querySelector?.('[data-live-timer="true"]')
      if (durEl && startedAt && Number.isFinite(Date.parse(startedAt))) {
        const nextDur = formatProcessDuration(Math.max(0, now - Date.parse(startedAt)), {
          live: true,
        })
        if (durEl.textContent !== nextDur) {
          durEl.textContent = nextDur
        }
      }
    }
    if (!anyRunning) stopTimer()
  }

  function ensureTimer() {
    let anyRunning = Boolean(liveAnchor)
    if (!anyRunning) {
      for (const rowEl of processNodesById.values()) {
        if (rowEl.parentNode && rowEl.dataset?.processStatus === 'running') {
          anyRunning = true
          break
        }
      }
    }
    if (anyRunning && !timerInterval) {
      timerInterval = setInterval(tickRunningTimers, 100)
    } else if (!anyRunning && timerInterval) {
      stopTimer()
    }
  }

  function reset() {
    stopTimer()
    remove()
  }

  return {
    update,
    remove,
    handoffOnSettle,
    ensureTimer,
    stopTimer,
    hasAnchor: () => Boolean(liveAnchor),
    isStalled: () => Boolean(liveAnchor?.isStalled),
    getElement: () => liveAnchor?.el || null,
    getParentNode: () => liveAnchor?.el?.parentNode || null,
    getStartedAtMs: () => liveAnchor?.startedAtMs ?? null,
    getCarriedEventId: () => liveAnchor?.carriedEventId || null,
    reset,
  }
}

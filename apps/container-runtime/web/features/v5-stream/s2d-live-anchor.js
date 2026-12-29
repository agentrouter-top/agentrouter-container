// S2-D Persistent Live Anchor & Running Timers Controller
// Created ONCE while running and updated strictly IN-PLACE so the spinning SVG arc & GPU sheen never reset.

import {
  createS2dProcessRow,
  formatEffortStatsSummary,
  formatProcessDuration,
} from '../../kit/elements/cli-activity-stream.js'
import { stripLeadingVerbText } from './s2d-process-compaction.js'
import { isGenericAnchorContext, isSyntheticGapEventId } from './s2d-sync-helpers.js'

export const LIVE_ANCHOR_PHASE_MS = 4500
export const LIVE_ANCHOR_PHASES = Object.freeze([
  '正在思考…',
  '正在组织思路…',
  '正在准备回复…',
  '正在处理请求…',
])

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
        verb: '正在推进',
        summary: LIVE_ANCHOR_PHASES[0],
        startedAt: startIso,
      },
      { doc, nowMs: nowFn() },
    )
    el.classList.add('v5-p-live-anchor')
    el.dataset.liveAnchor = 'true'
    const verbEl = el.querySelector('.v5-p-verb')
    const durEl = el.querySelector('[data-live-timer="true"]')
    const shimmerTxtEl = el.querySelector('.v5-shimmer-txt')
    return {
      el,
      verbEl,
      durEl,
      shimmerTxtEl,
      startedAtMs,
      phaseIdx: 0,
      carriedEventId: null,
      effortSummary: '',
      shortContext: '',
      hasConcreteStep: false,
    }
  }

  function composeLiveAnchorShimmerText(anchor) {
    const phasePhrase = LIVE_ANCHOR_PHASES[anchor.phaseIdx % LIVE_ANCHOR_PHASES.length]
    if (anchor.effortSummary) {
      if (anchor.hasConcreteStep && anchor.shortContext) {
        return `${anchor.effortSummary} · ${anchor.shortContext}`
      }
      return `${anchor.effortSummary} · ${phasePhrase}`
    }
    if (anchor.hasConcreteStep && anchor.shortContext) {
      return /^\(.*\)$/.test(anchor.shortContext) ? anchor.shortContext : `(${anchor.shortContext})`
    }
    return phasePhrase
  }

  function update({
    startedAtMs,
    activeStep = null,
    activeStats = null,
    activeHeadline = '',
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
    } else if (!activeStats && activeHeadline && !isGenericAnchorContext(activeHeadline)) {
      // Optional non-generic headline when no concrete step or stats yet
      shortContext = ''
    }

    const effortSummary = formatEffortStatsSummary(activeStats)
    const elapsedMs = Math.max(0, nowMs - liveAnchor.startedAtMs)
    const phaseIdx = Math.floor(elapsedMs / LIVE_ANCHOR_PHASE_MS) % LIVE_ANCHOR_PHASES.length

    liveAnchor.effortSummary = effortSummary
    liveAnchor.shortContext = shortContext
    liveAnchor.phaseIdx = phaseIdx

    if (liveAnchor.verbEl && liveAnchor.verbEl.textContent !== verb) {
      liveAnchor.verbEl.textContent = verb
    }
    if (liveAnchor.durEl) {
      liveAnchor.durEl.textContent = formatProcessDuration(elapsedMs, { live: true })
    }
    const nextShimmer = composeLiveAnchorShimmerText(liveAnchor)
    if (liveAnchor.shimmerTxtEl && liveAnchor.shimmerTxtEl.textContent !== nextShimmer) {
      liveAnchor.shimmerTxtEl.textContent = nextShimmer
    }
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
  // is now rendered as a settled/failed row; otherwise remove the live anchor cleanly!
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
      const nextPhaseIdx = Math.floor(elapsedMs / LIVE_ANCHOR_PHASE_MS) % LIVE_ANCHOR_PHASES.length
      if (nextPhaseIdx !== liveAnchor.phaseIdx) {
        liveAnchor.phaseIdx = nextPhaseIdx
        const nextShimmer = composeLiveAnchorShimmerText(liveAnchor)
        if (liveAnchor.shimmerTxtEl && liveAnchor.shimmerTxtEl.textContent !== nextShimmer) {
          liveAnchor.shimmerTxtEl.textContent = nextShimmer
        }
      }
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
    getElement: () => liveAnchor?.el || null,
    getParentNode: () => liveAnchor?.el?.parentNode || null,
    getStartedAtMs: () => liveAnchor?.startedAtMs ?? null,
    getCarriedEventId: () => liveAnchor?.carriedEventId || null,
    reset,
  }
}

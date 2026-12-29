// Layer 2c R1 Inline 1-5 Experience Rating & Global 24h Cooldown Controller (`v5-stream`).

import { createR1InlineRating } from './r1-inline-rating.js'
import {
  R1_AUTO_COOLDOWN_MS,
  R1_COOLDOWN_STORAGE_KEY,
  RATED_MILESTONE_STORAGE_KEY,
  dispatchXuZhangEvent,
  resolveDeliveryMilestoneKey,
} from './stream-turn-state.js'

export function createStreamRatingController({
  layer2Mount,
  doc,
  win,
  resolveStorage,
  submitRating,
  nowFn,
  thanksCollapseMs,
  getProjectId,
  canNotifyFrontdeskOnLowRating,
  onLowRatingSubmitted,
  onComposerHintChange,
  onClearComposer,
}) {
  let lastRatedMilestoneKey = ''
  let lastR1CooldownAtMs = 0

  function isR1GlobalCooldownActive() {
    const now = Number(nowFn())
    if (!Number.isFinite(now)) return false
    let lastAt = lastR1CooldownAtMs
    const store = resolveStorage()
    if (store && typeof store.getItem === 'function') {
      try {
        const raw = store.getItem(R1_COOLDOWN_STORAGE_KEY)
        const parsed = raw ? Number(raw) : 0
        if (Number.isFinite(parsed) && parsed > lastAt) lastAt = parsed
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

  const r1Rating = layer2Mount
    ? createR1InlineRating({
        mountEl: layer2Mount,
        doc,
        win,
        submitRating,
        getProjectId,
        canNotifyFrontdeskOnLowRating,
        onLowRatingSubmitted: (detail) => {
          dispatchXuZhangEvent(win, 'xuzhang:low-rating-followup', detail)
          onLowRatingSubmitted?.(detail)
        },
        onRatingSubmitted: () => recordR1GlobalCooldown(),
        onDismissed: () => recordR1GlobalCooldown(),
        ...(thanksCollapseMs !== undefined ? { thanksCollapseMs } : {}),
        onComposerHintChange,
        onClearComposer,
      })
    : null

  function maybeTriggerOnMilestoneSettle({ projectId, activeProject, events, composerDisabled, manualRelease }) {
    if (
      composerDisabled ||
      manualRelease ||
      r1Rating?.getPhase() !== 'hidden' ||
      (activeProject?.status !== 'delivered' && activeProject?.status !== 'completed')
    ) {
      return false
    }
    const milestoneKey = resolveDeliveryMilestoneKey(projectId, activeProject, events)
    if (!milestoneKey || hasRatedMilestone(milestoneKey) || isR1GlobalCooldownActive()) {
      return false
    }
    rememberRatedMilestone(milestoneKey)
    r1Rating?.trigger({ trigger: 'milestone_idle' })
    return true
  }

  return { r1Rating, maybeTriggerOnMilestoneSettle }
}

// Component #5: R1 1-Step Inline 1–5 Experience Rating Above C3.
// Zero-box pure #FFFFFF + 1px #EFEDF6 top hairline.
// NEVER overlaps active Heartbeat or Q3, and NEVER hijacks the main project C3 composer!
// - Clicking 1–5 OR typing exact 1–5 + Enter immediately submits `{ rating }`,
//   shows a calm 1.5s `感谢你的反馈 (X/5)` whisper, and collapses cleanly to 0px.
// - Typing ANYTHING ELSE + Enter instantly collapses R1 to 0px and sends the real work message!
// - For low scores (`<= 3`), triggers a strictly non-intrusive, once-per-rating follow-up hook
//   so an idle Frontdesk Agent can gently ask what felt off (never interrupting active runs or `manual_release`).

import * as api from '../../modules/api.js'
import { getChatProjectId, setInlineRatingState, state } from '../../modules/state.js'
import { createEl, getDocument } from './dom-svg.js'

export const R1_RATING_LABELS = Object.freeze({
  1: '很差',
  2: '偏弱',
  3: '一般',
  4: '顺手',
  5: '极佳',
})

export const R1_THANKS_COLLAPSE_MS = 1500

export function createR1InlineRating({
  mountEl,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  submitRating = (payload) => api.submitExperienceRating(payload),
  getProjectId = () => getChatProjectId(state),
  canNotifyFrontdeskOnLowRating = () => true,
  onLowRatingSubmitted = null,
  onRatingSubmitted = null,
  onDismissed = null,
  onComposerHintChange = null,
  onClearComposer = null,
  thanksCollapseMs = R1_THANKS_COLLAPSE_MS,
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  const slot = createEl(d, 'div', 'v5-r1-slot is-gone')
  slot.setAttribute('role', 'region')
  slot.setAttribute('aria-label', '体验评分')
  slot.dataset.ratingPhase = 'hidden'
  mountEl.appendChild(slot)

  let phase = 'hidden' // 'hidden' | 'ask' | 'thanks' (STRICTLY 1-step — ZERO C3 hijack!)
  let score = null
  let activeTrigger = null
  let pendingTrigger = null
  let engineIdle = true
  let queueEmpty = true
  let collapseTimer = null
  let submitting = false
  let ratingSeq = 0
  const notifiedLowRatingKeys = new Set()
  let lastRenderSig = null

  function clearCollapseTimer() {
    if (collapseTimer) {
      clearTimeout(collapseTimer)
      collapseTimer = null
    }
  }

  function notifyComposerHint() {
    const visible = engineIdle && queueEmpty && phase !== 'hidden'
    if (!visible) {
      onComposerHintChange?.({
        active: false,
        phase: 'hidden',
        score: null,
        tone: 'project',
        placeholder: null,
        followup: false,
      })
      return
    }
    if (phase === 'ask') {
      onComposerHintChange?.({
        active: true,
        phase: 'ask',
        score: null,
        tone: 'project',
        placeholder: '直接输入 1–5 评分，或继续输入你的下一步任务…',
        followup: false,
      })
      return
    }
    onComposerHintChange?.({
      active: true,
      phase: 'thanks',
      score,
      tone: 'project',
      placeholder: null,
      followup: false,
    })
  }

  function syncGlobalState() {
    setInlineRatingState(phase, { score, trigger: activeTrigger }, state)
  }

  function render() {
    const canShow = engineIdle && queueEmpty && phase !== 'hidden'
    const effectivePhase = canShow ? phase : 'hidden'
    const nextSig = `${effectivePhase}|${canShow ? (score ?? '') : ''}`
    if (nextSig === lastRenderSig) return
    lastRenderSig = nextSig

    slot.dataset.ratingPhase = effectivePhase
    slot.classList.toggle('is-gone', !canShow)
    slot.replaceChildren()

    if (!canShow) {
      notifyComposerHint()
      return
    }

    const box = createEl(d, 'div', 'v5-r1-box')

    if (phase === 'ask') {
      const top = createEl(d, 'div', 'v5-r1-top')
      const q = createEl(d, 'span', 'v5-r1-q')
      const star = createEl(d, 'span', 'v5-r1-star', '☆')
      star.setAttribute('aria-hidden', 'true')
      const qText = createEl(d, 'span', '', '本次体验如何？点选或输入 1–5 评分')
      q.append(star, qText)
      const cue = createEl(d, 'span', 'v5-r1-cue', '输入其他内容即忽略')
      top.append(q, cue)

      const scale = createEl(d, 'div', 'v5-r1-scale')
      for (let n = 1; n <= 5; n += 1) {
        if (n > 1) {
          const sep = createEl(d, 'span', 'v5-r1-dot-sep', '·')
          sep.setAttribute('aria-hidden', 'true')
          scale.appendChild(sep)
        }
        const btn = createEl(d, 'button', 'v5-r1-num-btn')
        btn.type = 'button'
        btn.dataset.r1Pick = String(n)
        const numStrong = createEl(d, 'strong', '', String(n))
        const lblSpan = createEl(d, 'span', '', R1_RATING_LABELS[n])
        btn.append(numStrong, lblSpan)
        btn.addEventListener('click', () => {
          void pickScore(n, { fromComposerInput: false })
        })
        scale.appendChild(btn)
      }

      box.append(top, scale)
      slot.appendChild(box)
      notifyComposerHint()
      return
    }

    if (phase === 'thanks') {
      const row = createEl(d, 'div', 'v5-r1-thanks-row')
      row.append(
        createEl(d, 'span', '', `✓ 感谢你的反馈 (${score}/5)`),
        createEl(d, 'span', 'v5-r1-thanks-sub', '已记录'),
      )
      box.appendChild(row)
      slot.appendChild(box)
      notifyComposerHint()
    }
  }

  function dismiss({ reason = 'dismiss' } = {}) {
    const wasAsk = phase === 'ask'
    const prevTrigger = activeTrigger
    clearCollapseTimer()
    pendingTrigger = null
    phase = 'hidden'
    score = null
    activeTrigger = null
    syncGlobalState()
    render()
    if (wasAsk) {
      try {
        onDismissed?.({ reason, trigger: prevTrigger })
      } catch {
        // Non-fatal
      }
    }
  }

  function trigger(detail = {}) {
    const trig = String(detail?.trigger || 'milestone_idle')
    if (!engineIdle || !queueEmpty) {
      pendingTrigger = trig
      return false
    }
    clearCollapseTimer()
    pendingTrigger = null
    activeTrigger = trig
    phase = 'ask'
    score = null
    syncGlobalState()
    render()
    return true
  }

  /**
   * 1-Step immediate rating submission:
   * - Never enters a Step-2 composer hijack state!
   * - Immediately submits `{ projectId, rating, trigger }`, shows calm 1.5s whisper, then collapses to 0px.
   * - For low scores (`<= 3`), triggers the non-intrusive Agent follow-up hook once when eligible.
   */
  async function pickScore(pickedScore, { fromComposerInput = false } = {}) {
    const n = Number(pickedScore)
    if (submitting || !Number.isInteger(n) || n < 1 || n > 5) return false
    submitting = true
    clearCollapseTimer()

    const pid = getProjectId?.() || null
    const triggerName = activeTrigger || 'milestone_idle'
    ratingSeq += 1
    const ratingEventId = `r1_${pid || 'global'}_${ratingSeq}_${Date.now()}`
    const isLowRating = n <= 3
    const allowLowFollowup = isLowRating && Boolean(canNotifyFrontdeskOnLowRating?.())

    score = n
    phase = 'thanks'
    syncGlobalState()
    if (fromComposerInput) {
      onClearComposer?.()
    }
    render()
    try {
      onRatingSubmitted?.({ rating: n, projectId: pid, trigger: triggerName })
    } catch {
      // Non-fatal
    }

    const payload = {
      ...(pid ? { projectId: pid } : {}),
      rating: n,
      trigger: triggerName,
      ...(allowLowFollowup ? { notifyFrontdeskOnLowRating: true } : {}),
    }

    let submitRes = null
    try {
      submitRes = await submitRating(payload)
    } catch {
      // Best-effort rating submission: never block or interrupt customer workflow
    } finally {
      submitting = false
    }

    const dedupeKey = String(submitRes?.feedback?.id || ratingEventId)
    if (allowLowFollowup && !notifiedLowRatingKeys.has(dedupeKey)) {
      notifiedLowRatingKeys.add(dedupeKey)
      try {
        onLowRatingSubmitted?.({
          rating: n,
          projectId: pid,
          trigger: triggerName,
          ratingEventId: dedupeKey,
        })
      } catch {
        // Non-fatal
      }
    }

    const collapseMs = Math.max(
      0,
      Number.isFinite(Number(thanksCollapseMs)) ? Number(thanksCollapseMs) : R1_THANKS_COLLAPSE_MS,
    )
    collapseTimer = setTimeout(() => {
      collapseTimer = null
      dismiss()
    }, collapseMs)
    return true
  }

  /**
   * Intercepts C3 Enter / Submit ONLY when R1 is actively showing `ask`:
   * - Exact `1`..`5` -> immediately submits 1-step rating -> 1.5s thanks whisper -> 0px (zero S2-D pollution!)
   * - Anything else non-empty -> instantly vanishes R1 to `0px`, returns `{ handled: false, dismissed: true }`
   * - During `thanks` phase -> dismisses whisper immediately and NEVER blocks or swallows normal chat!
   */
  async function interceptComposerSubmit(rawText) {
    const visible = engineIdle && queueEmpty && phase !== 'hidden'
    if (!visible) return { handled: false, dismissed: false }

    const trimmed = String(rawText || '').trim()
    if (phase === 'ask') {
      if (/^[1-5]$/.test(trimmed)) {
        const picked = Number(trimmed)
        await pickScore(picked, { fromComposerInput: true })
        return { handled: true, dismissed: false, phase: 'thanks', rating: picked }
      }
      if (!trimmed) {
        return { handled: false, dismissed: false }
      }
      dismiss({ reason: 'ignored_message' })
      return { handled: false, dismissed: true }
    }

    if (phase === 'thanks' && trimmed) {
      dismiss({ reason: 'thanks_interrupted' })
      return { handled: false, dismissed: true }
    }

    return { handled: false, dismissed: false }
  }

  function handleEscape() {
    const visible = engineIdle && queueEmpty && phase !== 'hidden'
    if (!visible) return false
    dismiss({ reason: 'escape' })
    return true
  }

  function syncVisibilityContext({ isRunning = false, queuedCount = 0 } = {}) {
    engineIdle = !isRunning
    queueEmpty = Number(queuedCount || 0) === 0

    // Never overlap active Heartbeat or Q3!
    if (!engineIdle || !queueEmpty) {
      if (phase === 'ask' || phase === 'thanks') {
        clearCollapseTimer()
        if (phase === 'ask' && activeTrigger) {
          pendingTrigger = activeTrigger
        }
        phase = 'hidden'
        score = null
        syncGlobalState()
      }
      render()
      return
    }

    // Engine settled to idle and queue drained -> reveal any deferred rating trigger
    if (phase === 'hidden' && pendingTrigger) {
      trigger({ trigger: pendingTrigger })
      return
    }

    render()
  }

  const handleWindowTrigger = (evt) => {
    trigger(evt?.detail || { trigger: 'delivery_closeout' })
  }
  win?.addEventListener?.('xuzhang:trigger-inline-rating', handleWindowTrigger)

  function destroy() {
    lastRenderSig = null
    clearCollapseTimer()
    win?.removeEventListener?.('xuzhang:trigger-inline-rating', handleWindowTrigger)
  }

  return {
    el: slot,
    trigger,
    dismiss,
    pickScore,
    interceptComposerSubmit,
    handleEscape,
    syncVisibilityContext,
    getPhase: () => (engineIdle && queueEmpty ? phase : 'hidden'),
    getScore: () => score,
    destroy,
  }
}

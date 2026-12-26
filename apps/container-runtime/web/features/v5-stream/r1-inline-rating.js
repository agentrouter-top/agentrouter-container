// Component #5: R1 Real Playable Inline 1–5 Experience Rating Above C3
// (`art-swarm-hybrid-r1.png`, `polish-18-inline-rating-prompt.html`).
// Zero-box pure #FFFFFF + 1px #EFEDF6 top hairline.
// NEVER overlaps active Heartbeat or Q3.
// - Typing 1–5 + Enter (or clicking 1–5) transitions in-place to Step 2 comment capture (zero S2-D pollution!)
// - Empty Enter / Esc / 跳过 submits { rating }; comment + Enter submits { rating, comment } -> 2.6s thanks -> 0px
// - Typing ANYTHING ELSE + Enter instantly collapses R1 to 0px and sends the real work message to S2-D!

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

export const R1_THANKS_COLLAPSE_MS = 2600

export function createR1InlineRating({
  mountEl,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  submitRating = (payload) => api.submitExperienceRating(payload),
  getProjectId = () => getChatProjectId(state),
  onComposerHintChange = null,
  onFocusComposer = null,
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

  let phase = 'hidden' // 'hidden' | 'ask' | 'followup' | 'thanks'
  let score = null
  let hasNote = false
  let activeTrigger = null
  let pendingTrigger = null
  let engineIdle = true
  let queueEmpty = true
  let collapseTimer = null
  let submitting = false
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
      onComposerHintChange?.({ active: false, phase: 'hidden', placeholder: null, followup: false })
      return
    }
    if (phase === 'ask') {
      onComposerHintChange?.({
        active: true,
        phase: 'ask',
        placeholder: '直接输入 1–5 评分，或继续输入你的下一步任务…',
        followup: false,
      })
      return
    }
    if (phase === 'followup') {
      onComposerHintChange?.({
        active: true,
        phase: 'followup',
        placeholder: '输入改进建议，或直接空回车跳过…',
        followup: true,
      })
      return
    }
    onComposerHintChange?.({
      active: true,
      phase: 'thanks',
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
    const nextSig = `${effectivePhase}|${canShow ? (score ?? '') : ''}|${canShow && hasNote ? '1' : '0'}`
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
      const qText = createEl(d, 'span', '', '本次体验如何？直接输入 1–5 评分')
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
          pickScore(n)
        })
        scale.appendChild(btn)
      }

      box.append(top, scale)
      slot.appendChild(box)
      notifyComposerHint()
      return
    }

    if (phase === 'followup') {
      const row = createEl(d, 'div', 'v5-r1-fu-row')
      const text = createEl(d, 'span', 'v5-r1-fu-text')
      const isLow = Number(score) <= 3
      const badge = createEl(
        d,
        'span',
        isLow ? 'v5-r1-low-badge' : 'v5-r1-ok-badge',
        `✓ 已记 ${score} 分`,
      )
      const promptCopy = isLow
        ? ' · 哪一块最不顺手？直接输入改进建议并回车（空回车 / Esc 跳过）'
        : ' · 有什么建议或最满意的地方？直接输入并回车（空回车 / Esc 跳过）'
      text.append(badge, d.createTextNode(promptCopy))

      const skipBtn = createEl(d, 'button', 'v5-r1-skip', '跳过')
      skipBtn.type = 'button'
      skipBtn.dataset.r1Skip = 'true'
      skipBtn.addEventListener('click', () => {
        void finishRating('')
      })

      row.append(text, skipBtn)
      box.appendChild(row)
      slot.appendChild(box)
      notifyComposerHint()
      return
    }

    if (phase === 'thanks') {
      const row = createEl(d, 'div', 'v5-r1-thanks-row')
      const msg = hasNote
        ? `✓ 感谢反馈与建议（${score} 分），已直达产品团队`
        : `✓ 感谢反馈（${score} 分），已直达产品团队`
      row.append(
        createEl(d, 'span', '', msg),
        createEl(d, 'span', 'v5-r1-thanks-sub', '2.6s 后自动收起'),
      )
      box.appendChild(row)
      slot.appendChild(box)
      notifyComposerHint()
    }
  }

  function dismiss() {
    clearCollapseTimer()
    pendingTrigger = null
    phase = 'hidden'
    score = null
    hasNote = false
    activeTrigger = null
    syncGlobalState()
    render()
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
    hasNote = false
    syncGlobalState()
    render()
    return true
  }

  function pickScore(pickedScore) {
    const n = Number(pickedScore)
    if (!Number.isInteger(n) || n < 1 || n > 5) return false
    clearCollapseTimer()
    phase = 'followup'
    score = n
    hasNote = false
    syncGlobalState()
    onClearComposer?.()
    render()
    onFocusComposer?.()
    return true
  }

  async function finishRating(commentText = '') {
    if (submitting || !score) return false
    submitting = true
    clearCollapseTimer()
    const cleanComment = String(commentText || '').trim()
    const payload = {
      ...(getProjectId?.() ? { projectId: getProjectId() } : {}),
      rating: score,
      ...(cleanComment ? { comment: cleanComment } : {}),
      trigger: activeTrigger || 'milestone_idle',
    }
    hasNote = Boolean(cleanComment)
    phase = 'thanks'
    syncGlobalState()
    onClearComposer?.()
    render()

    try {
      await submitRating(payload)
    } catch {
      // Best-effort rating submission: never block or interrupt customer workflow
    } finally {
      submitting = false
    }

    collapseTimer = setTimeout(() => {
      collapseTimer = null
      dismiss()
    }, Math.max(0, Number(thanksCollapseMs) || R1_THANKS_COLLAPSE_MS))
    return true
  }

  /**
   * Intercepts C3 Enter / Submit when R1 is visible:
   * - Phase 1 (`ask`):
   *   - Exact `1`..`5` -> transitions to Phase 2 (`followup`), returns `{ handled: true }` (zero S2-D pollution!)
   *   - Anything else non-empty -> instantly vanishes R1 to `0px`, returns `{ handled: false, dismissed: true }`
   * - Phase 2 (`followup`):
   *   - Empty or comment text -> submits rating via `submitExperienceRating`, returns `{ handled: true }`
   */
  async function interceptComposerSubmit(rawText) {
    const visible = engineIdle && queueEmpty && phase !== 'hidden'
    if (!visible) return { handled: false, dismissed: false }

    const trimmed = String(rawText || '').trim()
    if (phase === 'ask') {
      if (/^[1-5]$/.test(trimmed)) {
        pickScore(Number(trimmed))
        return { handled: true, dismissed: false, phase: 'followup', rating: Number(trimmed) }
      }
      if (!trimmed) {
        return { handled: false, dismissed: false }
      }
      dismiss()
      return { handled: false, dismissed: true }
    }

    if (phase === 'followup') {
      await finishRating(trimmed)
      return { handled: true, dismissed: false, phase: 'thanks', rating: score, comment: trimmed }
    }

    return { handled: false, dismissed: false }
  }

  /**
   * Handle Escape key when R1 is active:
   * - Phase 1 (`ask`): silently dismiss to 0px.
   * - Phase 2 (`followup`): submit rating without comment -> thanks -> 2.6s collapse.
   */
  function handleEscape() {
    const visible = engineIdle && queueEmpty && phase !== 'hidden'
    if (!visible) return false
    if (phase === 'ask') {
      dismiss()
      return true
    }
    if (phase === 'followup') {
      void finishRating('')
      return true
    }
    return false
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
    finishRating,
    interceptComposerSubmit,
    handleEscape,
    syncVisibilityContext,
    getPhase: () => (engineIdle && queueEmpty ? phase : 'hidden'),
    getScore: () => score,
    destroy,
  }
}

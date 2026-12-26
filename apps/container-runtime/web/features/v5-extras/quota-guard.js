// Graceful Quota Low (<= 10%) & Quota Exhausted Pause Guard (Addendum C · supp-10 & supp-11).
// - Slim 32px `#FCF9F2` / `#FDF8F9` top-of-right-column whisper strip (non-blocking to Left A4 & live stream)
// - Calm borderless in-place `S2-D` rail pause row (`◐ 额度已用尽 上下文已完整保留…`)
// - Pure-white above-`C3` AgentRouter balance resume slot (`余额续接并继续` / `升级套餐`)
// ZERO red error modals, zero blur filters, pure DOM builders only.

import { persistAutoBalanceFallback } from './api-extras.js'
import { clearEl, dispatchWindowEvent, h, resolveDoc, resolveWin } from './dom-utils.js'

export const QUOTA_LOW_THRESHOLD_PCT = 10

export function deriveQuotaGuardStatus(config = null, usageSummary = null) {
  const limit = Math.max(
    1,
    Number(
      usageSummary?.monthlyPassTokensTotal ||
        usageSummary?.hardCapCredits ||
        config?.usage?.limit ||
        25000,
    ),
  )
  const used = Math.max(
    0,
    Number(
      usageSummary?.monthlyPassTokensUsed ??
        usageSummary?.spentCredits ??
        config?.usage?.used ??
        0,
    ),
  )
  const remaining = Math.max(0, limit - used)
  const remainingPct = Math.max(0, Math.min(100, Math.round((remaining / limit) * 1000) / 10))
  const rawStatus = String(
    usageSummary?.quotaStatus ?? usageSummary?.state ?? usageSummary?.status ?? '',
  ).toLowerCase()

  const isExplicitBlocked =
    usageSummary?.blocked === true ||
    rawStatus === 'exhausted' ||
    rawStatus === 'blocked' ||
    rawStatus === 'blocked_insufficient_credits' ||
    rawStatus === 'blocked_member_limit' ||
    rawStatus === 'blocked_hard_cap'

  const autoBalanceFallback = Boolean(config?.autoBalanceFallback)
  const sharedBalanceCny = String(config?.usage?.sharedBalanceCny ?? '0.00')
  const hasSharedBalance = Number(sharedBalanceCny) > 0
  const laneQuota =
    usageSummary?.laneQuota ??
    (config?.laneQuota?.enabled ? config.laneQuota : null)
  const workerQuotaState =
    laneQuota?.enabled !== false
      ? (laneQuota?.workerQuotaState ?? usageSummary?.workerQuotaState ?? null)
      : null

  let state = 'ok'
  if (isExplicitBlocked) {
    state = 'exhausted'
  } else if (workerQuotaState === 'reserve_only') {
    state = 'reserve_only'
  } else if (remaining <= 0 && !autoBalanceFallback) {
    state = 'exhausted'
  } else if (rawStatus === 'low' || rawStatus === 'warning' || (remaining > 0 && remainingPct <= QUOTA_LOW_THRESHOLD_PCT)) {
    state = 'low'
  }

  return {
    state, // 'ok' | 'low' | 'reserve_only' | 'exhausted'
    used,
    limit,
    remaining,
    remainingPct,
    sharedBalanceCny,
    hasSharedBalance,
    autoBalanceFallback,
    workerQuotaState,
  }
}

export function createQuotaGuardController({
  whisperHostEl = null,
  pauseRowHostEl = null,
  resumeSlotHostEl = null,
  doc = null,
  win = null,
  storage = null,
  fetchImpl = null,
  onOpenPlans = null,
  onResumeWithBalance = null,
  onShowToast = null,
} = {}) {
  let status = {
    state: 'ok',
    used: 0,
    limit: 25000,
    remaining: 25000,
    remainingPct: 100,
    sharedBalanceCny: '0.00',
    hasSharedBalance: false,
    autoBalanceFallback: true,
  }
  let lowBannerDismissed = false
  let mountedWhisperHost = whisperHostEl
  let mountedPauseHost = pauseRowHostEl
  let mountedResumeHost = resumeSlotHostEl
  let lastRenderedSig = ''

  function currentRenderSig() {
    return `${status.state}|${status.used}|${status.limit}|${status.remaining}|${status.remainingPct}|${status.sharedBalanceCny}|${status.autoBalanceFallback ? 1 : 0}|${lowBannerDismissed ? 1 : 0}`
  }

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  function openPlans() {
    if (typeof onOpenPlans === 'function') {
      onOpenPlans()
    } else {
      dispatchWindowEvent('xuzhang:open-plans', { source: 'quota-guard' }, getWin())
    }
  }

  async function enableBalanceFallbackAndResume({ triggerResume = false } = {}) {
    await persistAutoBalanceFallback(true, { storage, fetchImpl })
    status = {
      ...status,
      autoBalanceFallback: true,
      state: status.remaining <= 0 ? 'low' : status.state,
    }
    if (!triggerResume) {
      lowBannerDismissed = true
    }
    renderAll()
    const msg = triggerResume
      ? `已启用 AgentRouter 余额（¥${status.sharedBalanceCny}），正从断点无缝恢复…`
      : '已切换 AgentRouter 余额平滑续接，任务不受影响'
    onShowToast?.(msg, 'ok')
    dispatchWindowEvent(
      'xuzhang:quota-status',
      { ...status, resumedWithBalance: triggerResume },
      getWin(),
    )
    if (triggerResume) {
      dispatchWindowEvent('xuzhang:quota-resume', { sharedBalanceCny: status.sharedBalanceCny }, getWin())
      onResumeWithBalance?.(status)
    }
  }

  function renderWhisperStrip(targetEl = mountedWhisperHost) {
    const d = getDoc()
    if (!d || !targetEl) return null
    mountedWhisperHost = targetEl
    clearEl(targetEl)

    if (status.state === 'ok' || (status.state === 'low' && lowBannerDismissed)) {
      targetEl.classList?.add?.('is-hidden')
      return null
    }

    targetEl.classList?.remove?.('is-hidden')
    const isExhausted = status.state === 'exhausted'
    const isReserveOnly = status.state === 'reserve_only'
    const pctText = `${Number.isInteger(status.remainingPct) ? status.remainingPct : status.remainingPct.toFixed(1)}%`
    const leftCopy = isExhausted
      ? h('span', { text: '本月套餐额度已用尽 · 上下文已完整保留' }, [], d)
      : isReserveOnly
        ? h('span', { text: '专才推进额度已触及主顾问守护线 · 主顾问对话持续可用' }, [], d)
        : h('span', {}, [
            '本月协同额度剩余 ',
            h('strong', { text: pctText }, [], d),
            `（${status.remaining.toLocaleString('en-US')} / ${status.limit.toLocaleString('en-US')}）`,
          ], d)

    const rightControls = isExhausted
      ? [
          h('button', {
            id: 'v5x-qwb-resume-bal',
            type: 'button',
            class: 'v5x-qwb-act',
            text: `余额续接 (¥${status.sharedBalanceCny})`,
            on: { click: () => void enableBalanceFallbackAndResume({ triggerResume: true }) },
          }, [], d),
          h('span', { class: 'v5x-qwb-sep', 'aria-hidden': 'true', text: '·' }, [], d),
          h('button', {
            id: 'v5x-qwb-upgrade',
            type: 'button',
            class: 'v5x-qwb-act',
            text: '升级套餐',
            on: { click: openPlans },
          }, [], d),
        ]
      : isReserveOnly
        ? [
            h('button', {
              id: 'v5x-qwb-topup',
              type: 'button',
              class: 'v5x-qwb-act',
              text: '补充额度',
              on: { click: openPlans },
            }, [], d),
            h('span', { class: 'v5x-qwb-sep', 'aria-hidden': 'true', text: '·' }, [], d),
            h('button', {
              id: 'v5x-qwb-view-billing',
              type: 'button',
              class: 'v5x-qwb-act',
              text: '查看账单',
              on: { click: openPlans },
            }, [], d),
          ]
        : [
          h('button', {
            id: 'v5x-qwb-enable-bal',
            type: 'button',
            class: 'v5x-qwb-act',
            text: '余额续接',
            on: { click: () => void enableBalanceFallbackAndResume({ triggerResume: false }) },
          }, [], d),
          h('span', { class: 'v5x-qwb-sep', 'aria-hidden': 'true', text: '·' }, [], d),
          h('button', {
            id: 'v5x-qwb-view-plans',
            type: 'button',
            class: 'v5x-qwb-act',
            text: '查看套餐',
            on: { click: openPlans },
          }, [], d),
          h('button', {
            id: 'v5x-qwb-dismiss',
            type: 'button',
            class: 'v5x-qwb-close',
            'aria-label': '关闭提示',
            text: '×',
            on: {
              click: () => {
                lowBannerDismissed = true
                renderWhisperStrip(mountedWhisperHost)
              },
            },
          }, [], d),
        ]

    const bar = h('div', {
      id: 'v5x-quota-whisper-bar',
      class: `v5x-quota-whisper-bar${isExhausted ? ' is-exhausted' : isReserveOnly ? ' is-reserve-only' : ''}`,
      role: 'status',
      'aria-live': 'polite',
      dataset: { quotaState: status.state },
    }, [
      h('span', { class: 'v5x-qwb-l' }, [
        h('span', { class: 'v5x-qwb-dot', 'aria-hidden': 'true' }, [], d),
        leftCopy,
      ], d),
      h('span', { class: 'v5x-qwb-r' }, rightControls, d),
    ], d)

    targetEl.appendChild(bar)
    return bar
  }

  function renderS2dPauseRow(targetEl = mountedPauseHost) {
    const d = getDoc()
    if (!d || !targetEl) return null
    mountedPauseHost = targetEl
    clearEl(targetEl)

    if (status.state !== 'exhausted') {
      targetEl.classList?.add?.('is-hidden')
      return null
    }

    targetEl.classList?.remove?.('is-hidden')
    const row = h('div', {
      id: 'v5x-s2d-quota-pause-wrap',
      class: 'v5x-s2d-rail-pause-wrap',
      role: 'status',
    }, [
      h('div', { class: 'v5x-p-row is-quota-pause' }, [
        h('span', { class: 'v5x-p-glyph', 'aria-hidden': 'true' }, [
          h('span', { class: 'v5x-p-half-moon', text: '◐' }, [], d),
        ], d),
        h('div', { class: 'v5x-p-pause-body' }, [
          h('div', { class: 'v5x-p-pause-line' }, [
            h('span', { class: 'v5x-p-pause-verb', text: '额度已用尽' }, [], d),
            h('span', { text: '上下文已完整保留，补充额度或开启余额续接后点击继续。' }, [], d),
          ], d),
          h('div', { class: 'v5x-p-pause-actions' }, [
            h('button', {
              id: 'v5x-inline-resume-btn',
              type: 'button',
              class: 'v5x-p-pause-link',
              text: '使用 AgentRouter 余额继续 →',
              on: { click: () => void enableBalanceFallbackAndResume({ triggerResume: true }) },
            }, [], d),
            h('button', {
              id: 'v5x-inline-plans-btn',
              type: 'button',
              class: 'v5x-p-pause-link is-sec',
              text: '查看套餐与额度',
              on: { click: openPlans },
            }, [], d),
          ], d),
        ], d),
      ], d),
    ], d)

    targetEl.appendChild(row)
    return row
  }

  function renderAboveC3ResumeBar(targetEl = mountedResumeHost) {
    const d = getDoc()
    if (!d || !targetEl) return null
    mountedResumeHost = targetEl
    clearEl(targetEl)

    if (status.state !== 'exhausted') {
      targetEl.classList?.add?.('is-hidden')
      return null
    }

    targetEl.classList?.remove?.('is-hidden')
    const slot = h('div', {
      id: 'v5x-quota-resume-slot',
      class: 'v5x-quota-resume-slot',
      role: 'region',
      'aria-label': '额度续接恢复栏',
    }, [
      h('span', { class: 'v5x-qrs-l' }, [
        h('span', { class: 'v5x-qrs-moon', 'aria-hidden': 'true', text: '◐' }, [], d),
        h('span', { text: '当前轮次已于断点静默暂停，未丢失任何已生成内容' }, [], d),
      ], d),
      h('span', { class: 'v5x-qrs-r' }, [
        h('button', {
          id: 'v5x-dock-resume-btn',
          type: 'button',
          class: 'v5x-qrs-btn',
          text: '余额续接并继续',
          on: { click: () => void enableBalanceFallbackAndResume({ triggerResume: true }) },
        }, [], d),
        h('button', {
          id: 'v5x-dock-upgrade-btn',
          type: 'button',
          class: 'v5x-qrs-link',
          text: '升级套餐',
          on: { click: openPlans },
        }, [], d),
      ], d),
    ], d)

    targetEl.appendChild(slot)
    return slot
  }

  function renderAll() {
    lastRenderedSig = currentRenderSig()
    renderWhisperStrip(mountedWhisperHost)
    renderS2dPauseRow(mountedPauseHost)
    renderAboveC3ResumeBar(mountedResumeHost)
  }

  function setStatus(nextStatus) {
    if (!nextStatus || typeof nextStatus !== 'object') return status
    const prevState = status.state
    const limit = Math.max(1, Number(nextStatus.limit ?? status.limit ?? 25000))
    const used = Math.max(0, Number(nextStatus.used ?? status.used ?? 0))
    const remaining =
      nextStatus.remaining !== undefined
        ? Math.max(0, Number(nextStatus.remaining))
        : Math.max(0, limit - used)
    const remainingPct =
      nextStatus.remainingPct !== undefined
        ? Number(nextStatus.remainingPct)
        : Math.round((remaining / limit) * 1000) / 10
    status = {
      state:
        nextStatus.state === 'exhausted' ||
        nextStatus.state === 'reserve_only' ||
        nextStatus.state === 'low' ||
        nextStatus.state === 'ok'
          ? nextStatus.state
          : nextStatus.workerQuotaState === 'reserve_only'
            ? 'reserve_only'
            : remaining <= 0
              ? 'exhausted'
              : remainingPct <= QUOTA_LOW_THRESHOLD_PCT
                ? 'low'
                : 'ok',
      used,
      limit,
      remaining,
      remainingPct,
      sharedBalanceCny: String(nextStatus.sharedBalanceCny ?? status.sharedBalanceCny ?? '0.00'),
      hasSharedBalance: Number(nextStatus.sharedBalanceCny ?? status.sharedBalanceCny ?? 0) > 0,
      autoBalanceFallback: Boolean(
        nextStatus.autoBalanceFallback ?? status.autoBalanceFallback,
      ),
    }
    if (status.state !== prevState) {
      lowBannerDismissed = false
    }
    renderAll()
    return status
  }

  return {
    setStatus,
    getStatus: () => ({ ...status }),
    setHosts: ({ whisperHost, pauseRowHost, resumeSlotHost } = {}) => {
      const changed =
        (whisperHost !== undefined && whisperHost !== mountedWhisperHost) ||
        (pauseRowHost !== undefined && pauseRowHost !== mountedPauseHost) ||
        (resumeSlotHost !== undefined && resumeSlotHost !== mountedResumeHost)
      if (whisperHost !== undefined) mountedWhisperHost = whisperHost
      if (pauseRowHost !== undefined) mountedPauseHost = pauseRowHost
      if (resumeSlotHost !== undefined) mountedResumeHost = resumeSlotHost
      if (!changed && lastRenderedSig === currentRenderSig()) {
        return
      }
      renderAll()
    },
    renderAll,
    renderWhisperStrip,
    renderS2dPauseRow,
    renderAboveC3ResumeBar,
    enableBalanceFallbackAndResume,
  }
}

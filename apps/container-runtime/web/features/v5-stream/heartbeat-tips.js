// Component #3: Live Heartbeat Status + Honest Stall Notice + Workflow Tips.
// Active ONLY while engine is running; collapses smoothly to 0px when settled.
// When >=45s without backend progress or executor offline: stops fake spinner & shows calm honest notice.

import { createEl, getDocument } from './dom-svg.js'
import { HONEST_WAITING_COPY, STALL_THRESHOLD_MS, formatStallNoticeText } from './stream-turn-health.js'

export const BRAILLE_FRAMES = Object.freeze(['☷', '⣷', '⣯', '⣟', '⡿', '⢿', '⣻', '⣽', '⣾'])
export const BRAILLE_TICK_MS = 85
export const TIP_ROTATE_MS = 4600
export const TIP_SWAP_MS = 380

export const DEFAULT_WORKFLOW_TIPS = Object.freeze([
  '提示：随时可以直接输入补充要求，系统会自动排入队列顺延执行。',
  '提示：排队消息点「立即」可优先插队发送，点铅笔图标可退回编辑。',
  '提示：点击左侧「工程仓库 / 个人空间」可随时查阅其他文件，不会中断当前生成。',
  '提示：点击下方 Swarm 协作行可在左侧白板实时查看各位专才的推进脉络。',
  '提示：长耗时核查可放心切换浏览其他项目，完成后会在右上角静默提醒。',
])

function formatHeartbeatElapsed(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, '0')}s`
}

export function createHeartbeatTips({
  mountEl,
  doc,
  tips = DEFAULT_WORKFLOW_TIPS,
  brailleTickMs = BRAILLE_TICK_MS,
  tipRotateMs = TIP_ROTATE_MS,
  stallThresholdMs = STALL_THRESHOLD_MS,
  nowFn = () => Date.now(),
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  const tipList = Array.isArray(tips) && tips.length > 0 ? tips.slice() : DEFAULT_WORKFLOW_TIPS.slice()

  const block = createEl(d, 'div', 'v5-hb-block is-collapsed')
  block.setAttribute('aria-live', 'polite')
  block.dataset.running = 'false'
  block.dataset.stalled = 'false'

  const topRow = createEl(d, 'div', 'v5-hb-top')
  const brailleEl = createEl(d, 'span', 'v5-hb-braille', BRAILLE_FRAMES[0])
  brailleEl.setAttribute('aria-hidden', 'true')
  const msgEl = createEl(d, 'span', 'v5-hb-msg', HONEST_WAITING_COPY)
  const secEl = createEl(d, 'span', 'v5-hb-sec', '0s')
  topRow.append(brailleEl, msgEl, secEl)

  const tipRow = createEl(d, 'div', 'v5-hb-tip-row')
  const branchEl = createEl(d, 'span', 'v5-hb-branch', '└')
  branchEl.setAttribute('aria-hidden', 'true')
  const viewportEl = createEl(d, 'span', 'v5-tip-viewport')
  const slideEl = createEl(d, 'span', 'v5-tip-slide', tipList[0])
  viewportEl.appendChild(slideEl)
  tipRow.append(branchEl, viewportEl)

  block.append(topRow, tipRow)
  mountEl.appendChild(block)

  let isRunning = false
  let isStalled = false
  let isOffline = false
  let brailleIdx = 0
  let tipIdx = 0
  let startedAtMs = nowFn()
  let lastHeartbeatAtMs = null
  let activeMessage = HONEST_WAITING_COPY
  let hovered = false
  let brailleTimer = null
  let clockTimer = null
  let tipTimer = null
  let swapTimer = null

  tipRow.addEventListener('mouseenter', () => {
    hovered = true
  })
  tipRow.addEventListener('mouseleave', () => {
    hovered = false
  })

  function stopSpinTimers() {
    if (brailleTimer) {
      clearInterval(brailleTimer)
      brailleTimer = null
    }
    if (tipTimer) {
      clearInterval(tipTimer)
      tipTimer = null
    }
    if (swapTimer) {
      clearTimeout(swapTimer)
      swapTimer = null
    }
  }

  function stopTimers() {
    stopSpinTimers()
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }

  function advanceTip() {
    if (!isRunning || isStalled || hovered || tipList.length <= 1) return
    slideEl.classList.add('is-exit')
    if (swapTimer) clearTimeout(swapTimer)
    swapTimer = setTimeout(() => {
      swapTimer = null
      tipIdx = (tipIdx + 1) % tipList.length
      slideEl.classList.remove('is-exit')
      slideEl.classList.add('is-enter')
      slideEl.textContent = tipList[tipIdx]
      void slideEl.offsetHeight
      slideEl.classList.remove('is-enter')
    }, TIP_SWAP_MS)
  }

  function applyStallState(explicitStallNotice = '') {
    const now = nowFn()
    const silentRef =
      lastHeartbeatAtMs !== null ? Math.max(startedAtMs, lastHeartbeatAtMs) : startedAtMs
    const silentMs = Math.max(0, now - silentRef)
    const nextStalled = isOffline || silentMs >= stallThresholdMs
    isStalled = nextStalled

    block.dataset.stalled = nextStalled ? 'true' : 'false'
    block.classList.toggle('is-stalled', nextStalled)
    tipRow.classList.toggle('hidden', nextStalled)

    if (nextStalled) {
      stopSpinTimers()
      brailleEl.textContent = '!'
      const notice =
        explicitStallNotice ||
        formatStallNoticeText({ isOffline, silentMs, stallThresholdMs })
      if (msgEl.textContent !== notice) msgEl.textContent = notice
    } else {
      if (brailleEl.textContent === '!') {
        brailleEl.textContent = BRAILLE_FRAMES[brailleIdx % BRAILLE_FRAMES.length]
      }
      if (msgEl.textContent !== activeMessage) msgEl.textContent = activeMessage
    }
  }

  function updateClock() {
    const nextText = formatHeartbeatElapsed(nowFn() - startedAtMs)
    if (secEl.textContent !== nextText) {
      secEl.textContent = nextText
    }
    if (isRunning) applyStallState()
  }

  function startTimers() {
    if (!clockTimer) {
      clockTimer = setInterval(updateClock, 1000)
    }
    if (isStalled) {
      stopSpinTimers()
      return
    }
    if (!brailleTimer) {
      brailleTimer = setInterval(() => {
        if (!isRunning || isStalled) {
          stopSpinTimers()
          return
        }
        brailleIdx = (brailleIdx + 1) % BRAILLE_FRAMES.length
        brailleEl.textContent = BRAILLE_FRAMES[brailleIdx]
      }, brailleTickMs)
    }
    if (!tipTimer && tipList.length > 1) {
      tipTimer = setInterval(advanceTip, tipRotateMs)
    }
  }

  function update({
    running = false,
    message = '',
    startedAt = null,
    lastServerHeartbeatAtMs = null,
    executorOnline = true,
    stalled = undefined,
    stallNotice = '',
  } = {}) {
    const nextRunning = Boolean(running)
    const cleanMsg = String(message || '').trim()
    if (cleanMsg) {
      activeMessage = cleanMsg
    }
    isOffline = executorOnline === false
    lastHeartbeatAtMs =
      typeof lastServerHeartbeatAtMs === 'number' && Number.isFinite(lastServerHeartbeatAtMs)
        ? lastServerHeartbeatAtMs
        : null

    if (!nextRunning) {
      if (!isRunning) {
        if (brailleTimer || clockTimer || tipTimer || swapTimer) stopTimers()
        return
      }
      isRunning = false
      isStalled = false
      block.dataset.running = 'false'
      block.dataset.stalled = 'false'
      block.classList.add('is-collapsed')
      block.classList.remove('is-stalled')
      tipRow.classList.remove('hidden')
      stopTimers()
      return
    }

    const parsedStart =
      typeof startedAt === 'number' && Number.isFinite(startedAt)
        ? startedAt
        : typeof startedAt === 'string' && startedAt && Number.isFinite(Date.parse(startedAt))
          ? Date.parse(startedAt)
          : null

    if (!isRunning) {
      startedAtMs = parsedStart ?? nowFn()
      brailleIdx = 0
      brailleEl.textContent = BRAILLE_FRAMES[0]
      isRunning = true
      block.dataset.running = 'true'
      block.classList.remove('is-collapsed')
    } else if (parsedStart !== null && Math.abs(parsedStart - startedAtMs) >= 1000) {
      startedAtMs = parsedStart
    }

    if (stalled === true) {
      isStalled = true
      block.dataset.stalled = 'true'
      block.classList.add('is-stalled')
      tipRow.classList.add('hidden')
      stopSpinTimers()
      brailleEl.textContent = '!'
      const notice =
        stallNotice ||
        formatStallNoticeText({ isOffline, silentMs: stallThresholdMs, stallThresholdMs })
      if (msgEl.textContent !== notice) msgEl.textContent = notice
    } else {
      applyStallState(stallNotice)
    }

    const nextText = formatHeartbeatElapsed(nowFn() - startedAtMs)
    if (secEl.textContent !== nextText) secEl.textContent = nextText
    startTimers()
  }

  function destroy() {
    isRunning = false
    isStalled = false
    stopTimers()
  }

  return {
    el: block,
    update,
    advanceTip,
    getTipIndex: () => tipIdx,
    getTips: () => tipList,
    isRunning: () => isRunning,
    isStalled: () => isStalled,
    destroy,
  }
}

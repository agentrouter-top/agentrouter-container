// Component #7: A3-L1 All-Left Multi-Primitive Single-Line Live-Action Console
// (`art-swarm-hybrid.png`, `polish-12-agent-call-console.html`).
// - Strictly 1 line/row, all left-aligned, borderless #F4F2FA model/schedule tokens
// - ONLY `Swarm(...)` whole-row clickable (hover #F7F5FC + hover-only `↗`, active #F3F0FA when Left Canvas on 专家白板)
// - `TeamWork(...)`, `Agent(...)`, `Cron(...)` strictly non-clickable (cursor: default, zero hover, zero `↗`)
// - Fixed 4-row wheel-scrollable viewport (~100px) + purely informational non-clickable dynamic `↓ N more`

import { createEl, getDocument } from './dom-svg.js'

const PRIMITIVE_DISPLAY = Object.freeze({
  swarm: 'Swarm',
  teamwork: 'TeamWork',
  agent: 'Agent',
  cron: 'Cron',
})

function formatElapsedClock(startedAt, nowMs) {
  const startMs =
    typeof startedAt === 'number' && Number.isFinite(startedAt)
      ? startedAt
      : typeof startedAt === 'string' && startedAt && Number.isFinite(Date.parse(startedAt))
        ? Date.parse(startedAt)
        : null
  if (startMs === null) return ''
  const sec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, '0')}s`
}

function dotClassForTask(task, idx) {
  if (task.primitive === 'swarm') return 'd-ind'
  if (task.primitive === 'teamwork') return 'd-cya'
  if (task.primitive === 'cron') return 'd-pin'
  // Direct Agent rows alternate subtle twilight / glacier / amber dots
  return idx % 2 === 0 ? 'd-amb' : 'd-ind'
}

export function createA3Console({
  mountEl,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  onOpenSwarm = null,
  nowFn = () => Date.now(),
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  mountEl.classList.add('v5-a3-console-host', 'is-empty')

  const viewport = createEl(d, 'div', 'v5-agent-viewport is-empty')
  viewport.setAttribute('aria-label', '后台并发任务列表')

  const moreInfo = createEl(d, 'div', 'v5-fn-more-info is-done-scroll is-empty')
  moreInfo.setAttribute('aria-hidden', 'true')
  const moreArrow = createEl(d, 'span', 'v5-fn-more-info-arrow', '↓')
  const moreTxt = createEl(d, 'span', 'v5-fn-more-info-txt', '')
  moreInfo.append(moreArrow, moreTxt)

  mountEl.replaceChildren(viewport, moreInfo)

  let currentTasks = []
  let swarmActive = false
  let swarmPostCount = 0
  let clockTimer = null
  let lastRenderSig = null

  function computeTasksRenderSig(tasks, activeSwarm, posts) {
    if (tasks.length === 0) return '__empty__'
    let sig = `${activeSwarm ? '1' : '0'}|${posts}\u0001`
    for (let i = 0; i < tasks.length; i += 1) {
      const t = tasks[i]
      sig += `${t.taskId || i}|${t.primitive || ''}|${t.name || ''}|${t.model || ''}|${t.actionVerb || ''}|${t.state || ''}|${t.startedAt || ''}|${t.state === 'done' ? (t.updatedAt || '') : ''}|${t.postCount || t.swarm?.postCount || 0}\u0001`
    }
    return sig
  }

  function computeRemaining() {
    const total = currentTasks.length
    if (total <= 4) return 0
    const compact = Boolean(win && Number(win.innerWidth) > 0 && win.innerWidth <= 1340)
    const rowPitch = compact ? 22 : 25
    const scrollTop = Math.max(0, Number(viewport.scrollTop) || 0)
    const atBottom =
      Number(viewport.scrollHeight) > 0 &&
      Number(viewport.clientHeight) > 0 &&
      scrollTop + Number(viewport.clientHeight) >= Number(viewport.scrollHeight) - 2
    if (atBottom) return 0
    return Math.max(0, total - 4 - Math.round(scrollTop / rowPitch))
  }

  function updateMoreCounter() {
    if (currentTasks.length === 0) {
      if (!moreInfo.classList.contains('is-empty')) moreInfo.classList.add('is-empty')
      if (!moreInfo.classList.contains('is-done-scroll')) moreInfo.classList.add('is-done-scroll')
      if (moreInfo.dataset.remaining !== '0') moreInfo.dataset.remaining = '0'
      if (moreTxt.textContent !== '') moreTxt.textContent = ''
      return 0
    }
    if (moreInfo.classList.contains('is-empty')) moreInfo.classList.remove('is-empty')
    const remaining = computeRemaining()
    const remStr = String(remaining)
    if (moreInfo.dataset.remaining !== remStr) moreInfo.dataset.remaining = remStr
    if (remaining <= 0) {
      if (!moreInfo.classList.contains('is-done-scroll')) moreInfo.classList.add('is-done-scroll')
      if (moreTxt.textContent !== '') moreTxt.textContent = ''
    } else {
      if (moreInfo.classList.contains('is-done-scroll')) moreInfo.classList.remove('is-done-scroll')
      const nextMore = `${remaining} more`
      if (moreTxt.textContent !== nextMore) moreTxt.textContent = nextMore
    }
    return remaining
  }

  function tickClocks() {
    const now = nowFn()
    const nodes = viewport.querySelectorAll?.('[data-clock-start]') || []
    if (nodes.length === 0) {
      stopClockTimer()
      return
    }
    for (const clkEl of nodes) {
      const startIso = clkEl.dataset?.clockStart || clkEl.getAttribute?.('data-clock-start')
      if (!startIso) continue
      const nextText = formatElapsedClock(startIso, now)
      if (clkEl.textContent !== nextText) {
        clkEl.textContent = nextText
      }
    }
  }

  function stopClockTimer() {
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }

  function ensureClockTimer() {
    const hasRunningNonCron = currentTasks.some(
      (t) => t && t.primitive !== 'cron' && t.primitive !== 'swarm' && t.state !== 'done' && t.startedAt,
    )
    if (hasRunningNonCron && !clockTimer) {
      clockTimer = setInterval(tickClocks, 1000)
    } else if (!hasRunningNonCron && clockTimer) {
      stopClockTimer()
    }
  }

  function buildTaskRow(task, idx, nowMs) {
    const primitive = PRIMITIVE_DISPLAY[task.primitive] ? task.primitive : 'agent'
    const isSwarm = primitive === 'swarm'
    const isCron = primitive === 'cron'
    const labelPrefix = PRIMITIVE_DISPLAY[primitive]

    // STRICT CLICKABILITY MATRIX: ONLY Swarm(...) is a clickable <button> with hover-only `↗`!
    const row = isSwarm
      ? createEl(d, 'button', `v5-fn-row-click${swarmActive ? ' is-active' : ''}`)
      : createEl(d, 'div', 'v5-fn-row-static')

    if (isSwarm) {
      row.type = 'button'
      row.addEventListener('click', () => {
        onOpenSwarm?.(task)
      })
    }
    row.dataset.taskId = String(task.taskId || `task_${idx}`)
    row.dataset.primitive = primitive
    row.dataset.taskState = String(task.state || 'running')

    const head = createEl(d, 'span', 'v5-fn-head')
    const dot = createEl(d, 'span', `v5-fn-dot ${dotClassForTask(task, idx)}`)
    dot.setAttribute('aria-hidden', 'true')

    const call = createEl(d, 'span', 'v5-fn-call')
    call.append(
      createEl(d, 'span', 'v5-a-pre', `${labelPrefix}(`),
      createEl(d, 'span', 'v5-a-arg', task.name || task.taskId || labelPrefix),
      createEl(d, 'span', 'v5-a-pre', ')'),
    )
    head.append(dot, call)
    row.appendChild(head)

    if (isSwarm) {
      const meta = createEl(d, 'span', 'v5-fn-meta')
      const verb = task.actionVerb || (task.state === 'done' ? '已收口' : '讨论推进中')
      meta.appendChild(createEl(d, 'span', 'v5-fn-action', verb))
      const postsCount = Math.max(
        Number(task.postCount || 0) || 0,
        Number(task.swarm?.postCount || 0) || 0,
        swarmPostCount,
      )
      if (postsCount > 0) {
        meta.append(
          createEl(d, 'span', 'v5-a-sep', '·'),
          createEl(d, 'span', 'v5-fn-clk', `${postsCount} 条`),
        )
      }
      const arrow = createEl(d, 'span', 'v5-fn-hover-arrow', '↗')
      arrow.setAttribute('aria-hidden', 'true')
      row.append(meta, arrow)
      return row
    }

    if (isCron) {
      if (task.model) {
        row.appendChild(createEl(d, 'span', 'v5-a3-tok is-mono', task.model))
      }
      const statusText = task.actionVerb || (task.state === 'done' ? '持续值守' : '运行中')
      row.appendChild(createEl(d, 'span', 'v5-fn-run-ok', statusText))
      return row
    }

    // TeamWork(...) or direct Agent(...)
    if (task.model) {
      row.appendChild(createEl(d, 'span', 'v5-a3-tok', task.model))
    }

    const meta = createEl(d, 'span', 'v5-fn-meta')
    const verb =
      task.actionVerb ||
      (task.state === 'done' ? '已完成' : task.state === 'waiting' ? '等待回执中…' : '处理推进中…')
    meta.appendChild(createEl(d, 'span', 'v5-fn-action', verb))

    const clockEndMs =
      task.state === 'done' && task.updatedAt && Number.isFinite(Date.parse(task.updatedAt))
        ? Date.parse(task.updatedAt)
        : nowMs
    const clockText = formatElapsedClock(task.startedAt, clockEndMs)
    if (clockText) {
      const clk = createEl(d, 'span', 'v5-fn-clk', clockText)
      if (task.state !== 'done' && task.startedAt) {
        clk.dataset.clockStart = String(task.startedAt)
      }
      meta.append(createEl(d, 'span', 'v5-a-sep', '·'), clk)
    }
    row.appendChild(meta)
    return row
  }

  function render(tasks = [], opts = {}) {
    if (opts.swarmActive !== undefined) {
      swarmActive = Boolean(opts.swarmActive)
    }
    if (opts.swarmPostCount !== undefined && Number.isFinite(Number(opts.swarmPostCount))) {
      swarmPostCount = Math.max(0, Number(opts.swarmPostCount))
    }

    currentTasks = Array.isArray(tasks) ? tasks.filter((t) => t && typeof t === 'object') : []
    const nextSig = computeTasksRenderSig(currentTasks, swarmActive, swarmPostCount)
    if (nextSig === lastRenderSig) {
      if (currentTasks.length > 0) {
        tickClocks()
        ensureClockTimer()
      }
      return
    }
    lastRenderSig = nextSig
    viewport.replaceChildren()

    if (currentTasks.length === 0) {
      mountEl.classList.add('is-empty')
      viewport.classList.add('is-empty')
      stopClockTimer()
      updateMoreCounter()
      return
    }

    mountEl.classList.remove('is-empty')
    viewport.classList.remove('is-empty')
    const nowMs = nowFn()
    for (let i = 0; i < currentTasks.length; i += 1) {
      viewport.appendChild(buildTaskRow(currentTasks[i], i, nowMs))
    }
    updateMoreCounter()
    ensureClockTimer()
  }

  function setSwarmActive(active) {
    swarmActive = Boolean(active)
    const rows = viewport.querySelectorAll?.('.v5-fn-row-click') || []
    for (const r of rows) {
      r.classList.toggle('is-active', swarmActive)
    }
    if (lastRenderSig !== null) {
      lastRenderSig = computeTasksRenderSig(currentTasks, swarmActive, swarmPostCount)
    }
  }

  viewport.addEventListener('scroll', () => {
    updateMoreCounter()
  }, { passive: true })

  function destroy() {
    lastRenderSig = null
    stopClockTimer()
    mountEl.replaceChildren()
  }

  return {
    el: mountEl,
    viewportEl: viewport,
    moreInfoEl: moreInfo,
    render,
    setSwarmActive,
    updateMoreCounter,
    getTaskCount: () => currentTasks.length,
    destroy,
  }
}

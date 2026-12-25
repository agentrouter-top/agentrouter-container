// Atomic Design-System Element: Standalone CLI-Grade Live Tool/Step Activity Trace.
// 100% pure-data, framework-free, recipe-agnostic, strictly createElement / textContent ONLY
// (ZERO raw HTML string sinks).
//
// Features:
//   - Completely hidden when there are zero activity steps (zero visual clutter)
//   - Rolling live tool steps while active (`● 正在盘点项目目录…`, `✓ 完成 · 0.6s`)
//   - Live elapsed time + visible amber stall warning (`响应偏慢 · 已超过 20s 无新动作`)
//   - Auto-collapses to a single 1-line summary pill (`✓ 已完成 N 步 · 用时 Xs ▾`) once finished

export const DEFAULT_STALE_WARN_MS = 20_000

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

export function formatActivityDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0.0s'
  const sec = ms / 1000
  if (sec < 10) return `${sec.toFixed(1)}s`
  return `${Math.round(sec)}s`
}

/**
 * Pure selector normalizing either a full `teamBoardModel` or a standalone pure-data props object
 * `{ steps, active, lastActivityAt, startedAt, staleWarning }`.
 */
export function normalizeActivityTraceInput(input) {
  if (!input || typeof input !== 'object') {
    return {
      steps: [],
      isWorking: false,
      lastActivityAt: '',
      startedAt: '',
      staleWarning: false,
    }
  }
  const rawSteps = Array.isArray(input.nonWarnActivitySteps)
    ? input.nonWarnActivitySteps
    : Array.isArray(input.steps)
      ? input.steps.filter((s) => s && s.status !== 'warn')
      : []

  const steps = rawSteps
    .filter((s) => s && typeof s === 'object' && String(s.label || '').trim())
    .map((s, idx) => ({
      stepKey: String(s.stepKey || s.id || `step_${idx}`),
      label: String(s.label).trim(),
      status: s.status === 'done' ? 'done' : 'running',
      durationMs:
        typeof s.durationMs === 'number' && Number.isFinite(s.durationMs)
          ? Math.max(0, Math.round(s.durationMs))
          : null,
    }))

  const hasRunning =
    typeof input.hasRunningActivityStep === 'boolean'
      ? input.hasRunningActivityStep
      : steps.some((s) => s.status === 'running')

  return {
    steps,
    isWorking: Boolean(hasRunning || input.active),
    lastActivityAt: String(input.lastActivityAt || ''),
    startedAt: String(input.activityStartedAt || input.startedAt || ''),
    staleWarning: Boolean(input.staleWarning),
  }
}

/**
 * Render sleek inline CLI-transparency Live Activity Trace.
 * Accepts either a derived Team Board model OR pure data `{ steps, active, lastActivityAt, startedAt, staleWarning }`.
 */
export function renderLiveActivityTrace(
  containerEl,
  input,
  {
    expanded = false,
    nowMs = Date.now(),
    staleThresholdMs = DEFAULT_STALE_WARN_MS,
    maxVisibleRunningSteps = 6,
    onToggleExpand,
  } = {},
) {
  if (!containerEl) return false
  const data = normalizeActivityTraceInput(input)
  const steps = data.steps

  if (steps.length === 0) {
    containerEl.classList.add('hidden')
    containerEl.replaceChildren()
    return false
  }

  containerEl.classList.remove('hidden')
  containerEl.replaceChildren()

  const isWorking = data.isWorking
  const lastMs = Date.parse(data.lastActivityAt)
  const startMs = Date.parse(data.startedAt)
  const silentMs = isWorking && Number.isFinite(lastMs) ? Math.max(0, nowMs - lastMs) : 0
  const isStalled = isWorking && (data.staleWarning || silentMs >= staleThresholdMs)

  let totalDurationMs = 0
  if (Number.isFinite(startMs) && Number.isFinite(lastMs) && lastMs >= startMs) {
    totalDurationMs = Math.max(0, (isWorking ? nowMs : lastMs) - startMs)
  } else {
    for (const s of steps) {
      if (typeof s.durationMs === 'number') totalDurationMs += s.durationMs
    }
  }

  // Auto-collapsed 1-line summary pill once completed
  if (!isWorking) {
    const wrap = makeEl('div', `tb-activity-trace is-completed${expanded ? ' is-expanded' : ''}`)
    const toggleBtn = makeEl('button', 'tb-activity-summary-pill')
    toggleBtn.type = 'button'
    toggleBtn.id = 'btn-activity-trace-toggle'
    toggleBtn.setAttribute('aria-expanded', String(Boolean(expanded)))

    const check = makeEl('span', 'tb-activity-check', '✓')
    check.setAttribute('aria-hidden', 'true')
    const summaryText = makeEl(
      'span',
      'tb-activity-summary-text',
      `已完成 ${steps.length} 步 · 用时 ${formatActivityDuration(totalDurationMs)}`,
    )
    const caret = makeEl('span', 'tb-activity-caret', expanded ? '▴' : '▾')
    caret.setAttribute('aria-hidden', 'true')

    toggleBtn.append(check, summaryText, caret)
    toggleBtn.addEventListener('click', () => {
      onToggleExpand?.(!expanded)
    })
    wrap.appendChild(toggleBtn)

    if (expanded) {
      const list = makeEl('div', 'tb-activity-step-list is-collapsed-detail')
      for (const step of steps) {
        const row = makeEl('div', 'tb-activity-step-row is-done')
        row.append(
          makeEl('span', 'tb-activity-step-icon is-done', '✓'),
          makeEl('span', 'tb-activity-step-label', step.label),
          makeEl(
            'span',
            'tb-activity-step-dur',
            typeof step.durationMs === 'number'
              ? `完成 · ${formatActivityDuration(step.durationMs)}`
              : '已完成',
          ),
        )
        list.appendChild(row)
      }
      wrap.appendChild(list)
    }

    containerEl.appendChild(wrap)
    return true
  }

  // Active live rolling trace card
  const card = makeEl('div', `tb-activity-trace is-running${isStalled ? ' is-stalled' : ''}`)
  card.id = 'live-activity-trace-card'

  const head = makeEl('div', 'tb-activity-head')
  const pulse = makeEl('span', `tb-activity-pulse${isStalled ? ' is-amber' : ' is-green'}`)
  pulse.setAttribute('aria-hidden', 'true')

  const latestStep = steps[steps.length - 1]
  const silentSec = Math.max(Math.round(staleThresholdMs / 1000), Math.floor(silentMs / 1000))
  const headlineText = isStalled
    ? `响应偏慢 · 已超过 ${silentSec}s 无新动作`
    : latestStep?.label || '正在处理中…'

  const headTitle = makeEl('span', 'tb-activity-headline', headlineText)
  const headMeta = makeEl(
    'span',
    'tb-activity-meta',
    `${steps.length} 步 · 已用时 ${formatActivityDuration(totalDurationMs)}`,
  )
  head.append(pulse, headTitle, headMeta)
  card.appendChild(head)

  const list = makeEl('div', 'tb-activity-step-list')
  const visibleSteps = steps.slice(-Math.max(1, maxVisibleRunningSteps))
  for (const step of visibleSteps) {
    const isDone = step.status === 'done'
    const row = makeEl('div', `tb-activity-step-row ${isDone ? 'is-done' : 'is-running'}`)
    const icon = makeEl(
      'span',
      `tb-activity-step-icon ${isDone ? 'is-done' : 'is-running'}`,
      isDone ? '✓' : '●',
    )
    icon.setAttribute('aria-hidden', 'true')
    const labelEl = makeEl('span', 'tb-activity-step-label', step.label)
    const durEl = makeEl(
      'span',
      'tb-activity-step-dur',
      isDone
        ? typeof step.durationMs === 'number'
          ? `✓ 完成 · ${formatActivityDuration(step.durationMs)}`
          : '✓ 完成'
        : '进行中…',
    )
    row.append(icon, labelEl, durEl)
    list.appendChild(row)
  }

  card.appendChild(list)
  containerEl.appendChild(card)
  return true
}

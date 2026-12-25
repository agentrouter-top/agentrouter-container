import { formatCliDuration } from './cli-activity-stream.js'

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
      kind: s.kind,
      startedAt: s.startedAt,
      status: s.status === 'failed' ? 'failed' : s.status === 'done' ? 'done' : 'running',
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
    liveTraces.delete(containerEl)
    containerEl.classList.add('hidden')
    containerEl.replaceChildren()
    return false
  }

  containerEl.classList.remove('hidden')
  containerEl.replaceChildren()

  const isWorking = data.isWorking
  const lastMs = Date.parse(data.lastActivityAt)
  const startMs = Date.parse(data.startedAt)
  liveTraces.delete(containerEl)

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

    const failed = steps.filter((step) => step.status === 'failed').length
    const check = makeEl('span', failed ? 'cli-error' : 'tb-activity-check', failed ? '!' : '✓')
    check.setAttribute('aria-hidden', 'true')
    const summaryText = makeEl(
      'span',
      'tb-activity-summary-text',
      `已完成 ${steps.length - failed} 步${failed ? " · 失败 " + failed + " 步" : ""} · 用时 ${formatActivityDuration(totalDurationMs)}`,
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
        const error = step.status === 'failed'
        const row = makeEl('div', 'tb-activity-step-row ' + (error ? 'cli-error' : 'is-done'))
        row.append(
          makeEl('span', 'tb-activity-step-icon', error ? '!' : '✓'),
          makeEl('span', 'tb-activity-step-label', step.label),
          makeEl(
            'span',
            'tb-activity-step-dur',
            error ? '失败' : typeof step.durationMs === 'number'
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

  // Only the current operation owns the live headline. CLI history lives in the feed.
  const card = makeEl('div', 'tb-activity-trace is-running')
  card.id = 'live-activity-trace-card'
  const latest = steps.findLast((step) => step.status === 'running')
  const list = makeEl('div', 'tb-activity-step-list')
  for (const step of steps.slice(-maxVisibleRunningSteps)) {
    if (step.kind || step.status !== 'done') continue
    const row = makeEl('div', 'tb-activity-step-row is-done')
    const duration = step.durationMs == null ? '' : ' · ' + formatActivityDuration(step.durationMs)
    row.append(
      makeEl('span', 'tb-activity-step-label', step.label),
      makeEl('span', 'tb-activity-step-dur', '✓ 完成' + duration),
    )
    list.appendChild(row)
  }
  if (list.childNodes.length) card.appendChild(list)

  const head = makeEl('div', 'tb-activity-head')
  const spinner = makeEl('span', 'cli-spinner', '⣻ ')
  spinner.setAttribute('aria-hidden', 'true')
  const label = latest?.label || '正在处理中…'
  const headline = makeEl('span', 'tb-activity-headline', label)
  const elapsed = makeEl('span', 'tb-activity-elapsed cli-elapsed-sec', '0s')
  head.append(spinner, headline, elapsed)
  card.appendChild(head)
  containerEl.appendChild(card)
  const currentStart = Date.parse(latest?.startedAt)
  liveTraces.set(containerEl, {
    card, headline, elapsed, label, lastMs, staleWarning: data.staleWarning,
    startMs: Number.isFinite(currentStart) ? currentStart : Number.isFinite(startMs) ? startMs : nowMs,
  })
  tickLiveActivityElapsed(containerEl, { nowMs, staleThresholdMs })
  return true
}

const liveTraces = new WeakMap()

export function tickLiveActivityElapsed(
  containerEl,
  { nowMs = Date.now(), staleThresholdMs = DEFAULT_STALE_WARN_MS } = {},
) {
  const live = liveTraces.get(containerEl)
  if (!live) return
  const { card, elapsed, headline, label, startMs, lastMs, staleWarning } = live
  const value = formatCliDuration(Math.max(0, nowMs - startMs))
  // Assigning element.textContent would replace its Text child on every tick.
  const text = elapsed.firstChild || elapsed
  if (text.textContent !== value) text.textContent = value
  const stalled = staleWarning || nowMs - (Number.isFinite(lastMs) ? lastMs : startMs) >= staleThresholdMs
  if (card.classList.contains('is-stalled') === stalled) return
  card.classList.toggle('is-stalled', stalled)
  const title = stalled ? '响应偏慢 · 已超过 ' + Math.floor(staleThresholdMs / 1000) + 's 无新动作' : label
  const message = headline.firstChild || headline
  message.textContent = title
}

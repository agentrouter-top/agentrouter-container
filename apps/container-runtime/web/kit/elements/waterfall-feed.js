import { INTERNAL_TELEMETRY_TASK_TYPES } from './cli-activity/sanitize-and-format.js'
import { createCliDisclosure, decodeCliActivity, groupCliActivity } from './cli-activity-stream.js'

// Atomic Design-System Element: Reusable Borderless CLI Waterfall Stream (`web/kit/elements/waterfall-feed.js`).
// 100% pure-data, framework-free, recipe-agnostic, strictly createElement / textContent ONLY
// (ZERO raw HTML string sinks).
//
// Variants:
//   - 'cli-waterfall' (default): CLI-inspired left-aligned prompt anchors (`›`), completely
//     borderless & shadowless multi-beat AI stream, speaker-grouped headers, interleaved inline
//     action beats, sharp hairline tables / flat left-accent callouts, and rapid progressive reveal
//     on brand-new live messages (0 delay on history + respects prefers-reduced-motion).
//   - 'editorial-cards': Classic porcelain card bubbles & right-aligned customer messages.

export const WATERFALL_VARIANTS = Object.freeze({
  CLI_WATERFALL: 'cli-waterfall',
  EDITORIAL_CARDS: 'editorial-cards',
})

export const DEFAULT_WATERFALL_VARIANT = WATERFALL_VARIANTS.CLI_WATERFALL
export const DEFAULT_REVEAL_STEP_MS = 45
export const DEFAULT_MAX_REVEAL_DELAY_MS = 420
export const DEFAULT_MAX_ACTION_CLUSTER = 5

const VALID_VARIANTS = new Set(Object.values(WATERFALL_VARIANTS))

const ACTION_EVENT_KINDS = new Set([
  'cli_thought',
  'cli_action',
  'tool_activity',
  'team_activity',
  'agent_handoff',
  'agent_challenge',
  'swarm_board_post',
  'file_updated',
])

function getDoc(doc) {
  return doc || (typeof document !== 'undefined' ? document : null)
}

function makeEl(doc, tag, className, text) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function truncateText(text, maxChars = 96) {
  const chars = Array.from(String(text || '').trim())
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(4, maxChars - 1)).join('').trimEnd()}…`
}

export function normalizeWaterfallVariant(variant) {
  const raw = String(variant || '').trim().toLowerCase()
  return VALID_VARIANTS.has(raw) ? raw : DEFAULT_WATERFALL_VARIANT
}

/**
 * Apply or switch the Waterfall Stream variant on any feed root (e.g. `#timeline`).
 */
export function applyWaterfallVariant(containerEl, variant = DEFAULT_WATERFALL_VARIANT) {
  const resolved = normalizeWaterfallVariant(variant)
  if (!containerEl) return resolved
  containerEl.classList.add('wf-feed')
  containerEl.classList.toggle(
    'wf-variant-cli-waterfall',
    resolved === WATERFALL_VARIANTS.CLI_WATERFALL,
  )
  containerEl.classList.toggle(
    'wf-variant-editorial-cards',
    resolved === WATERFALL_VARIANTS.EDITORIAL_CARDS,
  )
  if (containerEl.dataset) {
    containerEl.dataset.waterfallVariant = resolved
  }
  containerEl.setAttribute?.('data-waterfall-variant', resolved)
  return resolved
}

export function prefersReducedMotion(win = typeof window !== 'undefined' ? window : null) {
  try {
    return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
  } catch {
    return false
  }
}

export function formatCompactDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  const sec = ms / 1000
  if (sec < 10) return `${sec.toFixed(1)}s`
  return `${Math.round(sec)}s`
}

/**
 * Canonical speaker key for consecutive multi-beat header grouping.
 * Returns null for customer / non-grouped items so a new prompt always resets grouping.
 */
export function buildWaterfallSpeakerKey({ role = '', lane = '', actorId = '', senderName = '' } = {}) {
  if (role !== 'agent' && role !== 'system') return null
  const normRole = String(role || '').trim().toLowerCase()
  const normLane = String(lane || '').trim().toLowerCase()
  const normName = String(senderName || actorId || '').trim().toLowerCase()
  return `${normRole}:${normLane}:${normName}`
}

export function isInlineActionEventKind(kind) {
  return ACTION_EVENT_KINDS.has(String(kind || ''))
}

function defaultSanitize(raw) {
  if (raw === null || raw === undefined) return ''
  return String(raw).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
}

const TONE_ICONS = Object.freeze({ done: '✓', warn: '⚠', handoff: '⚡', challenge: '↻', file: '↳', running: '●' })

function makeToolBeat({ id, seq, dedupKey, label, status, durText }) {
  const tone = status === 'done' ? 'done' : status === 'warn' ? 'warn' : 'running'
  return {
    id,
    seq,
    kind: 'tool_activity',
    isToolActivity: true,
    dedupKey,
    tone,
    icon: TONE_ICONS[tone],
    label: label.replace(/[…]+$/, status === 'running' ? '…' : ''),
    detail: '',
    metaText: durText || (status === 'running' ? '进行中' : ''),
    status,
    fileId: null,
  }
}

export function extractInlineActionBeat(
  evt,
  { sanitizeText = defaultSanitize, resolveRoleLabel = null, fileNameMap = null } = {},
) {
  if (!evt || typeof evt !== 'object') return null
  const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
  const kind = String(payload.kind || '')
  if (!isInlineActionEventKind(kind)) return null

  const clean = (raw, maxChars = 92) => truncateText(sanitizeText(raw || ''), maxChars)
  const roleLabel = (role, explicit) => {
    if (explicit && String(explicit).trim()) return clean(explicit, 28)
    const resolved = typeof resolveRoleLabel === 'function' ? resolveRoleLabel(role) : null
    return clean(resolved || role || '协作专员', 28) || '协作专员'
  }

  const seq = Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : null
  const baseId = String(evt.id || (seq !== null ? `act_seq_${seq}` : `act_${kind}`))

  const cli = decodeCliActivity(evt, sanitizeText === defaultSanitize ? undefined : sanitizeText)
  if (cli) return { ...cli, id: baseId, seq }

  if (kind === 'tool_activity') {
    const step = payload.step && typeof payload.step === 'object' ? payload.step : payload
    const rawLabel = clean(step.label || step.summary || '', 96)
    if (!rawLabel) return null
    const status = step.status === 'done' ? 'done' : step.status === 'warn' ? 'warn' : 'running'
    return makeToolBeat({
      id: baseId,
      seq,
      dedupKey: `tool:${String(step.stepKey || baseId)}`,
      label: rawLabel,
      status,
      durText: status === 'done' ? formatCompactDuration(step.durationMs) : '',
    })
  }

  if (kind === 'team_activity' && payload.taskType === 'tool_activity') {
    const rawSummary = clean(payload.summary || '', 110)
    if (!rawSummary) return null
    const isWarn = payload.targetSection === 'stale_warning' || rawSummary.includes('响应偏慢')
    const durMatch = rawSummary.match(/\s*✓\s*完成\s*·\s*(\d+(?:\.\d+)?)s\s*$/)
    const stripped = durMatch ? rawSummary.slice(0, durMatch.index).trim() : rawSummary
    return makeToolBeat({
      id: baseId,
      seq,
      dedupKey: `tool:${String(payload.dispatchId || baseId)}`,
      label: stripped,
      status: isWarn ? 'warn' : payload.status === 'done' ? 'done' : 'running',
      durText: durMatch ? `${durMatch[1]}s` : '',
    })
  }

  if (kind === 'team_activity') {
    if (INTERNAL_TELEMETRY_TASK_TYPES.has(payload.taskType)) return null
    const who = roleLabel(payload.agentRole, payload.agentLabel)
    const summary = clean(payload.summary || payload.targetSection || '', 88)
    if (!summary) return null
    const rawStatus = String(payload.status || 'working').toLowerCase()
    const isDone = rawStatus === 'done' || rawStatus === 'completed'
    const isWarn = rawStatus === 'rejected' || rawStatus === 'error'
    const tone = isDone ? 'done' : isWarn ? 'challenge' : 'running'
    return {
      id: baseId,
      seq,
      kind: 'team_activity',
      isToolActivity: false,
      dedupKey: `ta:${payload.agentRole || who}:${payload.dispatchId || baseId}`,
      tone,
      icon: TONE_ICONS[tone],
      label: who,
      detail: summary,
      metaText: isDone ? '已完成' : isWarn ? '待修订' : '处理中',
      status: isDone ? 'done' : isWarn ? 'warn' : 'running',
      fileId: payload.targetFileId || null,
    }
  }

  if (kind === 'agent_handoff') {
    const fromLbl = roleLabel(payload.fromRole, payload.fromLabel)
    const toLbl = roleLabel(payload.toRole, payload.toLabel)
    const reason = clean(payload.reason || payload.targetSection || '', 82)
    return {
      id: baseId,
      seq,
      kind: 'agent_handoff',
      isToolActivity: false,
      dedupKey: `handoff:${baseId}`,
      tone: 'handoff',
      icon: '⚡',
      label: `后台专才交接 · ${fromLbl} → ${toLbl}`,
      detail: reason,
      metaText: '',
      status: 'done',
      fileId:
        Array.isArray(payload.artifactIds) && payload.artifactIds.length > 0
          ? payload.artifactIds[0]
          : null,
    }
  }

  if (kind === 'agent_challenge') {
    const challenger = roleLabel(payload.challengerRole, payload.challengerLabel)
    const target = roleLabel(payload.targetRole, payload.targetLabel)
    const outcome = String(payload.outcome || '').toLowerCase()
    const isVerified = outcome === 'verified' || outcome === 'resolved'
    const summary = clean(payload.issueSummary || payload.rewriteInstruction || '', 84)
    return {
      id: baseId,
      seq,
      kind: 'agent_challenge',
      isToolActivity: false,
      dedupKey: `challenge:${baseId}`,
      tone: isVerified ? 'done' : 'challenge',
      icon: isVerified ? '✓' : '↻',
      label: isVerified ? `${challenger} 复核通过` : `${challenger} → ${target}`,
      detail: summary || (isVerified ? '核验项全部通过' : '提出修订建议'),
      metaText: isVerified ? '已通过' : '修订中',
      status: isVerified ? 'done' : 'warn',
      fileId: payload.targetFileId || null,
    }
  }

  if (kind === 'swarm_board_post') {
    const post = payload.post && typeof payload.post === 'object' ? payload.post : payload
    const fromLbl = roleLabel(post.fromAgent, post.fromLabel)
    const toList = Array.isArray(post.toLabels) && post.toLabels.length > 0
      ? post.toLabels
      : Array.isArray(post.toAgents)
        ? post.toAgents.map((a) => roleLabel(a, null))
        : []
    const tag = String(post.tag || 'update').toLowerCase()
    const summary = clean(post.summary || '', 88)
    if (!summary) return null
    const tone =
      tag === 'handoff'
        ? 'handoff'
        : tag === 'challenge'
          ? 'challenge'
          : tag === 'verified' || tag === 'done' || tag === 'fix'
            ? 'done'
            : 'running'
    const icon =
      tone === 'handoff' ? '⚡' : tone === 'challenge' ? '↻' : tone === 'done' ? '✓' : '●'
    const route = toList.length > 0 ? `${fromLbl} → ${clean(toList[0], 24)}` : fromLbl
    return {
      id: baseId,
      seq,
      kind: 'swarm_board_post',
      isToolActivity: false,
      dedupKey: `swarm:${String(post.id || post.seq || baseId)}`,
      tone,
      icon,
      label: route,
      detail: summary,
      metaText: tag === 'handoff' ? '交接' : tag === 'challenge' ? '复核' : tag === 'done' ? '完工' : '',
      status: tone === 'running' ? 'running' : 'done',
      fileId: null,
    }
  }

  if (kind === 'file_updated') {
    const mappedName =
      (payload.fileId && fileNameMap?.get?.(payload.fileId)) || payload.filename || ''
    const cleanName = clean(mappedName.replace(/\.(?:md|markdown)$/i, ''), 56)
    if (!cleanName) return null
    const ver = payload.version ? ` ${clean(payload.version, 16)}` : ''
    return {
      id: baseId,
      seq,
      kind: 'file_updated',
      isToolActivity: false,
      dedupKey: `file:${payload.fileId || cleanName}:${ver}`,
      tone: 'file',
      icon: '↳',
      label: `已更新文稿 · ${cleanName}${ver}`,
      detail: clean(payload.summary || '', 64),
      metaText: '',
      status: 'done',
      fileId: payload.fileId || null,
    }
  }

  return null
}

/**
 * Deduplicate sequential updates sharing the same `dedupKey` (e.g. a running tool step
 * transitioning to done) while keeping natural chronological order.
 */
export function coalesceInlineActionBeats(beats) {
  if (!Array.isArray(beats) || beats.length === 0) return []
  const order = []
  const byKey = new Map()
  for (const beat of beats) {
    if (!beat || !beat.label) continue
    const key = beat.dedupKey || beat.id
    if (byKey.has(key)) {
      byKey.set(key, { ...byKey.get(key), ...beat })
    } else {
      order.push(key)
      byKey.set(key, beat)
    }
  }
  return order.map((key) => byKey.get(key))
}

/**
 * Render one compact muted monospace-accented inline action beat row.
 */
export function createWaterfallActionBeat(
  beat,
  { isNew = false, onOpenFile = null, doc } = {},
) {
  const d = getDoc(doc)
  if (!d || !beat) return null

  if (beat.kind === 'cli_action' || beat.kind === 'cli_thought') {
    return createCliDisclosure([beat], d)
  }

  const tone = beat.tone || 'done'
  const row = makeEl(
    d,
    'div',
    `wf-action-beat is-tone-${tone}${isNew ? ' is-new-beat' : ''}`,
  )
  row.dataset.actionKind = String(beat.kind || 'action')
  row.dataset.actionStatus = String(beat.status || tone)
  if (beat.seq !== null && beat.seq !== undefined) {
    row.dataset.eventSeq = String(beat.seq)
  }

  const icon = makeEl(d, 'span', `wf-action-icon is-tone-${tone}`, beat.icon || '✓')
  icon.setAttribute('aria-hidden', 'true')
  row.appendChild(icon)

  const label = makeEl(d, 'span', 'wf-action-label', beat.label)
  row.appendChild(label)

  if (beat.detail) {
    const sep = makeEl(d, 'span', 'wf-action-sep', '·')
    sep.setAttribute('aria-hidden', 'true')
    const detail = makeEl(d, 'span', 'wf-action-detail', beat.detail)
    row.append(sep, detail)
  }

  if (beat.metaText) {
    const meta = makeEl(d, 'span', 'wf-action-meta', `· ${beat.metaText}`)
    row.appendChild(meta)
  }

  if (beat.fileId && typeof onOpenFile === 'function') {
    const jump = makeEl(d, 'button', 'wf-action-jump', '查看 ↗')
    jump.type = 'button'
    jump.addEventListener('click', () => onOpenFile(beat.fileId, beat))
    row.appendChild(jump)
  }

  return row
}

/**
 * Render a cohesive interleaved vertical action beat stack (`.wf-action-group`).
 * Automatically folds long bursts (> `maxVisible`) behind a lightweight toggle pill.
 */
export function createWaterfallActionGroup(
  beats,
  {
    maxVisible = DEFAULT_MAX_ACTION_CLUSTER,
    isNew = false,
    onOpenFile = null,
    doc,
  } = {},
) {
  const d = getDoc(doc)
  const normalized = coalesceInlineActionBeats(beats)
  if (!d || normalized.length === 0) return null

  const group = makeEl(d, 'div', `wf-action-group${isNew ? ' is-new-group' : ''}`)
  group.setAttribute('role', 'status')
  group.dataset.actionCount = String(normalized.length)

  const cap = Math.max(1, Number(maxVisible) || DEFAULT_MAX_ACTION_CLUSTER)
  const rows = groupCliActivity(normalized)
  const hiddenCount = Math.max(0, rows.length - cap)
  const visibleBeats = hiddenCount > 0 ? rows.slice(-cap) : rows
  const collapsedBeats = hiddenCount > 0 ? rows.slice(0, hiddenCount) : []

  const renderRow = (items, reveal) => items.length > 1
    ? createCliDisclosure(items, d)
    : createWaterfallActionBeat(items[0], { isNew: reveal, onOpenFile, doc: d })

  if (hiddenCount > 0) {
    let expanded = false
    const hiddenWrap = makeEl(d, 'div', 'wf-action-collapsed hidden')
    for (const beat of collapsedBeats) {
      const node = renderRow(beat, false)
      if (node) hiddenWrap.appendChild(node)
    }

    const toggleBtn = makeEl(
      d,
      'button',
      'wf-action-overflow-btn',
      `展开前 ${hiddenCount} 条执行轨迹 ▾`,
    )
    toggleBtn.type = 'button'
    toggleBtn.setAttribute('aria-expanded', 'false')
    toggleBtn.addEventListener('click', () => {
      expanded = !expanded
      hiddenWrap.classList.toggle('hidden', !expanded)
      toggleBtn.setAttribute('aria-expanded', String(expanded))
      toggleBtn.textContent = expanded
        ? `收起前 ${hiddenCount} 条执行轨迹 ▴`
        : `展开前 ${hiddenCount} 条执行轨迹 ▾`
    })

    group.append(toggleBtn, hiddenWrap)
  }

  for (const beat of visibleBeats) {
    const node = renderRow(beat, isNew)
    if (node) group.appendChild(node)
  }

  return group
}

/**
 * Render understated speaker header (`.event-sender-row.wf-beat-header`).
 * Preserves `.event-sender-row` + `.event-sender-name` for 100% backward compatibility.
 */
export function createWaterfallMetaHeader({
  role = 'agent',
  lane = 'frontdesk',
  senderName = '',
  timeText = '',
  isContinuation = false,
  doc,
} = {}) {
  const d = getDoc(doc)
  if (!d) return null

  const header = makeEl(
    d,
    'div',
    `event-sender-row wf-beat-header${isContinuation ? ' is-continuation' : ''}`,
  )
  if (role === 'agent' && lane === 'frontdesk' && (!senderName || senderName === '专属顾问')) {
    header.classList.add('is-frontdesk-default')
  }
  if (isContinuation) {
    header.dataset.beatContinuation = 'true'
  }

  if (role === 'agent' || role === 'system') {
    const glyphChar = role === 'system' ? '◦' : lane === 'worker' ? '◈' : '✦'
    const glyph = makeEl(d, 'span', 'wf-role-glyph', glyphChar)
    glyph.setAttribute('aria-hidden', 'true')
    header.appendChild(glyph)
  }

  const nameEl = makeEl(d, 'span', 'event-sender-name', senderName)
  header.appendChild(nameEl)

  if (timeText) {
    const dot = makeEl(d, 'span', 'wf-meta-dot', '·')
    dot.setAttribute('aria-hidden', 'true')
    const timeEl = makeEl(d, 'span', 'wf-beat-time', timeText)
    header.append(dot, timeEl)
  }

  return header
}

/**
 * Create the CLI-inspired user prompt anchor structure inside a `.msg-bubble` container.
 * Returns `{ bubbleEl, bodyEl }` so callers render formatted text & attachments into `bodyEl`
 * while preserving `.msg-bubble` for full backward compatibility and variant switching!
 */
export function createWaterfallMessageContainer({
  role = 'agent',
  lane = 'frontdesk',
  timeText = '',
  doc,
} = {}) {
  const d = getDoc(doc)
  if (!d) return { bubbleEl: null, bodyEl: null }

  const bubbleEl = makeEl(
    d,
    'div',
    role === 'customer'
      ? 'msg-bubble wf-user-prompt'
      : role === 'agent'
        ? `msg-bubble wf-agent-stream${lane === 'worker' ? ' is-worker-beat' : ''}`
        : 'msg-bubble wf-system-note',
  )

  if (role === 'customer') {
    const chevron = makeEl(d, 'span', 'wf-prompt-chevron', '›')
    chevron.setAttribute('aria-hidden', 'true')
    const bodyEl = makeEl(d, 'div', 'wf-prompt-body')
    bubbleEl.append(chevron, bodyEl)
    if (timeText) {
      const timeEl = makeEl(d, 'span', 'wf-prompt-time', timeText)
      bubbleEl.appendChild(timeEl)
    }
    return { bubbleEl, bodyEl }
  }

  return { bubbleEl, bodyEl: bubbleEl }
}

/**
 * Render lightweight clickable option pills/cards flowing naturally at the bottom of a beat.
 */
export function createWaterfallOptionStrip({
  items = [],
  onSelect = null,
  className = '',
  ariaLabel = '快捷选项',
  doc,
} = {}) {
  const d = getDoc(doc)
  const list = Array.isArray(items)
    ? items.filter((item) => item && (item.label || item.heading || item.text))
    : []
  if (!d || list.length === 0) return null

  const strip = makeEl(d, 'div', `wf-option-strip${className ? ` ${className}` : ''}`)
  strip.setAttribute('role', 'group')
  strip.setAttribute('aria-label', ariaLabel)

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    const btn = makeEl(d, 'button', 'wf-option-pill')
    btn.type = 'button'
    if (item.id) btn.id = String(item.id)
    if (item.prompt) btn.dataset.optionPrompt = String(item.prompt)
    if (item.disabled) btn.disabled = true

    if (item.tag) {
      btn.appendChild(makeEl(d, 'span', 'wf-option-tag', item.tag))
    }

    const copyWrap = makeEl(d, 'span', 'wf-option-copy')
    copyWrap.appendChild(
      makeEl(d, 'span', 'wf-option-label', item.label || item.heading || item.text),
    )
    if (item.description) {
      copyWrap.appendChild(makeEl(d, 'span', 'wf-option-desc', item.description))
    }
    btn.appendChild(copyWrap)

    const arrow = makeEl(d, 'span', 'wf-option-arrow', '→')
    arrow.setAttribute('aria-hidden', 'true')
    btn.appendChild(arrow)

    btn.addEventListener('click', () => {
      if (typeof item.onClick === 'function') item.onClick(item)
      else onSelect?.(item)
    })

    strip.appendChild(btn)
  }

  return strip
}

/**
 * Smooth progressive waterfall reveal for brand-new live Agent messages ONLY.
 * Historical messages (`isNew === false`) and reduced-motion users render instantly with 0 delay.
 */
export function applyWaterfallProgressiveReveal(
  contentEl,
  {
    isNew = false,
    stepMs = DEFAULT_REVEAL_STEP_MS,
    maxTotalDelayMs = DEFAULT_MAX_REVEAL_DELAY_MS,
    reducedMotion,
    win,
  } = {},
) {
  if (!contentEl || !isNew) {
    return { animatedCount: 0, stepMs: 0, skippedReason: isNew ? 'no-container' : 'history' }
  }
  const isReduced =
    typeof reducedMotion === 'boolean' ? reducedMotion : prefersReducedMotion(win)
  if (isReduced) {
    return { animatedCount: 0, stepMs: 0, skippedReason: 'reduced-motion' }
  }

  const blocks = Array.from(contentEl.children || []).filter(
    (node) => node && node.nodeType === 1,
  )
  if (blocks.length === 0) {
    return { animatedCount: 0, stepMs: 0, skippedReason: 'empty' }
  }

  const resolvedStep = Math.max(20, Math.min(80, Number(stepMs) || DEFAULT_REVEAL_STEP_MS))
  const resolvedCap = Math.max(resolvedStep, Number(maxTotalDelayMs) || DEFAULT_MAX_REVEAL_DELAY_MS)

  contentEl.classList.add('wf-progressive-reveal')
  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx]
    const delayMs = Math.min(idx * resolvedStep, resolvedCap)
    block.classList.add('wf-reveal-block')
    block.style?.setProperty?.('--wf-beat-delay', `${delayMs}ms`)
    if (block.dataset) {
      block.dataset.wfRevealIndex = String(idx)
      block.dataset.wfRevealDelayMs = String(delayMs)
    }
  }

  return { animatedCount: blocks.length, stepMs: resolvedStep, skippedReason: null }
}

function defaultRenderPlainBlocks(containerEl, text, doc) {
  const paragraphs = String(text || '')
    .split(/\r?\n\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean)
  for (const para of paragraphs) {
    containerEl.appendChild(makeEl(doc, 'div', 'msg-para', para))
  }
}

/**
 * Standalone, themeable Atomic Waterfall Stream Element.
 * Accepts pure data items (`prompt`, `action`, `beat`) and renders a complete switchable stream
 * (`variant: 'cli-waterfall' | 'editorial-cards'`).
 */
export function createWaterfallFeed({
  items = [],
  variant = DEFAULT_WATERFALL_VARIANT,
  id = '',
  className = '',
  ariaLabel = '对话瀑布流',
  renderContent = null,
  onSelectOption = null,
  onOpenFile = null,
  revealStepMs = DEFAULT_REVEAL_STEP_MS,
  reducedMotion,
  doc,
} = {}) {
  const d = getDoc(doc)
  if (!d) return null

  const root = makeEl(d, 'div', `timeline${className ? ` ${className}` : ''}`)
  if (id) root.id = String(id)
  if (ariaLabel) root.setAttribute('aria-label', ariaLabel)
  applyWaterfallVariant(root, variant)

  const list = Array.isArray(items) ? items.filter(Boolean) : []
  let pendingActions = []
  let lastSpeakerKey = null

  const flushActions = () => {
    if (pendingActions.length === 0) return
    const hasNew = pendingActions.some((a) => Boolean(a.isNew))
    const groupEl = createWaterfallActionGroup(pendingActions, {
      isNew: hasNew,
      onOpenFile,
      doc: d,
    })
    if (groupEl) root.appendChild(groupEl)
    pendingActions = []
  }

  for (const item of list) {
    if (item.type === 'action' || isInlineActionEventKind(item.payload?.kind || item.kind)) {
      const tone =
        item.tone ||
        (item.status === 'done'
          ? 'done'
          : item.status === 'handoff'
            ? 'handoff'
            : item.status === 'warn'
              ? 'warn'
              : 'running')
      const normalized =
        item.label && item.tone
          ? item
          : extractInlineActionBeat(item) || {
              id: item.id || `act_${pendingActions.length}`,
              kind: item.kind || 'tool_activity',
              dedupKey: item.dedupKey || item.stepKey || item.id,
              tone,
              icon: item.icon || TONE_ICONS[tone] || '●',
              label: String(item.label || item.text || ''),
              detail: String(item.detail || ''),
              metaText: item.metaText || formatCompactDuration(item.durationMs) || '',
              status: item.status || 'done',
              fileId: item.fileId || null,
              isNew: Boolean(item.isNew),
            }
      if (normalized && normalized.label) pendingActions.push(normalized)
      continue
    }

    flushActions()

    const role = item.type === 'prompt' ? 'customer' : item.role || 'agent'
    const lane = item.lane || (role === 'agent' ? 'frontdesk' : role)
    const senderName =
      item.senderName ||
      (role === 'customer' ? '我' : lane === 'worker' ? '协作团队' : '专属顾问')
    const timeText = item.time || item.timeText || ''
    const speakerKey = buildWaterfallSpeakerKey({ role, lane, actorId: item.actorId, senderName })
    const isContinuation = Boolean(speakerKey && speakerKey === lastSpeakerKey)
    lastSpeakerKey = speakerKey

    const isNewLive = Boolean(item.isNew)
    const row = makeEl(
      d,
      'div',
      `event-row role-${role} lane-${lane}${isContinuation ? ' wf-beat-continuation' : ''}${
        isNewLive ? ' is-new-event' : ''
      }`,
    )
    if (item.seq !== undefined && item.seq !== null) {
      row.dataset.eventSeq = String(item.seq)
    }

    const header = createWaterfallMetaHeader({
      role,
      lane,
      senderName,
      timeText,
      isContinuation,
      doc: d,
    })
    if (header) row.appendChild(header)

    const { bubbleEl, bodyEl } = createWaterfallMessageContainer({
      role,
      lane,
      timeText,
      doc: d,
    })
    if (bubbleEl && bodyEl) {
      if (typeof renderContent === 'function') {
        renderContent(bodyEl, item.text || '', item)
      } else {
        defaultRenderPlainBlocks(bodyEl, item.text || '', d)
      }
      if (Array.isArray(item.options) && item.options.length > 0) {
        const optStrip = createWaterfallOptionStrip({
          items: item.options,
          onSelect: onSelectOption,
          doc: d,
        })
        if (optStrip) bodyEl.appendChild(optStrip)
      }
      if (role === 'agent' && isNewLive) {
        const reveal = applyWaterfallProgressiveReveal(bodyEl, {
          isNew: true,
          stepMs: revealStepMs,
          reducedMotion,
        })
        if (reveal.animatedCount > 0) {
          row.classList.add('wf-has-progressive-reveal')
        }
      }
      row.appendChild(bubbleEl)
    }

    root.appendChild(row)
  }

  flushActions()
  return root
}

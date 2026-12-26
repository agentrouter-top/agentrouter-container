// Unicode-escaped internal jargon patterns so customer UI bundles never carry literal restricted terms.
const RESTRICTED_JARGON_RE =
  /\u53ef\u9009\u6267\u884c\u6c99\u7bb1|\u6267\u884c\u6c99\u7bb1|\u6c99\u7bb1|\u672c\u5355\u6587\u4ef6|\u5e94\u7528\u9879\u76ee|\u4e2d\u63a7\u53f0|\u5e94\u7528\u5b58\u50a8\u8d44\u6e90/g

const SVG_NS = 'http://www.w3.org/2000/svg'

export function sanitizeActivityText(raw) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text.trim()) return ''

  text = text.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, ' ')
  text = text.replace(/<thought\b[^>]*>[\s\S]*?(?:<\/thought>|$)/gi, ' ')
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, '')
  text = text.replace(/\b(?:ar_brg|art|nap|whsec|ghp|gho|github_pat)_[A-Za-z0-9._-]+\b/g, '')
  text = text.replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '')
  text = text.replace(/file:\/\/\/[^\s)\]>，。；！？"']+/gi, '')
  text = text.replace(/[A-Za-z]:[/\\][^\s)\]>，。；！？"']+/g, '')
  text = text.replace(
    /(?:^|(?<=[\s(（"'“《]))\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/[^\s)\]>，。；！？"']+/gi,
    '',
  )
  text = text.replace(/\bworking\/specialists\/[^\s)\]>，。；！？"']*/gi, '')
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(RESTRICTED_JARGON_RE, '')
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()

  return text
}

const actions = {
  read: ['查阅', '份文件'],
  search: ['搜索', '次'],
  write: ['写入', '份文件'],
  team: ['协作', '项'],
  command: ['执行', '条命令'],
  analyze: ['分析', '项'],
}

export function formatCliDuration(ms) {
  const seconds = Math.floor(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

// Split wire fields before cleaning text. In particular, the first newline separates
// the action caption (already represented by verb + target) from its optional detail.
export function decodeCliActivity(frame, sanitize = sanitizeActivityText) {
  const p = frame?.payload || frame
  const encoded = p?.kind === 'team_activity'
  const kind = encoded ? p.taskType : p?.kind
  if (kind !== 'cli_thought' && kind !== 'cli_action') return null
  const thought = kind === 'cli_thought'
  const turnKey = (encoded ? p.waveId : p.turnKey) || ''
  const id = (encoded ? p.dispatchId : thought ? p.thoughtId : p.actionId) || frame.id || frame.seq
  const stepKey = JSON.stringify([kind, turnKey, id])
  const updatedAt = p.updatedAt || frame.createdAt || p.timestamp || p.startedAt
  const [type, verbField, ms] = String(p.targetScope || '').split('|')
  const duration = encoded ? (thought ? type.replace(/^ms:/, '') : ms) : p.durationMs
  const durationMs = duration !== '' && duration != null && Number.isFinite(Number(duration))
    ? Number(duration) : null
  const startedAt = p.startedAt || (durationMs != null && Number.isFinite(Date.parse(updatedAt))
    ? new Date(Date.parse(updatedAt) - durationMs).toISOString() : updatedAt)
  const base = { kind, turnKey, stepKey, dedupKey: stepKey, startedAt, updatedAt, durationMs }
  const clean = (value) => sanitizeActivityText(sanitize(value || ''))
  if (thought) {
    const summary = clean(encoded ? p.targetSection : p.summary)
    const fullText = clean(encoded ? p.summary : p.fullText) || summary
    return {
      ...base, thoughtId: id, summary: summary || fullText, fullText,
      status: p.status === 'done' ? 'done' : 'thinking',
      label: summary || '正在思考…',
    }
  }
  const rawCategory = encoded ? type : p.category
  const category = Object.hasOwn(actions, rawCategory) ? rawCategory : 'analyze'
  const verb = clean(encoded ? verbField : p.verb) || actions[category][0]
  const target = clean(encoded ? p.targetSection : p.target)
  const detail = clean(encoded ? String(p.summary || '').split('\n').slice(1).join('\n') : p.detail)
  const status = p.status === 'error' || p.status === 'failed' ? 'failed'
    : p.status === 'done' ? 'done' : 'running'
  const stem = verb.replace(/(?:…+|\.{3,})$/, '').trimEnd()
  const separator = stem === verb ? '' : ' · '
  const caption = target && !stem.includes(target) ? stem + separator + target : stem
  return {
    ...base, actionId: id, category, verb, target, detail, status,
    label: status === 'running' ? `正在${caption.replace(/^正在/, '')}…` : `${verb} ${target}`.trim(),
  }
}

export function groupCliActivity(beats) {
  const groups = []
  for (const beat of beats) {
    const previous = groups.at(-1)
    const first = previous?.[0]
    if (beat.kind === 'cli_action' && first?.kind === beat.kind &&
        first.category === beat.category && first.turnKey === beat.turnKey) {
      previous.push(beat)
    } else {
      groups.push([beat])
    }
  }
  return groups
}

export function createCliDisclosure(items, doc) {
  const first = items[0]
  const thought = first.kind === 'cli_thought'
  const failed = items.some((item) => item.status === 'failed')
  const tone = thought ? 'thought' : failed ? 'error' : first.category
  const element = (tag, cls, value) => {
    const node = doc.createElement(tag)
    node.className = cls
    if (value != null) node.textContent = value
    return node
  }
  const row = element('details', `cli-disclosure cli-${tone}`)
  row.dataset.activityKey = first.stepKey
  row.dataset.actionKind = first.kind
  if (first.seq != null) row.dataset.eventSeq = String(first.seq)
  const summary = element('summary', 'cli-caption')
  const dot = element('span', 'cli-dot', thought ? '○' : '● ')
  dot.setAttribute('aria-hidden', 'true')
  const body = element('div', 'cli-detail')
  let title, preview
  if (thought) {
    title = first.status === 'thinking' ? '思考中' : '思考了'
    if (first.durationMs != null) title += ' ' + formatCliDuration(first.durationMs)
    preview = first.summary
    body.textContent = first.fullText
  } else {
    const [verb, unit] = actions[first.category]
    title = items.length === 1 ? first.verb : `${verb} ${items.length} ${unit}`
    if (failed) title += ' · 失败'
    const names = items.slice(-3).map((item) => item.target).filter(Boolean)
    if (items.length > 3) names.unshift(`+${items.length - 3}`)
    preview = names.join(' · ')
    for (const item of items) {
      const line = element('div', 'cli-item' + (item.status === 'failed' ? ' cli-error' : ''))
      const caption = element('span', 'cli-item-label', `${item.verb} ${item.target}`)
      const duration = item.durationMs == null ? '' : item.durationMs < 10000
        ? `${(item.durationMs / 1000).toFixed(1)}s` : formatCliDuration(item.durationMs)
      const state = item.status === 'failed' ? '失败' : item.status === 'running' ? '进行中' : ''
      line.append(caption, element('span', 'cli-duration', [state, duration].filter(Boolean).join(' · ')))
      if (item.detail) line.appendChild(element('div', 'cli-item-detail', item.detail))
      body.appendChild(line)
    }
  }
  summary.append(dot, element('span', 'cli-title', title))
  if (preview) summary.appendChild(element('span', 'cli-preview', `(${preview})`))
  row.append(summary, body)
  return row
}

// ============================================================================
// XuZhang V5 S2-D Non-Expandable 7×4 In-Place Lifecycle Process Rows
// Strictly keyed by `eventId`; ZERO <details>/<summary>, ZERO click-to-expand.
// ============================================================================

export const V5_PROCESS_KINDS = Object.freeze([
  'thought',
  'read',
  'command',
  'search',
  'write',
  'tool',
  'spawn',
  'message_subagent',
  'wait_subagent',
  'canvas_focus',
  'feedback',
  'cron',
])

export const V5_PROCESS_STATUSES = Object.freeze(['running', 'done', 'waiting', 'failed'])

const V5_KIND_SET = new Set(V5_PROCESS_KINDS)
const V5_STATUS_SET = new Set(V5_PROCESS_STATUSES)

const V5_VERB_MATRIX = Object.freeze({
  thought: Object.freeze({ running: '正在思考', done: '思考了', waiting: '思考受阻', failed: '思考已中断' }),
  read: Object.freeze({ running: '正在查阅文件', done: '查阅了文件', waiting: '等待文件就绪', failed: '跳过异常文件' }),
  command: Object.freeze({ running: '正在执行命令', done: '执行了命令', waiting: '等待命令完成', failed: '命令执行异常' }),
  search: Object.freeze({ running: '正在检索资料', done: '检索了资料', waiting: '等待检索就绪', failed: '检索资料异常' }),
  write: Object.freeze({ running: '正在修订文稿', done: '修订了文稿', waiting: '等待文稿落盘', failed: '修订文稿失败' }),
  tool: Object.freeze({ running: '正在执行操作', done: '执行了操作', waiting: '等待操作完成', failed: '执行操作异常' }),
  spawn: Object.freeze({ running: '正在派出专才', done: '派出了专才', waiting: '专才排队中', failed: '专才启动失败' }),
  message_subagent: Object.freeze({ running: '正在联络专才', done: '已联络专才', waiting: '等待专才读取', failed: '联络专才超时' }),
  wait_subagent: Object.freeze({ running: '正在等待回执', done: '已收到回执', waiting: '等待确认', failed: '回执异常' }),
  canvas_focus: Object.freeze({ running: '正在定位左侧预览', done: '已在左侧打开', waiting: '目标文档同步中', failed: '左侧定位失败' }),
  feedback: Object.freeze({ running: '正在提交改进反馈', done: '已提交改进反馈', waiting: '等待反馈确认', failed: '反馈提交失败' }),
  cron: Object.freeze({ running: '正在执行定时巡检', done: '定时巡检通过', waiting: '巡检检出临期项', failed: '本次巡检已跳过' }),
})

export function normalizeTurnTraceStats(raw) {
  if (!raw || typeof raw !== 'object') return null
  const read = Math.max(0, Math.floor(Number(raw.read) || 0))
  const command = Math.max(0, Math.floor(Number(raw.command) || 0))
  const search = Math.max(0, Math.floor(Number(raw.search) || 0))
  const write = Math.max(0, Math.floor(Number(raw.write) || 0))
  const collab = Math.max(0, Math.floor(Number(raw.collab) || 0))
  const other = Math.max(0, Math.floor(Number(raw.other) || 0))
  const sum = read + command + search + write + collab + other
  const total = Math.max(sum, Math.floor(Number(raw.total) || 0))
  return { total, read, command, search, write, collab, other }
}

export function formatEffortStatsSummary(stats) {
  const s = normalizeTurnTraceStats(stats)
  if (!s || !(s.total > 0)) return ''
  const parts = []
  if (s.read > 0) parts.push(`查阅 ${s.read}`)
  if (s.command > 0) parts.push(`命令 ${s.command}`)
  if (s.search > 0) parts.push(`检索 ${s.search}`)
  if (s.write > 0) parts.push(`修订 ${s.write}`)
  if (s.collab > 0) parts.push(`协作 ${s.collab}`)
  if (s.other > 0 && parts.length <= 3) parts.push(`操作 ${s.other}`)
  return parts.length > 0 ? `已完成 ${s.total} 步（${parts.join(' · ')}）` : `已完成 ${s.total} 步`
}

function inferSettledRowStepCount(row) {
  if (!row || typeof row !== 'object') return 0
  if (row.elided || row.kind === 'elided') {
    const n = Number(row.elidedCount)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  if (row.kind === 'thought' || row.status === 'failed') return 0
  const rawCount = Number(row.rawCount)
  if (Number.isFinite(rawCount) && rawCount > 0) return Math.floor(rawCount)
  const verbMatch = String(row.verb || '').match(/(\d+)\s*(?:份|条|次|处|项|位|步)/)
  if (verbMatch) {
    const parsed = Number(verbMatch[1])
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return 1
}

/**
 * Format an ultra-quiet single-line F1 settled trace summary for a completed or historical turn.
 * Examples:
 *   - "思考 38s · 完成 52 步"
 *   - "完成 8 步"
 *   - "思考 12s"
 */
export function formatSettledTurnCompactSummary(rows, stats = null) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : []
  const normStats = normalizeTurnTraceStats(stats)

  let thoughtMs = 0
  let derivedSteps = 0
  let focusRow = null
  const failedRows = []

  for (const row of list) {
    if (row.status === 'failed') {
      failedRows.push(row)
      continue
    }
    if (row.kind === 'thought') {
      const ms = Number(row.durationMs)
      if (Number.isFinite(ms) && ms > 0) thoughtMs += ms
      continue
    }
    if (row.kind === 'canvas_focus' && row.status === 'done' && (row.basename || row.canvasView)) {
      focusRow = row
    }
    derivedSteps += inferSettledRowStepCount(row)
  }

  const stepCount = normStats && normStats.total > 0 ? normStats.total : derivedSteps
  const thoughtDurText =
    thoughtMs >= 1000
      ? formatCliDuration(thoughtMs)
      : thoughtMs >= 100
        ? `${(thoughtMs / 1000).toFixed(1)}s`
        : ''

  const parts = []
  if (thoughtDurText) parts.push(`思考 ${thoughtDurText}`)
  if (stepCount > 0) parts.push(`完成 ${stepCount} 步`)
  const text = parts.join(' · ') || (list.length > failedRows.length ? '已完成思考' : '')

  return {
    text,
    thoughtDurText,
    thoughtMs,
    stepCount,
    focusRow,
    failedRows,
  }
}

export function defaultV5ProcessVerb(kind, status) {
  const k = V5_KIND_SET.has(kind) ? kind : 'read'
  const s = V5_STATUS_SET.has(status) ? status : 'running'
  return V5_VERB_MATRIX[k][s]
}

export function formatProcessDuration(ms, { live = false } = {}) {
  if (ms === null || ms === undefined || ms === '') {
    return live ? '0.0s' : ''
  }
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) {
    return live ? '0.0s' : ''
  }
  if (!live && n < 100) {
    return ''
  }
  if (n < 60_000) {
    return `${(n / 1000).toFixed(1)}s`
  }
  const totalSec = Math.floor(n / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}m ${secs}s`
}

export function formatProcessTimerTenths(ms) {
  return formatProcessDuration(ms, { live: true })
}

function sanitizeThoughtExcerpt(raw, sanitize = sanitizeActivityText, maxChars = 140) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text.trim()) return ''
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-•*]|\d+\.)\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
  const cleaned = sanitizeActivityText(sanitize(text))
  if (!cleaned) return ''
  const chars = Array.from(cleaned)
  if (chars.length <= maxChars) return cleaned
  return `${chars.slice(0, Math.max(4, maxChars - 1)).join('').trimEnd()}…`
}

function normalizeKind(rawKind, fallbackTaskType = '') {
  const k = String(rawKind || '').trim().toLowerCase()
  if (V5_KIND_SET.has(k)) return k
  if (k === 'cli_thought') return 'thought'
  if (k === 'write' || k === 'edit') return 'write'
  if (k === 'analyze' || k === 'tool') return 'tool'
  if (k === 'team') return 'spawn'
  const fb = String(fallbackTaskType || '').trim().toLowerCase()
  if (fb === 'cli_thought') return 'thought'
  if (fb === 'canvas_focus') return 'canvas_focus'
  if (fb === 'feedback') return 'feedback'
  return 'read'
}

function normalizeStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase()
  if (s === 'done' || s === 'completed' || s === 'verified') return 'done'
  if (s === 'failed' || s === 'error' || s === 'rejected') return 'failed'
  if (s === 'waiting' || s === 'reviewing' || s === 'queued' || s === 'warn') return 'waiting'
  return 'running'
}

function parseOptionalMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  const cleaned = typeof raw === 'string' ? raw.replace(/^ms:/i, '').trim() : raw
  if (cleaned === '') return null
  const n = Number(cleaned)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

function extractCanvasFocusMeta(target, summary, scopeTail) {
  let page = null
  const pMatch = String(scopeTail || '').match(/^p(\d+)$/i)
  if (pMatch) {
    const pNum = Number(pMatch[1])
    if (Number.isInteger(pNum) && pNum > 0) page = pNum
  }
  const bookMatch = String(summary || '').match(/《([^》]+)》\s*(.*)$/)
  const basename = sanitizeActivityText(target || bookMatch?.[1] || '')
  const trailingSection = sanitizeActivityText(bookMatch?.[2] || '')
  let view = 'doc'
  if (!basename) {
    if (/专家白板|白板/.test(summary)) view = 'swarm'
    else if (/个人资料|个人空间/.test(summary)) view = 'personal'
    else if (/项目简报|简报/.test(summary)) view = 'brief'
  } else if (/^readme\.md$/i.test(basename)) {
    view = 'brief'
  }
  return { basename, section: trailingSection || null, page, view }
}

/**
 * Decode a canonical daemon-folded `turn_trace` event (`team_activity` with `taskType === 'turn_trace'`
 * or already-normalized `state.s2dTurnTracesById` entry) into display-ready S2-D process rows.
 */
export function decodeV5TurnTraceEvent(frame, sanitize = sanitizeActivityText) {
  if (!frame || typeof frame !== 'object') return null

  // Fast path: already normalized state.s2dTurnTracesById entry
  if (frame.traceId && Array.isArray(frame.rows)) {
    const traceId = String(frame.traceId)
    const lane =
      String(frame.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(traceId)
        ? 'worker'
        : 'frontdesk'
    const rows = frame.rows
      .map((r, i) =>
        decodeV5ProcessEvent(
          {
            ...r,
            eventId: r?.eventId || r?.id || `${traceId}_${i}`,
            turnKey: r?.turnKey || frame.turnKey || '',
            lane: r?.lane || lane,
          },
          sanitize,
        ),
      )
      .filter(Boolean)
    const stats = normalizeTurnTraceStats(frame.stats)
    return {
      traceId,
      turnKey: String(frame.turnKey || ''),
      lane,
      rows,
      ...(stats ? { stats } : {}),
      updatedAt: String(frame.updatedAt || ''),
      seq: Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0,
    }
  }

  const p = frame.payload && typeof frame.payload === 'object' ? frame.payload : frame
  const envelopeKind = String(p.kind || '')
  const effectiveKind = envelopeKind === 'team_activity' ? String(p.taskType || '') : envelopeKind
  if (effectiveKind !== 'turn_trace') return null

  let parsed = Array.isArray(p.rows) ? p : null
  if (!parsed && typeof p.summary === 'string') {
    try {
      const cand = JSON.parse(p.summary)
      if (cand && typeof cand === 'object' && Array.isArray(cand.rows)) {
        parsed = cand
      }
    } catch {
      return null
    }
  }
  if (!parsed || !Array.isArray(parsed.rows)) return null

  const seq = Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0
  const traceId = String(p.dispatchId || p.traceId || frame.id || `trace_${seq || Date.now()}`)
  const lane =
    String(p.lane || frame.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(traceId)
      ? 'worker'
      : 'frontdesk'
  const turnKey = String(parsed.turnKey || p.waveId || p.turnKey || '')
  const createdAt = String(frame.createdAt || p.updatedAt || '')

  const rows = parsed.rows
    .map((r, i) => {
      if (!r || typeof r !== 'object') return null
      if (r.elided === true || r.kind === 'elided') {
        return decodeV5ProcessEvent(
          {
            eventId: String(r.id || r.eventId || `elided_${traceId}_${i}`),
            turnKey,
            kind: 'elided',
            status: 'elided',
            elided: true,
            elidedCount: r.elidedCount,
            summary: r.summary,
          },
          sanitize,
        )
      }
      const kind = normalizeKind(r.kind)
      const status = normalizeStatus(r.status)
      return decodeV5ProcessEvent(
        {
          eventId: String(r.id || r.eventId || `${traceId}_${i}`),
          turnKey,
          kind,
          status,
          verb: r.verb,
          target: r.target || '',
          summary: r.summary || r.target || '',
          durationMs: r.durationMs ?? null,
          startedAt: r.startedAt || createdAt,
          updatedAt: r.updatedAt || createdAt,
          targetFileId: r.targetFileId || null,
          basename: r.basename || null,
          section: r.section || null,
          page: r.page ?? null,
          canvasView: r.canvasView || null,
          resumable: Boolean(r.resumable),
          seq,
        },
        sanitize,
      )
    })
    .filter(Boolean)

  const stats = normalizeTurnTraceStats(parsed.stats || p.stats)
  return {
    traceId,
    turnKey,
    lane,
    rows,
    ...(stats ? { stats } : {}),
    updatedAt: createdAt,
    seq,
  }
}

/**
 * Decode either an already-normalized `state.s2dProcessRowsById` record or a raw wire/SSE
 * `team_activity` / `cli_thought` / `process_event` / `canvas_focus` / `feedback` frame
 * into the canonical 7×4 S2-D process row model.
 */
export function decodeV5ProcessEvent(frame, sanitize = sanitizeActivityText) {
  if (!frame || typeof frame !== 'object') return null
  const clean = (v) => sanitizeActivityText(sanitize(v || ''))

  // Fast path: synthetic Antigravity middle-elision row
  if (frame.elided === true || frame.kind === 'elided') {
    const summaryText = clean(frame.summary || '')
    const elidedText = clean(frame.elidedText || summaryText.replace(/^…\s*/, ''))
    return {
      eventId: String(frame.eventId || 'elided_row'),
      turnKey: String(frame.turnKey || ''),
      kind: 'elided',
      status: 'elided',
      elided: true,
      elidedCount: Number.isFinite(Number(frame.elidedCount)) ? Number(frame.elidedCount) : 0,
      verb: '',
      target: '',
      summary: summaryText || (elidedText ? `… ${elidedText}` : '…'),
      elidedText: elidedText || summaryText.replace(/^…\s*/, ''),
      durationMs: null,
      startedAt: '',
      updatedAt: '',
      targetFileId: null,
      section: null,
      page: null,
      canvasView: null,
      basename: null,
      resumable: false,
      retryLocalId: null,
      seq: 0,
    }
  }

  // Fast path: already normalized state.s2dProcessRowsById entry
  if (frame.eventId && V5_KIND_SET.has(frame.kind) && V5_STATUS_SET.has(frame.status)) {
    const kind = frame.kind
    const status = frame.status
    const verb = clean(frame.verb) || defaultV5ProcessVerb(kind, status)
    const target = clean(frame.target || '')
    const summary =
      kind === 'thought'
        ? sanitizeThoughtExcerpt(frame.summary || frame.target || frame.fullText || '', sanitize, 140)
        : clean(frame.summary || frame.fullText || '')
    const canvasMeta = kind === 'canvas_focus' ? extractCanvasFocusMeta(target, summary, '') : null
    const eventId = String(frame.eventId)
    const lane =
      String(frame.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
        ? 'worker'
        : 'frontdesk'
    return {
      eventId,
      turnKey: String(frame.turnKey || ''),
      lane,
      kind,
      status,
      verb,
      target,
      summary,
      durationMs: parseOptionalMs(frame.durationMs),
      startedAt: String(frame.startedAt || frame.updatedAt || ''),
      updatedAt: String(frame.updatedAt || frame.startedAt || ''),
      targetFileId: frame.targetFileId || null,
      section: frame.section || canvasMeta?.section || null,
      page: frame.page ?? canvasMeta?.page ?? null,
      canvasView: frame.canvasView || canvasMeta?.view || null,
      basename: frame.basename || canvasMeta?.basename || target || null,
      resumable: Boolean(frame.resumable),
      retryLocalId: frame.retryLocalId || null,
      seq: Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0,
    }
  }

  const p = frame.payload && typeof frame.payload === 'object' ? frame.payload : frame
  const envelopeKind = String(p.kind || '')
  const isTeamActivity = envelopeKind === 'team_activity'
  const effectiveKind = isTeamActivity ? String(p.taskType || '') : envelopeKind

  const supported =
    effectiveKind === 'cli_thought' ||
    effectiveKind === 'process_event' ||
    effectiveKind === 'cli_action' ||
    effectiveKind === 'canvas_focus' ||
    effectiveKind === 'feedback'
  if (!supported) return null

  const seq = Number.isFinite(Number(frame.seq)) ? Number(frame.seq) : 0
  const eventId = String(
    p.dispatchId || p.eventId || p.thoughtId || p.actionId || frame.id || `pe_${seq || Date.now()}`,
  )
  const lane =
    String(p.lane || frame.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
      ? 'worker'
      : 'frontdesk'
  const createdAt = String(frame.createdAt || p.updatedAt || p.timestamp || p.startedAt || '')
  const parts = String(p.targetScope || '').split('|')
  const has4Part = parts.length >= 4 && V5_STATUS_SET.has(parts[1])

  let kind
  let status
  let verb
  let durationMs = null
  let scopeTail = ''

  if (effectiveKind === 'cli_thought') {
    kind = 'thought'
    status = has4Part ? parts[1] : normalizeStatus(p.status)
    verb = (has4Part && clean(parts[2])) || defaultV5ProcessVerb('thought', status)
    durationMs = has4Part
      ? parseOptionalMs(parts[3])
      : parseOptionalMs(p.durationMs ?? p.targetScope)
  } else if (has4Part) {
    kind = normalizeKind(parts[0], effectiveKind)
    status = parts[1]
    verb = clean(parts[2]) || defaultV5ProcessVerb(kind, status)
    scopeTail = parts[3]
    durationMs = parseOptionalMs(parts[3])
  } else if (!isTeamActivity && effectiveKind === 'process_event') {
    kind = normalizeKind(p.processKind, effectiveKind)
    status = normalizeStatus(p.status)
    verb = clean(p.verb) || defaultV5ProcessVerb(kind, status)
    durationMs = parseOptionalMs(p.durationMs)
  } else {
    kind = normalizeKind(parts[0] || p.category, effectiveKind)
    status = normalizeStatus(p.status)
    verb = clean(parts[1] || p.verb) || defaultV5ProcessVerb(kind, status)
    scopeTail = parts[2] || ''
    durationMs = parseOptionalMs(parts[2] ?? p.durationMs)
  }

  const target = clean(isTeamActivity ? p.targetSection : p.target || p.targetSection)
  const summary =
    kind === 'thought'
      ? sanitizeThoughtExcerpt(isTeamActivity ? p.targetSection || p.summary : p.summary || p.fullText, sanitize, 140)
      : clean(p.summary || target)
  const startedAt =
    p.startedAt ||
    (durationMs !== null && Number.isFinite(Date.parse(createdAt))
      ? new Date(Date.parse(createdAt) - durationMs).toISOString()
      : createdAt)
  const canvasMeta = kind === 'canvas_focus' ? extractCanvasFocusMeta(target, summary, scopeTail) : null

  return {
    eventId,
    turnKey: String(p.waveId || p.turnKey || ''),
    lane,
    kind,
    status,
    verb,
    target,
    summary,
    durationMs,
    startedAt,
    updatedAt: createdAt,
    targetFileId: p.targetFileId || null,
    section: p.section || canvasMeta?.section || null,
    page: p.page ?? canvasMeta?.page ?? null,
    canvasView: p.view || canvasMeta?.view || null,
    basename: canvasMeta?.basename || target || null,
    resumable: Boolean(p.resumable || (status === 'failed' && kind === 'thought')),
    retryLocalId: p.retryLocalId || null,
    seq,
  }
}

function buildSpinArcGlyph(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('class', 'v5-spin-svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const bg = doc.createElementNS(SVG_NS, 'circle')
  bg.setAttribute('cx', '8')
  bg.setAttribute('cy', '8')
  bg.setAttribute('r', '5.5')
  bg.setAttribute('fill', 'none')
  bg.setAttribute('stroke', 'rgba(91,77,150,0.20)')
  bg.setAttribute('stroke-width', '1.7')
  const arc = doc.createElementNS(SVG_NS, 'path')
  arc.setAttribute('d', 'M8 2.5A5.5 5.5 0 0 1 13.5 8')
  arc.setAttribute('fill', 'none')
  arc.setAttribute('stroke', '#5B4D96')
  arc.setAttribute('stroke-width', '1.7')
  arc.setAttribute('stroke-linecap', 'round')
  svg.appendChild(bg)
  svg.appendChild(arc)
  return svg
}

function buildProcessGlyph(doc, kind, status) {
  const wrap = doc.createElement('span')
  wrap.className = 'v5-p-glyph'
  wrap.setAttribute('aria-hidden', 'true')
  if (status === 'running') {
    wrap.appendChild(buildSpinArcGlyph(doc))
    return wrap
  }
  if (status === 'waiting') {
    const half = doc.createElement('span')
    half.className = 'v5-g-half'
    wrap.appendChild(half)
    return wrap
  }
  if (status === 'failed') {
    const cross = doc.createElement('span')
    cross.className = 'v5-g-cross'
    cross.textContent = '✕'
    wrap.appendChild(cross)
    return wrap
  }
  const settled = doc.createElement('span')
  settled.className = kind === 'thought' ? 'v5-g-ring' : 'v5-g-dot'
  wrap.appendChild(settled)
  return wrap
}

function statusClassName(status) {
  if (status === 'running') return 'st-active'
  if (status === 'waiting') return 'st-warn'
  if (status === 'failed') return 'st-fault'
  return 'st-done'
}

function stripLeadingVerbFromContext(verb, summary) {
  const s = String(summary || '').trim()
  const v = String(verb || '').trim()
  if (!s) return ''
  if (v && s === v) return ''
  if (v && s.startsWith(v)) {
    const rest = s.slice(v.length).replace(/^[\s·:：-]+/, '').trim()
    return rest
  }
  return s
}

/**
 * Patch an existing S2-D process row element strictly IN-PLACE (preserves DOM node identity).
 * Never emits <details> or <summary>; never expands on click.
 */
export function patchS2dProcessRow(
  rowEl,
  rawRow,
  { doc, nowMs = Date.now(), onCanvasFocus = null } = {},
) {
  const d = doc || (typeof document !== 'undefined' ? document : null)
  const row = decodeV5ProcessEvent(rawRow)
  if (!d || !rowEl || !row) return rowEl

  // Quiet Antigravity middle-elision row (ZERO click-to-expand, ZERO <details>/<summary>)
  if (row.elided || row.kind === 'elided') {
    rowEl.className = 'v5-p-row st-elided'
    rowEl.dataset.eventId = row.eventId
    rowEl.dataset.processKind = 'elided'
    rowEl.dataset.processStatus = 'elided'
    if (row.elidedCount) rowEl.dataset.elidedCount = String(row.elidedCount)
    const glyphWrap = d.createElement('span')
    glyphWrap.className = 'v5-p-glyph'
    glyphWrap.setAttribute('aria-hidden', 'true')
    const elideGlyph = d.createElement('span')
    elideGlyph.className = 'v5-g-elide'
    elideGlyph.textContent = '… '
    glyphWrap.appendChild(elideGlyph)

    const lineEl = d.createElement('span')
    lineEl.className = 'v5-p-line'
    const txtEl = d.createElement('span')
    txtEl.className = 'v5-p-elided-txt'
    txtEl.textContent = row.elidedText || String(row.summary || '').replace(/^…\s*/, '')
    lineEl.appendChild(txtEl)
    rowEl.replaceChildren(glyphWrap, lineEl)
    return rowEl
  }

  rowEl.className = `v5-p-row ${statusClassName(row.status)}`
  rowEl.dataset.eventId = row.eventId
  rowEl.dataset.processKind = row.kind
  rowEl.dataset.processStatus = row.status
  if (row.startedAt) rowEl.dataset.startedAt = row.startedAt
  if (row.seq) rowEl.dataset.eventSeq = String(row.seq)

  const glyphEl = buildProcessGlyph(d, row.kind, row.status)
  const lineEl = d.createElement('span')
  lineEl.className = 'v5-p-line'

  const verbEl = d.createElement('span')
  verbEl.className = 'v5-p-verb'
  verbEl.textContent = row.verb
  lineEl.appendChild(verbEl)

  // Live 0.1s timer for running rows, or Antigravity formatted duration for settled thoughts (never 0.0s!)
  if (row.status === 'running') {
    const startedMs = row.startedAt && Number.isFinite(Date.parse(row.startedAt))
      ? Date.parse(row.startedAt)
      : null
    const elapsedMs =
      startedMs !== null ? Math.max(0, nowMs - startedMs) : row.durationMs ?? 0
    const durEl = d.createElement('span')
    durEl.className = 'v5-p-dur'
    durEl.dataset.liveTimer = 'true'
    durEl.textContent = formatProcessDuration(elapsedMs, { live: true })
    lineEl.appendChild(durEl)
  } else if (row.status === 'done' && row.kind === 'thought') {
    const durText = formatProcessDuration(row.durationMs, { live: false })
    if (durText) {
      const durEl = d.createElement('span')
      durEl.className = 'v5-p-dur'
      durEl.textContent = durText
      lineEl.appendChild(durEl)
    }
  }

  // Settled canvas_focus row renders clickable 《filename》 focus trigger cleanly
  if (row.kind === 'canvas_focus' && row.status === 'done') {
    const docLabel = row.basename
      ? `《${row.basename}》`
      : row.canvasView === 'swarm'
        ? '专家白板'
        : row.canvasView === 'personal'
          ? '个人资料空间'
          : '项目简报'
    const docBtn = d.createElement('button')
    docBtn.type = 'button'
    docBtn.className = 'v5-p-doc-link'
    docBtn.dataset.canvasFocusEventId = row.eventId
    docBtn.textContent = docLabel
    docBtn.addEventListener('click', () => {
      onCanvasFocus?.({
        focusId: row.eventId,
        view: row.canvasView || (row.basename ? 'doc' : 'brief'),
        fileId: row.targetFileId || null,
        path: row.basename || null,
        basename: row.basename || null,
        section: row.section || null,
        page: row.page ?? null,
      })
    })
    lineEl.appendChild(docBtn)
    if (row.section) {
      const secEl = d.createElement('span')
      secEl.className = 'v5-p-ctx'
      secEl.textContent = row.section
      lineEl.appendChild(secEl)
    } else if (row.page) {
      const pgEl = d.createElement('span')
      pgEl.className = 'v5-p-ctx'
      pgEl.textContent = `P.${row.page}`
      lineEl.appendChild(pgEl)
    }
  } else {
    const ctxText = stripLeadingVerbFromContext(row.verb, row.summary || row.target)
    if (ctxText) {
      const formattedCtx = /^\(.*\)$/.test(ctxText) ? ctxText : `(${ctxText})`
      if (row.status === 'running') {
        const shimmerBox = d.createElement('span')
        shimmerBox.className = 'v5-shimmer-box'
        const txtSpan = d.createElement('span')
        txtSpan.className = 'v5-shimmer-txt'
        txtSpan.textContent = formattedCtx
        const sheen = d.createElement('span')
        sheen.className = 'v5-shimmer-sheen'
        sheen.setAttribute('aria-hidden', 'true')
        shimmerBox.append(txtSpan, sheen)
        lineEl.appendChild(shimmerBox)
      } else {
        const ctxEl = d.createElement('span')
        ctxEl.className = 'v5-p-ctx'
        ctxEl.textContent = formattedCtx
        lineEl.appendChild(ctxEl)
      }
    }
  }

  rowEl.replaceChildren(glyphEl, lineEl)
  return rowEl
}

/**
 * Create a new S2-D non-expandable process row (`<div class="v5-p-row">`).
 */
export function createS2dProcessRow(rawRow, opts = {}) {
  const d = opts.doc || (typeof document !== 'undefined' ? document : null)
  if (!d) return null
  const rowEl = d.createElement('div')
  return patchS2dProcessRow(rowEl, rawRow, { ...opts, doc: d })
}

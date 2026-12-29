// Pure text sanitization, timestamp & dispatch normalization helpers for V5 telemetry hydration.

import { V5_VALID_PRIMITIVES, V5_VALID_PROCESS_KINDS } from './store.js'

// Unicode-escaped internal jargon scrub so V5 normalized state never carries restricted customer terms.
const V5_RESTRICTED_JARGON_RE =
  /\u53ef\u9009\u6267\u884c\u6c99\u7bb1|\u6267\u884c\u6c99\u7bb1|\u6c99\u7bb1|\u672c\u5355\u6587\u4ef6|\u5e94\u7528\u9879\u76ee|\u4e2d\u63a7\u53f0|\u5e94\u7528\u5b58\u50a8\u8d44\u6e90/g

const SHORT_ACTION_VERB_MAX_CHARS = 18

// Strict ISO-8601 prefix guard so V8's loose Date.parse("wave-2" | "dispatch-1" | "task-1")
// can NEVER misparse hyphenated semantic IDs as year-2001 dates!
const STRICT_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/

export const SAME_WAVE_STUB_MAX_SKEW_MS = 120_000

export function sanitizeV5InlineText(raw, maxLen = 220) {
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
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(V5_RESTRICTED_JARGON_RE, '')
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (maxLen > 0 && text.length > maxLen) {
    text = `${text.slice(0, Math.max(4, maxLen - 1)).trimEnd()}…`
  }
  return text
}

export function tryParseJsonObject(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

export function parseOptionalDurationMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  const cleaned = typeof raw === 'string' ? raw.replace(/^ms:/i, '').trim() : raw
  if (cleaned === '') return null
  const n = Number(cleaned)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

export function sanitizeV5ThoughtExcerpt(raw, maxLen = 140) {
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
  return sanitizeV5InlineText(text, maxLen)
}

export function normalizeV5ProcessKind(rawKind, fallbackTaskType = '') {
  const k = String(rawKind || '').trim().toLowerCase()
  if (V5_VALID_PROCESS_KINDS.has(k)) return k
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

export function normalizeV5TurnTraceStats(raw) {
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

export function normalizeV5ProcessStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase()
  if (s === 'done' || s === 'completed' || s === 'verified') return 'done'
  if (s === 'failed' || s === 'error' || s === 'rejected') return 'failed'
  if (s === 'waiting' || s === 'reviewing' || s === 'queued' || s === 'warn') return 'waiting'
  return 'running'
}

export function defaultV5ProcessVerb(kind, status) {
  const table = {
    thought: { running: '正在思考', done: '思考了', waiting: '思考受阻', failed: '思考已中断' },
    read: { running: '正在查阅文件', done: '查阅了文件', waiting: '等待文件就绪', failed: '查阅文件异常' },
    command: { running: '正在执行命令', done: '执行了命令', waiting: '等待命令完成', failed: '命令执行异常' },
    search: { running: '正在检索资料', done: '检索了资料', waiting: '等待检索就绪', failed: '检索资料异常' },
    write: { running: '正在修订文稿', done: '修订了文稿', waiting: '等待文稿落盘', failed: '修订文稿失败' },
    tool: { running: '正在执行操作', done: '执行了操作', waiting: '等待操作完成', failed: '执行操作异常' },
    spawn: { running: '正在派出专才', done: '派出了专才', waiting: '专才排队中', failed: '专才启动失败' },
    message_subagent: { running: '正在联络专才', done: '已联络专才', waiting: '等待专才读取', failed: '联络专才超时' },
    wait_subagent: { running: '正在等待回执', done: '已收到回执', waiting: '等待确认', failed: '回执异常' },
    canvas_focus: { running: '正在定位左侧预览', done: '已在左侧打开', waiting: '目标文档同步中', failed: '左侧定位失败' },
    feedback: { running: '正在提交改进反馈', done: '已提交改进反馈', waiting: '等待反馈确认', failed: '反馈提交失败' },
    cron: { running: '正在执行定时巡检', done: '定时巡检通过', waiting: '巡检检出待处理项', failed: '本次巡检已跳过' },
  }
  return table[kind]?.[status] || (status === 'done' ? '已完成' : '正在处理')
}

export function normalizeBackgroundTaskPrimitive(rawPrimitive) {
  const p = String(rawPrimitive || '').trim().toLowerCase()
  if (V5_VALID_PRIMITIVES.has(p)) return p
  if (p.includes('swarm')) return 'swarm'
  if (p.includes('cron') || p.includes('schedule')) return 'cron'
  if (p.includes('team')) return 'teamwork'
  return 'agent'
}

export function normalizeBackgroundTaskState(rawState) {
  const st = String(rawState || '').trim().toLowerCase()
  if (st === 'done' || st === 'completed' || st === 'verified') return 'done'
  if (st === 'waiting' || st === 'queued' || st === 'reviewing' || st === 'idle') return 'waiting'
  return 'running'
}

export function defaultActionVerbForTaskState(taskState, taskType = '', primitive = 'agent') {
  if (taskState === 'done') return primitive === 'swarm' ? '已收口' : '已完成'
  if (taskState === 'waiting') return '等待回执中…'
  if (primitive === 'swarm') return '讨论推进中'
  if (primitive === 'cron') return '运行中'
  const tt = String(taskType || '').trim().toLowerCase()
  if (/analy|research|triage|intake/.test(tt)) return '分析核验中…'
  if (/draft|write|doc|compose/.test(tt)) return '撰写修订中…'
  if (/review|qa|audit|compliance|check|verify/.test(tt)) return '合规复核中…'
  return '处理推进中…'
}

export function sanitizeShortActionVerb(rawVerb, { state: taskState = 'running', taskType = '', primitive = 'agent' } = {}) {
  const fallback = defaultActionVerbForTaskState(taskState, taskType, primitive)
  const cleaned = sanitizeV5InlineText(rawVerb, 0)
  if (!cleaned) return fallback
  const chars = Array.from(cleaned)
  if (chars.length > SHORT_ACTION_VERB_MAX_CHARS || /[。！？；，,（）()《》:：]/.test(cleaned)) {
    return fallback
  }
  return cleaned
}

export function isDispatchStubTaskId(taskId) {
  return /^tc_frontdesk_/i.test(String(taskId || '').trim())
}

export function backgroundTaskDedupeKey(primitive, name) {
  const cleanName = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!cleanName) return ''
  return `${primitive}::${cleanName}`
}

export function isGenericFallbackActionVerb(verb) {
  const s = String(verb || '').trim()
  return (
    !s ||
    s === '处理推进中…' ||
    s === '分析核验中…' ||
    s === '撰写修订中…' ||
    s === '合规复核中…' ||
    s === '协同核验中…' ||
    s === '运行中'
  )
}

export function deriveWorkerVerbFromTraceRows(rows, taskState) {
  if (taskState === 'done') return '已完成'
  if (taskState === 'waiting') return '等待回执中…'
  const list = Array.isArray(rows) ? rows : []
  let activeRow = null
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i] && list[i].status === 'running') {
      activeRow = list[i]
      break
    }
  }
  if (!activeRow) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i] && !list[i].elided && list[i].kind !== 'elided') {
        activeRow = list[i]
        break
      }
    }
  }
  if (!activeRow) return '处理推进中…'
  switch (activeRow.kind) {
    case 'read':
      return '查阅文件中…'
    case 'command':
      return '执行命令中…'
    case 'search':
      return '检索资料中…'
    case 'write':
      return '撰写修订中…'
    case 'thought':
      return '思考推演中…'
    case 'spawn':
    case 'message_subagent':
      return '协同推进中…'
    case 'wait_subagent':
      return '等待回执中…'
    default:
      return '处理推进中…'
  }
}

export function parseIsoTimestampMs(raw) {
  if (typeof raw !== 'string') return NaN
  const trimmed = raw.trim()
  if (!trimmed || !STRICT_ISO_TIMESTAMP_RE.test(trimmed)) return NaN
  return Date.parse(trimmed)
}

export function pickNewerIso(a, b) {
  const ma = parseIsoTimestampMs(a)
  const mb = parseIsoTimestampMs(b)
  if (Number.isFinite(mb) && (!Number.isFinite(ma) || mb > ma)) return b
  if (Number.isFinite(ma)) return a
  return b || a || ''
}

export function pickEarlierIso(a, b) {
  const ma = parseIsoTimestampMs(a)
  const mb = parseIsoTimestampMs(b)
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma <= mb ? a : b
  if (Number.isFinite(ma)) return a
  if (Number.isFinite(mb)) return b
  return a || b || ''
}

function normalizeWaveDispatchKey(rawId) {
  const trimmed = String(rawId || '').trim()
  if (!trimmed) return ''
  return trimmed.replace(/^trace_wk_/i, '').replace(/_\d{10,16}$/, '')
}

export function areSameWaveDispatch(prevDispatchId, incomingDispatchId) {
  const a = String(prevDispatchId || '').trim()
  const b = String(incomingDispatchId || '').trim()
  if (!a || !b) return null
  if (a === b) return true
  const normA = normalizeWaveDispatchKey(a)
  const normB = normalizeWaveDispatchKey(b)
  if (normA && normB && normA === normB) return true
  return false
}

export function normalizeSwarmPost(raw, fallbackSeq = 0, fallbackIso = '') {
  if (!raw || typeof raw !== 'object') return null
  const seq = Number.isFinite(Number(raw.seq)) ? Number(raw.seq) : fallbackSeq
  const who = sanitizeV5InlineText(raw.who || raw.fromAgent || raw.agent || raw.agentLabel || 'member', 48)
  const detail = sanitizeV5InlineText(raw.detail || raw.summary || raw.body || raw.text || '', 600)
  const preview = sanitizeV5InlineText(raw.preview || detail, 140)
  if (!preview && !detail) return null
  const fullTime = String(raw.fullTime || raw.timestamp || fallbackIso || '')
  let time = String(raw.time || '')
  if (!time && fullTime && Number.isFinite(Date.parse(fullTime))) {
    const d = new Date(fullTime)
    time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
  const rawTag = String(raw.tag || '').trim().toLowerCase()
  const tag = ['done', 'pass', 'stall', 'handoff', 'challenge', 'fix'].includes(rawTag) ? rawTag : ''
  return {
    seq,
    time,
    fullTime,
    who,
    ago: String(raw.ago || ''),
    tag,
    preview,
    detail: detail || preview,
    ...(raw.docJump && typeof raw.docJump === 'object' ? { docJump: raw.docJump } : {}),
  }
}

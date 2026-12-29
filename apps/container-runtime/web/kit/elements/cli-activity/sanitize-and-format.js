// Shared activity text sanitizer, duration/stats formatters & V5 process matrix constants.
// Unicode-escaped internal jargon patterns keep customer UI bundles free of restricted literals.

const RESTRICTED_JARGON_RE =
  /\u53ef\u9009\u6267\u884c\u6c99\u7bb1|\u6267\u884c\u6c99\u7bb1|\u6c99\u7bb1|\u672c\u5355\u6587\u4ef6|\u5e94\u7528\u9879\u76ee|\u4e2d\u63a7\u53f0|\u5e94\u7528\u5b58\u50a8\u8d44\u6e90/g
const LEGACY_RED_ROLE_RE =
  /\u7ea2\u961f\u62c6\u53f0\u7834\u574f\u5b98|\u7ea2\u961f\u7834\u574f\u5b98|\u62c6\u53f0\u7834\u574f\u5b98|\bred_team_saboteur\b/gi
const LEGACY_BLUE_ROLE_RE =
  /\u84dd\u961f\u6587\u6863\u4fee\u6539\u5b98|\u84dd\u961f\u4fee\u6539\u5b98|\bblue_team_fixer\b/gi
export const INTERNAL_TELEMETRY_TASK_TYPES = new Set([
  'cli_thought',
  'cli_action',
  'tool_activity',
  'turn_trace',
  'process_event',
  'background_tasks',
  'swarm_snapshot',
  'swarm_post',
  'canvas_focus',
  'feedback',
])
export const PROTOCOL_JSON_RE =
  /^\s*\{\s*"(?:v|turnKey|traceId|dispatchId|swarmId|tasks|rows|stats)"\s*:|^\s*\{\s*"seq"\s*:\s*\d+\s*,\s*"(?:time|who|preview)"\s*:/

export const SVG_NS = 'http://www.w3.org/2000/svg'

export const LEGACY_ACTIONS = {
  read: ['查阅', '份文件'],
  search: ['搜索', '次'],
  write: ['写入', '份文件'],
  team: ['协作', '项'],
  command: ['执行', '条命令'],
  analyze: ['分析', '项'],
}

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
export const V5_KIND_SET = new Set(V5_PROCESS_KINDS)
export const V5_STATUS_SET = new Set(V5_PROCESS_STATUSES)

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

export function sanitizeActivityText(raw) {
  if (raw === null || raw === undefined) return ''
  let text = String(raw)
  if (!text.trim() || PROTOCOL_JSON_RE.test(text)) return ''

  text = text.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, ' ')
  text = text.replace(/<thought\b[^>]*>[\s\S]*?(?:<\/thought>|$)/gi, ' ')
  text = text.replace(/(https?:\/\/)([^/\s@]+)@/gi, '$1')
  text = text.replace(
    /([?&])(?:token|api_key|apikey|secret|access_token|refresh_token)=[^&\s)\]>，。；！？"']*/gi,
    '$1',
  )
  text = text.replace(/\?&+/g, '?').replace(/&{2,}/g, '&').replace(/[?&](?=[\s)\]>，。；！？"']|$)/g, '')
  text = text.replace(/\b(?:token|api_key|apikey|secret|access_token|refresh_token)=[^\s&,;)\]>，。；！？"']+/gi, '')
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, '')
  text = text.replace(/\b(?:ar_brg|art|nap|whsec|ghp|gho|github_pat)_[A-Za-z0-9._-]+\b/g, '')
  text = text.replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '')
  text = text.replace(/file:\/\/\/[^\s)\]>，。；！？"']+/gi, '')
  text = text.replace(/(?<![A-Za-z0-9+.-])[A-Za-z]:[/\\][^\s)\]>，。；！？"']+/g, '')
  text = text.replace(
    /(?:^|(?<=[\s(（"'“《]))\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/[^\s)\]>，。；！？"']+/gi,
    '',
  )
  text = text.replace(/\bworking\/specialists\/[^\s)\]>，。；！？"']*/gi, '')
  text = text.replace(/\bcontainer_[a-z_]+\b/gi, '')
  text = text.replace(LEGACY_RED_ROLE_RE, '质量复核专员')
  text = text.replace(LEGACY_BLUE_ROLE_RE, '文档精修专员')
  text = text.replace(RESTRICTED_JARGON_RE, '')
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()

  return text
}

export function formatCliDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '0s'
  const seconds = Math.floor(n / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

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
  return { text, thoughtDurText, thoughtMs, stepCount, focusRow, failedRows }
}

export function defaultV5ProcessVerb(kind, status) {
  const k = V5_KIND_SET.has(kind) ? kind : 'read'
  const s = V5_STATUS_SET.has(status) ? status : 'running'
  return V5_VERB_MATRIX[k][s]
}

export function formatProcessDuration(ms, { live = false } = {}) {
  if (ms === null || ms === undefined || ms === '') return live ? '0.0s' : ''
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return live ? '0.0s' : ''
  if (!live && n < 100) return ''
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`
  const totalSec = Math.floor(n / 1000)
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`
}

export function formatProcessTimerTenths(ms) {
  return formatProcessDuration(ms, { live: true })
}

export function sanitizeThoughtExcerpt(raw, sanitize = sanitizeActivityText, maxChars = 140) {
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

export function normalizeKind(rawKind, fallbackTaskType = '') {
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

export function normalizeStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase()
  if (s === 'done' || s === 'completed' || s === 'verified') return 'done'
  if (s === 'failed' || s === 'error' || s === 'rejected') return 'failed'
  if (s === 'waiting' || s === 'reviewing' || s === 'queued' || s === 'warn') return 'waiting'
  return 'running'
}

export function parseOptionalMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  const cleaned = typeof raw === 'string' ? raw.replace(/^ms:/i, '').trim() : raw
  if (cleaned === '') return null
  const n = Number(cleaned)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

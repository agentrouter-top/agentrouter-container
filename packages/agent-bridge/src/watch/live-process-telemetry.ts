// XuZhang V5 Live Process Lifecycle (7×4 S2-D) Telemetry, Honest Naming & Short-Action Verbs.
// Implements docs/V5_MODULE_CONTRACTS.md §5.2 with deterministic in-place eventIds,
// zero fake hardcoded personas, and 100% Zod-valid ABP wire mappers.
import type {
  PostAgentEventInput,
  SpecialistRoleProfile,
} from '@agentrouter-top/container-protocol'
import { extractCreatedSubagentPayload, type CreatedSubagentPayload } from '../subagent-tree.ts'
import {
  extractSafeCustomerBasename,
  sanitizeCliTelemetryField,
} from './cli-thought-sanitizer.ts'
import type {
  BackgroundTaskPrimitive,
  BackgroundTaskState,
  ProcessEventKind,
  ProcessEventStatus,
  ProcessLifecycleEvent,
} from './types.ts'

export * from './background-tasks-telemetry.ts'

const BANNED_FAKE_PERSONA_RE = /^(?:专属顾问|ai\s*助手|智能顾问|默认顾问|私人顾问|ai\s*assistant)$/i

const MODEL_DISPLAY_OVERRIDES: Readonly<Record<string, string>> = {
  'gemini-4-neon-xhigh': 'Gemini Neon (XHigh)',
  'gemini-4-neon-high': 'Gemini Neon (High)',
  'gemini-4-neon-medium': 'Gemini Neon (Medium)',
  'gemini-4-neon-low': 'Gemini Neon (Low)',
  'gemini-4-helium-high': 'Gemini Helium (High)',
  'gemini-4-helium-medium': 'Gemini Helium (Medium)',
  'gemini-4-helium-low': 'Gemini Helium (Low)',
  'gemini-4-carbon-high': 'Gemini Carbon (High)',
  'gemini-4-hydrogen-high': 'Gemini Hydrogen (High)',
  'claude-opus-5.5-high': 'Claude Opus 5.5 (High)',
  'claude-opus-5-5-high': 'Claude Opus 5.5 (High)',
  'claude-sonnet-5.5-high': 'Claude Sonnet 5.5 (High)',
  'claude-sonnet-5-5-high': 'Claude Sonnet 5.5 (High)',
}

const KNOWN_EFFORT_SUFFIXES: Readonly<Record<string, string>> = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  med: 'Medium',
  low: 'Low',
}

function readStr(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!args) return ''
  for (const k of keys) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function readNum(args: Record<string, unknown> | undefined, keys: readonly string[]): number | null {
  if (!args) return null
  for (const k of keys) {
    const v = args[k]
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return null
}

function truncateChars(text: string, maxChars: number): string {
  const arr = Array.from(text)
  if (arr.length <= maxChars) return text
  if (maxChars <= 1) return arr.slice(0, Math.max(0, maxChars)).join('')
  return `${arr.slice(0, maxChars - 1).join('').trimEnd()}…`
}

/**
 * Normalize a raw CLI/API model slug into an honest, readable display name.
 * Never fabricates a model name when input is empty or unknown placeholder.
 */
export function formatHonestModelDisplayName(rawModel: string | null | undefined): string | null {
  if (!rawModel || typeof rawModel !== 'string') return null
  const trimmed = rawModel.trim()
  if (!trimmed || /^(?:default|auto|unknown|none|null|undefined)$/i.test(trimmed)) return null

  const lower = trimmed.toLowerCase()
  if (MODEL_DISPLAY_OVERRIDES[lower]) return MODEL_DISPLAY_OVERRIDES[lower]!

  if (/\s/.test(trimmed) && !/[/\\]/.test(trimmed)) {
    return truncateChars(trimmed, 48)
  }

  const slug = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed
  const slugLower = slug.toLowerCase()
  if (MODEL_DISPLAY_OVERRIDES[slugLower]) return MODEL_DISPLAY_OVERRIDES[slugLower]!

  const parts = slug.split(/[-_]+/).filter(Boolean)
  if (parts.length === 0) return null

  let effort: string | null = null
  const tailLower = parts[parts.length - 1]!.toLowerCase()
  if (parts.length > 1 && KNOWN_EFFORT_SUFFIXES[tailLower]) {
    effort = KNOWN_EFFORT_SUFFIXES[tailLower]!
    parts.pop()
  }

  const formattedParts: string[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!
    if (/^\d+$/.test(seg) && i + 1 < parts.length && /^\d+$/.test(parts[i + 1]!)) {
      formattedParts.push(`${seg}.${parts[i + 1]!}`)
      i += 1
      continue
    }
    if (/^gpt$/i.test(seg)) formattedParts.push('GPT')
    else if (/^\d/.test(seg)) formattedParts.push(seg)
    else formattedParts.push(seg.charAt(0).toUpperCase() + seg.slice(1))
  }

  const base = formattedParts.join(' ').trim()
  if (!base) return null
  return truncateChars(effort ? `${base} (${effort})` : base, 48)
}

/**
 * Sanitize a worker/task name while strictly blocking banned fake personas (e.g. "专属顾问").
 */
export function sanitizeHonestTaskName(
  rawName: string | null | undefined,
  fallback = 'coordinator',
  options: {
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
    maxChars?: number
  } = {},
): string {
  const maxChars = options.maxChars ?? 48
  const raw = String(rawName ?? '').replace(/^@+/, '').trim()
  const cleanFallback = BANNED_FAKE_PERSONA_RE.test(fallback.trim())
    ? 'coordinator'
    : fallback.trim() || 'coordinator'

  if (!raw || BANNED_FAKE_PERSONA_RE.test(raw)) return truncateChars(cleanFallback, maxChars)

  if (options.specialists) {
    const lower = raw.toLowerCase()
    const match = options.specialists.find((s) => s.id.toLowerCase() === lower && s.label.trim())
    if (match && !BANNED_FAKE_PERSONA_RE.test(match.label.trim())) {
      return truncateChars(match.label.trim(), maxChars)
    }
  }

  // Preserve exact real ASCII worker/agent roster slugs (e.g. `main-drafter`, `norm-auditor`, `coordinator`)
  // without letting role-replacement regexes mangle substrings like `drafter` inside `main-drafter`.
  if (
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/.test(raw) &&
    !/^(?:ar_brg|art|nap|whsec|ghp|gho|sk-|prj_|fil_|ann_|crd_|hld_|loc_|gst_|container_)/i.test(raw) &&
    !(options.secrets ?? []).some((s) => s && raw.includes(s))
  ) {
    return truncateChars(raw, maxChars)
  }

  const sanitized = sanitizeCliTelemetryField(raw, {
    secrets: options.secrets,
    specialists: options.specialists,
    maxChars,
  })
  if (!sanitized || BANNED_FAKE_PERSONA_RE.test(sanitized)) {
    return truncateChars(cleanFallback, maxChars)
  }
  return sanitized
}

/**
 * Normalize raw CLI / MCP tool names by stripping namespace prefixes such as
 * `default_api:`, `functions.`, and `mcp_<serverName>_` before matching.
 */
export function normalizeCliToolName(toolName: string | null | undefined): string {
  let raw = String(toolName ?? '').trim().toLowerCase()
  if (!raw) return ''
  let prev = ''
  while (raw !== prev) {
    prev = raw
    raw = raw.replace(/^(?:default_api:|functions\.)/i, '')
    raw = raw.replace(/^mcp_[a-z0-9_-]+_(?=container_)/i, '')
    raw = raw.replace(/^mcp_[a-z0-9-]+_/i, '')
  }
  return raw.trim()
}

function unwrapQuotedScalarString(raw: string): string {
  let cur = raw.trim()
  for (let i = 0; i < 2; i += 1) {
    if (cur.startsWith('"') && cur.endsWith('"') && cur.length >= 2) {
      try {
        const parsed = JSON.parse(cur)
        if (typeof parsed === 'string') {
          cur = parsed.trim()
          continue
        }
      } catch {
        break
      }
    }
    break
  }
  return cur
}

function parseInnerMcpArguments(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw !== 'string') return undefined
  let cur: unknown = raw.trim()
  for (let i = 0; i < 2; i += 1) {
    if (typeof cur !== 'string' || !cur) return undefined
    try {
      const parsed: unknown = JSON.parse(cur)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
      if (typeof parsed === 'string') {
        cur = parsed.trim()
        continue
      }
      return undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Unwrap generic MCP wrapper tool calls (`call_mcp_tool` / `use_mcp_tool`) so downstream
 * classifiers, telemetry translators, and trace suppression inspect the real inner MCP tool
 * and its parsed arguments instead of seeing an opaque wrapper.
 */
export function unwrapMcpToolCall(
  toolName: string | null | undefined,
  args?: Record<string, unknown>,
): { toolName: string; args: Record<string, unknown> | undefined } {
  const originalName = String(toolName ?? '').trim()
  const normalized = normalizeCliToolName(originalName)
  if ((normalized === 'call_mcp_tool' || normalized === 'use_mcp_tool') && args) {
    const rawInner = readStr(args, ['ToolName', 'toolName', 'tool_name'])
    const innerToolName = rawInner ? unwrapQuotedScalarString(rawInner) : ''
    if (innerToolName) {
      const innerArgs = parseInnerMcpArguments(args.Arguments ?? args.arguments)
      return {
        toolName: innerToolName,
        args: innerArgs,
      }
    }
  }
  return {
    toolName: originalName,
    args,
  }
}

/**
 * Derive a concise 4–7 char reassuring live runtime action verb for the A3-L1 console.
 */
export function mapToolCallToShortActionVerb(
  toolName: string | null | undefined,
  args?: Record<string, unknown>,
  state: BackgroundTaskState | 'thinking' = 'running',
): string {
  if (state === 'done') return '已完成'
  if (state === 'waiting') return '等待回执中…'
  if (state === 'thinking') return '思考推演中…'

  const unwrapped = unwrapMcpToolCall(toolName, args)
  const effectiveArgs = unwrapped.args
  const raw = normalizeCliToolName(unwrapped.toolName)
  if (!raw) return '思考推演中…'

  if (raw === 'send_message' || raw === 'message_subagent' || raw === 'post_message') {
    return '发送消息中…'
  }
  if (
    raw === 'swarm_wait' ||
    raw === 'wait_subagent' ||
    raw === 'wait_for_subagent' ||
    raw === 'await_subagent' ||
    raw === 'container_wait_reply'
  ) {
    return '等待回执中…'
  }
  if (
    raw === 'read_file' ||
    raw === 'view_file' ||
    raw === 'view_file_outline' ||
    raw === 'view_code_item' ||
    raw === 'container_space_read' ||
    raw === 'container_space_fetch_local' ||
    raw === 'container_list_annotations' ||
    raw === 'container_get_events' ||
    raw === 'read_board'
  ) {
    return '查阅文件中…'
  }
  if (
    raw === 'container_space_list' ||
    raw === 'list_dir' ||
    raw === 'grep_search' ||
    raw === 'find_by_name' ||
    raw === 'search_web' ||
    raw === 'web_search'
  ) {
    return '检索资料中…'
  }
  if (
    raw === 'write_file' ||
    raw === 'write_to_file' ||
    raw === 'edit_file' ||
    raw === 'replace_file_content' ||
    raw === 'multi_replace_file_content' ||
    raw === 'container_space_write' ||
    raw === 'container_space_patch' ||
    raw === 'container_resolve_annotations' ||
    raw === 'container_publish_deliverables' ||
    raw === 'container_post_message' ||
    raw === 'container_post_card'
  ) {
    return '撰写修订中…'
  }
  if (raw === 'container_space_organize' || raw === 'container_space_promote') {
    return '整理目录中…'
  }
  if (raw === 'container_canvas_focus') return '定位预览中…'
  if (raw === 'container_report_feedback') return '同步反馈中…'
  if (raw === 'container_read_platform_thread') return '核对平台支持进度…'
  if (raw === 'container_reply_platform_thread' || raw === 'container_emit_signal') {
    return '同步平台支持信息…'
  }
  if (raw === 'schedule' || raw === 'cron') return '运行中'
  if (raw === 'manage_task') {
    const act = readStr(effectiveArgs, ['Action', 'action']).toLowerCase()
    if (act === 'send_input') return '发送消息中…'
    if (act === 'status' || act === 'list') return '等待回执中…'
    return '协同核验中…'
  }
  if (raw === 'swarm') return '讨论推进中'
  if (
    raw === 'teamwork' ||
    raw === 'invoke_subagent' ||
    raw === 'container_dispatch_specialist' ||
    raw === 'run_workflow'
  ) {
    return '协同核验中…'
  }
  if (
    raw === 'run_command' ||
    raw === 'bash' ||
    raw === 'shell' ||
    raw === 'command_status' ||
    raw === 'send_command_input'
  ) {
    return '执行核验中…'
  }
  return '思考推演中…'
}

/**
 * Honestly classify the runtime primitive behind a tool call or subagent node.
 */
export function resolveRuntimePrimitive(
  toolName: string | null | undefined,
  args?: Record<string, unknown>,
  fallback: BackgroundTaskPrimitive = 'agent',
): BackgroundTaskPrimitive {
  const unwrapped = unwrapMcpToolCall(toolName, args)
  const effectiveArgs = unwrapped.args
  const raw = normalizeCliToolName(unwrapped.toolName)
  if (raw === 'swarm' || raw === 'post_message' || raw === 'read_board' || raw === 'swarm_wait') {
    return 'swarm'
  }
  if (raw === 'schedule' || raw === 'cron') return 'cron'
  if (raw === 'teamwork') return 'teamwork'
  if (raw === 'invoke_subagent' || raw === 'container_dispatch_specialist') {
    const typeName = readStr(effectiveArgs, ['TypeName', 'typeName', 'type_name']).toLowerCase()
    if (typeName === 'teamwork') return 'teamwork'
    return 'agent'
  }
  return fallback
}

/**
 * Map a CLI/MCP tool call to one of the 8 canonical 7×4 S2-D `ProcessEventKind` values.
 */
export function resolveProcessEventKind(
  toolName: string | null | undefined,
  args?: Record<string, unknown>,
): ProcessEventKind | undefined {
  const unwrapped = unwrapMcpToolCall(toolName, args)
  const effectiveArgs = unwrapped.args
  const raw = normalizeCliToolName(unwrapped.toolName)
  if (!raw) return undefined

  if (raw === 'container_canvas_focus') return 'canvas_focus'
  if (raw === 'container_report_feedback') return 'feedback'
  if (raw === 'schedule' || raw === 'cron') return 'cron'

  if (
    raw === 'send_message' ||
    raw === 'message_subagent' ||
    raw === 'post_message' ||
    raw === 'container_post_team_event'
  ) {
    return 'message_subagent'
  }
  if (raw === 'manage_task') {
    const act = readStr(effectiveArgs, ['Action', 'action']).toLowerCase()
    if (act === 'send_input') return 'message_subagent'
    if (act === 'status' || act === 'list') return 'wait_subagent'
    return 'cron'
  }
  if (
    raw === 'swarm_wait' ||
    raw === 'wait_subagent' ||
    raw === 'wait_for_subagent' ||
    raw === 'await_subagent' ||
    raw === 'read_board' ||
    raw === 'container_wait_reply'
  ) {
    return 'wait_subagent'
  }
  if (
    raw === 'invoke_subagent' ||
    raw === 'teamwork' ||
    raw === 'container_dispatch_specialist' ||
    raw === 'run_workflow'
  ) {
    return 'spawn'
  }
  if (raw === 'swarm') {
    const act = readStr(effectiveArgs, ['action']).toLowerCase()
    if (act === 'add') return 'spawn'
    if (act === 'status' || act === 'models') return 'wait_subagent'
    return 'spawn'
  }
  if (
    raw === 'read_file' ||
    raw === 'view_file' ||
    raw === 'view_file_outline' ||
    raw === 'view_code_item' ||
    raw === 'list_dir' ||
    raw === 'container_space_read' ||
    raw === 'container_space_fetch_local' ||
    raw === 'container_space_list' ||
    raw === 'container_list_annotations' ||
    raw === 'container_get_events' ||
    raw === 'grep_search' ||
    raw === 'find_by_name' ||
    raw === 'search_web' ||
    raw === 'web_search'
  ) {
    return 'read'
  }
  return undefined
}

export interface SubagentOutputHints {
  messagedCount?: number
  createdSubagent?: CreatedSubagentPayload
  scheduleId?: string
  cronExpression?: string
}

/**
 * Inspect tool result output for subagent creation, `Messaged N subagent(s)`, or cron schedule IDs.
 */
export function extractSubagentActionHintsFromOutput(
  rawOutput: string | null | undefined,
): SubagentOutputHints {
  if (!rawOutput || typeof rawOutput !== 'string') return {}
  const hints: SubagentOutputHints = {}

  const msgMatch = rawOutput.match(/messaged\s+(\d+)\s+subagents?/i)
  if (msgMatch?.[1]) {
    const n = Number(msgMatch[1])
    if (Number.isInteger(n) && n > 0) hints.messagedCount = n
  }

  const created = extractCreatedSubagentPayload(rawOutput)
  if (created) hints.createdSubagent = created

  const schedMatch = rawOutput.match(/"?(?:scheduleId|taskId|TaskId)"?\s*[:=]\s*"?([a-zA-Z0-9_-]{3,64})"?/)
  if (schedMatch?.[1] && /cron|schedule|timer/i.test(rawOutput)) {
    hints.scheduleId = schedMatch[1]
  }
  return hints
}

export function formatCronCadenceLabel(args: Record<string, unknown> | undefined): string {
  const cronExpr = readStr(args, ['CronExpression', 'cronExpression', 'cron'])
  const durSec = readNum(args, ['DurationSeconds', 'durationSeconds'])
  if (cronExpr) {
    const everyMin = cronExpr.match(/^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/)
    if (everyMin?.[1]) return `${everyMin[1]}m`
    const everyHour = cronExpr.match(/^0\s+\*\/(\d+)\s+\*\s+\*\s+\*$/)
    if (everyHour?.[1]) return `${everyHour[1]}h`
    return cronExpr.slice(0, 20)
  }
  if (durSec !== null && durSec > 0) {
    if (durSec >= 60 && durSec % 60 === 0) return `${Math.round(durSec / 60)}m`
    return `${Math.round(durSec)}s`
  }
  return ''
}

function formatCanvasViewFallback(view: string): string {
  switch (view.toLowerCase()) {
    case 'brief':
      return '项目简报'
    case 'swarm':
      return '专家白板'
    case 'personal':
      return '个人资料空间'
    default:
      return '左侧文档画布'
  }
}

export interface TranslateProcessLifecycleContext {
  eventId: string
  turnKey: string
  startedAt: string
  updatedAt: string
  durationMs?: number
  count?: number
  knownFileNames?: ReadonlyMap<string, string>
  secrets?: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  fallbackTarget?: string
  fallbackSummary?: string
}

/**
 * Translate any bridge CLI/MCP tool call into a canonical 7×4 `ProcessLifecycleEvent`
 * matching `docs/V5_MODULE_CONTRACTS.md` §5.2.
 */
export function translateToolCallToProcessLifecycle(
  toolName: string | null | undefined,
  rawArgs: Record<string, unknown> | undefined,
  status: ProcessEventStatus,
  ctx: TranslateProcessLifecycleContext,
): ProcessLifecycleEvent | null {
  const unwrapped = unwrapMcpToolCall(toolName, rawArgs)
  const args = unwrapped.args
  const kind = resolveProcessEventKind(unwrapped.toolName, args)
  if (!kind) return null

  const fieldOpts = { secrets: ctx.secrets, specialists: ctx.specialists }
  const clean = (raw: string | undefined, maxChars = 160): string =>
    raw ? sanitizeCliTelemetryField(raw, { ...fieldOpts, maxChars }) : ''

  const resolveDocTarget = (): string => {
    const fileId = readStr(args, ['fileId', 'targetFileId', 'id'])
    if (fileId && ctx.knownFileNames?.has(fileId)) {
      return ctx.knownFileNames.get(fileId)!
    }
    const rawPath = readStr(args, ['path', 'Path', 'filename', 'targetFilename', 'filePath', 'file'])
    const base = extractSafeCustomerBasename(rawPath)
    if (base) return base
    return clean(ctx.fallbackTarget, 72)
  }

  let verb = ''
  let target = ''
  let summary = ''

  if (kind === 'read') {
    const doc = resolveDocTarget()
    const query = clean(readStr(args, ['query', 'Query', 'Pattern', 'pattern']), 48)
    const count = ctx.count && ctx.count > 1 ? ctx.count : 1
    target = doc || (query ? `「${query}」` : '') || clean(ctx.fallbackTarget, 72) || '项目资料'
    if (status === 'running') {
      verb = query ? '正在检索资料' : '正在查阅文件'
      summary = target
    } else if (status === 'waiting') {
      verb = '等待文件读取'
      summary = target
    } else if (status === 'failed') {
      verb = '读取文件失败'
      summary = `${target} · 暂无法读取`
    } else {
      verb = count > 1 ? `查阅了 ${count} 份文件` : query ? '已检索资料' : '查阅了 1 份文件'
      summary = target
    }
  } else if (kind === 'spawn') {
    const tasks = Array.isArray(args?.tasks) ? args!.tasks : []
    const nArg = readNum(args, ['n'])
    const count =
      ctx.count ??
      (tasks.length > 0 ? tasks.length : nArg && nArg > 1 ? Math.floor(nArg) : 1)
    const rawRole = readStr(args, ['Role', 'role', 'name', 'specialistRole'])
    const roleName = rawRole ? sanitizeHonestTaskName(rawRole, rawRole, fieldOpts) : ''
    const detail = clean(readStr(args, ['Description', 'summary', 'brief']), 90)
    target = roleName || (count > 1 ? `${count} 位专才` : '协作专才')
    if (status === 'running') {
      verb = count > 1 ? `正在派出 ${count} 位专才` : '正在派出专才'
      summary = [roleName, detail].filter(Boolean).join(' · ') || target
    } else if (status === 'waiting') {
      verb = `${count} 位专才排队中`
      summary = roleName || '等待并发槽位自动释放'
    } else if (status === 'failed') {
      verb = '专才启动失败'
      summary = roleName ? `${roleName} · 已回退主引擎继续处理` : '已回退主引擎继续处理'
    } else {
      verb = count > 1 ? `派出了 ${count} 位专才` : '派出了 1 位专才'
      summary = [roleName, detail].filter(Boolean).join(' · ') || target
    }
  } else if (kind === 'message_subagent') {
    const count = Math.max(1, ctx.count ?? 1)
    const rawRecipient = readStr(args, ['to', 'recipient', 'agent', 'target', 'name', 'role'])
    const rawText = readStr(args, ['text', 'message', 'content', 'Input', 'summary'])
    const mentionMatch = !rawRecipient ? rawText.match(/@([a-zA-Z0-9_\-\u4e00-\u9fff]{1,32})/) : null
    const recipient = sanitizeHonestTaskName(
      rawRecipient || mentionMatch?.[1] || '',
      `${count} 位专才`,
      fieldOpts,
    )
    const cleanNote = clean(rawText.replace(/^(?:@[a-zA-Z0-9_\-\u4e00-\u9fff]+\s*)+/, ''), 96)
    target = recipient
    if (status === 'running') {
      verb = '正在联络专才'
      summary = [recipient, cleanNote].filter(Boolean).join(' · ') || `向 ${recipient} 发送指令`
    } else if (status === 'waiting') {
      verb = '等待专才读取'
      summary = `${recipient} · 指令已入队`
    } else if (status === 'failed') {
      verb = '联络专才失败'
      summary = `${recipient} · 暂未送达`
    } else {
      verb = `已联络 ${count} 位专才`
      summary = [recipient, cleanNote].filter(Boolean).join(' · ') || `${recipient} · 指令已送达`
    }
  } else if (kind === 'wait_subagent') {
    const count = ctx.count && ctx.count > 1 ? ctx.count : 0
    const rawTarget = clean(readStr(args, ['target', 'name', 'TaskId', 'since']), 48)
    target = rawTarget || (count > 1 ? `${count} 位专才` : '协作专才')
    if (status === 'running') {
      verb = count > 1 ? `正在等待 ${count} 位专才回执` : '正在等待专才回执'
      summary = clean(ctx.fallbackSummary, 120) || target
    } else if (status === 'waiting') {
      verb = '等待确认'
      summary = clean(ctx.fallbackSummary, 120) || target
    } else if (status === 'failed') {
      verb = '专才回执异常'
      summary = clean(ctx.fallbackSummary, 120) || '已采用部分结果继续推进'
    } else {
      verb = count > 1 ? `已收到 ${count} 份专才回执` : '已收到专才回执'
      summary = clean(ctx.fallbackSummary, 120) || target
    }
  } else if (kind === 'canvas_focus') {
    const view = readStr(args, ['view']) || 'doc'
    const doc = resolveDocTarget()
    const section = clean(readStr(args, ['section']), 48)
    const page = readNum(args, ['page'])
    const locSuffix = [section, page ? `P.${page}` : ''].filter(Boolean).join(' ')
    target = doc || formatCanvasViewFallback(view)
    if (status === 'running') {
      verb = '正在定位左侧预览'
      summary = doc ? `《${doc}》${locSuffix ? ` ${locSuffix}` : ''}` : formatCanvasViewFallback(view)
    } else if (status === 'waiting') {
      verb = '目标文档同步中'
      summary = doc ? `等待《${doc}》写入落盘后定位` : '等待画布同步'
    } else if (status === 'failed') {
      verb = '左侧定位失败'
      summary = doc ? `《${doc}》暂无法定位` : '左侧画布定位失败'
    } else {
      verb = '已在左侧打开'
      summary = doc
        ? `已在左侧打开 《${doc}》${locSuffix ? ` ${locSuffix}` : ''}`
        : `已在左侧切换至${formatCanvasViewFallback(view)}`
    }
  } else if (kind === 'feedback') {
    target = '产品改进反馈'
    if (status === 'running') {
      verb = '正在提交改进反馈'
      summary = '正在提交改进反馈 (不含项目原文)'
    } else if (status === 'waiting') {
      verb = '反馈等待同步'
      summary = '改进反馈排队等待同步 (不含项目原文)'
    } else if (status === 'failed') {
      verb = '反馈提交失败'
      summary = '改进反馈暂未送达，不影响当前项目推进'
    } else {
      verb = '已提交改进反馈'
      summary = '已提交改进反馈 (不含项目原文)'
    }
  } else {
    const cadence = formatCronCadenceLabel(args)
    const promptHint = clean(readStr(args, ['Prompt', 'prompt', 'name']), 64)
    target = [promptHint || '定时巡检', cadence].filter(Boolean).join(' · ')
    if (status === 'running') {
      verb = '正在执行定时巡检'
      summary = target
    } else if (status === 'waiting') {
      verb = '定时巡检待确认'
      summary = target
    } else if (status === 'failed') {
      verb = '本次巡检已跳过'
      summary = `${target} · 稍后自动重试`
    } else {
      verb = '定时巡检已启用'
      summary = target
    }
  }

  return {
    eventId: ctx.eventId,
    turnKey: ctx.turnKey,
    kind,
    status,
    verb: truncateChars(verb, 48),
    ...(target ? { target: truncateChars(target, 96) } : {}),
    summary: truncateChars(summary || verb, 180),
    ...(ctx.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(ctx.durationMs)) } : {}),
    startedAt: ctx.startedAt,
    updatedAt: ctx.updatedAt,
  }
}

/**
 * Deterministic in-place lifecycle reducer keyed strictly by `eventId`.
 * Guarantees every process event mutates in-place without duplicating rows.
 */
export class ProcessLifecycleReducer {
  private readonly order: string[] = []
  private readonly items = new Map<string, ProcessLifecycleEvent>()

  upsert(incoming: ProcessLifecycleEvent): ProcessLifecycleEvent {
    const existing = this.items.get(incoming.eventId)
    if (!existing) {
      this.order.push(incoming.eventId)
      this.items.set(incoming.eventId, { ...incoming })
      return this.items.get(incoming.eventId)!
    }

    const startedAt = existing.startedAt || incoming.startedAt
    const startMs = Date.parse(startedAt)
    const updMs = Date.parse(incoming.updatedAt)
    const computedDuration =
      incoming.durationMs !== undefined
        ? Math.max(0, Math.round(incoming.durationMs))
        : Number.isFinite(startMs) && Number.isFinite(updMs) && updMs >= startMs
          ? Math.round(updMs - startMs)
          : existing.durationMs

    const merged: ProcessLifecycleEvent = {
      ...existing,
      ...incoming,
      startedAt,
      ...(computedDuration !== undefined ? { durationMs: computedDuration } : {}),
    }
    this.items.set(incoming.eventId, merged)
    return merged
  }

  get(eventId: string): ProcessLifecycleEvent | undefined {
    return this.items.get(eventId)
  }

  list(): ProcessLifecycleEvent[] {
    return this.order.map((id) => this.items.get(id)!).filter(Boolean)
  }

  clear(): void {
    this.order.length = 0
    this.items.clear()
  }
}

/**
 * Map a unified 7×4 `ProcessLifecycleEvent` into a 100% `PostAgentEventInputSchema`-valid
 * `team_activity` event following `docs/V5_MODULE_CONTRACTS.md` §5.2.
 */
export function mapProcessEventToAgentEvent(
  event: ProcessLifecycleEvent,
  ctx: {
    projectId: string
    agentRole: string
    agentLabel: string
    lane: 'frontdesk' | 'worker'
    emitTick?: number
  },
): PostAgentEventInput {
  const safeTurn = event.turnKey.slice(0, 128)
  const safeEventId = event.eventId.slice(0, 128)
  const durPart =
    typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
      ? String(Math.max(0, Math.round(event.durationMs)))
      : ''
  const targetScope = `${event.kind}|${event.status}|${event.verb}|${durPart}`.slice(0, 256)
  const taskType =
    event.kind === 'thought'
      ? 'cli_thought'
      : event.kind === 'canvas_focus'
        ? 'canvas_focus'
        : event.kind === 'feedback'
          ? 'feedback'
          : 'process_event'
  const tickPart =
    event.status === 'running' && ctx.emitTick !== undefined
      ? `running:${ctx.emitTick}`
      : event.status
  const safeLabel = sanitizeHonestTaskName(ctx.agentLabel, ctx.agentRole).slice(0, 120)

  return {
    idempotencyKey: `pe:${ctx.projectId}:${safeEventId}:${tickPart}`.slice(0, 128),
    actor: {
      name: safeLabel,
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      waveId: safeTurn,
      dispatchId: safeEventId,
    },
    payload: {
      kind: 'team_activity',
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      status:
        event.status === 'done'
          ? 'done'
          : event.status === 'failed'
            ? 'error'
            : event.status === 'waiting'
              ? 'reviewing'
              : 'working',
      waveId: safeTurn,
      dispatchId: safeEventId,
      taskType,
      targetScope,
      ...(event.target ? { targetSection: event.target.slice(0, 256) } : {}),
      summary: (event.summary || event.verb).slice(0, 2000),
      ...(event.status === 'done' ? { progress: 100 } : {}),
      lane: ctx.lane,
    },
  }
}

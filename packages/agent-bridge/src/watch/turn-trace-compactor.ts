// Canonical Antigravity-CLI-Grade Turn Trace Compactor & `turn_trace` Wire Mapper.
// Owns MCP tool-name prefix normalization, reply/bookkeeping wrapper suppression,
// rich kind classification, turn-level thought consolidation, consecutive same-kind
// coalescing, and middle-elision folding inside the Watch daemon so the frontend
// remains a pure display renderer with minimal Postgres/SSE wire traffic.
import { createHash } from 'node:crypto'
import type { PostAgentEventInput } from '@agentrouter-top/container-protocol'
import { sanitizeCliTelemetryField } from './cli-thought-sanitizer.ts'
import {
  normalizeCliToolName,
  resolveProcessEventKind,
  sanitizeHonestTaskName,
  unwrapMcpToolCall,
} from './live-process-telemetry.ts'
import type { CliActionCategory } from './types.ts'

export type TurnTraceRowKind =
  | 'thought'
  | 'read'
  | 'command'
  | 'search'
  | 'write'
  | 'tool'
  | 'spawn'
  | 'message_subagent'
  | 'wait_subagent'
  | 'canvas_focus'
  | 'feedback'
  | 'cron'
  | 'elided'

export type TurnTraceRowStatus = 'running' | 'done' | 'waiting' | 'failed' | 'elided'

export interface TurnTraceStats {
  total: number
  read: number
  command: number
  search: number
  write: number
  collab: number
  other: number
}

export interface TurnTraceSourceEntry {
  id: string
  kind: Exclude<TurnTraceRowKind, 'elided'>
  status: Exclude<TurnTraceRowStatus, 'elided'>
  verb: string
  target?: string
  summary?: string
  durationMs?: number | null
  startedAt?: string
  updatedAt?: string
  targetFileId?: string
  basename?: string
  section?: string
  page?: number
  canvasView?: string
  resumable?: boolean
}

export interface TurnTraceDisplayRow {
  id: string
  kind: TurnTraceRowKind
  status: TurnTraceRowStatus
  verb: string
  summary?: string
  target?: string
  durationMs?: number
  startedAt?: string
  updatedAt?: string
  elided?: boolean
  elidedCount?: number
  targetFileId?: string
  basename?: string
  section?: string
  page?: number
  canvasView?: string
  resumable?: boolean
}

export interface TurnTraceWirePayload {
  v: 1
  turnKey: string
  stats?: TurnTraceStats
  rows: TurnTraceDisplayRow[]
}

const SUPPRESSED_WRAPPER_TOOLS = new Set([
  'container_post_message',
  'container_post_card',
  'container_reply_platform_thread',
  'container_read_platform_thread',
  'container_emit_signal',
  'update_steps',
])

const COMMAND_TOOLS = new Set([
  'run_command',
  'bash',
  'shell',
  'run_workflow',
  'command_status',
  'send_command_input',
])

const SEARCH_TOOLS = new Set([
  'container_space_list',
  'list_dir',
  'grep_search',
  'find_by_name',
  'search_web',
  'web_search',
])

const WRITE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'container_space_write',
  'container_space_patch',
  'container_space_organize',
  'container_space_promote',
  'container_resolve_annotations',
  'container_publish_deliverables',
  'container_propose_vault',
])

const COALESCABLE_KINDS = new Set<Exclude<TurnTraceRowKind, 'elided'>>([
  'thought',
  'read',
  'command',
  'search',
  'write',
  'tool',
  'spawn',
  'message_subagent',
  'wait_subagent',
  'cron',
])

const GENERIC_TOOL_TARGETS = new Set(['推进当前处理步骤', '当前项目资料'])
const GENERIC_TOOL_VERBS = new Set(['执行操作', '执行了操作', '正在执行操作', '专项处理'])
const DEFAULT_MAX_WIRE_BYTES = 1_900

function truncateChars(text: string, maxChars: number): string {
  const arr = Array.from(text)
  if (arr.length <= maxChars) return text
  if (maxChars <= 1) return arr.slice(0, Math.max(0, maxChars)).join('')
  return `${arr.slice(0, maxChars - 1).join('').trimEnd()}…`
}

/**
 * Determine whether a tool call is a pure reply-delivery / checklist wrapper or silent feedback
 * that must NEVER emit noisy S2-D trace rows.
 */
export function isSuppressedTraceTool(
  toolName: string | null | undefined,
  args?: Record<string, unknown>,
): boolean {
  const unwrapped = unwrapMcpToolCall(toolName, args)
  const normalized = normalizeCliToolName(unwrapped.toolName)
  if (!normalized) return false
  if (normalized === 'container_report_feedback' && unwrapped.args?.silent === true) {
    return true
  }
  return SUPPRESSED_WRAPPER_TOOLS.has(normalized)
}

/**
 * Classify a CLI / MCP tool call into one of the 12 rich canonical trace kinds
 * (`thought`, `read`, `command`, `search`, `write`, `tool`, `spawn`, `message_subagent`,
 * `wait_subagent`, `canvas_focus`, `feedback`, `cron`), stripping namespace/MCP prefixes first.
 */
export function classifyTurnTraceKind(
  toolName: string | null | undefined,
  args?: Record<string, unknown>,
  fallbackCategory?: CliActionCategory,
): Exclude<TurnTraceRowKind, 'elided'> {
  const unwrapped = unwrapMcpToolCall(toolName, args)
  const normalized = normalizeCliToolName(unwrapped.toolName)
  if (COMMAND_TOOLS.has(normalized)) return 'command'
  if (SEARCH_TOOLS.has(normalized)) return 'search'
  if (WRITE_TOOLS.has(normalized)) return 'write'
  const procKind = resolveProcessEventKind(normalized, unwrapped.args)
  if (procKind) return procKind
  if (fallbackCategory === 'command') return 'command'
  if (fallbackCategory === 'search') return 'search'
  if (fallbackCategory === 'write') return 'write'
  if (fallbackCategory === 'read') return 'read'
  if (fallbackCategory === 'team') return 'spawn'
  return 'tool'
}

/**
 * Compute monotonic multi-dimension effort counters across ALL raw non-thought actions in a turn
 * (including rows folded into middle-elision).
 */
export function computeTurnTraceStats(
  entries: readonly TurnTraceSourceEntry[],
): TurnTraceStats {
  let read = 0
  let command = 0
  let search = 0
  let write = 0
  let collab = 0
  let other = 0
  for (const e of entries) {
    if (!e || !e.id || e.kind === 'thought') continue
    if (e.kind === 'read') read += 1
    else if (e.kind === 'command') command += 1
    else if (e.kind === 'search') search += 1
    else if (e.kind === 'write') write += 1
    else if (
      e.kind === 'spawn' ||
      e.kind === 'message_subagent' ||
      e.kind === 'wait_subagent'
    ) {
      collab += 1
    } else {
      other += 1
    }
  }
  const total = read + command + search + write + collab + other
  return { total, read, command, search, write, collab, other }
}

/**
 * Sanitize a thought excerpt to a concise single-line preview (never multi-paragraph raw fullText).
 */
export function sanitizeSingleLineThoughtExcerpt(
  raw: string | null | undefined,
  maxChars = 140,
  secrets?: readonly string[],
): string {
  if (!raw || !String(raw).trim()) return ''
  let text = String(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-•*]|\d+\.)\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
  text = sanitizeCliTelemetryField(text, { secrets, maxChars })
  return truncateChars(text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim(), maxChars)
}

interface WorkingItem {
  id: string
  kind: Exclude<TurnTraceRowKind, 'elided'>
  status: Exclude<TurnTraceRowStatus, 'elided'>
  verb: string
  target: string
  summary: string
  durationMs: number | null
  startedAt: string
  updatedAt: string
  targetFileId?: string
  basename?: string
  section?: string
  page?: number
  canvasView?: string
  resumable?: boolean
  rawCount: number
  rawTargets: string[]
  rawKindCounts: Partial<Record<Exclude<TurnTraceRowKind, 'elided'>, number>>
}

function isPinned(item: Pick<WorkingItem, 'kind' | 'status'>): boolean {
  return item.status !== 'done' || item.kind === 'canvas_focus' || item.kind === 'feedback'
}

function stripLeadingVerb(verb: string, text: string): string {
  const s = text.trim()
  const v = verb.trim()
  if (!s) return ''
  if (v && s === v) return ''
  if (v && s.startsWith(v)) {
    return s.slice(v.length).replace(/^[\s·:：-]+/, '').trim()
  }
  return s
}

function extractConciseLabel(entry: Pick<TurnTraceSourceEntry, 'kind' | 'verb' | 'target' | 'summary'>): string {
  const target = (entry.target ?? '').trim()
  const verb = (entry.verb ?? '').trim()
  const ctx = stripLeadingVerb(verb, entry.summary ?? '')
  if (entry.kind === 'tool' || entry.kind === 'cron') {
    if (target && !GENERIC_TOOL_TARGETS.has(target)) return target
    if (verb && !GENERIC_TOOL_VERBS.has(verb)) return verb
    return ctx || target || verb
  }
  return target || ctx || verb
}

function formatConciseTargets(labels: readonly string[], maxUnique = 3): string {
  const counts = new Map<string, number>()
  for (const raw of labels) {
    const label = raw.trim()
    if (!label) continue
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  if (counts.size === 0) return ''
  const formatted: string[] = []
  for (const [label, cnt] of counts.entries()) {
    formatted.push(cnt > 1 ? `${label} ×${cnt}` : label)
  }
  if (formatted.length <= maxUnique) {
    return formatted.join(', ')
  }
  return `${formatted.slice(0, maxUnique).join(', ')}, +${formatted.length - maxUnique}`
}

function isRoleLikeLabel(label: string): boolean {
  const s = label.trim()
  if (!s) return false
  return (
    /专员|专才|官|师|负责人|主笔|撰稿|总控|顾问|auditor|writer|reviewer|checker|analyst|drafter|verifier|qa|lead|coordinator/i.test(
      s,
    ) || /^[a-z0-9]+-[a-z0-9-]+$/i.test(s)
  )
}

function toWorkingItem(entry: TurnTraceSourceEntry): WorkingItem {
  const kind = entry.kind
  const verb = (entry.verb || '').trim()
  const target = (entry.target || '').trim()
  const summary =
    kind === 'thought'
      ? sanitizeSingleLineThoughtExcerpt(entry.summary || entry.target || '', 140)
      : (entry.summary || target || '').replace(/[\r\n]+/g, ' ').trim()
  const label = extractConciseLabel({ kind, verb, target, summary })
  const durationMs =
    typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
      ? Math.round(entry.durationMs)
      : null
  return {
    id: entry.id,
    kind,
    status: entry.status,
    verb,
    target,
    summary,
    durationMs,
    startedAt: entry.startedAt ?? '',
    updatedAt: entry.updatedAt ?? entry.startedAt ?? '',
    ...(entry.targetFileId ? { targetFileId: entry.targetFileId } : {}),
    ...(entry.basename ? { basename: entry.basename } : {}),
    ...(entry.section ? { section: entry.section } : {}),
    ...(entry.page !== undefined ? { page: entry.page } : {}),
    ...(entry.canvasView ? { canvasView: entry.canvasView } : {}),
    ...(entry.resumable ? { resumable: true } : {}),
    rawCount: 1,
    rawTargets: label ? [label] : [],
    rawKindCounts: { [kind]: 1 },
  }
}

function mergeGroup(group: readonly WorkingItem[]): WorkingItem {
  if (group.length === 1) return group[0]!

  const first = group[0]!
  const last = group[group.length - 1]!
  const kind = first.kind
  let totalRawCount = 0
  const allTargets: string[] = []
  const rawKindCounts: Partial<Record<Exclude<TurnTraceRowKind, 'elided'>, number>> = {}
  let totalDurationMs = 0
  let hasDuration = false

  for (const item of group) {
    totalRawCount += item.rawCount
    allTargets.push(...item.rawTargets)
    for (const [k, cnt] of Object.entries(item.rawKindCounts)) {
      const key = k as Exclude<TurnTraceRowKind, 'elided'>
      rawKindCounts[key] = (rawKindCounts[key] ?? 0) + (cnt ?? 0)
    }
    if (item.durationMs !== null) {
      totalDurationMs += item.durationMs
      hasDuration = true
    }
  }

  let verb = first.verb
  let groupedCtx = ''

  if (kind === 'thought') {
    verb = '思考了'
    for (let i = group.length - 1; i >= 0; i -= 1) {
      const cand = group[i]!.summary.trim()
      if (cand) {
        groupedCtx = cand
        break
      }
    }
  } else {
    groupedCtx = formatConciseTargets(allTargets, 3)
    if (kind === 'read') verb = `查阅了 ${totalRawCount} 份文件`
    else if (kind === 'command') verb = `执行了 ${totalRawCount} 条命令`
    else if (kind === 'search') verb = `检索了 ${totalRawCount} 次资料`
    else if (kind === 'write') verb = `修订了 ${totalRawCount} 处文稿`
    else if (kind === 'tool') verb = `执行了 ${totalRawCount} 项操作`
    else if (kind === 'spawn') {
      const roleLike = allTargets.length === 0 || allTargets.some(isRoleLikeLabel)
      verb = roleLike ? `派出了 ${totalRawCount} 位专才` : `协同了 ${totalRawCount} 项任务`
    } else if (kind === 'message_subagent') verb = `已联络 ${totalRawCount} 位专才`
    else if (kind === 'wait_subagent') verb = `已收到 ${totalRawCount} 份回执`
    else if (kind === 'cron') verb = `执行了 ${totalRawCount} 次巡检`
  }

  return {
    id: first.id,
    kind,
    status: 'done',
    verb,
    target: kind === 'thought' ? '' : groupedCtx,
    summary: groupedCtx,
    durationMs: hasDuration ? Math.round(totalDurationMs) : null,
    startedAt: first.startedAt || last.startedAt,
    updatedAt: last.updatedAt || first.updatedAt,
    rawCount: totalRawCount,
    rawTargets: allTargets,
    rawKindCounts,
  }
}

function coalesceAdjacent(items: readonly WorkingItem[]): WorkingItem[] {
  const out: WorkingItem[] = []
  let run: WorkingItem[] = []

  const flush = () => {
    if (run.length === 0) return
    out.push(mergeGroup(run))
    run = []
  }

  for (const item of items) {
    if (isPinned(item) || !COALESCABLE_KINDS.has(item.kind)) {
      flush()
      out.push(item)
      continue
    }
    if (run.length === 0 || run[0]!.kind === item.kind) {
      run.push(item)
    } else {
      flush()
      run = [item]
    }
  }
  flush()
  return out
}

function toDisplayRow(item: WorkingItem): TurnTraceDisplayRow {
  const row: TurnTraceDisplayRow = {
    id: item.id,
    kind: item.kind,
    status: item.status,
    verb: item.verb,
  }
  if (item.summary) row.summary = truncateChars(item.summary, 140)
  if (item.target && item.target !== item.summary) row.target = truncateChars(item.target, 96)
  if (item.durationMs !== null && (item.status === 'running' || item.durationMs >= 100)) {
    row.durationMs = item.durationMs
  }
  if (item.status === 'running' && item.startedAt) row.startedAt = item.startedAt
  if (item.targetFileId) row.targetFileId = item.targetFileId
  if (item.basename) row.basename = truncateChars(item.basename, 96)
  if (item.section) row.section = truncateChars(item.section, 48)
  if (item.page !== undefined) row.page = item.page
  if (item.canvasView) row.canvasView = item.canvasView
  if (item.resumable) row.resumable = true
  return row
}

/**
 * Pure canonical Antigravity-CLI-grade folding pipeline for a single turn's process entries.
 * Always produces `<= 6` ultra-crisp display rows for settled turns (plus any active/pinned rows).
 */
export function compactTurnTraceRows(
  entries: readonly TurnTraceSourceEntry[],
  turnKey = '',
): TurnTraceDisplayRow[] {
  if (!entries || entries.length === 0) return []

  const normalized = entries.filter((e) => Boolean(e && e.id)).map(toWorkingItem)
  if (normalized.length === 0) return []

  // Step 1: Self-recovered mid-turn retry demotion — if a failed row is followed later in
  // the same turn by ANY non-failed step (`done` | `running` | `waiting`), treat that earlier
  // failed attempt as self-recovered (`done`, normal foldable row) rather than pinning crimson `✕`.
  let lastNonFailedIdx = -1
  for (let i = normalized.length - 1; i >= 0; i -= 1) {
    const st = normalized[i]!.status
    if (st === 'done' || st === 'running' || st === 'waiting') {
      lastNonFailedIdx = i
      break
    }
  }
  if (lastNonFailedIdx > 0) {
    for (let i = 0; i < lastNonFailedIdx; i += 1) {
      if (normalized[i]!.status === 'failed') {
        normalized[i]!.status = 'done'
        delete normalized[i]!.resumable
      }
    }
  }

  // Step 1b: Strict chronological auto-finalize — if an earlier `thought` is still `running`
  // when ANY subsequent tool/action (`feedback`, `canvas_focus`, `read`, `command`, etc.)
  // has already started or completed after it, finalize that earlier thought (`status: 'done'`)
  // so a spinning thought NEVER sits above a completed action inside `turn_trace.rows`.
  for (let i = 0; i < normalized.length - 1; i += 1) {
    const cur = normalized[i]!
    if (cur.kind !== 'thought' || cur.status !== 'running') continue
    const laterAction = normalized.slice(i + 1).find((later) => later.kind !== 'thought')
    if (!laterAction) continue
    cur.status = 'done'
    if (!cur.verb || cur.verb === '正在思考') {
      cur.verb = '思考了'
    }
    if (cur.durationMs === null && cur.startedAt && laterAction.startedAt) {
      const sMs = Date.parse(cur.startedAt)
      const eMs = Date.parse(laterAction.startedAt)
      if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs >= sMs) {
        cur.durationMs = Math.round(eMs - sMs)
      }
    }
  }

  // Step 2: Consecutive same-kind coalescing (preserving pinned rows untouched)
  let items = coalesceAdjacent(normalized)

  // Step 3: Turn-level settled thought consolidation into 1 opening rail thought
  const settledThoughts = items.filter((r) => r.kind === 'thought' && r.status === 'done')
  const hasActiveThought = items.some((r) => r.kind === 'thought' && r.status !== 'done')
  if (settledThoughts.length >= 2 && (items.length > 3 || !hasActiveThought)) {
    const consolidated = mergeGroup(settledThoughts)
    const remaining = items.filter((r) => !(r.kind === 'thought' && r.status === 'done'))
    items = [consolidated, ...coalesceAdjacent(remaining)]
  }

  // Step 4: Antigravity middle-elision folding when > 5 rows
  if (items.length > 5) {
    const headCount = items[0]?.kind === 'thought' ? 3 : 2
    const tailStart = items.length - 2
    if (tailStart > headCount) {
      const head = items.slice(0, headCount)
      const middle = items.slice(headCount, tailStart)
      const tail = items.slice(tailStart)

      const middlePinned: WorkingItem[] = []
      const middleFoldable: WorkingItem[] = []
      for (const row of middle) {
        if (isPinned(row)) middlePinned.push(row)
        else middleFoldable.push(row)
      }

      const totalRawActions = middleFoldable.reduce((sum, r) => sum + r.rawCount, 0)
      if (middleFoldable.length >= 1 && totalRawActions >= 2) {
        const counts: Partial<Record<Exclude<TurnTraceRowKind, 'elided'>, number>> = {}
        for (const r of middleFoldable) {
          for (const [k, cnt] of Object.entries(r.rawKindCounts)) {
            const key = k as Exclude<TurnTraceRowKind, 'elided'>
            counts[key] = (counts[key] ?? 0) + (cnt ?? 0)
          }
        }
        const readCnt = counts.read ?? 0
        const cmdCnt = counts.command ?? 0
        const searchCnt = counts.search ?? 0
        const writeCnt = counts.write ?? 0
        const collabCnt =
          (counts.spawn ?? 0) + (counts.message_subagent ?? 0) + (counts.wait_subagent ?? 0)
        const toolCnt = (counts.tool ?? 0) + (counts.cron ?? 0)
        const thoughtCnt = counts.thought ?? 0

        const parts: string[] = []
        if (readCnt > 0) parts.push(`查阅 ${readCnt} 份`)
        if (cmdCnt > 0) parts.push(`命令 ${cmdCnt} 条`)
        if (searchCnt > 0) parts.push(`检索 ${searchCnt} 次`)
        if (writeCnt > 0) parts.push(`修订 ${writeCnt} 处`)
        if (collabCnt > 0) parts.push(`协作 ${collabCnt} 项`)
        if (toolCnt > 0) parts.push(`操作 ${toolCnt} 项`)
        if (thoughtCnt > 0) parts.push(`思考 ${thoughtCnt} 次`)

        const summary = `… 省略中间 ${totalRawActions} 项操作（${parts.join(' · ')}）…`
        const elidedRow: TurnTraceDisplayRow = {
          id: `elided_${turnKey || head[0]?.id || 'turn'}_${totalRawActions}`,
          kind: 'elided',
          status: 'elided',
          elided: true,
          elidedCount: totalRawActions,
          verb: '',
          summary,
        }
        const assembled = [
          ...head.map(toDisplayRow),
          elidedRow,
          ...middlePinned.map(toDisplayRow),
          ...tail.map(toDisplayRow),
        ]
        return [
          ...assembled.filter((r) => r.status !== 'running'),
          ...assembled.filter((r) => r.status === 'running'),
        ]
      }
    }
  }

  const display = items.map(toDisplayRow)
  return [
    ...display.filter((r) => r.status !== 'running'),
    ...display.filter((r) => r.status === 'running'),
  ]
}

/**
 * Stateful per-turn compactor that tracks raw source entries by `id` (strict in-place updates)
 * and computes deterministic folded display snapshots + change digests.
 */
export class TurnTraceCompactor {
  readonly turnKey: string
  private readonly order: string[] = []
  private readonly entries = new Map<string, TurnTraceSourceEntry>()
  private lastEmittedDigest = ''

  constructor(turnKey: string) {
    this.turnKey = turnKey
  }

  upsert(incoming: TurnTraceSourceEntry): void {
    if (!incoming.id) return
    const existing = this.entries.get(incoming.id)
    if (!existing) {
      this.order.push(incoming.id)
      this.entries.set(incoming.id, { ...incoming })
      return
    }
    this.entries.set(incoming.id, {
      ...existing,
      ...incoming,
      startedAt: existing.startedAt || incoming.startedAt,
      durationMs:
        incoming.durationMs !== undefined && incoming.durationMs !== null
          ? incoming.durationMs
          : existing.durationMs,
      resumable: incoming.status === 'failed' ? (incoming.resumable ?? existing.resumable) : undefined,
    })
  }

  size(): number {
    return this.order.length
  }

  getSourceEntries(): TurnTraceSourceEntry[] {
    return this.order.map((id) => this.entries.get(id)!).filter(Boolean)
  }

  getRows(): TurnTraceDisplayRow[] {
    return compactTurnTraceRows(this.getSourceEntries(), this.turnKey)
  }

  getStats(): TurnTraceStats {
    return computeTurnTraceStats(this.getSourceEntries())
  }

  buildWirePayload(): TurnTraceWirePayload {
    const entries = this.getSourceEntries()
    return {
      v: 1,
      turnKey: this.turnKey,
      stats: computeTurnTraceStats(entries),
      rows: compactTurnTraceRows(entries, this.turnKey),
    }
  }

  computeDigest(payload: TurnTraceWirePayload = this.buildWirePayload()): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          stats: payload.stats ?? null,
          rows: payload.rows.map((r) => [
            r.id,
            r.kind,
            r.status,
            r.verb,
            r.summary ?? '',
            r.durationMs ?? null,
            r.elidedCount ?? 0,
            r.basename ?? '',
            r.section ?? '',
            r.page ?? null,
          ]),
        }),
      )
      .digest('hex')
      .slice(0, 16)
  }

  hasChangesSinceLastEmit(payload: TurnTraceWirePayload = this.buildWirePayload()): boolean {
    if (payload.rows.length === 0) return false
    return this.computeDigest(payload) !== this.lastEmittedDigest
  }

  markEmitted(payload: TurnTraceWirePayload = this.buildWirePayload()): void {
    this.lastEmittedDigest = this.computeDigest(payload)
  }

  clear(): void {
    this.order.length = 0
    this.entries.clear()
    this.lastEmittedDigest = ''
  }
}

/**
 * Serialize a `TurnTraceWirePayload` to compact JSON strictly within `maxBytes` (default 1900 bytes).
 */
export function serializeTurnTracePayload(
  payload: TurnTraceWirePayload,
  maxBytes = DEFAULT_MAX_WIRE_BYTES,
): string {
  const encode = (rows: TurnTraceDisplayRow[]) =>
    JSON.stringify({
      v: 1,
      turnKey: payload.turnKey,
      ...(payload.stats ? { stats: payload.stats } : {}),
      rows,
    })

  let json = encode(payload.rows)
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json

  // Progressively trim summary/target fields so wire payload ALWAYS stays <= maxBytes
  for (const cap of [96, 60, 36, 20]) {
    const trimmed = payload.rows.map((r) => ({
      ...r,
      ...(r.summary ? { summary: truncateChars(r.summary, cap) } : {}),
      ...(r.target ? { target: truncateChars(r.target, Math.min(cap, 48)) } : {}),
    }))
    json = encode(trimmed)
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) return json
  }

  // Last-resort safety: keep opening thought + elided/tail rows within budget
  const slim = payload.rows.slice(0, 6).map((r) => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    verb: truncateChars(r.verb, 24),
    ...(r.summary ? { summary: truncateChars(r.summary, 18) } : {}),
    ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
    ...(r.elided ? { elided: true, elidedCount: r.elidedCount } : {}),
  }))
  return encode(slim)
}

/**
 * Map a folded `TurnTraceWirePayload` into ONE compact, 100% `PostAgentEventInputSchema`-valid
 * `team_activity` (`taskType: 'turn_trace'`) event.
 */
export function mapTurnTraceToAgentEvent(
  payload: TurnTraceWirePayload,
  ctx: {
    projectId: string
    turnId: string
    agentRole: string
    agentLabel: string
    lane: 'frontdesk' | 'worker'
    emitSeq?: number
    final?: boolean
  },
): PostAgentEventInput {
  const safeTurn = payload.turnKey.slice(0, 128)
  const safeTurnId = ctx.turnId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'turn'
  const dispatchId = `trace_${safeTurnId}`.slice(0, 128)
  const safeLabel = sanitizeHonestTaskName(ctx.agentLabel, ctx.agentRole).slice(0, 120)

  const hasRunning = payload.rows.some((r) => r.status === 'running')
  const hasWaiting = payload.rows.some((r) => r.status === 'waiting')
  const hasUnrecoveredFailed = payload.rows.some((r, idx) => {
    if (r.status !== 'failed') return false
    return !payload.rows
      .slice(idx + 1)
      .some((later) => later.status === 'done' || later.status === 'running' || later.status === 'waiting')
  })
  const wireStatus: 'working' | 'reviewing' | 'error' | 'done' = hasRunning
    ? 'working'
    : hasWaiting
      ? 'reviewing'
      : hasUnrecoveredFailed
        ? 'error'
        : 'done'

  const serialized = serializeTurnTracePayload(payload, DEFAULT_MAX_WIRE_BYTES)
  const digest = createHash('sha256').update(serialized).digest('hex').slice(0, 10)
  const seqSuffix = ctx.final ? 'done' : `s${ctx.emitSeq ?? digest}`

  const activeOrLast =
    [...payload.rows].reverse().find((r) => r.status === 'running') ??
    payload.rows[payload.rows.length - 1]
  const headline = activeOrLast
    ? [activeOrLast.verb, activeOrLast.summary].filter(Boolean).join(' ').trim()
    : '本轮处理记录'

  return {
    idempotencyKey: `tt:${ctx.projectId}:${dispatchId}:${seqSuffix}`.slice(0, 128),
    actor: {
      name: safeLabel,
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      waveId: safeTurn,
      dispatchId,
    },
    payload: {
      kind: 'team_activity',
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      status: wireStatus,
      waveId: safeTurn,
      dispatchId,
      taskType: 'turn_trace',
      targetScope: `v1|rows:${payload.rows.length}|${wireStatus}`.slice(0, 256),
      targetSection: truncateChars(headline, 160),
      summary: serialized,
      ...(wireStatus === 'done' ? { progress: 100 } : {}),
      lane: ctx.lane,
    },
  }
}

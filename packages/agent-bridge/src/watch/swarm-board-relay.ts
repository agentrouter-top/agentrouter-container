// Incremental Antigravity Native Swarm Board Relay + Teamwork Subagent Milestone Emitter.
// Tails `<appDataDir>/brain/<conversationId>/.system_generated/swarm/{swarm.json,plan.json,members.json,board.jsonl}`
// using tracked byte offsets & monotonic `lastSeq` (zero duplicate replays), strictly sanitizes
// local filesystem paths, credentials/tokens, shell commands, and internal jargon, and emits
// throttled, bounded structured Post cards + roster/thread snapshots respecting `cliStreamProfile` byte budgets.
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  CliStreamProfile,
  PostAgentEventInput,
  SpecialistRoleProfile,
  UpdateStudioStatusRequest,
} from '@agentrouter-top/container-protocol'
import {
  TurnEdgeBudget,
  filterOutboundTurnEvent,
  filterStudioStatusUpdate,
  redactSecrets,
  resolveCliStreamProfile,
  sanitizeEdgeText,
  utf8JsonBytes,
  type SubagentTreeSnapshot,
} from '../edge-filter.ts'
import {
  getAgyTranscriptPath,
  isSafeConversationId,
  resolveAgyAppDataDir,
  unwrapTranscriptArg,
} from '../subagent-tree.ts'
import {
  extractFileHintsFromToolOutput,
  extractSafeCustomerBasename,
  mapCliActionToAgentEvent,
  mapCliThoughtToAgentEvent,
  sanitizeCliTelemetryField,
  sanitizeCliThoughtText,
  translateToolCallToCliAction,
  type SanitizedCliThought,
  type TranslatedCliAction,
} from './cli-stream-telemetry.ts'
import {
  BackgroundTasksTracker,
  ProcessLifecycleReducer,
  buildSwarmBoardLivePayload,
  buildSwarmBoardLivePostItem,
  extractSubagentActionHintsFromOutput,
  formatHonestModelDisplayName,
  mapBackgroundTasksToAgentEvent,
  mapBackgroundTasksToStudioStatus,
  mapProcessEventToAgentEvent,
  mapSwarmLivePostToAgentEvent,
  mapSwarmLiveSnapshotToAgentEvent,
  mapToolCallToShortActionVerb,
  normalizeCliToolName,
  resolveProcessEventKind,
  resolveRuntimePrimitive,
  sanitizeHonestTaskName,
  translateToolCallToProcessLifecycle,
  unwrapMcpToolCall,
} from './live-process-telemetry.ts'
import { sanitizeWatchCustomerSummary } from './prompt-safety.ts'
import {
  TurnTraceCompactor,
  classifyTurnTraceKind,
  compactTurnTraceRows,
  computeTurnTraceStats,
  isSuppressedTraceTool,
  mapTurnTraceToAgentEvent,
  sanitizeSingleLineThoughtExcerpt,
  serializeTurnTracePayload,
  type TurnTraceDisplayRow,
  type TurnTraceRowKind,
  type TurnTraceRowStatus,
  type TurnTraceSourceEntry,
  type TurnTraceStats,
  type TurnTraceWirePayload,
} from './turn-trace-compactor.ts'

export {
  BackgroundTasksTracker,
  ProcessLifecycleReducer,
  TurnTraceCompactor,
  buildSwarmBoardLivePayload,
  classifyTurnTraceKind,
  compactTurnTraceRows,
  computeTurnTraceStats,
  extractFileHintsFromToolOutput,
  extractSafeCustomerBasename,
  extractSubagentActionHintsFromOutput,
  formatHonestModelDisplayName,
  isSuppressedTraceTool,
  mapBackgroundTasksToAgentEvent,
  mapBackgroundTasksToStudioStatus,
  mapCliActionToAgentEvent,
  mapCliThoughtToAgentEvent,
  mapProcessEventToAgentEvent,
  mapSwarmLivePostToAgentEvent,
  mapSwarmLiveSnapshotToAgentEvent,
  mapToolCallToShortActionVerb,
  mapTurnTraceToAgentEvent,
  normalizeCliToolName,
  resolveProcessEventKind,
  resolveRuntimePrimitive,
  sanitizeCliTelemetryField,
  sanitizeCliThoughtText,
  sanitizeHonestTaskName,
  sanitizeSingleLineThoughtExcerpt,
  serializeTurnTracePayload,
  translateToolCallToCliAction,
  translateToolCallToProcessLifecycle,
  unwrapMcpToolCall,
  type SanitizedCliThought,
  type TranslatedCliAction,
  type TurnTraceDisplayRow,
  type TurnTraceRowKind,
  type TurnTraceRowStatus,
  type TurnTraceSourceEntry,
  type TurnTraceStats,
  type TurnTraceWirePayload,
}
import { parseStreamToolArgs, type StreamJsonStepActivity } from './runner-command.ts'
import {
  type BackgroundTaskItem,
  type BackgroundTaskPrimitive,
  type BackgroundTaskState,
  type CliActionCategory,
  type CliActionEvent,
  type CliActionStatus,
  type CliThoughtEvent,
  type CliThoughtStatus,
  type CollaborationMode,
  type ProcessEventKind,
  type ProcessEventStatus,
  type ProcessLifecycleEvent,
  type SwarmBoardLivePayload,
  type WorkerActivityEvent,
} from './types.ts'

export type SwarmBoardPostTag =
  | 'handoff'
  | 'challenge'
  | 'fix'
  | 'verified'
  | 'done'
  | 'update'

export type SwarmRosterMemberState = 'working' | 'waiting' | 'done' | 'stopped' | 'error'

export interface SwarmRosterMember {
  name: string
  label: string
  state: SwarmRosterMemberState
  role: string
  model?: string | null
  lastPostAt?: string
}

export interface SwarmThreadProgress {
  id: string
  title: string
  progress: number
  completedTasks?: number
  totalTasks?: number
}

export interface SwarmBoardPost {
  seq: number
  fromAgent: string
  fromLabel: string
  toAgents: string[]
  toLabels: string[]
  tag: SwarmBoardPostTag
  summary: string
  timestamp: string
  rosterSnapshot: SwarmRosterMember[]
  threadsSnapshot: SwarmThreadProgress[]
}

export interface SwarmBoardSnapshot {
  swarmId: string
  goalTitle: string
  goalLine?: string
  mode: CollaborationMode
  activeCount: number
  totalCount: number
  rosterSnapshot: SwarmRosterMember[]
  threadsSnapshot: SwarmThreadProgress[]
  latestPostSeq: number
  postCount?: number
  completedFolded?: string[]
  livePayload?: SwarmBoardLivePayload
  updatedAt: string
}

export interface ToolActivityStep {
  stepKey: string
  label: string
  status: 'running' | 'done' | 'warn'
  startedAt: string
  completedAt?: string
  durationMs?: number
  lastActivityAt: string
  staleWarning?: boolean
  elapsedMs?: number
}

export type SwarmBoardRelayEvent =
  | {
      kind: 'swarm_board_post'
      projectId: string
      swarmId: string
      collaborationMode: CollaborationMode
      post: SwarmBoardPost
    }
  | {
      kind: 'swarm_board_snapshot'
      projectId: string
      swarmId: string
      collaborationMode: CollaborationMode
      snapshot: SwarmBoardSnapshot
    }
  | {
      kind: 'tool_activity'
      projectId: string
      turnId: string
      collaborationMode: CollaborationMode
      step: ToolActivityStep
      stepsCount: number
      lastActivityAt: string
      staleWarning: boolean
      elapsedMs: number
    }
  | {
      kind: 'process_event'
      projectId: string
      event: ProcessLifecycleEvent
    }
  | {
      kind: 'turn_trace'
      projectId: string
      turnId: string
      payload: TurnTraceWirePayload
    }
  | WorkerActivityEvent
  | CliThoughtEvent
  | CliActionEvent

export interface SwarmBoardTeamEventSink {
  postTeamEvent?: (projectId: string, event: SwarmBoardRelayEvent) => Promise<unknown> | unknown
  postEvent?: (projectId: string, input: PostAgentEventInput) => Promise<unknown>
  updateStudioStatus?: (projectId: string, input: UpdateStudioStatusRequest) => Promise<unknown>
}

export interface SwarmBoardRelayOptions {
  projectId: string
  conversationId: string
  client: SwarmBoardTeamEventSink
  appDataDir?: string
  env?: Record<string, string | undefined>
  cliStreamProfile?: CliStreamProfile | null
  turnBudget?: TurnEdgeBudget
  secrets?: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  knownFileNames?: ReadonlyMap<string, string>
  turnKey?: string
  coordinatorModel?: string | null
  collaborationMode?: CollaborationMode
  pollIntervalMs?: number
  minEmitIntervalMs?: number
  maxPostsPerPoll?: number
  maxSummaryChars?: number
  emitProtocolEvents?: boolean
  now?: () => number
  onLog?: (
    level: 'INFO' | 'WARN' | 'ERROR',
    event: string,
    fields?: Record<string, string | number | boolean | null | undefined>,
  ) => void
}

export interface SwarmBoardRelayPollResult {
  foundSwarmDir: boolean
  newPostsParsed: number
  postsEmitted: number
  snapshotEmitted: boolean
  lastSeq: number
  byteOffset: number
}

export interface SwarmBoardRelayStats {
  byteOffset: number
  lastSeq: number
  postsEmitted: number
  snapshotsEmitted: number
  postsSuppressed: number
  bytesSaved: number
  running: boolean
}

const DEFAULT_POLL_INTERVAL_MS = 2_000
const DEFAULT_MIN_EMIT_INTERVAL_MS = 1_200
const DEFAULT_MAX_POSTS_PER_POLL = 8
const DEFAULT_MAX_SUMMARY_CHARS = 240
const MAX_BOARD_READ_CHUNK_BYTES = 256 * 1024
const MAX_ROSTER_MEMBERS = 16
const MAX_THREADS = 8
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const FS_RETRY_DELAYS_MS = [0, 30, 80]

const GENERIC_AGENT_LABELS: Readonly<Record<string, string>> = {
  coordinator: '项目总控',
  monitor: '进度巡检',
  all: '全体专才',
  team: '协作团队',
  analyst: '需求分析专员',
  drafter: '主笔专员',
  writer: '主笔撰稿',
  reviewer: '合规复核官',
  verifier: '质量验收官',
  qa: '质量核验官',
  compliance: '合规审查官',
  assembler: '交付负责人',
  lead: '交付负责人',
  designer: '视觉设计师',
  architect: '方案架构师',
  researcher: '资料调研员',
  worker: '协作专员',
  agent: '协作专员',
}

const SHELL_COMMAND_LINE_RE =
  /^\s*(?:\$|PS\s+[^>]+>|>\s*)?(?:git|npm|npx|node|pnpm|yarn|kubectl|docker|ssh|scp|curl|wget|pwsh|powershell|bash|sh|cmd|chmod|chown|mkdir|rm|cp|mv|ls|cat|grep|rg|sed|awk|python|python3|pip|vitest|tsc|gh|Get-ChildItem|Get-Content|Set-Location|Select-String|Remove-Item|Copy-Item)\b.*$/gim

const INLINE_SHELL_CMD_RE =
  /`(?:git|npm|npx|node|kubectl|docker|ssh|curl|pwsh|powershell|rm\s+-rf|cd\s+|gh\s+|vitest|tsc)[^`\n]{0,240}`/gi

const EXTRA_SECRET_RES: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:DATABASE_URL|API_KEY|ACCESS_TOKEN|SECRET_KEY|PASSWORD|PRIVATE_KEY|AR_[A-Z0-9_]*(?:TOKEN|SECRET|KEY))\s*[:=]\s*[^\s"'`,;)}\]]+/gi,
]

const INTERNAL_SWARM_JARGON_RES: readonly RegExp[] = [
  /\b(?:worktree|origin\/main|origin\/dev|HEAD|SHA|sha256:[a-f0-9]+)\b/gi,
  /\b(?:Vitest|typecheck|tsc|ESLint|Playwright|Chromium|JSDOM|Zod|JSONL|SSE|DOM|HTTP\s*\d{3})\b/gi,
  /\b(?:check-module-ownership(?:\.mjs)?|MODULE_OWNERSHIP\.json|package-lock\.json|tsconfig\.json)\b/gi,
  /\b(?:board\.jsonl|members\.json|plan\.json|swarm\.json|transcript\.jsonl|watch\.log|settings\.json)\b/gi,
  /\b(?:cloud_mcp|MCP|innerHTML|outerHTML|insertAdjacentHTML|k3s|GHCR|PVC|PID|coolify|ghcr\.io\/[^\s)]+)\b/gi,
  /\b(?:prj|fil|ann|crd|hld|loc|gst|wave|dispatch|node)_[A-Za-z0-9_-]{3,}\b/gi,
  /\bcontainer_[a-z_]+\b/gi,
  /\bPR\s*#\d+\b/gi,
  /\b(?:feat|fix|chore|refactor)\/[a-z0-9._/-]+\b/gi,
  /@\s*`?[a-f0-9]{7,40}`?/gi,
  /`[a-f0-9]{7,40}`/gi,
  /\(\s*#\d+\s*\)/g,
  /(?:^|(?<=\s))#\d{1,5}(?=\s|[，。、,.：:;；)）]|$)/g,
]

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function stableHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

/**
 * Safely resolve `<appDataDir>/brain/<conversationId>/.system_generated/swarm`.
 * Strictly rejects path-traversal or multi-segment `conversationId` values.
 */
export function getAgySwarmDir(
  conversationId: string,
  options: { appDataDir?: string; env?: Record<string, string | undefined> } = {},
): string {
  const cleanId = conversationId.trim()
  if (!isSafeConversationId(cleanId)) {
    throw new Error(`Invalid conversationId for swarm directory: ${conversationId}`)
  }
  const baseDir = options.appDataDir
    ? path.resolve(options.appDataDir)
    : resolveAgyAppDataDir(options.env)
  return path.join(baseDir, 'brain', cleanId, '.system_generated', 'swarm')
}

/**
 * Convert an internal agent roster name into a friendly customer-facing label.
 */
export function formatSwarmAgentLabel(
  rawName: string | null | undefined,
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[],
): string {
  const clean = String(rawName ?? '')
    .replace(/^@+/, '')
    .trim()
  if (!clean) return '协作专员'

  const lower = clean.toLowerCase()
  if (specialists && specialists.length > 0) {
    for (const s of specialists) {
      if (s.id.toLowerCase() === lower && s.label.trim()) {
        return s.label.trim()
      }
    }
  }

  if (GENERIC_AGENT_LABELS[lower]) {
    return GENERIC_AGENT_LABELS[lower]!
  }

  // If already contains CJK characters, sanitize and keep readable display name
  if (/[\u4e00-\u9fff]/.test(clean)) {
    return sanitizeEdgeText(clean, { maxChars: 24 }) || '协作专员'
  }

  // Heuristic friendly role mapping for hyphenated/underscored swarm worker names
  if (/(?:verify|verifier|audit|check)/.test(lower)) return '质量验收官'
  if (/(?:compliance|review|qa|guard)/.test(lower)) return '合规复核官'
  if (/(?:writer|draft|copy|doc|masterdoc|content)/.test(lower)) return '主笔撰稿'
  if (/(?:analyst|research|triage|intake|mining)/.test(lower)) return '需求分析师'
  if (/(?:ui|polish|design|visual|style|frontend|preview|board)/.test(lower)) return '界面体验专员'
  if (/(?:entitlement|billing|commerce|pricing|quota)/.test(lower)) return '权益方案专员'
  if (/(?:deploy|ops|infra|relay|bridge|server)/.test(lower)) return '交付协同专员'
  if (/(?:lead|assemble|coordinator|chief)/.test(lower)) return '交付负责人'

  // Safe humanized fallback (no raw underscores/hyphens)
  const parts = clean
    .split(/[-_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
  return parts.join(' ').slice(0, 24) || '协作专员'
}

/**
 * Extract deduplicated `@agent` target names mentioned in a board message.
 */
export function extractSwarmMentions(rawText: string, fromAgent?: string): string[] {
  if (!rawText) return []
  const selfLower = (fromAgent ?? '').trim().toLowerCase()
  const found: string[] = []
  const seen = new Set<string>()
  const re = /(?:^|[\s(（【\[,:：;；])@([a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9_\-\u4e00-\u9fff]{0,31})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rawText)) !== null) {
    const candidate = m[1]!.trim()
    const lower = candidate.toLowerCase()
    if (!candidate || lower === selfLower || seen.has(lower)) continue
    // Skip email-like or hex-SHA mentions
    if (/^[a-f0-9]{7,40}$/i.test(candidate)) continue
    seen.add(lower)
    found.push(candidate)
    if (found.length >= 6) break
  }
  return found
}

/**
 * Classify a swarm board post into one of the 6 UI semantic tags.
 */
export function classifySwarmPostTag(
  rawText: string,
  kind?: string,
  toAgents: readonly string[] = [],
): SwarmBoardPostTag {
  const text = String(rawText || '').trim()
  if (!text) return 'update'

  // Explicit [done] marker (standard swarm completion convention)
  if (/(?:^|\s)\[done\]/i.test(text)) {
    return 'done'
  }

  // Verification / QA PASS (must not be a failure/rejection notice)
  const hasPassSignal =
    /(?:\*\*PASS\*\*|\bPASS\b|验收通过|复核通过|审核通过|质检通过|校验通过|已通过验收|cleared\s+to\s+(?:open\s+pr|merge))/i.test(
      text,
    )
  const hasRejectSignal =
    /(?:\*\*FAIL\*\*|\bFAIL\b|\bREJECT(?:ED)?\b|挑刺|打回|退回|发现.{0,24}(?:冲突|偏差|问题|缺陷|漏洞|不一致|错误|疏漏|遗漏|漏项)|需(?:要)?(?:修复|修改|修订|整改|补充)|请(?:修订|修正|整改|修改)|blocking|blocker|fixes?\s+needed|mismatch|regression\s+found)/i.test(
      text,
    )

  if (hasRejectSignal) {
    return 'challenge'
  }
  if (hasPassSignal) {
    return 'verified'
  }

  // Fix / resolved response
  if (
    /(?:已修复|修复完成|已修正|已解决|已按.{0,12}(?:修改|修订|修复)|both\s+fixes|fixes?\s+(?:from|are)\s+applied|\bfixed\b|resolved\s+(?:all|the)\s+(?:issues?|findings?))/i.test(
      text,
    )
  ) {
    return 'fix'
  }

  // Explicit completion prose without [done]
  if (/(?:已完工|全部完成|交付完成|任务已完成|all\s+\d+\/\d+\s+.*(?:complete|passed))/i.test(text)) {
    return 'done'
  }

  // Handoff / brief / delegation / review request targeting another specialist
  if (
    kind === 'brief' ||
    (toAgents.length > 0 &&
      /(?:交接|请.{0,12}(?:核验|验收|复核|接手|继续|处理|审阅)|已分派|handoff|ready\s+for\s+(?:review|verification)|please\s+(?:verify|review)|ping\s+@|owned\s+by)/i.test(
        text,
      ))
  ) {
    return 'handoff'
  }

  if (toAgents.length > 0 && !toAgents.every((a) => a.toLowerCase() === 'coordinator')) {
    return 'handoff'
  }

  return 'update'
}

function defaultSummaryForTag(
  tag: SwarmBoardPostTag,
  toLabels: readonly string[],
  kind?: string,
): string {
  const target = toLabels.length > 0 ? `@${toLabels[0]}` : ''
  if (kind === 'brief') {
    return target ? `已分派专项任务给 ${target} 并启动协同处理` : '已分派专项任务并启动协同处理'
  }
  switch (tag) {
    case 'handoff':
      return target ? `已完成当前环节并交接给 ${target} 继续推进` : '已完成当前环节并进入下一协同阶段'
    case 'challenge':
      return target ? `发现待完善项，已反馈给 ${target} 补充修订` : '复核发现待完善项，正在安排修订'
    case 'fix':
      return '已根据复核意见完成修订并同步更新'
    case 'verified':
      return '质量复核与一致性校验已通过'
    case 'done':
      return '本阶段专项任务已全部完成并同步成果'
    default:
      return '已同步最新协同进展并持续推进'
  }
}

/**
 * Strictly sanitize & de-jargonize raw swarm board text before it leaves the local bridge NIC.
 * Strips local OS paths, UNC paths, tokens/secrets, raw fenced code/shell commands, and internal jargon.
 */
export function sanitizeSwarmPostText(
  raw: string | null | undefined,
  options: {
    maxChars?: number
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
    kind?: string
    tag?: SwarmBoardPostTag
    toLabels?: readonly string[]
  } = {},
): string {
  const maxChars = Math.max(24, options.maxChars ?? DEFAULT_MAX_SUMMARY_CHARS)
  if (!raw || !String(raw).trim()) {
    return options.tag ? defaultSummaryForTag(options.tag, options.toLabels ?? [], options.kind) : ''
  }

  let text = String(raw)

  // 1. For lengthy coordinator briefs, extract only the headline / first clean title line
  if (options.kind === 'brief') {
    const firstNonEmpty = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('###') && !l.startsWith('---'))
    text = firstNonEmpty ?? text.slice(0, 260)
  }

  // 2. Strip fenced code blocks completely (often shell commands, JSON dumps, diffs)
  text = text.replace(/```[\s\S]*?```/g, ' ')

  // 3. Strip explicit shell command lines and backticked shell commands
  text = text.replace(SHELL_COMMAND_LINE_RE, ' ')
  text = text.replace(INLINE_SHELL_CMD_RE, ' ')

  // 4. Redact additional credentials/tokens before general edge sanitization
  for (const re of EXTRA_SECRET_RES) {
    text = text.replace(re, '[REDACTED]')
  }

  // 5. Run core edge sanitizer FIRST so full Windows/POSIX paths (`C:\Users\...\secret.env`,
  //    `D:\AgentTeam\...\db.ts`, `/Users/.../key.pem`), <think>/<thought>, Bearer/ar_brg_/art_/sk-,
  //    and forbidden jargon are cleanly removed as whole paths before stripping bare filenames.
  text = sanitizeEdgeText(text, { secrets: options.secrets })

  // 6. Strip remaining UNC paths, .system_generated, .gemini, relative repo/code paths, and code filenames
  text = text.replace(/\\\\[A-Za-z0-9._-]+\\[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]+/g, '')
  text = text.replace(/`?[A-Za-z0-9_./\\-]*\.system_generated[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]*`?/gi, '')
  text = text.replace(/`?[A-Za-z0-9_./\\-]*\.gemini[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]*`?/gi, '')
  text = text.replace(
    /`?(?:apps|packages|docs|scripts|server|web|src|test)\/[A-Za-z0-9_./\\*-]+`?/gi,
    '',
  )
  text = text.replace(
    /`?[A-Za-z0-9_.-]+\.(?:jsonl|json|tsx|jsx|ts|js|mjs|cjs|css|html|yaml|yml|sh|ps1|bat|cmd|log|env)`?(?=$|[\s"'`<>()[\]（）【】《》，,。.;；！？!?])/gi,
    '',
  )

  // 7. Strip [路径已隐藏] / [REDACTED] and leftover Bearer prefixes cleanly so user copy reads naturally
  text = text.replace(/\[路径已隐藏\]/g, '')
  text = text.replace(/\bBearer\s+\[REDACTED\]/gi, '')
  text = text.replace(/\[REDACTED\]/g, '')
  text = text.replace(/\bBearer\b/gi, '')

  // 8. Strip leading @mentions and [done] tags from summary body (structured fields already carry them!)
  text = text.replace(/^(?:@[a-zA-Z0-9_\-\u4e00-\u9fff]+\s*)+/g, '')
  text = text.replace(/^\[done\]\s*/i, '')
  text = text.replace(/^\*\*PASS\*\*\s*(?:on\b)?\s*/i, '验收通过：')
  text = text.replace(/^\*\*FAIL\*\*\s*(?:on\b)?\s*/i, '发现待修复问题：')

  // 9. Strip markdown headings, bold/code markup, URLs, and internal engineering jargon
  text = text.replace(/https?:\/\/[^\s)）\]>]+/gi, '')
  text = text.replace(/^#{1,6}\s+/gm, '')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/`([^`]+)`/g, '$1')
  for (const re of INTERNAL_SWARM_JARGON_RES) {
    text = text.replace(re, '')
  }

  // 10. Run watch customer summary normalizer for specialist role labels & internal dispatch cleanup
  text = sanitizeWatchCustomerSummary(text, undefined, options.specialists)

  // 11. Collapse multi-line bullet dumps into a clean human summary, skipping lines emptied by redaction
  const cleanLines = text
    .split(/\r?\n+/)
    .map((line) =>
      line
        .replace(/^[-*•\d.)\s]+/, '')
        .replace(/\s{2,}/g, ' ')
        .trim(),
    )
    .filter((line) => {
      if (line.length < 4) return false
      if (/^[^\p{L}\p{N}]+$/u.test(line)) return false
      // Skip fragment lines that were merely path/secret preambles ("读取 和 与", "凭据")
      if (/^(?:读取|查看|凭据|密钥|路径|文件|命令|执行|在|和|与|及|的|了|[:：，,。\s])+$/.test(line)) {
        return false
      }
      return true
    })
  let compact = cleanLines.slice(0, 4).join('；')
  compact = compact
    .replace(/\(\s*[,;·•\s-]*\)/g, '')
    .replace(/（\s*[,;，；·•\s-]*）/g, '')
    .replace(/[，,、；;：:]\s*[，,、；;：:]+/g, '，')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·•—–\-:：，,；;]+|[\s·•—–\-:：，,；;]+$/g, '')
    .trim()

  if (!compact || compact.length < 4 || /^[^\p{L}\p{N}]+$/u.test(compact)) {
    return options.tag ? defaultSummaryForTag(options.tag, options.toLabels ?? [], options.kind) : ''
  }

  const chars = Array.from(compact)
  if (chars.length > maxChars) {
    return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
  }
  return compact
}

interface RawSwarmJson {
  swarm_id?: string
  created_at?: string
}

interface RawPlanThread {
  id?: string
  title?: string
  goal?: string
  tasks?: unknown[]
  progress?: number
}

interface RawPlanJson {
  goal?: { title?: string; line?: string }
  tasks?: Record<string, string>
  threads?: RawPlanThread[]
}

interface RawMemberEntry {
  role?: string
  phase?: string
  desired_state?: string
  wake_mode?: string
  killed?: boolean
  model?: string
  model_id?: string
  model_display_name?: string
  modelDisplayName?: string
  last_post_time?: string
  updated_at?: string
  started_at?: string
}

interface RawMembersJson {
  title?: string
  members?: Record<string, RawMemberEntry>
}

interface RawBoardEntry {
  seq?: number
  agent?: string
  text?: string
  time?: string
  kind?: string
}

function normalizeTimestampIso(raw: unknown, fallbackNowMs: number): string {
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    // Handle `2026-12-25 18:24:25` or full ISO string
    const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed
    const parsed = Date.parse(normalized)
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  return new Date(fallbackNowMs).toISOString()
}

export function parseSwarmRoster(
  membersJson: RawMembersJson | null,
  planJson: RawPlanJson | null,
  doneAgents: ReadonlySet<string>,
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[],
  memberLastPostAt?: ReadonlyMap<string, string>,
): SwarmRosterMember[] {
  const membersMap =
    membersJson?.members && typeof membersJson.members === 'object' ? membersJson.members : {}
  const plannedTasks = new Set(
    planJson?.tasks && typeof planJson.tasks === 'object'
      ? Object.keys(planJson.tasks).map((k) => k.toLowerCase())
      : [],
  )

  const roster: SwarmRosterMember[] = []
  for (const [name, entry] of Object.entries(membersMap)) {
    if (!name || !entry || typeof entry !== 'object') continue
    const lower = name.toLowerCase()
    if (lower === 'monitor') continue
    const isKilled =
      entry.killed === true ||
      String(entry.phase ?? '').toUpperCase() === 'KILLED' ||
      String(entry.desired_state ?? '').toUpperCase() === 'KILLED'
    const isInCurrentPlan = plannedTasks.has(lower) || lower === 'coordinator'
    if (isKilled && !isInCurrentPlan) continue

    let state: SwarmRosterMemberState = 'waiting'
    const phase = String(entry.phase ?? '').toUpperCase()
    const desired = String(entry.desired_state ?? '').toUpperCase()
    const wakeMode = String(entry.wake_mode ?? '').toLowerCase()

    if (doneAgents.has(lower) || (isKilled && isInCurrentPlan)) {
      state = 'done'
    } else if (phase === 'ERROR' || desired === 'ERROR' || phase === 'FAILED') {
      state = 'error'
    } else if (phase === 'STOPPED' || desired === 'STOPPED') {
      state = 'stopped'
    } else if (wakeMode === 'working') {
      state = 'working'
    } else {
      state = 'waiting'
    }

    const label = formatSwarmAgentLabel(name, specialists)
    const rawModel =
      entry.model_display_name ?? entry.modelDisplayName ?? entry.model ?? entry.model_id ?? null
    const model = formatHonestModelDisplayName(rawModel)
    const rawPostTime = memberLastPostAt?.get(lower) ?? entry.last_post_time ?? entry.updated_at
    const lastPostAt = rawPostTime ? normalizeTimestampIso(rawPostTime, Date.now()) : undefined
    roster.push({
      name,
      label,
      state,
      role: entry.role === 'coordinator' ? 'coordinator' : label,
      ...(model ? { model } : {}),
      ...(lastPostAt ? { lastPostAt } : {}),
    })
  }

  // Sort: working first, then waiting, then done, then stopped/error; coordinator first within same state
  const stateRank: Record<SwarmRosterMemberState, number> = {
    working: 0,
    waiting: 1,
    done: 2,
    error: 3,
    stopped: 4,
  }
  roster.sort((a, b) => {
    const diff = stateRank[a.state] - stateRank[b.state]
    if (diff !== 0) return diff
    if (a.name === 'coordinator') return -1
    if (b.name === 'coordinator') return 1
    return a.name.localeCompare(b.name)
  })

  return roster.slice(0, MAX_ROSTER_MEMBERS)
}

export function parseSwarmThreads(
  planJson: RawPlanJson | null,
  roster: readonly SwarmRosterMember[],
  doneAgents: ReadonlySet<string>,
  options: {
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  } = {},
): { goalTitle: string; goalLine?: string; threads: SwarmThreadProgress[] } {
  const rawGoalTitle = planJson?.goal?.title ?? ''
  const rawGoalLine = planJson?.goal?.line ?? ''
  const goalTitle =
    sanitizeSwarmPostText(rawGoalTitle, {
      maxChars: 80,
      secrets: options.secrets,
      specialists: options.specialists,
    }) || '专家团协同推进中'
  const goalLine = sanitizeSwarmPostText(rawGoalLine, {
    maxChars: 140,
    secrets: options.secrets,
    specialists: options.specialists,
  })

  const rosterStateByName = new Map(roster.map((m) => [m.name.toLowerCase(), m.state]))
  const rawThreads = Array.isArray(planJson?.threads) ? planJson!.threads : []
  const threads: SwarmThreadProgress[] = []

  for (let i = 0; i < rawThreads.length && threads.length < MAX_THREADS; i += 1) {
    const t = rawThreads[i]
    if (!t || typeof t !== 'object') continue
    const cleanTitle =
      sanitizeSwarmPostText(t.title ?? t.goal ?? '', {
        maxChars: 64,
        secrets: options.secrets,
        specialists: options.specialists,
      }) || `协同工作流 ${i + 1}`

    const tasks = Array.isArray(t.tasks)
      ? t.tasks.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : []

    let progress = 0
    let completedTasks = 0
    if (typeof t.progress === 'number' && Number.isFinite(t.progress)) {
      progress = Math.max(0, Math.min(100, Math.round(t.progress)))
      completedTasks = progress >= 100 ? tasks.length : 0
    } else if (tasks.length > 0) {
      let scoreSum = 0
      for (const taskName of tasks) {
        const key = taskName.trim().toLowerCase()
        const st = rosterStateByName.get(key)
        if (doneAgents.has(key) || st === 'done') {
          scoreSum += 100
          completedTasks += 1
        } else if (st === 'working') {
          scoreSum += 55
        } else if (st === 'waiting') {
          scoreSum += 25
        }
      }
      progress = Math.max(0, Math.min(100, Math.round(scoreSum / tasks.length)))
    }

    threads.push({
      id: typeof t.id === 'string' && t.id.trim() ? t.id.trim().slice(0, 64) : `thread_${i + 1}`,
      title: cleanTitle,
      progress,
      ...(tasks.length > 0 ? { completedTasks, totalTasks: tasks.length } : {}),
    })
  }

  return {
    goalTitle,
    ...(goalLine ? { goalLine } : {}),
    threads,
  }
}

/**
 * Map a structured `SwarmBoardPost` into a 100% protocol-compliant `PostAgentEventInput`
 * accepted by `POST /api/bridge/v1/projects/:id/events`.
 */
export function mapSwarmPostToAgentEvent(
  post: SwarmBoardPost,
  ctx: {
    swarmId: string
    collaborationMode: CollaborationMode
    goalTitle?: string
  },
): PostAgentEventInput {
  const safeSwarm = ctx.swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'live'
  const waveId = `swarm_${safeSwarm}`
  const dispatchId = `swarm_post_${post.seq}`
  const idempotencyKey = `swarm:post:${safeSwarm}:${post.seq}`
  const actor = {
    name: post.fromLabel.slice(0, 120),
    agentRole: post.fromAgent.slice(0, 64),
    agentLabel: post.fromLabel.slice(0, 120),
    waveId,
    dispatchId,
  }
  const safeGoalSection = ctx.goalTitle ? ctx.goalTitle.slice(0, 250) : undefined

  if (post.tag === 'handoff' && post.toAgents.length > 0) {
    return {
      idempotencyKey,
      actor,
      payload: {
        kind: 'agent_handoff',
        fromRole: post.fromAgent.slice(0, 64),
        fromLabel: post.fromLabel.slice(0, 120),
        toRole: post.toAgents[0]!.slice(0, 64),
        toLabel: (post.toLabels[0] ?? post.toAgents[0]!).slice(0, 120),
        waveId,
        dispatchId,
        reason: post.summary.slice(0, 2000),
        ...(safeGoalSection ? { targetSection: safeGoalSection } : {}),
        lane: 'worker',
      },
    }
  }

  if (post.tag === 'challenge' || post.tag === 'fix' || post.tag === 'verified') {
    const targetRole = (post.toAgents[0] ?? 'team').slice(0, 64)
    const targetLabel = (post.toLabels[0] ?? '协作团队').slice(0, 120)
    const outcome =
      post.tag === 'challenge'
        ? 'rejected'
        : post.tag === 'verified'
          ? 'verified'
          : 'resolved'
    return {
      idempotencyKey,
      actor,
      payload: {
        kind: 'agent_challenge',
        challengerRole: post.fromAgent.slice(0, 64),
        challengerLabel: post.fromLabel.slice(0, 120),
        targetRole,
        targetLabel,
        outcome,
        severity: post.tag === 'challenge' ? 'major' : 'minor',
        waveId,
        dispatchId,
        ...(safeGoalSection ? { targetSection: safeGoalSection } : {}),
        issueSummary: post.summary.slice(0, 2000),
        round: 1,
        lane: 'worker',
      },
    }
  }

  const targetMentionText =
    post.toLabels.length > 0
      ? `@${post.toLabels.slice(0, 3).join(' @')}`.slice(0, 250)
      : safeGoalSection
  return {
    idempotencyKey,
    actor,
    payload: {
      kind: 'team_activity',
      agentRole: post.fromAgent.slice(0, 64),
      agentLabel: post.fromLabel.slice(0, 120),
      status: post.tag === 'done' ? 'done' : 'working',
      waveId,
      dispatchId,
      taskType: ctx.collaborationMode === 'swarm' ? 'swarm_board_post' : 'teamwork_milestone',
      ...(targetMentionText ? { targetSection: targetMentionText } : {}),
      summary: post.summary.slice(0, 2000),
      ...(post.tag === 'done' ? { progress: 100 } : {}),
      lane: 'worker',
    },
  }
}

/**
 * Map a `SwarmBoardSnapshot` into a protocol-compliant `UpdateStudioStatusRequest`
 * so existing SSE `studio_status` frames carry live roster & goal/wave progress.
 */
export function mapSwarmSnapshotToStudioStatus(
  snapshot: SwarmBoardSnapshot,
): UpdateStudioStatusRequest {
  const safeSwarm = snapshot.swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'live'
  const waveId = `swarm_${safeSwarm}`
  const anyWorking = snapshot.rosterSnapshot.some((m) => m.state === 'working')
  const totalJobs = Math.max(
    snapshot.livePayload?.overview.totalMilestones ?? 0,
    snapshot.rosterSnapshot.filter((m) => m.name !== 'coordinator').length,
    snapshot.threadsSnapshot.length,
    1,
  )
  const completedJobs = Math.min(
    totalJobs,
    snapshot.livePayload?.overview.doneMilestones ??
      snapshot.rosterSnapshot.filter((m) => m.name !== 'coordinator' && m.state === 'done').length,
  )

  const specialists = snapshot.rosterSnapshot.map((member) => {
    const modelStr = member.model ?? ''
    const actionVerb =
      member.state === 'working'
        ? '协同推进中…'
        : member.state === 'done'
          ? '已完成'
          : member.state === 'waiting'
            ? '等待回执中…'
            : member.role.slice(0, 48)
    return {
      role: member.name.slice(0, 64),
      label: sanitizeHonestTaskName(member.label, member.name, { maxChars: 120 }),
      state:
        member.state === 'working'
          ? ('working' as const)
          : member.state === 'done'
            ? ('done' as const)
            : member.state === 'waiting'
              ? ('queued' as const)
              : member.state === 'error'
                ? ('error' as const)
                : ('idle' as const),
      dispatchId: (member.lastPostAt ?? snapshot.updatedAt).slice(0, 128),
      waveId,
      taskType:
        snapshot.mode === 'swarm' && member.name === 'coordinator'
          ? `swarm|${snapshot.postCount ?? snapshot.latestPostSeq ?? 0}`.slice(0, 64)
          : `${snapshot.mode}|${modelStr}`.slice(0, 64),
      summary: actionVerb.slice(0, 200),
      updatedAt: snapshot.updatedAt,
    }
  })

  return {
    state: anyWorking ? 'running' : 'idle',
    taskType: snapshot.mode,
    summary: snapshot.goalTitle.slice(0, 400),
    activeWave: {
      waveId,
      phase: anyWorking ? 'executing' : completedJobs >= totalJobs ? 'completed' : 'executing',
      summary: snapshot.goalTitle.slice(0, 400),
      updatedAt: snapshot.updatedAt,
      totalJobs,
      completedJobs,
      rejectedCount: 0,
    },
    specialists,
  }
}

async function readJsonFileSoft<T>(filePath: string): Promise<T | null> {
  for (let i = 0; i < FS_RETRY_DELAYS_MS.length; i += 1) {
    const delay = FS_RETRY_DELAYS_MS[i] ?? 0
    if (delay > 0) await sleepMs(delay)
    try {
      const raw = await readFile(filePath, 'utf8')
      if (!raw.trim()) return null
      return JSON.parse(raw) as T
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (code === 'ENOENT') return null
      if (!RETRYABLE_FS_CODES.has(code) || i === FS_RETRY_DELAYS_MS.length - 1) {
        return null
      }
    }
  }
  return null
}

/**
 * Incrementally tails Antigravity native swarm board files for a single conversation
 * and streams sanitized, bounded, throttled updates to the container backend.
 */
export class SwarmBoardRelay {
  readonly projectId: string
  readonly conversationId: string
  readonly swarmDir: string
  readonly collaborationMode: CollaborationMode

  private readonly client: SwarmBoardTeamEventSink
  private readonly cliStreamProfile: CliStreamProfile
  private readonly turnBudget: TurnEdgeBudget
  private readonly secrets: readonly string[]
  private readonly specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  private readonly knownFileNames?: ReadonlyMap<string, string>
  private readonly turnKey: string
  private readonly coordinatorModel?: string | null
  private readonly pollIntervalMs: number
  private readonly minEmitIntervalMs: number
  private readonly maxPostsPerPoll: number
  private readonly maxSummaryChars: number
  private readonly emitProtocolEvents: boolean
  private readonly now: () => number
  private readonly onLog?: SwarmBoardRelayOptions['onLog']

  private byteOffset = 0
  private lastSeq = 0
  private partialLineBuffer = ''
  private lastSnapshotHash = ''
  private lastEmitAtMs = 0
  private swarmStartedAtIso: string | null = null
  private pendingPosts: SwarmBoardPost[] = []
  private readonly recentPosts: SwarmBoardPost[] = []
  private readonly stallPostSeqs = new Set<number>()
  private readonly memberLastPostAt = new Map<string, string>()
  private latestSnapshot: SwarmBoardSnapshot | null = null
  private readonly doneAgents = new Set<string>()
  private readonly bgTracker = new BackgroundTasksTracker()
  private timer: ReturnType<typeof setInterval> | null = null
  private pollInFlight: Promise<SwarmBoardRelayPollResult> | null = null
  private stopped = false

  private postsEmitted = 0
  private snapshotsEmitted = 0
  private postsSuppressed = 0
  private protocolSnapshotSeq = 0

  constructor(options: SwarmBoardRelayOptions) {
    this.projectId = options.projectId
    this.conversationId = options.conversationId.trim()
    this.swarmDir = getAgySwarmDir(this.conversationId, {
      appDataDir: options.appDataDir,
      env: options.env,
    })
    this.client = options.client
    this.cliStreamProfile = options.cliStreamProfile ?? resolveCliStreamProfile(null)
    this.turnBudget =
      options.turnBudget ?? new TurnEdgeBudget(this.cliStreamProfile.maxPayloadBytesPerTurn)
    this.secrets = options.secrets ?? []
    this.specialists = options.specialists
    this.knownFileNames = options.knownFileNames
    this.turnKey = options.turnKey ?? `swarm:${this.conversationId.slice(0, 32)}`
    this.coordinatorModel = options.coordinatorModel
    this.collaborationMode = options.collaborationMode ?? 'swarm'
    this.pollIntervalMs = Math.max(200, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.minEmitIntervalMs = Math.max(0, options.minEmitIntervalMs ?? DEFAULT_MIN_EMIT_INTERVAL_MS)
    this.maxPostsPerPoll = Math.max(1, options.maxPostsPerPoll ?? DEFAULT_MAX_POSTS_PER_POLL)
    this.maxSummaryChars = Math.max(40, options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS)
    this.emitProtocolEvents =
      options.emitProtocolEvents ??
      (typeof options.client.postEvent === 'function' &&
        typeof options.client.postTeamEvent !== 'function')
    this.now = options.now ?? (() => Date.now())
    this.onLog = options.onLog
  }

  getStats(): SwarmBoardRelayStats {
    return {
      byteOffset: this.byteOffset,
      lastSeq: this.lastSeq,
      postsEmitted: this.postsEmitted,
      snapshotsEmitted: this.snapshotsEmitted,
      postsSuppressed: this.postsSuppressed,
      bytesSaved: this.turnBudget.bytesSaved,
      running: this.timer !== null && !this.stopped,
    }
  }

  start(): void {
    if (this.stopped || this.timer) return
    this.timer = setInterval(() => {
      if (this.stopped) return
      void this.pollOnce().catch(() => {})
    }, this.pollIntervalMs)
    this.timer.unref?.()
    // Fire an immediate non-blocking check so existing board posts stream immediately
    void this.pollOnce().catch(() => {})
  }

  async flush(): Promise<SwarmBoardRelayPollResult> {
    if (this.pollInFlight) {
      await this.pollInFlight.catch(() => {})
    }
    return this.executePoll({ forceEmit: true })
  }

  async stop(): Promise<SwarmBoardRelayStats> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (!this.stopped) {
      await this.flush().catch(() => {})
      this.stopped = true
    }
    return this.getStats()
  }

  async pollOnce(options: { forceEmit?: boolean } = {}): Promise<SwarmBoardRelayPollResult> {
    if (this.pollInFlight) {
      return this.pollInFlight
    }
    const task = this.executePoll(options).finally(() => {
      if (this.pollInFlight === task) {
        this.pollInFlight = null
      }
    })
    this.pollInFlight = task
    return task
  }

  private async readIncrementalBoardLines(includeTrailingCompleteLine: boolean): Promise<{
    foundFile: boolean
    entries: RawBoardEntry[]
  }> {
    const boardPath = path.join(this.swarmDir, 'board.jsonl')
    let chunkText = ''
    let foundFile = false

    for (let i = 0; i < FS_RETRY_DELAYS_MS.length; i += 1) {
      const delay = FS_RETRY_DELAYS_MS[i] ?? 0
      if (delay > 0) await sleepMs(delay)
      let handle: Awaited<ReturnType<typeof open>> | null = null
      try {
        handle = await open(boardPath, 'r')
        foundFile = true
        const st = await handle.stat()
        // File truncated or rotated -> reset offset safely (lastSeq still prevents duplicates!)
        if (st.size < this.byteOffset) {
          this.byteOffset = 0
          this.partialLineBuffer = ''
        }
        const remaining = st.size - this.byteOffset
        if (remaining > 0) {
          const toRead = Math.min(remaining, MAX_BOARD_READ_CHUNK_BYTES)
          const buf = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buf, 0, toRead, this.byteOffset)
          if (bytesRead > 0) {
            this.byteOffset += bytesRead
            chunkText = buf.subarray(0, bytesRead).toString('utf8')
          }
        }
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code ?? ''
        if (code === 'ENOENT') {
          return { foundFile: false, entries: [] }
        }
        if (!RETRYABLE_FS_CODES.has(code) || i === FS_RETRY_DELAYS_MS.length - 1) {
          return { foundFile, entries: [] }
        }
      } finally {
        await handle?.close().catch(() => {})
      }
    }

    if (!chunkText && !this.partialLineBuffer) {
      return { foundFile, entries: [] }
    }

    const combined = this.partialLineBuffer + chunkText
    const lines = combined.split(/\r?\n/)
    const trailing = lines.pop() ?? ''
    this.partialLineBuffer = trailing

    const entries: RawBoardEntry[] = []
    for (const rawLine of lines) {
      const parsed = this.tryParseBoardLine(rawLine)
      if (parsed) entries.push(parsed)
    }

    if (includeTrailingCompleteLine && this.partialLineBuffer.trim().startsWith('{')) {
      const parsedTrailing = this.tryParseBoardLine(this.partialLineBuffer)
      if (parsedTrailing) {
        entries.push(parsedTrailing)
        this.partialLineBuffer = ''
      }
    }

    return { foundFile, entries }
  }

  private tryParseBoardLine(rawLine: string): RawBoardEntry | null {
    const trimmed = rawLine.trim()
    if (!trimmed || !trimmed.startsWith('{')) return null
    try {
      const val = JSON.parse(trimmed)
      if (!val || typeof val !== 'object' || Array.isArray(val)) return null
      return val as RawBoardEntry
    } catch {
      return null
    }
  }

  private async executePoll(options: { forceEmit?: boolean } = {}): Promise<SwarmBoardRelayPollResult> {
    const [swarmJson, planJson, membersJson, boardRead] = await Promise.all([
      readJsonFileSoft<RawSwarmJson>(path.join(this.swarmDir, 'swarm.json')),
      readJsonFileSoft<RawPlanJson>(path.join(this.swarmDir, 'plan.json')),
      readJsonFileSoft<RawMembersJson>(path.join(this.swarmDir, 'members.json')),
      this.readIncrementalBoardLines(Boolean(options.forceEmit)),
    ])

    const foundSwarmDir = Boolean(swarmJson || planJson || membersJson || boardRead.foundFile)
    if (!foundSwarmDir) {
      return {
        foundSwarmDir: false,
        newPostsParsed: 0,
        postsEmitted: 0,
        snapshotEmitted: false,
        lastSeq: this.lastSeq,
        byteOffset: this.byteOffset,
      }
    }

    const swarmId =
      typeof swarmJson?.swarm_id === 'string' && swarmJson.swarm_id.trim()
        ? swarmJson.swarm_id.trim()
        : this.conversationId
    if (!this.swarmStartedAtIso) {
      this.swarmStartedAtIso = swarmJson?.created_at
        ? normalizeTimestampIso(swarmJson.created_at, this.now())
        : new Date(this.now()).toISOString()
    }

    // First pass: detect any newly completed agents & latest post timestamps so roster reflects them immediately
    for (const entry of boardRead.entries) {
      const seq = typeof entry.seq === 'number' && Number.isInteger(entry.seq) ? entry.seq : 0
      if (seq <= this.lastSeq) continue
      const fromAgent = typeof entry.agent === 'string' ? entry.agent.trim() : ''
      const rawText = typeof entry.text === 'string' ? entry.text : ''
      if (fromAgent) {
        const lowerAgent = fromAgent.toLowerCase()
        if (/(?:^|\s)\[done\]/i.test(rawText)) {
          this.doneAgents.add(lowerAgent)
        }
        if (lowerAgent !== 'monitor') {
          this.memberLastPostAt.set(lowerAgent, normalizeTimestampIso(entry.time, this.now()))
        }
      }
    }

    const rosterSnapshot = parseSwarmRoster(
      membersJson,
      planJson,
      this.doneAgents,
      this.specialists,
      this.memberLastPostAt,
    )
    const { goalTitle, goalLine, threads: threadsSnapshot } = parseSwarmThreads(
      planJson,
      rosterSnapshot,
      this.doneAgents,
      { secrets: this.secrets, specialists: this.specialists },
    )

    let newPostsParsed = 0
    for (const entry of boardRead.entries) {
      const seq = typeof entry.seq === 'number' && Number.isInteger(entry.seq) ? entry.seq : 0
      if (seq <= this.lastSeq) continue
      this.lastSeq = seq

      const fromAgent = typeof entry.agent === 'string' ? entry.agent.trim() : ''
      const rawText = typeof entry.text === 'string' ? entry.text : ''
      if (!fromAgent || !rawText.trim()) continue
      // Skip internal stall-monitor pings & monitor brief setup noise
      if (fromAgent.toLowerCase() === 'monitor') continue
      if (
        entry.kind === 'brief' &&
        /^@monitor\b/i.test(rawText.trim())
      ) {
        continue
      }

      if (/\[stall\]/i.test(rawText)) {
        this.stallPostSeqs.add(seq)
      }

      const toAgents = extractSwarmMentions(rawText, fromAgent)
      const toLabels = toAgents.map((a) => formatSwarmAgentLabel(a, this.specialists))
      const fromLabel = formatSwarmAgentLabel(fromAgent, this.specialists)
      const tag = classifySwarmPostTag(rawText, entry.kind, toAgents)
      const summary = sanitizeSwarmPostText(rawText, {
        maxChars: this.maxSummaryChars,
        secrets: this.secrets,
        specialists: this.specialists,
        kind: entry.kind,
        tag,
        toLabels,
      })
      if (!summary) continue

      const post: SwarmBoardPost = {
        seq,
        fromAgent,
        fromLabel,
        toAgents,
        toLabels,
        tag,
        summary,
        timestamp: normalizeTimestampIso(entry.time, this.now()),
        rosterSnapshot,
        threadsSnapshot,
      }
      this.pendingPosts.push(post)
      this.recentPosts.push(post)
      if (this.recentPosts.length > 30) {
        this.recentPosts.splice(0, this.recentPosts.length - 30)
      }
      newPostsParsed += 1
    }

    // Keep pending queue bounded so a huge burst never overflows memory or budget
    if (this.pendingPosts.length > this.maxPostsPerPoll * 3) {
      const dropped = this.pendingPosts.splice(0, this.pendingPosts.length - this.maxPostsPerPoll * 2)
      this.postsSuppressed += dropped.length
    }

    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const swarmTitle =
      (membersJson?.title
        ? sanitizeSwarmPostText(membersJson.title, {
            maxChars: 80,
            secrets: this.secrets,
            specialists: this.specialists,
          })
        : '') || goalTitle
    const livePayload = buildSwarmBoardLivePayload({
      swarmId,
      title: swarmTitle,
      postCount: this.lastSeq,
      threads: threadsSnapshot,
      roster: rosterSnapshot,
      posts: this.recentPosts.map((p) => ({
        ...p,
        isStall: this.stallPostSeqs.has(p.seq),
      })),
      knownFileNames: this.knownFileNames,
      nowMs,
    })

    const activeCount = rosterSnapshot.filter((m) => m.state === 'working').length
    const snapshot: SwarmBoardSnapshot = {
      swarmId,
      goalTitle,
      ...(goalLine ? { goalLine } : {}),
      mode: this.collaborationMode,
      activeCount,
      totalCount: rosterSnapshot.length,
      rosterSnapshot,
      threadsSnapshot,
      latestPostSeq: this.lastSeq,
      postCount: livePayload.postCount,
      completedFolded: livePayload.completedFolded,
      livePayload,
      updatedAt: nowIso,
    }
    this.latestSnapshot = snapshot

    const snapshotDigest = stableHash(
      JSON.stringify({
        goalTitle: snapshot.goalTitle,
        goalLine: snapshot.goalLine ?? '',
        roster: snapshot.rosterSnapshot,
        threads: snapshot.threadsSnapshot,
        postCount: livePayload.postCount,
        completedFolded: livePayload.completedFolded,
      }),
    )
    const snapshotChanged = snapshotDigest !== this.lastSnapshotHash

    // Check throttle window (always bypass when forceEmit is requested on flush/stop)
    const canEmitNow =
      Boolean(options.forceEmit) ||
      this.lastEmitAtMs === 0 ||
      nowMs - this.lastEmitAtMs >= this.minEmitIntervalMs

    let postsEmitted = 0
    let snapshotEmitted = false

    if (canEmitNow && (this.pendingPosts.length > 0 || snapshotChanged)) {
      const batch = this.pendingPosts.splice(0, this.maxPostsPerPoll)
      for (const post of batch) {
        const emitted = await this.emitBoardEvent({
          kind: 'swarm_board_post',
          projectId: this.projectId,
          swarmId,
          collaborationMode: this.collaborationMode,
          post,
        })
        if (emitted) {
          postsEmitted += 1
          this.postsEmitted += 1
        } else {
          this.postsSuppressed += 1
        }
      }

      if (snapshotChanged && (rosterSnapshot.length > 0 || threadsSnapshot.length > 0)) {
        const emittedSnap = await this.emitBoardEvent({
          kind: 'swarm_board_snapshot',
          projectId: this.projectId,
          swarmId,
          collaborationMode: this.collaborationMode,
          snapshot,
        })
        if (emittedSnap) {
          snapshotEmitted = true
          this.snapshotsEmitted += 1
          this.lastSnapshotHash = snapshotDigest
          const coordModel =
            rosterSnapshot.find((m) => m.name === 'coordinator')?.model ?? this.coordinatorModel
          this.bgTracker.recordSwarmLivePayload(livePayload, {
            startedAt: this.swarmStartedAtIso ?? nowIso,
            updatedAt: nowIso,
            coordinatorModel: coordModel,
          })
          const bgEvent = this.bgTracker.buildEventIfChanged(
            this.projectId,
            this.turnKey,
            nowIso,
          )
          if (bgEvent) {
            await this.emitBoardEvent(bgEvent)
          }
        }
      }

      if (postsEmitted > 0 || snapshotEmitted) {
        this.lastEmitAtMs = nowMs
      }
    }

    return {
      foundSwarmDir: true,
      newPostsParsed,
      postsEmitted,
      snapshotEmitted,
      lastSeq: this.lastSeq,
      byteOffset: this.byteOffset,
    }
  }

  private async emitBoardEvent(event: SwarmBoardRelayEvent): Promise<boolean> {
    // L0 drops all intermediate team telemetry cleanly at the edge
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return false
    }

    let delivered = false

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) {
        return false
      }
      try {
        await this.client.postTeamEvent(this.projectId, event)
        delivered = true
      } catch (err) {
        this.onLog?.('WARN', 'swarm_board_post_team_event_failed', {
          projectId: this.projectId,
          kind: event.kind,
          error: err instanceof Error ? err.message.slice(0, 160) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents) {
      if (event.kind === 'swarm_board_post' && typeof this.client.postEvent === 'function') {
        const mapped = mapSwarmPostToAgentEvent(event.post, {
          swarmId: event.swarmId,
          collaborationMode: event.collaborationMode,
          goalTitle: this.latestSnapshot?.goalTitle,
        })
        const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
          secrets: this.secrets,
        })
        if (filtered) {
          try {
            await this.client.postEvent(this.projectId, filtered)
            delivered = true
          } catch (err) {
            this.onLog?.('WARN', 'swarm_board_post_event_failed', {
              projectId: this.projectId,
              seq: event.post.seq,
              error: err instanceof Error ? err.message.slice(0, 160) : String(err),
            })
          }
        }
        const livePost = buildSwarmBoardLivePostItem(
          {
            ...event.post,
            isStall: this.stallPostSeqs.has(event.post.seq),
          },
          { knownFileNames: this.knownFileNames, nowMs: this.now() },
        )
        const mappedLivePost = mapSwarmLivePostToAgentEvent(event.swarmId, livePost, {
          projectId: this.projectId,
        })
        const filteredLivePost = filterOutboundTurnEvent(
          mappedLivePost,
          this.cliStreamProfile,
          this.turnBudget,
          { secrets: this.secrets },
        )
        if (filteredLivePost) {
          try {
            await this.client.postEvent(this.projectId, filteredLivePost)
            delivered = true
          } catch (err) {
            this.onLog?.('WARN', 'swarm_live_post_event_failed', {
              projectId: this.projectId,
              seq: event.post.seq,
              error: err instanceof Error ? err.message.slice(0, 160) : String(err),
            })
          }
        }
      } else if (event.kind === 'swarm_board_snapshot') {
        if (event.snapshot.livePayload && typeof this.client.postEvent === 'function') {
          const mappedLiveSnap = mapSwarmLiveSnapshotToAgentEvent(event.snapshot.livePayload, {
            projectId: this.projectId,
            emitSeq: ++this.protocolSnapshotSeq,
          })
          const filteredSnap = filterOutboundTurnEvent(
            mappedLiveSnap,
            this.cliStreamProfile,
            this.turnBudget,
            { secrets: this.secrets },
          )
          if (filteredSnap) {
            await this.client.postEvent(this.projectId, filteredSnap).catch(() => {})
            delivered = true
          }
        }
        if (typeof this.client.updateStudioStatus === 'function') {
          const mappedStatus = mapSwarmSnapshotToStudioStatus(event.snapshot)
          const filtered = filterStudioStatusUpdate(
            mappedStatus,
            this.cliStreamProfile,
            this.turnBudget,
            { secrets: this.secrets },
          )
          if (filtered) {
            try {
              await this.client.updateStudioStatus(this.projectId, filtered)
              delivered = true
            } catch (err) {
              this.onLog?.('WARN', 'swarm_board_studio_status_failed', {
                projectId: this.projectId,
                error: err instanceof Error ? err.message.slice(0, 160) : String(err),
              })
            }
          }
        }
      } else if (event.kind === 'background_tasks') {
        if (typeof this.client.postEvent === 'function') {
          const mappedBg = mapBackgroundTasksToAgentEvent(event, {
            agentRole: 'coordinator',
            agentLabel: 'coordinator',
            lane: 'worker',
          })
          const filteredBg = filterOutboundTurnEvent(mappedBg, this.cliStreamProfile, this.turnBudget, {
            secrets: this.secrets,
          })
          if (filteredBg) {
            await this.client.postEvent(this.projectId, filteredBg).catch(() => {})
            delivered = true
          }
        }
      }
    }

    return delivered
  }
}

export interface EmitTeamworkSubagentMilestonesOptions {
  projectId: string
  snapshot: SubagentTreeSnapshot
  client: SwarmBoardTeamEventSink
  cliStreamProfile?: CliStreamProfile | null
  turnBudget?: TurnEdgeBudget
  secrets?: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  emittedKeys?: Set<string>
  maxMilestones?: number
}

/**
 * Lightweight Teamwork-mode subagent milestone emitter:
 * Translates active/completed subagent nodes onto the same unified team-event stream
 * with strict deduplication, edge sanitization, and `cliStreamProfile` byte-budget enforcement.
 */
export async function emitTeamworkSubagentMilestones(
  options: EmitTeamworkSubagentMilestonesOptions,
): Promise<{ emitted: number; suppressed: number }> {
  const profile = options.cliStreamProfile ?? resolveCliStreamProfile(null)
  const budget = options.turnBudget ?? new TurnEdgeBudget(profile.maxPayloadBytesPerTurn)
  const secrets = options.secrets ?? []
  const maxMilestones = Math.max(1, options.maxMilestones ?? 6)
  const emittedKeys = options.emittedKeys ?? new Set<string>()

  if (profile.tier === 'L0') {
    budget.recordSaved(utf8JsonBytes(options.snapshot))
    return { emitted: 0, suppressed: options.snapshot.nodes.length }
  }

  const childNodes = options.snapshot.nodes.filter((n) => n.depth > 0)
  if (childNodes.length === 0) {
    return { emitted: 0, suppressed: 0 }
  }

  const rosterSnapshot: SwarmRosterMember[] = options.snapshot.nodes
    .slice(0, MAX_ROSTER_MEMBERS)
    .map((n) => ({
      name: n.role || n.conversationId.slice(0, 12),
      label: formatSwarmAgentLabel(n.role, options.specialists),
      state: n.status === 'done' ? 'done' : n.status === 'error' ? 'error' : 'working',
      role: formatSwarmAgentLabel(n.role, options.specialists),
    }))

  let emitted = 0
  let suppressed = 0
  let seqCounter = 1
  const nowIso = new Date().toISOString()

  for (const node of childNodes.slice(0, maxMilestones)) {
    const dedupeKey = `${node.conversationId}:${node.status}`
    if (emittedKeys.has(dedupeKey)) continue

    const label = formatSwarmAgentLabel(node.role, options.specialists)
    const rawDetail =
      node.thinkingSummary ||
      (node.toolSummaries && node.toolSummaries[node.toolSummaries.length - 1]) ||
      ''
    const cleanDetail = sanitizeSwarmPostText(rawDetail, {
      maxChars: 160,
      secrets,
      specialists: options.specialists,
    })
    const statusText =
      node.status === 'done'
        ? cleanDetail
          ? `${label} 已完成子任务：${cleanDetail}`
          : `${label} 已完成协同子任务`
        : node.status === 'error'
          ? `${label} 处理遇到异常，正在交由主控协调`
          : cleanDetail
            ? `${label} 正在推进：${cleanDetail}`
            : `${label} 正在并行处理子任务`

    const tag: SwarmBoardPostTag = node.status === 'done' ? 'done' : 'update'
    const post: SwarmBoardPost = {
      seq: seqCounter,
      fromAgent: node.role.slice(0, 64) || 'worker',
      fromLabel: label,
      toAgents: node.status === 'done' ? ['coordinator'] : [],
      toLabels: node.status === 'done' ? ['项目总控'] : [],
      tag,
      summary: statusText,
      timestamp: nowIso,
      rosterSnapshot,
      threadsSnapshot: [],
    }
    seqCounter += 1

    let sent = false
    if (typeof options.client.postTeamEvent === 'function') {
      const relayEvent: SwarmBoardRelayEvent = {
        kind: 'swarm_board_post',
        projectId: options.projectId,
        swarmId: options.snapshot.rootConversationId,
        collaborationMode: 'teamwork',
        post,
      }
      if (budget.tryConsume(relayEvent)) {
        await Promise.resolve(options.client.postTeamEvent(options.projectId, relayEvent)).catch(
          () => {},
        )
        sent = true
      }
    } else if (typeof options.client.postEvent === 'function') {
      const eventInput: PostAgentEventInput = {
        idempotencyKey: `tw:sub:${options.projectId}:${node.conversationId.slice(0, 32)}:${node.status}`,
        actor: {
          name: label.slice(0, 120),
          agentRole: (node.role || 'worker').slice(0, 64),
          agentLabel: label.slice(0, 120),
        },
        payload: {
          kind: 'team_activity',
          agentRole: (node.role || 'worker').slice(0, 64),
          agentLabel: label.slice(0, 120),
          status: node.status === 'done' ? 'done' : node.status === 'error' ? 'error' : 'working',
          taskType: 'teamwork_milestone',
          summary: statusText.slice(0, 2000),
          ...(node.status === 'done' ? { progress: 100 } : {}),
          lane: 'worker',
        },
      }
      const filtered = filterOutboundTurnEvent(eventInput, profile, budget, { secrets })
      if (filtered) {
        await options.client.postEvent(options.projectId, filtered).catch(() => {})
        sent = true
      }
    }

    if (sent) {
      emittedKeys.add(dedupeKey)
      emitted += 1
    } else {
      suppressed += 1
    }
  }

  // Emit honest multi-primitive background_tasks snapshot only when new subagent state was observed
  if (emitted > 0) {
    const bgTracker = new BackgroundTasksTracker()
    bgTracker.recordSubagentTreeSnapshot(options.snapshot, {
      nowIso,
      specialists: options.specialists,
    })
    const bgEvent = bgTracker.buildEventIfChanged(
      options.projectId,
      options.snapshot.rootConversationId.slice(0, 64),
      nowIso,
      true,
    )
    if (bgEvent) {
      const bgDedupeKey = `bg:${stableHash(
        JSON.stringify(bgEvent.tasks.map((t) => [t.taskId, t.primitive, t.state, t.actionVerb])),
      )}`
      if (!emittedKeys.has(bgDedupeKey)) {
        emittedKeys.add(bgDedupeKey)
        if (typeof options.client.postTeamEvent === 'function') {
          if (budget.tryConsume(bgEvent)) {
            await Promise.resolve(options.client.postTeamEvent(options.projectId, bgEvent)).catch(
              () => {},
            )
          }
        } else if (typeof options.client.updateStudioStatus === 'function') {
          const mappedStatus = mapBackgroundTasksToStudioStatus(bgEvent)
          const filteredStatus = filterStudioStatusUpdate(mappedStatus, profile, budget, { secrets })
          if (filteredStatus) {
            await options.client.updateStudioStatus(options.projectId, filteredStatus).catch(
              () => {},
            )
          }
        }
      }
    }
  }

  return { emitted, suppressed }
}

/**
 * Translate a raw internal CLI/MCP tool call into crisp, customer-safe business Chinese.
 * NEVER exposes raw file paths, tokens, or internal tool names.
 */
export function translateToolCallToCustomerLabel(
  toolName: string | null | undefined,
  rawArgs?: Record<string, unknown>,
): string {
  const unwrapped = unwrapMcpToolCall(toolName, rawArgs)
  const args = unwrapped.args
  const raw = normalizeCliToolName(unwrapped.toolName)
  if (!raw) return '正在推进专项处理步骤…'

  const pathHint = String(args?.Path ?? args?.path ?? args?.file ?? '').toLowerCase()
  const hasQueryFilter = Boolean(args?.query || args?.folder || args?.extensions)

  if (raw === 'container_space_list') {
    return hasQueryFilter ? '正在检索相关资料目录…' : '正在盘点项目目录…'
  }
  if (raw === 'container_space_read') return '正在研读目标资料…'
  if (raw === 'container_space_fetch_local') return '正在提取目标文档…'
  if (raw === 'container_space_write' || raw === 'container_space_patch') {
    return '正在更新工程模块…'
  }
  if (raw === 'container_space_promote') return '正在归档共享资产…'
  if (raw === 'container_list_annotations') return '正在查阅文档批注…'
  if (raw === 'container_resolve_annotations') return '正在回写批注处理结果…'
  if (raw === 'container_post_card') return '正在生成交互卡片…'
  if (raw === 'container_post_message') return '正在整理回复内容…'
  if (raw === 'container_publish_deliverables') return '正在汇总发布正式成果…'
  if (raw === 'container_propose_vault') return '正在整理可复用企业资产…'
  if (raw === 'container_dispatch_specialist') return '已派出后台专才并行处理…'
  if (raw === 'container_get_events') return '正在回顾项目沟通上下文…'
  if (raw === 'container_post_team_event') return '正在同步团队协作进度…'
  if (raw === 'container_canvas_focus') return '正在定位左侧文档预览…'
  if (raw === 'container_report_feedback') return '正在提交改进反馈…'
  if (raw === 'container_read_platform_thread') return '正在核对平台支持进度…'
  if (raw === 'container_reply_platform_thread' || raw === 'container_emit_signal') {
    return '正在同步平台支持信息…'
  }
  if (raw === 'send_message' || raw === 'message_subagent') return '正在联络后台专才…'
  if (
    raw === 'swarm_wait' ||
    raw === 'wait_subagent' ||
    raw === 'wait_for_subagent' ||
    raw === 'await_subagent' ||
    raw === 'container_wait_reply'
  ) {
    return '正在等待专才回执…'
  }
  if (raw === 'schedule' || raw === 'cron') return '正在执行定时巡检…'
  if (raw === 'manage_task') {
    const act = String(args?.Action ?? args?.action ?? '').toLowerCase()
    if (act === 'send_input') return '正在联络后台专才…'
    if (act === 'status' || act === 'list') return '正在检查后台任务进度…'
    return '正在管理后台任务…'
  }

  if (raw === 'read_file' || raw === 'view_file') {
    if (pathHint.includes('.agents/skills') || pathHint.includes('skill.md')) {
      return '正在调取行业方法论…'
    }
    if (pathHint.includes('agents.md')) {
      return '正在加载项目协作规范…'
    }
    return '正在查阅参考文稿…'
  }
  if (raw === 'write_file' || raw === 'edit_file' || raw === 'replace_file_content') {
    return '正在编写与修订文档内容…'
  }
  if (raw === 'invoke_subagent' || raw === 'teamwork') {
    return '已派出后台专才并行处理…'
  }
  if (raw === 'swarm' || raw === 'post_message' || raw === 'read_board') {
    return '专家团成员正在同步意见…'
  }
  if (raw === 'search_web' || raw === 'web_search') {
    return '正在核查外部行业参考信息…'
  }
  if (raw === 'run_command' || raw === 'bash' || raw === 'shell') {
    return '正在执行文档解析与校验…'
  }
  return '正在推进专项处理步骤…'
}

export interface LiveTurnActivityRelayOptions {
  projectId: string
  turnId: string
  turnKey?: string
  client: SwarmBoardTeamEventSink
  agentRole?: string
  agentLabel?: string
  model?: string | null
  lane?: 'frontdesk' | 'worker'
  collaborationMode?: CollaborationMode
  cliStreamProfile?: CliStreamProfile | null
  turnBudget?: TurnEdgeBudget
  secrets?: readonly string[]
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  knownFileNames?: ReadonlyMap<string, string>
  appDataDir?: string
  env?: Record<string, string | undefined>
  conversationId?: string | null
  resumeTranscriptFromEnd?: boolean
  traceEmitMode?: 'folded' | 'legacy'
  traceThrottleMs?: number
  livenessCheckIntervalMs?: number
  staleWarnThresholdMs?: number
  transcriptPollIntervalMs?: number
  thoughtThrottleMs?: number
  thoughtCadenceMs?: number
  emitProtocolEvents?: boolean
  emitWakeupAsProjectEvent?: boolean
  skipWakeupEmit?: boolean
  now?: () => number
  onLog?: SwarmBoardRelayOptions['onLog']
}

interface TrackedToolStep {
  stepKey: string
  label: string
  startedAtMs: number
  done: boolean
}

interface TrackedCliAction {
  actionId: string
  toolName: string
  category: CliActionCategory
  processKind?: ProcessEventKind
  args?: Record<string, unknown>
  count?: number
  silent?: boolean
  verb: string
  target: string
  summary?: string
  detail?: string
  stepIndex?: number
  startedAtMs: number
  status: CliActionStatus
  done: boolean
}

interface ActiveCliThought {
  thoughtId: string
  stepIndex?: number
  rawBuffer: string
  startedAtMs: number
  lastEmitAtMs: number
  lastSummary: string
  lastExcerpt: string
  pulseCount: number
  dirty: boolean
  emittedOnce: boolean
  done: boolean
}

interface ChildTranscriptCursor {
  conversationId: string
  byteOffset: number
  partial: string
  done: boolean
}

const DEFAULT_LIVENESS_INTERVAL_MS = 5_000
const DEFAULT_STALE_WARN_THRESHOLD_MS = 20_000
const DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS = 1_500
const DEFAULT_THOUGHT_THROTTLE_MS = 2_500
const DEFAULT_TRACE_THROTTLE_MS = 1_500
const MAX_THOUGHT_PULSES_PER_PHASE = 32
const MAX_TOOL_STEPS_PER_TURN = 24
const MAX_FOLDED_TOOL_STEPS_PER_TURN = 256
const MAX_RAW_THOUGHT_BUFFER_CHARS = 16_384
const MAX_LIVE_CHILD_TRANSCRIPTS = 8
const MAX_CHILD_TRANSCRIPT_CHUNK_BYTES = 64 * 1024

/**
 * Streams live Antigravity-CLI-grade telemetry during EVERY turn (`teamwork` & `swarm`):
 * - `cli_thought`: periodic (~2.5s cadence) sanitized live excerpt deltas with stable `eventId` (`running` -> `done`)
 * - `process_event` & `cli_action`: unified 7×4 in-place lifecycle events (`thought|read|spawn|message_subagent|wait_subagent|canvas_focus|feedback|cron`)
 * - `background_tasks`: honest multi-primitive (`swarm|teamwork|agent|cron`) live short-action telemetry
 * - `tool_activity`: backward-compatible live pulses & >20s amber stall warnings
 * Combines stdout `stream-json` callbacks with incremental `transcript.jsonl` (+ active child subagent transcripts)
 * tailing, enforcing strict security sanitization and `cliStreamProfile` budgets (`L0` suppressed, `L2` default).
 */
export class LiveTurnActivityRelay {
  readonly projectId: string
  readonly turnId: string
  readonly turnKey: string
  readonly collaborationMode: CollaborationMode

  private readonly client: SwarmBoardTeamEventSink
  private readonly agentRole: string
  private readonly agentLabel: string
  private readonly defaultModel: string | null
  private readonly lane: 'frontdesk' | 'worker'
  private readonly cliStreamProfile: CliStreamProfile
  private readonly turnBudget: TurnEdgeBudget
  private readonly secrets: readonly string[]
  private readonly specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  private readonly knownFileNames: Map<string, string>
  private readonly appDataDir?: string
  private readonly env?: Record<string, string | undefined>
  private readonly livenessCheckIntervalMs: number
  private readonly staleWarnThresholdMs: number
  private readonly transcriptPollIntervalMs: number
  private readonly thoughtThrottleMs: number
  private readonly thoughtCadenceMs: number
  private readonly traceEmitMode: 'folded' | 'legacy'
  private readonly traceThrottleMs: number
  private readonly emitProtocolEvents: boolean
  private readonly emitWakeupAsProjectEvent: boolean
  private readonly skipWakeupEmit: boolean
  private readonly now: () => number
  private readonly onLog?: SwarmBoardRelayOptions['onLog']

  private conversationId: string | null
  private readonly turnStartedAtMs: number
  private lastActivityAtMs: number
  private staleWarnedForCurrentSilence = false
  private stopped = false
  private inFlightTurn = false
  private replyPosted = false
  private lastEmittedTraceHadGap = false
  private lastEmittedTraceHadRunning = false
  private stepSeq = 0
  private thoughtSeq = 0
  private thoughtEmitTick = 0
  private bgEmitSeq = 0
  private traceEmitSeq = 0
  private lastTraceEmitAtMs = 0
  private tracePendingTimer: ReturnType<typeof setTimeout> | null = null
  private activeThought: ActiveCliThought | null = null
  private readonly processReducer = new ProcessLifecycleReducer()
  private readonly traceCompactor: TurnTraceCompactor
  private readonly bgTracker = new BackgroundTasksTracker()
  private readonly childTranscriptCursors = new Map<string, ChildTranscriptCursor>()
  private readonly activeSteps = new Map<string, TrackedToolStep>()
  private readonly activeActions = new Map<string, TrackedCliAction>()
  private readonly pendingTranscriptActionIds: string[] = []
  private readonly seenTranscriptToolKeys = new Set<string>()
  private readonly seenTranscriptThoughtDigests = new Map<number, string>()
  private transcriptByteOffset = 0
  private transcriptPartial = ''
  private livenessTimer: ReturnType<typeof setInterval> | null = null
  private transcriptTimer: ReturnType<typeof setInterval> | null = null
  private thoughtPulseTimer: ReturnType<typeof setInterval> | null = null
  private emitChain: Promise<void> = Promise.resolve()
  private emittedStepsCount = 0

  constructor(options: LiveTurnActivityRelayOptions) {
    this.projectId = options.projectId
    this.turnId = options.turnId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'turn'
    this.turnKey =
      (options.turnKey ?? options.turnId).replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 80) || this.turnId
    this.client = options.client
    this.agentRole = (options.agentRole ?? 'coordinator').slice(0, 64)
    this.agentLabel = sanitizeHonestTaskName(options.agentLabel, this.agentRole, {
      secrets: options.secrets,
      specialists: options.specialists,
      maxChars: 120,
    })
    this.defaultModel = formatHonestModelDisplayName(options.model)
    this.lane = options.lane ?? 'frontdesk'
    this.collaborationMode = options.collaborationMode ?? 'teamwork'
    this.cliStreamProfile = options.cliStreamProfile ?? resolveCliStreamProfile({ tier: 'L2' })
    this.turnBudget =
      options.turnBudget ?? new TurnEdgeBudget(this.cliStreamProfile.maxPayloadBytesPerTurn)
    this.secrets = options.secrets ?? []
    this.specialists = options.specialists
    this.knownFileNames = new Map<string, string>()
    if (options.knownFileNames) {
      for (const [id, name] of options.knownFileNames.entries()) {
        const safe = extractSafeCustomerBasename(name)
        if (id && safe) this.knownFileNames.set(id, safe)
      }
    }
    this.appDataDir = options.appDataDir
    this.env = options.env
    this.conversationId = options.conversationId?.trim() || null
    if (
      options.resumeTranscriptFromEnd &&
      this.conversationId &&
      isSafeConversationId(this.conversationId)
    ) {
      try {
        const trPath = getAgyTranscriptPath(
          this.conversationId,
          this.appDataDir ? { AGY_APP_DATA_DIR: this.appDataDir } : this.env,
        )
        const st = statSync(trPath)
        if (st.isFile() && st.size > 0) {
          this.transcriptByteOffset = st.size
        }
      } catch {
        this.transcriptByteOffset = 0
      }
    }
    this.livenessCheckIntervalMs = Math.max(
      250,
      options.livenessCheckIntervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS,
    )
    this.staleWarnThresholdMs = Math.max(
      1_000,
      options.staleWarnThresholdMs ?? DEFAULT_STALE_WARN_THRESHOLD_MS,
    )
    this.transcriptPollIntervalMs = Math.max(
      250,
      options.transcriptPollIntervalMs ?? DEFAULT_TRANSCRIPT_POLL_INTERVAL_MS,
    )
    const explicitThrottle = options.thoughtThrottleMs ?? options.thoughtCadenceMs
    this.thoughtThrottleMs = Math.max(0, explicitThrottle ?? DEFAULT_THOUGHT_THROTTLE_MS)
    this.thoughtCadenceMs = Math.max(
      250,
      options.thoughtCadenceMs ?? (this.thoughtThrottleMs > 0 ? this.thoughtThrottleMs : DEFAULT_THOUGHT_THROTTLE_MS),
    )
    this.traceEmitMode = options.traceEmitMode ?? 'legacy'
    this.traceThrottleMs = Math.max(0, options.traceThrottleMs ?? DEFAULT_TRACE_THROTTLE_MS)
    this.traceCompactor = new TurnTraceCompactor(this.turnKey)
    this.emitProtocolEvents =
      options.emitProtocolEvents ??
      (typeof options.client.postEvent === 'function' &&
        typeof options.client.postTeamEvent !== 'function')
    this.emitWakeupAsProjectEvent = options.emitWakeupAsProjectEvent ?? false
    this.skipWakeupEmit = options.skipWakeupEmit ?? false
    this.now = options.now ?? (() => Date.now())
    this.onLog = options.onLog
    this.turnStartedAtMs = this.now()
    this.lastActivityAtMs = this.turnStartedAtMs
  }

  getLastActivityAt(): string {
    return new Date(this.lastActivityAtMs).toISOString()
  }

  getEmittedStepsCount(): number {
    return this.emittedStepsCount
  }

  getProcessEvents(): ProcessLifecycleEvent[] {
    return this.processReducer.list()
  }

  getFoldedTraceRows(): TurnTraceDisplayRow[] {
    if (this.traceEmitMode === 'folded') {
      return this.buildTurnTracePayload(false).rows
    }
    return this.traceCompactor.getRows()
  }

  getBackgroundTasks(): BackgroundTaskItem[] {
    return this.bgTracker.list()
  }

  setConversationId(convId: string | null | undefined): void {
    const clean = convId?.trim()
    if (!clean || !isSafeConversationId(clean)) return
    if (this.conversationId !== clean) {
      this.conversationId = clean
      this.transcriptByteOffset = 0
      this.transcriptPartial = ''
    }
  }

  recordSwarmLivePayload(payload: SwarmBoardLivePayload, startedAt?: string): void {
    if (this.stopped) return
    const nowIso = new Date(this.now()).toISOString()
    this.bgTracker.recordSwarmLivePayload(payload, {
      startedAt,
      updatedAt: nowIso,
      coordinatorModel: this.defaultModel,
    })
    this.flushBackgroundTasksIfChanged(nowIso)
  }

  start(): void {
    if (this.stopped) return
    const wakeupKey = `step_${this.turnId}_wakeup`
    const nowMs = this.now()
    const wakeupLabel =
      this.collaborationMode === 'swarm'
        ? '正在唤醒专家团协同中枢…'
        : '正在唤醒工作引擎…'
    const tracked: TrackedToolStep = {
      stepKey: wakeupKey,
      label: wakeupLabel,
      startedAtMs: nowMs,
      done: false,
    }
    this.activeSteps.set(wakeupKey, tracked)
    if (!this.skipWakeupEmit) {
      const wakeupPayload = this.buildStepPayload(tracked, 'running', nowMs, false)
      this.enqueueWakeupEmit(wakeupPayload)
    }

    if (!this.livenessTimer) {
      this.livenessTimer = setInterval(() => {
        if (this.stopped) return
        void this.checkLiveness()
      }, this.livenessCheckIntervalMs)
      this.livenessTimer.unref?.()
    }

    if (!this.transcriptTimer) {
      this.transcriptTimer = setInterval(() => {
        if (this.stopped || !this.conversationId) return
        void this.pollTranscriptToolCalls().catch(() => {})
      }, this.transcriptPollIntervalMs)
      this.transcriptTimer.unref?.()
    }

    if (!this.thoughtPulseTimer) {
      this.thoughtPulseTimer = setInterval(() => {
        if (this.stopped) return
        this.pulseActiveThought()
      }, this.thoughtCadenceMs)
      this.thoughtPulseTimer.unref?.()
    }
  }

  private getThoughtSanitizeLimits(): { includeFullText: boolean; maxFullChars: number } {
    if (this.cliStreamProfile.tier === 'L1') {
      return {
        includeFullText: Boolean(this.cliStreamProfile.includeThinkingSummary),
        maxFullChars: 600,
      }
    }
    if (this.cliStreamProfile.tier === 'L3') {
      return { includeFullText: true, maxFullChars: 1_800 }
    }
    return { includeFullText: true, maxFullChars: 1_200 }
  }

  private getActionDetailMaxChars(): number {
    if (this.cliStreamProfile.tier === 'L1') return 120
    if (this.cliStreamProfile.tier === 'L3') return 500
    return 320
  }

  private buildActionKey(toolCallId?: string): string {
    return toolCallId
      ? `tc_${this.turnId}_${toolCallId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
      : `step_${this.turnId}_${++this.stepSeq}`
  }

  /**
   * Periodic (~2.5s cadence) active thought heartbeat: emits sanitized live excerpt deltas
   * with stable `eventId` and `status: 'running'` while a long thinking phase is in flight.
   * Safe to invoke both from the internal cadence timer and synchronously in fake-clock tests.
   */
  pulseActiveThought(): boolean {
    if (this.stopped) return false
    const current = this.activeThought
    if (!current || current.done || !current.rawBuffer.trim()) return false
    if (current.pulseCount >= MAX_THOUGHT_PULSES_PER_PHASE) return false

    const ts = this.now()
    const elapsedSinceEmit = ts - current.lastEmitAtMs
    if (current.emittedOnce && elapsedSinceEmit < this.thoughtThrottleMs) {
      return false
    }

    const limits = this.getThoughtSanitizeLimits()
    const sanitized = sanitizeCliThoughtText(current.rawBuffer, {
      secrets: this.secrets,
      specialists: this.specialists,
      includeFullText: limits.includeFullText,
      maxFullChars: limits.maxFullChars,
    })
    if (!sanitized.summary) return false

    const liveExcerpt = sanitized.liveExcerpt || sanitized.summary
    const excerptChanged = liveExcerpt !== current.lastExcerpt || sanitized.summary !== current.lastSummary
    // Emit when new excerpt text arrived OR cadence elapsed on a long silent think so shimmer timer breathes
    if (current.emittedOnce && !current.dirty && !excerptChanged && elapsedSinceEmit < this.thoughtCadenceMs) {
      return false
    }

    current.emittedOnce = true
    current.dirty = false
    current.lastEmitAtMs = ts
    current.lastSummary = sanitized.summary
    current.lastExcerpt = liveExcerpt
    current.pulseCount += 1
    this.emitThoughtAndProcess(current, liveExcerpt, sanitized.fullText, 'running', ts)
    return true
  }

  private handleThinkingActivity(activity: StreamJsonStepActivity, ts: number): void {
    const incomingFull = activity.thoughtText
    const incomingDelta = activity.thoughtDelta

    if (!incomingFull && !incomingDelta) {
      if (activity.thoughtDone && this.activeThought && !this.activeThought.done) {
        this.finalizeActiveThought(ts)
      }
      return
    }

    const stepChanged =
      this.activeThought !== null &&
      activity.stepIndex !== undefined &&
      this.activeThought.stepIndex !== undefined &&
      activity.stepIndex !== this.activeThought.stepIndex

    if (!this.activeThought || this.activeThought.done || stepChanged) {
      if (this.activeThought && !this.activeThought.done) {
        this.finalizeActiveThought(ts)
      }
      this.activeThought = {
        thoughtId: `th_${this.turnId}_${++this.thoughtSeq}`,
        stepIndex: activity.stepIndex,
        rawBuffer: '',
        startedAtMs: ts,
        lastEmitAtMs: 0,
        lastSummary: '',
        lastExcerpt: '',
        pulseCount: 0,
        dirty: false,
        emittedOnce: false,
        done: false,
      }
    }

    const current = this.activeThought
    if (incomingFull) {
      current.rawBuffer = incomingFull.slice(0, MAX_RAW_THOUGHT_BUFFER_CHARS)
      current.dirty = true
    } else if (incomingDelta) {
      const remaining = MAX_RAW_THOUGHT_BUFFER_CHARS - current.rawBuffer.length
      if (remaining > 0) {
        current.rawBuffer += incomingDelta.slice(0, remaining)
        current.dirty = true
      }
    }

    if (activity.thoughtDone) {
      this.finalizeActiveThought(ts, activity.failed ? 'failed' : 'done')
      return
    }

    const limits = this.getThoughtSanitizeLimits()
    const sanitized = sanitizeCliThoughtText(current.rawBuffer, {
      secrets: this.secrets,
      specialists: this.specialists,
      includeFullText: limits.includeFullText,
      maxFullChars: limits.maxFullChars,
    })
    if (!sanitized.summary) return

    const liveExcerpt = sanitized.liveExcerpt || sanitized.summary
    const elapsedSinceEmit = ts - current.lastEmitAtMs
    const shouldEmit =
      !current.emittedOnce ||
      (elapsedSinceEmit >= this.thoughtThrottleMs &&
        current.pulseCount < MAX_THOUGHT_PULSES_PER_PHASE &&
        (liveExcerpt !== current.lastExcerpt ||
          sanitized.summary !== current.lastSummary ||
          elapsedSinceEmit >= Math.max(this.thoughtThrottleMs, 2_500)))

    if (!shouldEmit) return

    current.emittedOnce = true
    current.dirty = false
    current.lastEmitAtMs = ts
    current.lastSummary = sanitized.summary
    current.lastExcerpt = liveExcerpt
    current.pulseCount += 1
    this.emitThoughtAndProcess(current, liveExcerpt, sanitized.fullText, 'running', ts)
  }

  private finalizeActiveThought(ts: number, finalStatus: 'done' | 'failed' = 'done'): void {
    const current = this.activeThought
    if (!current || current.done) return
    current.done = true
    current.dirty = false
    const limits = this.getThoughtSanitizeLimits()
    const sanitized = sanitizeCliThoughtText(current.rawBuffer, {
      secrets: this.secrets,
      specialists: this.specialists,
      includeFullText: limits.includeFullText,
      maxFullChars: limits.maxFullChars,
    })
    if (!sanitized.summary) return
    current.emittedOnce = true
    current.lastEmitAtMs = ts
    current.lastSummary = sanitized.summary
    current.lastExcerpt = sanitized.liveExcerpt || sanitized.summary
    this.emitThoughtAndProcess(
      current,
      sanitized.summary,
      sanitized.fullText,
      finalStatus,
      ts,
      sanitized.liveExcerpt,
    )
  }

  private emitThoughtAndProcess(
    tracked: ActiveCliThought,
    summary: string,
    fullText: string | undefined,
    status: CliThoughtStatus,
    ts: number,
    explicitExcerpt?: string,
  ): void {
    const thoughtEvent = this.buildThoughtEvent(
      tracked,
      summary,
      explicitExcerpt ?? summary,
      fullText,
      status,
      ts,
    )

    const procStatus: ProcessEventStatus =
      status === 'done'
        ? 'done'
        : status === 'failed'
          ? 'failed'
          : status === 'waiting'
            ? 'waiting'
            : 'running'
    const procEvent = this.processReducer.upsert({
      eventId: tracked.thoughtId,
      turnKey: this.turnKey,
      kind: 'thought',
      status: procStatus,
      verb:
        procStatus === 'done'
          ? '思考了'
          : procStatus === 'failed'
            ? '思考已中断'
            : procStatus === 'waiting'
              ? '思考受阻'
              : '正在思考',
      summary: summary.slice(0, 180),
      durationMs: Math.max(0, ts - tracked.startedAtMs),
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    })

    const singleLineExcerpt = sanitizeSingleLineThoughtExcerpt(
      explicitExcerpt ?? summary,
      140,
      this.secrets,
    )
    this.traceCompactor.upsert({
      id: tracked.thoughtId,
      kind: 'thought',
      status: procStatus,
      verb: procEvent.verb,
      summary: singleLineExcerpt || summary.slice(0, 140),
      durationMs: Math.max(0, ts - tracked.startedAtMs),
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
      ...(procStatus === 'failed' ? { resumable: true } : {}),
    })

    if (this.traceEmitMode === 'folded') {
      this.scheduleTurnTraceFlush(procStatus !== 'running')
      return
    }

    this.enqueueThoughtEmit(thoughtEvent)
    this.enqueueProcessEmit(procEvent, false)
  }

  private buildThoughtEvent(
    tracked: ActiveCliThought,
    summary: string,
    excerpt: string | undefined,
    fullText: string | undefined,
    status: CliThoughtStatus,
    ts: number,
  ): CliThoughtEvent {
    return {
      kind: 'cli_thought',
      eventId: tracked.thoughtId,
      projectId: this.projectId,
      turnKey: this.turnKey,
      thoughtId: tracked.thoughtId,
      summary,
      ...(excerpt ? { excerpt } : {}),
      ...(fullText ? { fullText } : {}),
      durationMs: Math.max(0, ts - tracked.startedAtMs),
      status,
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    }
  }

  private buildActionEvent(
    tracked: TrackedCliAction,
    status: CliActionStatus,
    ts: number,
  ): { actionEvent: CliActionEvent; processEvent: ProcessLifecycleEvent | null } {
    const elapsedMs = Math.max(0, ts - tracked.startedAtMs)
    const durationMs =
      status === 'done' || status === 'failed' ? elapsedMs : elapsedMs > 0 ? elapsedMs : undefined
    const startedAt = new Date(tracked.startedAtMs).toISOString()
    const updatedAt = new Date(ts).toISOString()

    const processEvent = tracked.processKind
      ? translateToolCallToProcessLifecycle(tracked.toolName, tracked.args, status, {
          eventId: tracked.actionId,
          turnKey: this.turnKey,
          startedAt,
          updatedAt,
          durationMs: elapsedMs,
          count: tracked.count,
          knownFileNames: this.knownFileNames,
          secrets: this.secrets,
          specialists: this.specialists,
          fallbackTarget: tracked.target,
          fallbackSummary: tracked.detail || tracked.target,
        })
      : null

    const reducedProcess = processEvent ? this.processReducer.upsert(processEvent) : null
    const verb = reducedProcess?.verb || tracked.verb
    const target = reducedProcess?.target || tracked.target
    const summary = reducedProcess?.summary || `${verb} ${target}`.trim()
    const preserveLegacyActionVerb = tracked.processKind === 'read'

    const actionEvent: CliActionEvent = {
      kind: 'cli_action',
      eventId: tracked.actionId,
      projectId: this.projectId,
      turnKey: this.turnKey,
      actionId: tracked.actionId,
      category: tracked.category,
      ...(tracked.processKind ? { processKind: tracked.processKind } : {}),
      ...(reducedProcess?.verb ? { processVerb: reducedProcess.verb } : {}),
      ...(reducedProcess?.target ? { processTarget: reducedProcess.target } : {}),
      verb: preserveLegacyActionVerb ? tracked.verb : verb,
      target: preserveLegacyActionVerb ? tracked.target : target,
      summary,
      ...(tracked.detail ? { detail: tracked.detail } : {}),
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
      startedAt,
      updatedAt,
    }
    return { actionEvent, processEvent: reducedProcess }
  }

  private enrichActionFromOutput(
    tracked: TrackedCliAction,
    rawOutput: string | undefined,
    ts: number,
  ): boolean {
    if (!rawOutput) return false
    const hints = extractFileHintsFromToolOutput(rawOutput, this.knownFileNames)
    const subHints = extractSubagentActionHintsFromOutput(rawOutput)
    let changed = false
    const lowerTool = normalizeCliToolName(tracked.toolName)
    if (
      hints.totalFilesCount !== undefined &&
      lowerTool === 'container_space_list' &&
      (tracked.target === '项目资料空间' || !/\d+/.test(tracked.target))
    ) {
      tracked.target = `${hints.totalFilesCount} 份项目资料`
      tracked.count = hints.totalFilesCount
      changed = true
    }
    if (
      hints.singleFilename &&
      (tracked.target === '目标项目文档' || tracked.target === '工程文档模块' || tracked.target === '参考文稿')
    ) {
      tracked.target = hints.singleFilename
      changed = true
    }
    if (subHints.messagedCount !== undefined && tracked.processKind === 'message_subagent') {
      tracked.count = subHints.messagedCount
      changed = true
    }
    if (subHints.createdSubagent) {
      const nowIso = new Date(ts).toISOString()
      const created = subHints.createdSubagent
      this.bgTracker.recordSubagentCreated({
        taskId: tracked.actionId,
        created,
        defaultModel: this.defaultModel,
        nowIso,
        specialists: this.specialists,
      })
      if (
        isSafeConversationId(created.conversationId) &&
        !this.childTranscriptCursors.has(created.conversationId) &&
        this.childTranscriptCursors.size < MAX_LIVE_CHILD_TRANSCRIPTS
      ) {
        this.childTranscriptCursors.set(created.conversationId, {
          conversationId: created.conversationId,
          byteOffset: 0,
          partial: '',
          done: false,
        })
      }
      this.flushBackgroundTasksIfChanged(nowIso)
      changed = true
    }
    return changed
  }

  private isSilentFeedbackCall(toolName: string, args?: Record<string, unknown>): boolean {
    return isSuppressedTraceTool(toolName, args)
  }

  private emitActionAndProcess(tracked: TrackedCliAction, status: CliActionStatus, ts: number): void {
    if (tracked.silent) return
    const { actionEvent, processEvent } = this.buildActionEvent(tracked, status, ts)
    const traceKind = classifyTurnTraceKind(tracked.toolName, tracked.args, tracked.category)
    const elapsedMs = Math.max(0, ts - tracked.startedAtMs)

    let traceVerb = processEvent?.verb || tracked.verb
    if (traceKind === 'command') {
      traceVerb =
        status === 'running'
          ? '正在执行命令'
          : status === 'waiting'
            ? '等待命令完成'
            : status === 'failed'
              ? '命令执行异常'
              : '执行了 1 条命令'
    } else if (traceKind === 'search') {
      traceVerb =
        status === 'running'
          ? '正在检索资料'
          : status === 'waiting'
            ? '等待检索就绪'
            : status === 'failed'
              ? '检索资料异常'
              : '检索了 1 次资料'
    } else if (traceKind === 'write') {
      traceVerb =
        status === 'running'
          ? '正在修订文稿'
          : status === 'waiting'
            ? '等待文稿落盘'
            : status === 'failed'
              ? '修订文稿失败'
              : '修订了 1 处文稿'
    }

    const traceTarget =
      traceKind === 'command' || traceKind === 'search' || traceKind === 'write'
        ? tracked.target || processEvent?.target || ''
        : processEvent?.target || tracked.target
    const traceSummary =
      traceKind === 'command' || traceKind === 'search' || traceKind === 'write'
        ? tracked.target || tracked.detail || traceVerb
        : processEvent?.summary || actionEvent.summary || tracked.target || tracked.verb

    const traceEntry: TurnTraceSourceEntry = {
      id: tracked.actionId,
      kind: traceKind,
      status,
      verb: traceVerb,
      target: traceTarget,
      summary: traceSummary,
      durationMs: elapsedMs,
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
      ...(status === 'failed' ? { resumable: true } : {}),
    }

    if (traceKind === 'canvas_focus' && tracked.args) {
      const view = typeof tracked.args.view === 'string' ? tracked.args.view.trim() : ''
      const section = typeof tracked.args.section === 'string' ? tracked.args.section.trim() : ''
      const page = typeof tracked.args.page === 'number' && Number.isInteger(tracked.args.page) ? tracked.args.page : undefined
      const fileId = typeof tracked.args.fileId === 'string' ? tracked.args.fileId.trim() : ''
      const rawDoc = String(tracked.args.path ?? tracked.args.filename ?? tracked.target ?? '').trim()
      const base = extractSafeCustomerBasename(rawDoc) || (view ? '' : tracked.target)
      if (fileId) traceEntry.targetFileId = fileId
      if (base) traceEntry.basename = base
      if (section) traceEntry.section = section
      if (page !== undefined) traceEntry.page = page
      if (view) traceEntry.canvasView = view
    }

    this.traceCompactor.upsert(traceEntry)

    if (this.traceEmitMode === 'folded') {
      const immediate =
        status === 'failed' ||
        status === 'waiting' ||
        traceKind === 'canvas_focus' ||
        traceKind === 'feedback'
      this.scheduleTurnTraceFlush(immediate)
      return
    }

    this.enqueueActionEmit(actionEvent)
    if (processEvent) {
      this.enqueueProcessEmit(processEvent, false)
    }
  }

  private buildTurnTracePayload(final = false): TurnTraceWirePayload {
    const base = this.traceCompactor.buildWirePayload()
    if (
      final ||
      this.traceEmitMode !== 'folded' ||
      !this.inFlightTurn ||
      this.replyPosted ||
      this.stopped ||
      base.rows.length === 0
    ) {
      return base
    }
    const hasActiveRow = base.rows.some((r) => r.status === 'running' || r.status === 'waiting')
    if (hasActiveRow) {
      return base
    }
    const ts = this.now()
    const gapRow: TurnTraceDisplayRow = {
      id: `gap_${this.turnId}`,
      kind: 'thought',
      status: 'running',
      verb: '正在思考',
      summary: '正在整合分析结果并规划下一步…',
      startedAt: new Date(this.lastActivityAtMs).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    }
    return {
      ...base,
      rows: [...base.rows, gapRow],
    }
  }

  private scheduleTurnTraceFlush(immediate: boolean): void {
    if (this.stopped || this.traceEmitMode !== 'folded') return
    const payload = this.buildTurnTracePayload(false)
    if (!this.traceCompactor.hasChangesSinceLastEmit(payload)) return

    const nowMs = this.now()
    if (
      immediate ||
      this.traceThrottleMs <= 0 ||
      this.lastTraceEmitAtMs === 0 ||
      nowMs - this.lastTraceEmitAtMs >= this.traceThrottleMs
    ) {
      this.flushTurnTrace(false)
      return
    }

    if (!this.tracePendingTimer) {
      const waitMs = Math.max(50, this.traceThrottleMs - (nowMs - this.lastTraceEmitAtMs))
      this.tracePendingTimer = setTimeout(() => {
        this.tracePendingTimer = null
        if (!this.stopped) {
          this.flushTurnTrace(false)
        }
      }, waitMs)
      this.tracePendingTimer.unref?.()
    }
  }

  private flushTurnTrace(final: boolean): void {
    if (this.tracePendingTimer) {
      clearTimeout(this.tracePendingTimer)
      this.tracePendingTimer = null
    }
    const payload = this.buildTurnTracePayload(final)
    if (payload.rows.length === 0) return
    if (!final && !this.traceCompactor.hasChangesSinceLastEmit(payload)) return
    this.traceCompactor.markEmitted(payload)
    this.lastEmittedTraceHadGap = payload.rows.some((r) => r.id === `gap_${this.turnId}`)
    this.lastEmittedTraceHadRunning = payload.rows.some((r) => r.status === 'running')
    this.lastTraceEmitAtMs = this.now()
    this.enqueueTurnTraceEmit(payload, final)
  }

  private isCustomerReplyTool(normalizedTool: string): boolean {
    return normalizedTool === 'container_post_message' || normalizedTool === 'container_post_card'
  }

  private hasPendingRunningTraceState(): boolean {
    return (
      this.lastEmittedTraceHadGap ||
      this.lastEmittedTraceHadRunning ||
      this.traceCompactor.getRows().some((r) => r.status === 'running')
    )
  }

  private flushBackgroundTasksIfChanged(nowIso: string, force = false): void {
    const bgEvent = this.bgTracker.buildEventIfChanged(
      this.projectId,
      this.turnKey,
      nowIso,
      force,
    )
    if (bgEvent) {
      this.enqueueBackgroundTasksEmit(bgEvent)
    }
  }

  recordStreamActivity(activity: StreamJsonStepActivity): void {
    if (this.stopped) return
    const ts = this.now()
    const nowIso = new Date(ts).toISOString()
    this.touchActivity(ts)

    // Complete wakeup step as soon as first real runner activity arrives
    const wakeupKey = `step_${this.turnId}_wakeup`
    const wakeup = this.activeSteps.get(wakeupKey)
    if (wakeup && !wakeup.done && activity.kind !== 'init') {
      wakeup.done = true
      if (
        this.traceEmitMode !== 'folded' &&
        (this.emitWakeupAsProjectEvent || typeof this.client.postTeamEvent === 'function')
      ) {
        this.enqueueStepEmit(this.buildStepPayload(wakeup, 'done', ts, false), false)
      }
    }

    if (activity.kind === 'thinking') {
      this.inFlightTurn = true
      this.handleThinkingActivity(activity, ts)
      return
    }

    if (activity.kind === 'text_delta') {
      this.inFlightTurn = false
      this.finalizeActiveThought(ts)
      if (this.traceEmitMode === 'folded' && this.hasPendingRunningTraceState()) {
        this.flushTurnTrace(false)
      }
      return
    }

    if (activity.kind === 'tool_start' && activity.toolName) {
      const unwrapped = unwrapMcpToolCall(activity.toolName, activity.args)
      const effectiveToolName = unwrapped.toolName
      const effectiveArgs = unwrapped.args
      const normalizedTool = normalizeCliToolName(effectiveToolName)
      const isReplyTool = this.isCustomerReplyTool(normalizedTool)
      if (isReplyTool) {
        this.inFlightTurn = false
      } else {
        this.inFlightTurn = true
      }
      this.finalizeActiveThought(ts)
      const silent = this.isSilentFeedbackCall(effectiveToolName, effectiveArgs)
      const label = translateToolCallToCustomerLabel(effectiveToolName, effectiveArgs)
      const dedupeKey = this.buildActionKey(activity.toolCallId)
      if (this.activeSteps.has(dedupeKey) || this.activeActions.has(dedupeKey)) {
        // Support in-place transition running <-> waiting on the exact same toolCallId!
        const existingAction = this.activeActions.get(dedupeKey)
        if (existingAction && !existingAction.done && activity.waiting && existingAction.status !== 'waiting') {
          existingAction.status = 'waiting'
          this.emitActionAndProcess(existingAction, 'waiting', ts)
        }
        if (isReplyTool && this.traceEmitMode === 'folded' && this.hasPendingRunningTraceState()) {
          this.flushTurnTrace(false)
        }
        return
      }
      const maxToolSteps =
        this.traceEmitMode === 'folded' ? MAX_FOLDED_TOOL_STEPS_PER_TURN : MAX_TOOL_STEPS_PER_TURN
      if (this.activeSteps.size >= maxToolSteps) {
        if (isReplyTool) {
          this.completeOpenSteps(ts)
          if (this.traceEmitMode === 'folded' && this.hasPendingRunningTraceState()) {
            this.flushTurnTrace(false)
          }
        }
        return
      }

      // Close prior running non-wakeup steps from earlier stepIndex (keep parallel same-step actions open!)
      for (const prev of this.activeSteps.values()) {
        if (!prev.done && prev.stepKey !== wakeupKey) {
          const prevAction = this.activeActions.get(prev.stepKey)
          const sameParallelStep =
            prevAction !== undefined &&
            prevAction.stepIndex !== undefined &&
            activity.stepIndex !== undefined &&
            prevAction.stepIndex === activity.stepIndex
          if (!sameParallelStep) {
            prev.done = true
            if (!prevAction?.silent && this.traceEmitMode !== 'folded') {
              this.enqueueStepEmit(this.buildStepPayload(prev, 'done', ts, false), false)
            }
            if (prevAction && !prevAction.done) {
              prevAction.done = true
              prevAction.status = 'done'
              this.emitActionAndProcess(prevAction, 'done', ts)
            }
          }
        }
      }

      const trackedStep: TrackedToolStep = {
        stepKey: dedupeKey,
        label,
        startedAtMs: ts,
        done: false,
      }
      this.activeSteps.set(dedupeKey, trackedStep)
      if (!silent && this.traceEmitMode !== 'folded') {
        this.enqueueStepEmit(this.buildStepPayload(trackedStep, 'running', ts, false), false)
      }

      const translated = translateToolCallToCliAction(effectiveToolName, effectiveArgs, {
        knownFileNames: this.knownFileNames,
        secrets: this.secrets,
        specialists: this.specialists,
        maxDetailChars: this.getActionDetailMaxChars(),
      })
      const processKind = resolveProcessEventKind(effectiveToolName, effectiveArgs)
      const initialStatus: CliActionStatus = activity.waiting ? 'waiting' : 'running'
      const trackedAction: TrackedCliAction = {
        actionId: dedupeKey,
        toolName: effectiveToolName,
        category: translated.category,
        processKind,
        args: effectiveArgs,
        silent,
        verb: translated.verb,
        target: translated.target,
        detail: translated.detail,
        stepIndex: activity.stepIndex,
        startedAtMs: ts,
        status: initialStatus,
        done: false,
      }
      this.activeActions.set(dedupeKey, trackedAction)
      this.emitActionAndProcess(trackedAction, initialStatus, ts)

      if (isReplyTool && this.traceEmitMode === 'folded' && this.hasPendingRunningTraceState()) {
        this.flushTurnTrace(false)
      }

      // Track multi-primitive background tasks (`teamwork` / `agent` / `cron`)
      const bgItem = this.bgTracker.recordToolStart({
        taskId: dedupeKey,
        toolName: effectiveToolName,
        args: effectiveArgs,
        defaultModel: activity.model ?? this.defaultModel,
        nowIso,
        secrets: this.secrets,
        specialists: this.specialists,
      })
      if (bgItem) {
        this.flushBackgroundTasksIfChanged(nowIso)
      }
      return
    }

    if (activity.kind === 'tool_done' && activity.toolName) {
      const unwrapped = unwrapMcpToolCall(activity.toolName, activity.args)
      const targetKey = activity.toolCallId
        ? `tc_${this.turnId}_${activity.toolCallId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
        : null
      const matchStep = targetKey
        ? this.activeSteps.get(targetKey)
        : [...this.activeSteps.values()].reverse().find((s) => !s.done && s.stepKey !== wakeupKey)
      const matchAction = targetKey
        ? this.activeActions.get(targetKey)
        : [...this.activeActions.values()]
            .reverse()
            .find((a) => !a.done && a.toolName === unwrapped.toolName) ??
          [...this.activeActions.values()].reverse().find((a) => !a.done)

      const effectiveToolName =
        normalizeCliToolName(unwrapped.toolName) === 'call_mcp_tool' && matchAction
          ? matchAction.toolName
          : unwrapped.toolName
      const effectiveArgs = unwrapped.args ?? matchAction?.args
      const normalizedTool = normalizeCliToolName(effectiveToolName)
      const isReplyTool = this.isCustomerReplyTool(normalizedTool)
      const isReplyPosted = isReplyTool && !activity.failed
      if (isReplyPosted) {
        this.replyPosted = true
        this.inFlightTurn = false
      } else {
        this.inFlightTurn = true
      }

      this.finalizeActiveThought(ts)
      const silent = Boolean(matchAction?.silent) || this.isSilentFeedbackCall(effectiveToolName, effectiveArgs)
      if (matchStep && !matchStep.done) {
        matchStep.done = true
        if (!silent && this.traceEmitMode !== 'folded') {
          this.enqueueStepEmit(this.buildStepPayload(matchStep, 'done', ts, false), false)
        }
      }

      const finalStatus: CliActionStatus = activity.failed ? 'failed' : 'done'

      const maxToolSteps =
        this.traceEmitMode === 'folded' ? MAX_FOLDED_TOOL_STEPS_PER_TURN : MAX_TOOL_STEPS_PER_TURN
      if (matchAction && !matchAction.done) {
        matchAction.done = true
        matchAction.status = finalStatus
        this.enrichActionFromOutput(matchAction, activity.toolOutput, ts)
        this.emitActionAndProcess(matchAction, finalStatus, ts)
      } else if (!matchAction && this.activeActions.size < maxToolSteps) {
        const key = targetKey ?? this.buildActionKey()
        const startedAtMs = Math.max(this.turnStartedAtMs, ts - 400)
        const label = translateToolCallToCustomerLabel(effectiveToolName, effectiveArgs)
        const trackedStep: TrackedToolStep = {
          stepKey: key,
          label,
          startedAtMs,
          done: true,
        }
        this.activeSteps.set(key, trackedStep)
        if (!silent && this.traceEmitMode !== 'folded') {
          this.enqueueStepEmit(this.buildStepPayload(trackedStep, 'done', ts, false), false)
        }

        const translated = translateToolCallToCliAction(effectiveToolName, effectiveArgs, {
          knownFileNames: this.knownFileNames,
          secrets: this.secrets,
          specialists: this.specialists,
          maxDetailChars: this.getActionDetailMaxChars(),
        })
        const processKind = resolveProcessEventKind(effectiveToolName, effectiveArgs)
        const trackedAction: TrackedCliAction = {
          actionId: key,
          toolName: effectiveToolName,
          category: translated.category,
          processKind,
          args: effectiveArgs,
          silent,
          verb: translated.verb,
          target: translated.target,
          detail: translated.detail,
          stepIndex: activity.stepIndex,
          startedAtMs,
          status: finalStatus,
          done: true,
        }
        this.activeActions.set(key, trackedAction)
        this.bgTracker.recordToolStart({
          taskId: key,
          toolName: effectiveToolName,
          args: effectiveArgs,
          defaultModel: activity.model ?? this.defaultModel,
          nowIso,
          secrets: this.secrets,
          specialists: this.specialists,
        })
        this.enrichActionFromOutput(trackedAction, activity.toolOutput, ts)
        this.emitActionAndProcess(trackedAction, finalStatus, ts)
        this.flushBackgroundTasksIfChanged(nowIso)
      }

      if (
        isReplyPosted &&
        this.traceEmitMode === 'folded' &&
        (this.lastEmittedTraceHadGap || this.lastEmittedTraceHadRunning)
      ) {
        this.flushTurnTrace(false)
      }

      // If a non-async background task tool failed immediately, reflect done state cleanly
      if (activity.failed && targetKey) {
        this.bgTracker.markTaskState(targetKey, 'done', nowIso, '已完成')
        this.flushBackgroundTasksIfChanged(nowIso)
      }
      return
    }

    if (activity.kind === 'result') {
      this.inFlightTurn = false
      this.finalizeActiveThought(ts)
      this.completeOpenSteps(ts)
      if (this.traceEmitMode === 'folded' && this.hasPendingRunningTraceState()) {
        this.flushTurnTrace(false)
      }
    }
  }

  async checkLiveness(): Promise<boolean> {
    if (this.stopped) return false
    const nowMs = this.now()
    const silentMs = Math.max(0, nowMs - this.lastActivityAtMs)
    if (silentMs < this.staleWarnThresholdMs || this.staleWarnedForCurrentSilence) {
      return false
    }
    this.staleWarnedForCurrentSilence = true
    const silentSec = Math.max(1, Math.round(silentMs / 1000))
    const warnStep: ToolActivityStep = {
      stepKey: `warn_${this.turnId}_${silentSec}`,
      label: `响应偏慢 · 已超过 ${silentSec}s 无新动作`,
      status: 'warn',
      startedAt: new Date(this.lastActivityAtMs).toISOString(),
      lastActivityAt: new Date(this.lastActivityAtMs).toISOString(),
      staleWarning: true,
      elapsedMs: Math.max(0, nowMs - this.turnStartedAtMs),
    }
    this.enqueueStepEmit(warnStep, true)
    await this.emitChain
    return true
  }

  private async pollChildSubagentTranscripts(nowMs: number): Promise<number> {
    if (this.childTranscriptCursors.size === 0) return 0
    const nowIso = new Date(nowMs).toISOString()
    let updates = 0

    for (const cursor of this.childTranscriptCursors.values()) {
      if (cursor.done) continue
      let trPath: string
      try {
        trPath = getAgyTranscriptPath(
          cursor.conversationId,
          this.appDataDir ? { AGY_APP_DATA_DIR: this.appDataDir } : this.env,
        )
      } catch {
        continue
      }

      let handle: Awaited<ReturnType<typeof open>> | null = null
      let chunk = ''
      try {
        handle = await open(trPath, 'r')
        const st = await handle.stat()
        if (st.size < cursor.byteOffset) {
          cursor.byteOffset = 0
          cursor.partial = ''
        }
        const remaining = st.size - cursor.byteOffset
        if (remaining > 0) {
          const toRead = Math.min(remaining, MAX_CHILD_TRANSCRIPT_CHUNK_BYTES)
          const buf = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buf, 0, toRead, cursor.byteOffset)
          if (bytesRead > 0) {
            cursor.byteOffset += bytesRead
            chunk = buf.subarray(0, bytesRead).toString('utf8')
          }
        }
      } catch {
        continue
      } finally {
        await handle?.close().catch(() => {})
      }

      if (!chunk) continue
      const combined = cursor.partial + chunk
      const lines = combined.split(/\r?\n/)
      cursor.partial = lines.pop() ?? ''

      let latestToolName: string | undefined
      let latestArgs: Record<string, unknown> | undefined
      let latestThinking = false
      let latestModel: string | undefined
      let latestState: BackgroundTaskState = 'running'

      for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('{')) continue
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          continue
        }
        if (typeof obj.model === 'string' && obj.model.trim()) {
          latestModel = obj.model.trim()
        }
        const stUpper = typeof obj.status === 'string' ? obj.status.toUpperCase() : ''
        const typeUpper = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        if (toolCalls.length > 0) {
          const lastTc = toolCalls[toolCalls.length - 1]
          if (lastTc && typeof lastTc === 'object' && !Array.isArray(lastTc)) {
            const rec = lastTc as Record<string, unknown>
            if (typeof rec.name === 'string' && rec.name.trim()) {
              const unwrapped = unwrapMcpToolCall(
                rec.name.trim(),
                parseStreamToolArgs(rec.args ?? rec.arguments),
              )
              latestToolName = unwrapped.toolName
              latestArgs = unwrapped.args
            }
          }
          const normalizedChildTool = normalizeCliToolName(latestToolName)
          latestState =
            normalizedChildTool === 'swarm_wait' || normalizedChildTool === 'wait_subagent'
              ? 'waiting'
              : 'running'
        } else if (
          typeof obj.thinking === 'string' ||
          typeof obj.thought === 'string' ||
          typeof obj.reasoning === 'string'
        ) {
          latestThinking = true
          if (typeUpper === 'PLANNER_RESPONSE' && stUpper === 'DONE' && typeof obj.response === 'string' && obj.response.trim()) {
            latestState = 'done'
          }
        }
        if (
          typeUpper === 'RESULT' ||
          (typeUpper === 'PLANNER_RESPONSE' &&
            stUpper === 'DONE' &&
            toolCalls.length === 0 &&
            typeof obj.text === 'string' &&
            obj.text.trim().length > 0)
        ) {
          latestState = 'done'
          cursor.done = true
        }
      }

      if (latestToolName || latestThinking || latestState === 'done') {
        const updated = this.bgTracker.recordChildActivity({
          conversationId: cursor.conversationId,
          toolName: latestToolName,
          args: latestArgs,
          isThinking: latestThinking,
          state: latestState,
          model: latestModel,
          nowIso,
        })
        if (updated) updates += 1
      }
    }

    if (updates > 0) {
      this.flushBackgroundTasksIfChanged(nowIso)
    }
    return updates
  }

  async pollTranscriptToolCalls(): Promise<number> {
    if (this.stopped || !this.conversationId) return 0
    let transcriptPath: string
    try {
      transcriptPath = getAgyTranscriptPath(
        this.conversationId,
        this.appDataDir ? { AGY_APP_DATA_DIR: this.appDataDir } : this.env,
      )
    } catch {
      return 0
    }

    let handle: Awaited<ReturnType<typeof open>> | null = null
    let chunkText = ''
    try {
      handle = await open(transcriptPath, 'r')
      const st = await handle.stat()
      if (st.size < this.transcriptByteOffset) {
        this.transcriptByteOffset = 0
        this.transcriptPartial = ''
      }
      const remaining = st.size - this.transcriptByteOffset
      if (remaining > 0) {
        const toRead = Math.min(remaining, MAX_BOARD_READ_CHUNK_BYTES)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buf, 0, toRead, this.transcriptByteOffset)
        if (bytesRead > 0) {
          this.transcriptByteOffset += bytesRead
          chunkText = buf.subarray(0, bytesRead).toString('utf8')
        }
      }
    } catch {
      return this.pollChildSubagentTranscripts(this.now())
    } finally {
      await handle?.close().catch(() => {})
    }

    const nowMs = this.now()
    let detected = 0
    if (chunkText) {
      const combined = this.transcriptPartial + chunkText
      const lines = combined.split(/\r?\n/)
      this.transcriptPartial = lines.pop() ?? ''

      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          continue
        }
        const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : -1
        const stepType = typeof obj.type === 'string' ? obj.type.toUpperCase() : ''
        const stepStatus = typeof obj.status === 'string' ? obj.status.toUpperCase() : ''
        const isDone =
          stepStatus === 'DONE' || stepStatus === 'COMPLETED' || stepStatus === 'SUCCESS'
        const isWaiting =
          stepStatus === 'WAITING' || stepStatus === 'PENDING' || stepStatus === 'QUEUED'
        const isFailed =
          stepStatus === 'ERROR' ||
          stepStatus === 'FAILED' ||
          stepStatus === 'FAILURE' ||
          obj.is_error === true ||
          (typeof obj.exit_code === 'number' && obj.exit_code !== 0)
        const rowModel =
          typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined

        // 1. Capture real PLANNER_RESPONSE thinking / thought / reasoning content from transcript.jsonl
        const rawThinking =
          typeof obj.thinking === 'string'
            ? obj.thinking
            : typeof obj.thought === 'string'
              ? obj.thought
              : typeof obj.reasoning === 'string'
                ? obj.reasoning
                : typeof obj.thinking_summary === 'string'
                  ? obj.thinking_summary
                  : ''
        if (rawThinking.trim()) {
          const digestKey = stepIdx >= 0 ? stepIdx : this.thoughtSeq + 10_000
          const digest = `${rawThinking.length}:${stepStatus}`
          if (this.seenTranscriptThoughtDigests.get(digestKey) !== digest) {
            this.seenTranscriptThoughtDigests.set(digestKey, digest)
            const hasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0
            this.recordStreamActivity({
              kind: 'thinking',
              thoughtText: rawThinking,
              thoughtDone: isDone || isFailed || hasToolCalls,
              ...(isFailed ? { failed: true } : {}),
              stepIndex: stepIdx >= 0 ? stepIdx : undefined,
              state: stepStatus || undefined,
              timestampMs: nowMs,
            })
            detected += 1
          }
        }

        // 2. Capture tool_calls with properly unwrapped JSON-quoted transcript args
        const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : []
        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i]
          if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue
          const rec = tc as Record<string, unknown>
          const name = typeof rec.name === 'string' ? rec.name.trim() : ''
          if (!name) continue
          const tcId =
            typeof rec.id === 'string'
              ? rec.id.trim()
              : typeof rec.tool_call_id === 'string'
                ? rec.tool_call_id.trim()
                : `s${stepIdx}_i${i}`
          if (this.seenTranscriptToolKeys.has(tcId)) continue
          this.seenTranscriptToolKeys.add(tcId)
          const parsedArgs = parseStreamToolArgs(rec.args ?? rec.arguments)
          const unwrapped = unwrapMcpToolCall(name, parsedArgs)
          const deferUntilGeneric = stepType === 'PLANNER_RESPONSE' && !isFailed
          this.recordStreamActivity({
            kind: !deferUntilGeneric && (isDone || isFailed) ? 'tool_done' : 'tool_start',
            toolName: unwrapped.toolName,
            toolCallId: tcId,
            args: unwrapped.args,
            ...(isWaiting ? { waiting: true } : {}),
            ...(isFailed ? { failed: true } : {}),
            ...(rowModel ? { model: rowModel } : {}),
            stepIndex: stepIdx >= 0 ? stepIdx : undefined,
            state: stepStatus || undefined,
            timestampMs: nowMs,
          })
          const actionKey = `tc_${this.turnId}_${tcId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
          if (deferUntilGeneric) {
            this.pendingTranscriptActionIds.push(actionKey)
          }
          detected += 1
        }

        // 3. Pair GENERIC / TOOL_RESULT transcript rows with pending actions for output hints & failure status
        if (stepType === 'GENERIC' || stepType === 'TOOL_RESULT') {
          const rawOut =
            typeof obj.content === 'string'
              ? obj.content
              : typeof obj.text === 'string'
                ? obj.text
                : typeof obj.output === 'string'
                  ? obj.output
                  : typeof obj.result === 'string'
                    ? obj.result
                    : ''
          const explicitTcId = unwrapTranscriptArg(
            obj.tool_call_id ?? obj.toolCallId ?? obj.call_id,
          )
          const explicitKey = explicitTcId
            ? `tc_${this.turnId}_${explicitTcId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}`
            : null

          let actionKey: string | undefined
          if (explicitKey && this.activeActions.has(explicitKey)) {
            actionKey = explicitKey
            const idx = this.pendingTranscriptActionIds.indexOf(explicitKey)
            if (idx >= 0) this.pendingTranscriptActionIds.splice(idx, 1)
          } else if (this.pendingTranscriptActionIds.length > 0) {
            actionKey = this.pendingTranscriptActionIds.shift()
          }

          if (actionKey) {
            const trackedAction = this.activeActions.get(actionKey)
            const trackedStep = this.activeSteps.get(actionKey)
            if (trackedAction) {
              const enriched = this.enrichActionFromOutput(trackedAction, rawOut, nowMs)
              const nextStatus: CliActionStatus = isFailed ? 'failed' : 'done'
              if (
                this.isCustomerReplyTool(normalizeCliToolName(trackedAction.toolName)) &&
                !isFailed
              ) {
                this.replyPosted = true
                this.inFlightTurn = false
                this.finalizeActiveThought(nowMs)
              }
              if (!trackedAction.done || enriched || trackedAction.status !== nextStatus) {
                trackedAction.done = true
                trackedAction.status = nextStatus
                this.emitActionAndProcess(trackedAction, nextStatus, nowMs)
              }
              if (
                this.replyPosted &&
                this.traceEmitMode === 'folded' &&
                (this.lastEmittedTraceHadGap || this.lastEmittedTraceHadRunning)
              ) {
                this.flushTurnTrace(false)
              }
            }
            if (trackedStep && !trackedStep.done) {
              trackedStep.done = true
              if (!trackedAction?.silent && this.traceEmitMode !== 'folded') {
                this.enqueueStepEmit(this.buildStepPayload(trackedStep, 'done', nowMs, false), false)
              }
            }
          } else if (rawOut) {
            extractFileHintsFromToolOutput(rawOut, this.knownFileNames)
          }
        }
      }
    }

    detected += await this.pollChildSubagentTranscripts(nowMs)
    return detected
  }

  async finish(): Promise<void> {
    if (this.stopped) return
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer)
      this.livenessTimer = null
    }
    if (this.transcriptTimer) {
      clearInterval(this.transcriptTimer)
      this.transcriptTimer = null
    }
    if (this.thoughtPulseTimer) {
      clearInterval(this.thoughtPulseTimer)
      this.thoughtPulseTimer = null
    }
    if (this.tracePendingTimer) {
      clearTimeout(this.tracePendingTimer)
      this.tracePendingTimer = null
    }
    if (this.conversationId) {
      await this.pollTranscriptToolCalls().catch(() => {})
    }
    const ts = this.now()
    const nowIso = new Date(ts).toISOString()
    this.inFlightTurn = false
    this.finalizeActiveThought(ts)
    this.completeOpenSteps(ts)
    if (this.traceEmitMode === 'folded') {
      this.flushTurnTrace(true)
    }
    this.bgTracker.markAllNonCronDone(nowIso)
    this.flushBackgroundTasksIfChanged(nowIso)
    this.stopped = true
    await this.emitChain.catch(() => {})
  }

  private touchActivity(ts: number): void {
    if (ts >= this.lastActivityAtMs) {
      this.lastActivityAtMs = ts
    }
    this.staleWarnedForCurrentSilence = false
  }

  private completeOpenSteps(ts: number): void {
    const wakeupKey = `step_${this.turnId}_wakeup`
    for (const step of this.activeSteps.values()) {
      if (!step.done) {
        step.done = true
        const linkedAction = this.activeActions.get(step.stepKey)
        if (linkedAction?.silent) continue
        if (
          step.stepKey === wakeupKey &&
          !this.emitWakeupAsProjectEvent &&
          typeof this.client.postTeamEvent !== 'function'
        ) {
          continue
        }
        if (this.traceEmitMode !== 'folded') {
          this.enqueueStepEmit(this.buildStepPayload(step, 'done', ts, false), false)
        }
      }
    }
    for (const action of this.activeActions.values()) {
      if (!action.done) {
        action.done = true
        action.status = 'done'
        this.emitActionAndProcess(action, 'done', ts)
      }
    }
  }

  private enqueueWakeupEmit(step: ToolActivityStep): void {
    if (this.emitWakeupAsProjectEvent || typeof this.client.postTeamEvent === 'function') {
      this.enqueueStepEmit(step, this.emitWakeupAsProjectEvent)
      return
    }
    if (!this.emitProtocolEvents || typeof this.client.updateStudioStatus !== 'function') {
      return
    }
    this.emitChain = this.emitChain
      .then(async () => {
        if (this.cliStreamProfile.tier === 'L0') {
          this.turnBudget.recordSaved(utf8JsonBytes(step))
          return
        }
        const filtered = filterStudioStatusUpdate(
          {
            state: 'running',
            taskType: this.collaborationMode,
            summary: step.label,
            startedAt: step.startedAt,
          },
          this.cliStreamProfile,
          this.turnBudget,
          { secrets: this.secrets },
        )
        if (filtered) {
          await this.client.updateStudioStatus!(this.projectId, filtered).catch(() => {})
          this.emittedStepsCount += 1
        }
      })
      .catch(() => {})
  }

  private buildStepPayload(
    tracked: TrackedToolStep,
    status: 'running' | 'done' | 'warn',
    ts: number,
    staleWarning: boolean,
  ): ToolActivityStep {
    const durationMs =
      status === 'done' ? Math.max(0, ts - tracked.startedAtMs) : undefined
    return {
      stepKey: tracked.stepKey,
      label: tracked.label,
      status,
      startedAt: new Date(tracked.startedAtMs).toISOString(),
      ...(status === 'done' ? { completedAt: new Date(ts).toISOString(), durationMs } : {}),
      lastActivityAt: new Date(this.lastActivityAtMs).toISOString(),
      staleWarning,
      elapsedMs: Math.max(0, ts - this.turnStartedAtMs),
    }
  }

  private enqueueStepEmit(step: ToolActivityStep, emitToProtocol: boolean): void {
    this.emitChain = this.emitChain
      .then(() => this.emitStep(step, emitToProtocol))
      .catch(() => {})
  }

  private enqueueThoughtEmit(event: CliThoughtEvent): void {
    this.emitChain = this.emitChain
      .then(() => this.emitCliThought(event))
      .catch(() => {})
  }

  private enqueueActionEmit(event: CliActionEvent): void {
    this.emitChain = this.emitChain
      .then(() => this.emitCliAction(event))
      .catch(() => {})
  }

  private enqueueProcessEmit(event: ProcessLifecycleEvent, emitToProtocol: boolean): void {
    this.emitChain = this.emitChain
      .then(() => this.emitProcessEvent(event, emitToProtocol))
      .catch(() => {})
  }

  private enqueueBackgroundTasksEmit(event: WorkerActivityEvent): void {
    this.emitChain = this.emitChain
      .then(() => this.emitBackgroundTasks(event))
      .catch(() => {})
  }

  private enqueueTurnTraceEmit(payload: TurnTraceWirePayload, final: boolean): void {
    this.emitChain = this.emitChain
      .then(() => this.emitTurnTrace(payload, final))
      .catch(() => {})
  }

  private async emitTurnTrace(payload: TurnTraceWirePayload, final: boolean): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(payload))
      return
    }

    const wrapped: SwarmBoardRelayEvent = {
      kind: 'turn_trace',
      projectId: this.projectId,
      turnId: this.turnId,
      payload,
    }
    if (typeof this.client.postTeamEvent === 'function') {
      const isSettledTrace =
        final || !payload.rows.some((r) => r.status === 'running' || r.status === 'waiting')
      if (isSettledTrace) {
        this.turnBudget.recordAlwaysAllowed(wrapped)
      } else if (!this.turnBudget.tryConsume(wrapped)) {
        return
      }
      try {
        await this.client.postTeamEvent(this.projectId, wrapped)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'turn_trace_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapTurnTraceToAgentEvent(payload, {
        projectId: this.projectId,
        turnId: this.turnId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
        emitSeq: ++this.traceEmitSeq,
        final,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }

  private async emitProcessEvent(
    event: ProcessLifecycleEvent,
    emitToProtocol: boolean,
  ): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    const wrapped: SwarmBoardRelayEvent = {
      kind: 'process_event',
      projectId: this.projectId,
      event,
    }
    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(wrapped)) return
      try {
        await this.client.postTeamEvent(this.projectId, wrapped)
      } catch (err) {
        this.onLog?.('WARN', 'process_event_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (emitToProtocol && this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapProcessEventToAgentEvent(event, {
        projectId: this.projectId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
      }
    }
  }

  private async emitBackgroundTasks(event: WorkerActivityEvent): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
      } catch (err) {
        this.onLog?.('WARN', 'background_tasks_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents) {
      if (typeof this.client.postEvent === 'function') {
        const mapped = mapBackgroundTasksToAgentEvent(event, {
          agentRole: this.agentRole,
          agentLabel: this.agentLabel,
          lane: this.lane,
          emitSeq: ++this.bgEmitSeq,
        })
        const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
          secrets: this.secrets,
        })
        if (filtered) {
          await this.client.postEvent(this.projectId, filtered).catch(() => {})
        }
      }
      if (typeof this.client.updateStudioStatus === 'function') {
        const mappedStatus = mapBackgroundTasksToStudioStatus(event)
        const filteredStatus = filterStudioStatusUpdate(
          mappedStatus,
          this.cliStreamProfile,
          this.turnBudget,
          { secrets: this.secrets },
        )
        if (filteredStatus) {
          await this.client.updateStudioStatus(this.projectId, filteredStatus).catch(() => {})
        }
      }
    }
  }

  private async emitCliThought(event: CliThoughtEvent): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'cli_thought_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapCliThoughtToAgentEvent(event, {
        projectId: this.projectId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
        emitTick: ++this.thoughtEmitTick,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }

  private async emitCliAction(event: CliActionEvent): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(event))
      return
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'cli_action_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const mapped = mapCliActionToAgentEvent(event, {
        projectId: this.projectId,
        agentRole: this.agentRole,
        agentLabel: this.agentLabel,
        lane: this.lane,
      })
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }

  private async emitStep(step: ToolActivityStep, emitToProtocol: boolean): Promise<void> {
    if (this.cliStreamProfile.tier === 'L0') {
      this.turnBudget.recordSaved(utf8JsonBytes(step))
      return
    }

    const event: SwarmBoardRelayEvent = {
      kind: 'tool_activity',
      projectId: this.projectId,
      turnId: this.turnId,
      collaborationMode: this.collaborationMode,
      step,
      stepsCount: this.activeSteps.size,
      lastActivityAt: step.lastActivityAt,
      staleWarning: Boolean(step.staleWarning),
      elapsedMs: step.elapsedMs ?? 0,
    }

    if (typeof this.client.postTeamEvent === 'function') {
      if (!this.turnBudget.tryConsume(event)) return
      try {
        await this.client.postTeamEvent(this.projectId, event)
        this.emittedStepsCount += 1
      } catch (err) {
        this.onLog?.('WARN', 'tool_activity_post_team_event_failed', {
          projectId: this.projectId,
          error: err instanceof Error ? err.message.slice(0, 120) : String(err),
        })
      }
    }

    if (emitToProtocol && this.emitProtocolEvents && typeof this.client.postEvent === 'function') {
      const durationSuffix =
        step.status === 'done' && typeof step.durationMs === 'number'
          ? ` ✓ 完成 · ${(step.durationMs / 1000).toFixed(1)}s`
          : ''
      const cleanSummary = `${step.label}${durationSuffix}`.slice(0, 300)
      const mapped: PostAgentEventInput = {
        idempotencyKey: `ta:${this.projectId}:${step.stepKey}:${step.status}`,
        actor: {
          name: this.agentLabel,
          agentRole: this.agentRole,
          agentLabel: this.agentLabel,
          dispatchId: step.stepKey,
        },
        payload: {
          kind: 'team_activity',
          agentRole: this.agentRole,
          agentLabel: this.agentLabel,
          status:
            step.status === 'done'
              ? 'done'
              : step.status === 'warn'
                ? 'reviewing'
                : 'working',
          dispatchId: step.stepKey,
          taskType: 'tool_activity',
          targetSection: step.staleWarning ? 'stale_warning' : `turn_${this.turnId}`,
          summary: cleanSummary,
          ...(step.status === 'done' ? { progress: 100 } : {}),
          lane: this.lane,
        },
      }
      const filtered = filterOutboundTurnEvent(mapped, this.cliStreamProfile, this.turnBudget, {
        secrets: this.secrets,
      })
      if (filtered) {
        await this.client.postEvent(this.projectId, filtered).catch(() => {})
        this.emittedStepsCount += 1
      }
    }
  }
}

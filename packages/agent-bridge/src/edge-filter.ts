// Edge filtering, sanitization, and per-turn byte budget enforcement (`cliStreamProfile` L0–L3).
// Ensures forbidden internal jargon, OS/workspace paths, raw thinking blocks, secrets, and
// oversized telemetry never leave the local bridge NIC.
import {
  resolveCliStreamProfile,
  type CliStreamProfile,
  type CliStreamProfileInput,
  type EventLane,
  type PostAgentEventInput,
  type PublishDeliverablesRequest,
  type SubagentTreeEventBody,
  type SubagentTreeNode,
  type UpdateStudioStatusRequest,
} from '@agentrouter-top/container-protocol'

export { resolveCliStreamProfile }

export interface SubagentTreeSnapshotNode {
  conversationId: string
  parentConversationId: string | null
  role: string
  typeName?: string
  model?: string
  depth: number
  status: 'running' | 'done' | 'error'
  stepCount: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  toolNames?: string[]
  toolSummaries?: string[]
  thinkingSummary?: string
}

export interface SubagentTreeSnapshot {
  rootConversationId: string
  totalNodes: number
  truncated: boolean
  nodes: SubagentTreeSnapshotNode[]
  summary?: string
}

/**
 * Redact bridge credentials and bearer tokens from any operational log, edge text, or error string.
 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue
    out = out.split(secret).join('[REDACTED]')
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]')
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  out = out.replace(/\b(?:ar_brg|ar_op|ar_adm|art|nap|whsec)_[A-Za-z0-9._-]+\b/gi, '[REDACTED]')
  out = out.replace(/\bsk-[A-Za-z0-9._-]{8,}\b/gi, '[REDACTED]')
  out = out.replace(
    /((?:AR_BRIDGE_TOKEN|AR_OPERATOR_TOKEN|AR_ADMIN_TOKEN|AR_STORE_TELEMETRY_TOKEN|OPERATOR_TOKEN|ADMIN_TOKEN|BRIDGE_TOKEN)\s*[:=]\s*)([^\s"',;]+)/gi,
    '$1[REDACTED]',
  )
  return out
}

const FORBIDDEN_EDGE_JARGON_REGEX =
  /(?:可选执行沙箱|执行沙箱|应用存储资源|沙箱|本单文件|应用项目|中控台)/g

export interface SanitizeEdgeTextOptions {
  maxChars?: number
  secrets?: readonly string[]
}

/**
 * Sanitize text before it leaves the local bridge NIC:
 * - Strips `<think>...</think>` and `<thought>...</thought>` blocks
 * - Redacts secrets/tokens
 * - Strips OS paths (`C:\Users\...`, `/Users/...`, `/home/...`, `/tmp/...`, `file:///...`) & `working/specialists/...`
 * - Strips forbidden internal jargon (`沙箱`, `本单文件`, `应用项目`, `中控台`, `应用存储资源`, `可选执行沙箱`, `执行沙箱`)
 * - Strips raw tool output markers
 */
const EDGE_INTERNAL_XML_TAG_NAMES = [
  'think',
  'thought',
  'workspace_hint',
  'directory_index',
  'meeting_handoff_hint',
  'dual_pool_notice',
  'entitlement_notice',
  'office_verify_result',
  'agent_mesh_message',
  'external_ingest_hint',
] as const
const EDGE_INTERNAL_XML_PAIR_REGEXES: readonly RegExp[] = EDGE_INTERNAL_XML_TAG_NAMES.map(
  (tag) => new RegExp(`<${tag}\\b[^>]*>(?:(?!<\\/?${tag}\\b)[\\s\\S])*?<\\/${tag}\\s*>`, 'gi'),
)
const EDGE_INTERNAL_XML_TAG_GROUP = EDGE_INTERNAL_XML_TAG_NAMES.join('|')
const EDGE_INTERNAL_XML_UNCLOSED_RE = new RegExp(`<(?:${EDGE_INTERNAL_XML_TAG_GROUP})\\b[^>]*>[\\s\\S]*$`, 'gi')
const EDGE_INTERNAL_XML_STRAY_RE = new RegExp(`<\\/?(?:${EDGE_INTERNAL_XML_TAG_GROUP})\\b[^>]*>`, 'gi')
const EDGE_INTERNAL_XML_TRUNCATED_RE = new RegExp(`<\\/?(?:${EDGE_INTERNAL_XML_TAG_GROUP})\\b[^>]*$`, 'gi')

export function sanitizeEdgeText(
  raw: string | null | undefined,
  options: SanitizeEdgeTextOptions = {},
): string {
  if (!raw) return ''
  let text = String(raw)

  // 1. Iteratively strip all unified internal XML blocks from innermost out
  let prevText: string
  do {
    prevText = text
    for (const pairRe of EDGE_INTERNAL_XML_PAIR_REGEXES) {
      pairRe.lastIndex = 0
      text = text.replace(pairRe, ' ')
    }
  } while (text !== prevText)
  // Strip any remaining unclosed opening block, stray closing/opening tags, or truncated tag without `>`
  EDGE_INTERNAL_XML_UNCLOSED_RE.lastIndex = 0
  text = text.replace(EDGE_INTERNAL_XML_UNCLOSED_RE, ' ')
  EDGE_INTERNAL_XML_STRAY_RE.lastIndex = 0
  text = text.replace(EDGE_INTERNAL_XML_STRAY_RE, ' ')
  EDGE_INTERNAL_XML_TRUNCATED_RE.lastIndex = 0
  text = text.replace(EDGE_INTERNAL_XML_TRUNCATED_RE, ' ')

  // 2. Redact secrets & tokens
  text = redactSecrets(text, options.secrets)

  // 3. Strip raw tool output markers and protocol dumps
  text = text.replace(/<<<\s*TOOL_RESULT\s*>>>[\s\S]*?<<<\s*END_TOOL_RESULT\s*>>>/gi, ' ')
  text = text.replace(
    /(?:<<<\s*(?:TOOL_RESULT|END_TOOL_RESULT|TOOL_OUTPUT)\s*>>>|^(?:TOOL_OUTPUT|RAW_TOOL_OUTPUT)\s*[:：].*$)/gim,
    ' ',
  )

  // 4. Unwrap markdown links pointing to local paths, then strip file:///, OS paths (with spaces & extensions), and working/specialists/
  text = text.replace(
    /\[([^\]]+)\]\((?:file:\/\/\/[^)\r\n]+|[A-Za-z]:[/\\][^)\r\n]+|\/(?:Users|home|tmp|var|etc|opt|app|private)\/[^)\r\n]+)\)/gi,
    '$1',
  )
  text = text.replace(/file:\/\/\/[^\s)\]>）"'`]+/gi, '[路径已隐藏]')
  // Windows paths with spaces under known system/workspace roots terminating at extension or delimiter
  text = text.replace(
    /[A-Za-z]:(?:\\|\/)(?:Users|Windows|Program Files(?: \(x86\))?|AgentTeam(?:-Worktrees)?|tmp|temp|home|var|opt|app)(?:\\|\/)[^\r\n"'`<>()[\]（）【】《》，,。;；！？!?]*?\.[A-Za-z0-9]{1,12}(?=$|[\s"'`<>()[\]（）【】《》，,。.;；！？!?])/gi,
    '[路径已隐藏]',
  )
  // General Windows drive paths without spaces (keeping file extensions intact, stopping before sentence period)
  text = text.replace(
    /[A-Za-z]:(?:\\|\/)(?:[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]|\.(?=[A-Za-z0-9_\\/-]))+/g,
    '[路径已隐藏]',
  )
  // POSIX paths with spaces under known roots terminating at extension
  text = text.replace(
    /(?:^|(?<=[\s"'`([{:：=（【《]))\/(?:Users|home|tmp|var|etc|opt|app|private)\/[^\r\n"'`<>()[\]（）【】《》，,。;；！？!?]*?\.[A-Za-z0-9]{1,12}(?=$|[\s"'`<>()[\]（）【】《》，,。.;；！？!?])/g,
    '[路径已隐藏]',
  )
  // General POSIX paths without spaces (keeping file extensions intact)
  text = text.replace(
    /(?:^|(?<=[\s"'`([{:：=（【《]))\/(?:Users|home|tmp|var|etc|opt|app|private)\/(?:[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]|\.(?=[A-Za-z0-9_/-]))+/g,
    '[路径已隐藏]',
  )
  text = text.replace(/\bworking\/specialists\/[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]*/gi, '协作草稿')
  text = text.replace(/\bworking\/specialists\/?/gi, '协作草稿')

  // 5. Strip forbidden internal engineering/jargon terms
  text = text.replace(FORBIDDEN_EDGE_JARGON_REGEX, '')

  // 6. Normalize whitespace while preserving line breaks
  text = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (options.maxChars !== undefined && options.maxChars > 0) {
    const codePoints = Array.from(text)
    if (codePoints.length > options.maxChars) {
      if (options.maxChars <= 1) {
        return codePoints.slice(0, options.maxChars).join('')
      }
      return `${codePoints.slice(0, options.maxChars - 1).join('').trimEnd()}…`
    }
  }

  return text
}

export function utf8JsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

export interface TurnEdgeBudgetStats {
  maxBytes: number
  usedBytes: number
  remainingBytes: number
  bytesSaved: number
}

/**
 * Per-turn UTF-8 byte budget enforced at the local bridge edge.
 * Substantive `text` / `deliverables` / `card` replies and usage billing are never blocked by budget;
 * intermediate telemetry frames strictly respect `remainingBytes`.
 */
export class TurnEdgeBudget {
  readonly maxBytes: number
  private used = 0
  private saved = 0

  constructor(maxPayloadBytesPerTurn: number) {
    this.maxBytes = Math.max(1024, Math.floor(maxPayloadBytesPerTurn))
  }

  get usedBytes(): number {
    return this.used
  }

  get bytesSaved(): number {
    return this.saved
  }

  get remainingBytes(): number {
    return Math.max(0, this.maxBytes - this.used)
  }

  get stats(): TurnEdgeBudgetStats {
    return {
      maxBytes: this.maxBytes,
      usedBytes: this.used,
      remainingBytes: this.remainingBytes,
      bytesSaved: this.saved,
    }
  }

  recordSaved(bytes: number): void {
    if (Number.isFinite(bytes) && bytes > 0) {
      this.saved += Math.floor(bytes)
    }
  }

  tryConsume(payload: unknown): boolean {
    const bytes = utf8JsonBytes(payload)
    if (this.used + bytes > this.maxBytes) {
      this.saved += bytes
      return false
    }
    this.used += bytes
    return true
  }

  recordAlwaysAllowed(payload: unknown, originalBytes?: number): void {
    const bytes = utf8JsonBytes(payload)
    this.used += bytes
    if (originalBytes !== undefined && originalBytes > bytes) {
      this.saved += originalBytes - bytes
    }
  }
}

export function resolveCliStreamProfileFromEnv(
  env: Record<string, string | undefined> = process.env,
): CliStreamProfile {
  const raw = env.AR_CLI_STREAM_PROFILE_JSON?.trim()
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<CliStreamProfileInput>
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return resolveCliStreamProfile(parsed)
      }
    } catch {
      // ignore malformed env JSON and fall back to default L1
    }
  }
  return resolveCliStreamProfile(null)
}

function sanitizeCardValue(val: unknown, secrets: readonly string[]): unknown {
  if (typeof val === 'string') {
    if (!val.trim()) return ''
    return sanitizeEdgeText(val, { secrets }) || '已脱敏'
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeCardValue(item, secrets))
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = sanitizeCardValue(v, secrets)
    }
    return out
  }
  return val
}

const INTERMEDIATE_EVENT_KINDS = new Set<string>([
  'coordinator_receipt',
  'team_activity',
  'agent_handoff',
  'agent_challenge',
  'canvas_activity',
  'subagent_tree',
  'milestone',
  'file_updated',
])

const L0_DROPPED_EVENT_KINDS = new Set<string>([
  'coordinator_receipt',
  'team_activity',
  'agent_handoff',
  'agent_challenge',
  'canvas_activity',
  'subagent_tree',
  'milestone',
  'file_updated',
])

/**
 * Filter, sanitize, and budget-check an outbound `PostAgentEventInput` according to `cliStreamProfile`.
 * Returns `null` when the frame must be suppressed at the edge (saving NIC bandwidth).
 */
export function filterOutboundTurnEvent(
  input: PostAgentEventInput,
  profile: CliStreamProfile,
  budget: TurnEdgeBudget,
  options: { secrets?: readonly string[] } = {},
): PostAgentEventInput | null {
  const secrets = options.secrets ?? []
  const originalBytes = utf8JsonBytes(input)
  const p = input.payload

  if (profile.tier === 'L0' && L0_DROPPED_EVENT_KINDS.has(p.kind)) {
    budget.recordSaved(originalBytes)
    return null
  }

  if (p.kind === 'subagent_tree' && !profile.includeSubagentTree) {
    budget.recordSaved(originalBytes)
    return null
  }

  // Substantive customer-facing replies and cards are ALWAYS delivered (never dropped by byte budget),
  // while still stripped of forbidden jargon, OS/internal paths, <think> blocks, and secrets.
  if (p.kind === 'text') {
    const sanitizedBody = sanitizeEdgeText(p.body, { secrets }) || '已脱敏'
    const filtered: PostAgentEventInput = {
      ...input,
      payload: {
        ...p,
        body: sanitizedBody,
      },
    }
    budget.recordAlwaysAllowed(filtered, originalBytes)
    return filtered
  }

  if (p.kind === 'card') {
    const sanitizedCard = sanitizeCardValue(p.card, secrets) as typeof p.card
    const filtered: PostAgentEventInput = {
      ...input,
      payload: {
        ...p,
        card: sanitizedCard,
      },
    }
    budget.recordAlwaysAllowed(filtered, originalBytes)
    return filtered
  }

  let sanitizedPayload: PostAgentEventInput['payload']

  if (p.kind === 'coordinator_receipt') {
    const cleanSummary = p.summary
      ? sanitizeEdgeText(p.summary, { secrets, maxChars: 1000 }) || undefined
      : undefined
    // Strip meta on L0/L1 or sanitize string fields on L2/L3
    const cleanMeta =
      profile.tier === 'L2' || profile.tier === 'L3'
        ? (sanitizeCardValue(p.meta, secrets) as Record<string, unknown> | undefined)
        : undefined
    sanitizedPayload = {
      ...p,
      ...(cleanSummary !== undefined ? { summary: cleanSummary } : { summary: undefined }),
      ...(cleanMeta !== undefined ? { meta: cleanMeta } : { meta: undefined }),
    }
    if (!sanitizedPayload.summary) {
      delete (sanitizedPayload as { summary?: unknown }).summary
    }
    if (!sanitizedPayload.meta) {
      delete (sanitizedPayload as { meta?: unknown }).meta
    }
  } else if (p.kind === 'team_activity') {
    const cleanSummary =
      sanitizeEdgeText(p.summary, { secrets, maxChars: 2000 }) || '协同进展更新'
    const cleanTargetScope = p.targetScope
      ? sanitizeEdgeText(p.targetScope, { secrets, maxChars: 256 }) || undefined
      : undefined
    const cleanTargetSection = p.targetSection
      ? sanitizeEdgeText(p.targetSection, { secrets, maxChars: 256 }) || undefined
      : undefined
    sanitizedPayload = {
      ...p,
      summary: cleanSummary,
      ...(cleanTargetScope ? { targetScope: cleanTargetScope } : {}),
      ...(cleanTargetSection ? { targetSection: cleanTargetSection } : {}),
    }
    if (!cleanTargetScope && 'targetScope' in sanitizedPayload) {
      delete (sanitizedPayload as { targetScope?: unknown }).targetScope
    }
    if (!cleanTargetSection && 'targetSection' in sanitizedPayload) {
      delete (sanitizedPayload as { targetSection?: unknown }).targetSection
    }
  } else if (p.kind === 'agent_handoff') {
    const cleanReason = sanitizeEdgeText(p.reason, { secrets, maxChars: 2000 }) || '协同流转'
    const cleanTargetSection = p.targetSection
      ? sanitizeEdgeText(p.targetSection, { secrets, maxChars: 256 }) || undefined
      : undefined
    sanitizedPayload = {
      ...p,
      reason: cleanReason,
      ...(cleanTargetSection ? { targetSection: cleanTargetSection } : {}),
    }
    if (!cleanTargetSection && 'targetSection' in sanitizedPayload) {
      delete (sanitizedPayload as { targetSection?: unknown }).targetSection
    }
  } else if (p.kind === 'agent_challenge') {
    const cleanIssue = sanitizeEdgeText(p.issueSummary, { secrets, maxChars: 2000 }) || '质量复核'
    const cleanRewrite = p.rewriteInstruction
      ? sanitizeEdgeText(p.rewriteInstruction, { secrets, maxChars: 2000 }) || undefined
      : undefined
    const cleanTargetSection = p.targetSection
      ? sanitizeEdgeText(p.targetSection, { secrets, maxChars: 256 }) || undefined
      : undefined
    sanitizedPayload = {
      ...p,
      issueSummary: cleanIssue,
      ...(cleanRewrite ? { rewriteInstruction: cleanRewrite } : {}),
      ...(cleanTargetSection ? { targetSection: cleanTargetSection } : {}),
    }
    if (!cleanRewrite && 'rewriteInstruction' in sanitizedPayload) {
      delete (sanitizedPayload as { rewriteInstruction?: unknown }).rewriteInstruction
    }
    if (!cleanTargetSection && 'targetSection' in sanitizedPayload) {
      delete (sanitizedPayload as { targetSection?: unknown }).targetSection
    }
  } else if (p.kind === 'canvas_activity') {
    const cleanSummary = p.summary
      ? sanitizeEdgeText(p.summary, { secrets, maxChars: 1000 }) || undefined
      : undefined
    const cleanSectionTitle = p.sectionTitle
      ? sanitizeEdgeText(p.sectionTitle, { secrets, maxChars: 300 }) || undefined
      : undefined
    sanitizedPayload = {
      ...p,
      ...(cleanSummary ? { summary: cleanSummary } : {}),
      ...(cleanSectionTitle ? { sectionTitle: cleanSectionTitle } : {}),
    }
    if (!cleanSummary && 'summary' in sanitizedPayload) {
      delete (sanitizedPayload as { summary?: unknown }).summary
    }
    if (!cleanSectionTitle && 'sectionTitle' in sanitizedPayload) {
      delete (sanitizedPayload as { sectionTitle?: unknown }).sectionTitle
    }
  } else if (p.kind === 'file_updated') {
    const cleanSummary = p.summary
      ? sanitizeEdgeText(p.summary, { secrets, maxChars: 1000 }) || undefined
      : undefined
    sanitizedPayload = {
      ...p,
      ...(cleanSummary ? { summary: cleanSummary } : {}),
    }
    if (!cleanSummary && 'summary' in sanitizedPayload) {
      delete (sanitizedPayload as { summary?: unknown }).summary
    }
  } else if (p.kind === 'milestone') {
    const cleanLabel = sanitizeEdgeText(p.label, { secrets }) || '阶段进展更新'
    const cleanSummary = p.summary
      ? sanitizeEdgeText(p.summary, { secrets }) || undefined
      : undefined
    sanitizedPayload = {
      ...p,
      label: cleanLabel,
      ...(cleanSummary ? { summary: cleanSummary } : {}),
    }
    if (!cleanSummary && 'summary' in sanitizedPayload) {
      delete (sanitizedPayload as { summary?: unknown }).summary
    }
  } else if (p.kind === 'subagent_tree') {
    const rebuilt = buildFilteredSubagentTreeEvent(
      {
        rootConversationId: p.rootConversationId,
        totalNodes: p.totalNodes,
        truncated: p.truncated ?? false,
        nodes: p.nodes.map((n) => ({
          conversationId: n.conversationId,
          parentConversationId: n.parentConversationId ?? null,
          role: n.role,
          typeName: n.typeName,
          model: n.model,
          depth: n.depth,
          status: n.status ?? 'running',
          stepCount: n.stepCount ?? 0,
          inputTokens: n.inputTokens ?? 0,
          cacheReadTokens: n.cacheReadTokens ?? 0,
          outputTokens: n.outputTokens ?? 0,
          toolNames: n.toolNames,
          toolSummaries: n.toolSummaries,
          thinkingSummary: n.thinkingSummary,
        })),
        summary: p.summary,
      },
      profile,
      budget,
      { waveId: p.waveId, lane: p.lane, secrets, alreadyCheckedBudget: false },
    )
    if (!rebuilt) {
      return null
    }
    return {
      ...input,
      payload: rebuilt,
    }
  } else {
    sanitizedPayload = p
  }

  const candidate: PostAgentEventInput = {
    ...input,
    payload: sanitizedPayload,
  }

  // Settled `turn_trace` closure frames (`done` / `error`) must NEVER be dropped by
  // `TurnEdgeBudget`, otherwise heavy turns leave zombie `running` traces persisted in Postgres.
  const isSettledTurnTrace =
    sanitizedPayload.kind === 'team_activity' &&
    sanitizedPayload.taskType === 'turn_trace' &&
    (sanitizedPayload.status === 'done' || sanitizedPayload.status === 'error')

  if (INTERMEDIATE_EVENT_KINDS.has(sanitizedPayload.kind) && !isSettledTurnTrace) {
    const candidateBytes = utf8JsonBytes(candidate)
    if (!budget.tryConsume(candidate)) {
      if (originalBytes > candidateBytes) {
        budget.recordSaved(originalBytes - candidateBytes)
      }
      return null
    }
    if (originalBytes > candidateBytes) {
      budget.recordSaved(originalBytes - candidateBytes)
    }
    return candidate
  }

  budget.recordAlwaysAllowed(candidate, originalBytes)
  return candidate
}

/**
 * Filter and budget-check an `updateStudioStatus` payload.
 * On `L0`: suppresses `specialists` and omits detailed `summary` / `activeWave.summary` (minimal `{ state, taskType }`).
 */
export function filterStudioStatusUpdate(
  status: UpdateStudioStatusRequest,
  profile: CliStreamProfile,
  budget: TurnEdgeBudget,
  options: { secrets?: readonly string[] } = {},
): UpdateStudioStatusRequest | null {
  const secrets = options.secrets ?? []
  const originalBytes = utf8JsonBytes(status)

  let filtered: UpdateStudioStatusRequest
  if (profile.tier === 'L0') {
    filtered = {
      state: status.state,
      taskType: status.taskType ?? null,
      summary: null,
      startedAt: status.startedAt ?? null,
      ...(status.coordinatorStage !== undefined
        ? { coordinatorStage: status.coordinatorStage }
        : {}),
    }
  } else {
    const cleanSummary =
      status.summary !== undefined && status.summary !== null
        ? sanitizeEdgeText(status.summary, { secrets, maxChars: 500 }) || null
        : (status.summary ?? null)
    const cleanWave = status.activeWave
      ? {
          ...status.activeWave,
          ...(status.activeWave.summary
            ? {
                summary:
                  sanitizeEdgeText(status.activeWave.summary, { secrets, maxChars: 500 }) ||
                  undefined,
              }
            : {}),
        }
      : status.activeWave
    const cleanSpecialists = status.specialists
      ? status.specialists.map((spec) => ({
          ...spec,
          ...(spec.summary !== undefined && spec.summary !== null
            ? {
                summary:
                  sanitizeEdgeText(spec.summary, { secrets, maxChars: 500 }) || null,
              }
            : {}),
        }))
      : undefined

    filtered = {
      state: status.state,
      ...(status.taskType !== undefined ? { taskType: status.taskType } : {}),
      summary: cleanSummary,
      ...(status.startedAt !== undefined ? { startedAt: status.startedAt } : {}),
      ...(status.coordinatorStage !== undefined
        ? { coordinatorStage: status.coordinatorStage }
        : {}),
      ...(cleanWave !== undefined ? { activeWave: cleanWave } : {}),
      ...(cleanSpecialists !== undefined ? { specialists: cleanSpecialists } : {}),
    }
  }

  const filteredBytes = utf8JsonBytes(filtered)
  if (!budget.tryConsume(filtered)) {
    if (originalBytes > filteredBytes) {
      budget.recordSaved(originalBytes - filteredBytes)
    }
    return null
  }
  if (originalBytes > filteredBytes) {
    budget.recordSaved(originalBytes - filteredBytes)
  }
  return filtered
}

/**
 * Build an edge-filtered, budget-enforced `subagent_tree` event body from a raw tree snapshot.
 * - Drops completely on L0 / L1 (`!profile.includeSubagentTree`)
 * - Applies `includeToolNames`, `includeToolSummaries`, `includeThinkingSummary` + `sanitizeEdgeText`
 * - Progressively prunes to fit `budget.remainingBytes`:
 *   (1) drop `thinkingSummary`, (2) drop `toolSummaries`, (3) drop `toolNames`,
 *   (4) drop tail nodes keeping root + shallowest nodes with `truncated: true`.
 */
export function buildFilteredSubagentTreeEvent(
  snapshot: SubagentTreeSnapshot,
  profile: CliStreamProfile,
  budget: TurnEdgeBudget,
  options: {
    waveId?: string
    lane?: EventLane
    secrets?: readonly string[]
    alreadyCheckedBudget?: boolean
  } = {},
): SubagentTreeEventBody | null {
  const secrets = options.secrets ?? []
  const rawTotalBytes = utf8JsonBytes(snapshot)

  if (!profile.includeSubagentTree) {
    budget.recordSaved(rawTotalBytes)
    return null
  }

  const mappedNodes: SubagentTreeNode[] = snapshot.nodes.map((node) => {
    const cleanRole = sanitizeEdgeText(node.role, { secrets, maxChars: 120 }) || 'agent'
    const cleanTypeName = node.typeName
      ? sanitizeEdgeText(node.typeName, { secrets, maxChars: 120 }) || undefined
      : undefined
    const cleanToolNames =
      profile.includeToolNames && node.toolNames && node.toolNames.length > 0
        ? node.toolNames
            .map((n) => sanitizeEdgeText(n, { secrets, maxChars: 128 }))
            .filter(Boolean)
            .slice(0, 64)
        : undefined
    const cleanToolSummaries =
      profile.includeToolSummaries && node.toolSummaries && node.toolSummaries.length > 0
        ? node.toolSummaries
            .map((s) => sanitizeEdgeText(s, { secrets, maxChars: 160 }))
            .filter(Boolean)
            .slice(0, 32)
        : undefined
    const cleanThinking =
      profile.includeThinkingSummary && node.thinkingSummary
        ? sanitizeEdgeText(node.thinkingSummary, { secrets, maxChars: 300 }) || undefined
        : undefined

    return {
      conversationId: node.conversationId,
      parentConversationId: node.parentConversationId ?? null,
      role: cleanRole,
      ...(cleanTypeName ? { typeName: cleanTypeName } : {}),
      ...(node.model ? { model: node.model.slice(0, 128) } : {}),
      depth: Math.max(0, Math.min(16, Math.floor(node.depth))),
      status: node.status,
      stepCount: Math.max(0, Math.floor(node.stepCount)),
      inputTokens: Math.max(0, Math.floor(node.inputTokens)),
      cacheReadTokens: Math.max(0, Math.floor(node.cacheReadTokens)),
      outputTokens: Math.max(0, Math.floor(node.outputTokens)),
      ...(cleanToolNames && cleanToolNames.length > 0 ? { toolNames: cleanToolNames } : {}),
      ...(cleanToolSummaries && cleanToolSummaries.length > 0
        ? { toolSummaries: cleanToolSummaries }
        : {}),
      ...(cleanThinking ? { thinkingSummary: cleanThinking } : {}),
    }
  })

  const cleanSummary = snapshot.summary
    ? sanitizeEdgeText(snapshot.summary, { secrets, maxChars: 1000 }) || undefined
    : undefined

  let candidate: SubagentTreeEventBody = {
    kind: 'subagent_tree',
    rootConversationId: snapshot.rootConversationId,
    tier: profile.tier,
    totalNodes: snapshot.totalNodes,
    truncated: snapshot.truncated,
    nodes: mappedNodes.slice(0, 128),
    ...(cleanSummary ? { summary: cleanSummary } : {}),
    ...(options.waveId ? { waveId: options.waveId } : {}),
    ...(options.lane ? { lane: options.lane } : {}),
  }

  const remaining = budget.remainingBytes
  if (utf8JsonBytes(candidate) <= remaining) {
    const finalBytes = utf8JsonBytes(candidate)
    if (budget.tryConsume(candidate)) {
      if (rawTotalBytes > finalBytes) {
        budget.recordSaved(rawTotalBytes - finalBytes)
      }
      return candidate
    }
    return null
  }

  // Step 1: drop thinkingSummary
  candidate = {
    ...candidate,
    nodes: candidate.nodes.map(({ thinkingSummary: _t, ...rest }) => rest),
  }
  if (utf8JsonBytes(candidate) <= remaining) {
    const finalBytes = utf8JsonBytes(candidate)
    if (budget.tryConsume(candidate)) {
      if (rawTotalBytes > finalBytes) budget.recordSaved(rawTotalBytes - finalBytes)
      return candidate
    }
    return null
  }

  // Step 2: drop toolSummaries
  candidate = {
    ...candidate,
    nodes: candidate.nodes.map(({ toolSummaries: _s, ...rest }) => rest),
  }
  if (utf8JsonBytes(candidate) <= remaining) {
    const finalBytes = utf8JsonBytes(candidate)
    if (budget.tryConsume(candidate)) {
      if (rawTotalBytes > finalBytes) budget.recordSaved(rawTotalBytes - finalBytes)
      return candidate
    }
    return null
  }

  // Step 3: drop toolNames
  candidate = {
    ...candidate,
    nodes: candidate.nodes.map(({ toolNames: _n, ...rest }) => rest),
  }
  if (utf8JsonBytes(candidate) <= remaining) {
    const finalBytes = utf8JsonBytes(candidate)
    if (budget.tryConsume(candidate)) {
      if (rawTotalBytes > finalBytes) budget.recordSaved(rawTotalBytes - finalBytes)
      return candidate
    }
    return null
  }

  // Step 4: keep root + shallowest nodes, drop tail nodes with truncated: true
  const shallowFirst = [...candidate.nodes].sort((a, b) => a.depth - b.depth)
  while (shallowFirst.length > 1) {
    shallowFirst.pop()
    const trimmed: SubagentTreeEventBody = {
      ...candidate,
      truncated: true,
      nodes: shallowFirst,
    }
    if (utf8JsonBytes(trimmed) <= remaining) {
      const finalBytes = utf8JsonBytes(trimmed)
      if (budget.tryConsume(trimmed)) {
        if (rawTotalBytes > finalBytes) budget.recordSaved(rawTotalBytes - finalBytes)
        return trimmed
      }
      return null
    }
  }

  // Even a single node + summary exceeded remainingBytes; try dropping summary once
  if (candidate.summary) {
    const { summary: _sum, ...noSummary } = candidate
    const minimal: SubagentTreeEventBody = {
      ...noSummary,
      truncated: shallowFirst.length < candidate.nodes.length || candidate.truncated,
      nodes: shallowFirst,
    }
    if (utf8JsonBytes(minimal) <= remaining) {
      const finalBytes = utf8JsonBytes(minimal)
      if (budget.tryConsume(minimal)) {
        if (rawTotalBytes > finalBytes) budget.recordSaved(rawTotalBytes - finalBytes)
        return minimal
      }
    }
  }

  budget.recordSaved(rawTotalBytes)
  return null
}

/**
 * Sanitize deliverable titles/summaries/descriptions before calling `publishDeliverables`.
 * Deliverables are substantive outputs and are NEVER dropped by `TurnEdgeBudget`.
 */
export function sanitizePublishDeliverablesInput(
  input: PublishDeliverablesRequest,
  budget: TurnEdgeBudget,
  options: { secrets?: readonly string[] } = {},
): PublishDeliverablesRequest {
  const secrets = options.secrets ?? []
  const originalBytes = utf8JsonBytes(input)
  const sanitized: PublishDeliverablesRequest = {
    ...input,
    title: sanitizeEdgeText(input.title, { secrets }) || '项目交付物',
    summary: sanitizeEdgeText(input.summary, { secrets }) || '已完成交付物整理',
    files: input.files.map((f) => ({
      ...f,
      ...(f.description
        ? { description: sanitizeEdgeText(f.description, { secrets }) || undefined }
        : {}),
      ...(f.artifactTitle
        ? { artifactTitle: sanitizeEdgeText(f.artifactTitle, { secrets }) || undefined }
        : {}),
      ...(f.artifactSummary
        ? { artifactSummary: sanitizeEdgeText(f.artifactSummary, { secrets }) || undefined }
        : {}),
    })),
    ...(input.matrix
      ? { matrix: sanitizeCardValue(input.matrix, secrets) as PublishDeliverablesRequest['matrix'] }
      : {}),
  }
  budget.recordAlwaysAllowed(sanitized, originalBytes)
  return sanitized
}

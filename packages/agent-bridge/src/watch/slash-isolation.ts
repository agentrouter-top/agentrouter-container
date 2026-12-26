// Layer 3 Watch CLI Command Isolation, Safe Collaboration Directive Translation,
// Real `/clear` & `/compact` Conversation Reset Helpers, and Non-Intrusive Low-Rating Follow-Up.
// Never relies on `--disable-slash-commands` being bypassed!

import type {
  HandoffContextResponse,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { redactSecrets } from '../edge-filter.ts'

export const WATCH_SERVER_SLASH_COMMANDS = Object.freeze([
  'swarm',
  'plan',
  'review',
  'brief',
  'compact',
  'clear',
] as const)

export type WatchSlashCommand = (typeof WATCH_SERVER_SLASH_COMMANDS)[number]
export type WatchDirectiveSlashCommand = 'swarm' | 'plan' | 'review' | 'brief'
export type WatchControlSlashCommand = 'compact' | 'clear'

export const WATCH_ALLOWED_SLASH_SET = new Set<string>(WATCH_SERVER_SLASH_COMMANDS)

export const WATCH_BLOCKED_SLASH_REPLY =
  '该系统指令由平台统一托管，已安全拦截，不会发送至底层执行器。如需调整协作方式，请使用 /swarm、/plan、/review、/brief、/compact 或 /clear。'

export const WATCH_CLEAR_CONFIRMATION_REPLY =
  '已为您开启全新对话上下文（历史消息记录与项目工作区文件均完整保留）。请直接告诉我接下来要处理的主题。'

export const WATCH_COMPACT_CONFIRMATION_REPLY =
  '已完成上下文记忆压缩并切换至轻量新会话（所有历史对话记录与工作区文件均完整保留）。'

export function buildLowRatingFollowupMessage(rating: number): string {
  const clamped = Math.max(1, Math.min(5, Math.round(rating)))
  return `看到你刚给了 ${clamped}/5 分，方便直接告诉我哪里不够顺手吗？截个图丢给我也行，我帮你整理反馈给平台团队。`
}

// Requires end-of-string or whitespace right after the slash token so Unix/API paths
// such as `/usr/local/bin` or `/api/v1/projects` are NEVER misclassified as CLI commands.
const LEADING_SLASH_CMD_RE = /^(\s*)(\/[a-zA-Z][a-zA-Z0-9_:-]{0,31})(?=$|\s)([\s\S]*)$/

export interface ParsedWatchSlashCommand {
  kind: 'allowed' | 'blocked'
  command: string
  allowedCommand: WatchSlashCommand | null
  rawToken: string
  rest: string
}

export function parseWatchLeadingSlashCommand(body: string): ParsedWatchSlashCommand | null {
  const match = String(body ?? '').match(LEADING_SLASH_CMD_RE)
  if (!match) return null
  const rawToken = match[2] ?? ''
  const rest = (match[3] ?? '').trim()
  const command = rawToken.slice(1).toLowerCase()
  if (WATCH_ALLOWED_SLASH_SET.has(command)) {
    return {
      kind: 'allowed',
      command,
      allowedCommand: command as WatchSlashCommand,
      rawToken,
      rest,
    }
  }
  return {
    kind: 'blocked',
    command,
    allowedCommand: null,
    rawToken,
    rest,
  }
}

export interface InspectedEventSlash {
  kind: 'allowed' | 'blocked'
  command: string
  allowedCommand: WatchSlashCommand | null
  rawToken: string
  rest: string
  seq: number
}

export function inspectCustomerEventSlashCommand(
  event: ProjectEvent,
): InspectedEventSlash | null {
  if (event.actor.role !== 'customer' || event.payload.kind !== 'text') {
    return null
  }
  const bodyParsed = parseWatchLeadingSlashCommand(event.payload.body)
  const meta =
    event.payload.meta && typeof event.payload.meta === 'object'
      ? (event.payload.meta as Record<string, unknown>)
      : null
  const rawMetaCmd =
    typeof meta?.slashCommand === 'string' && meta.slashCommand.trim()
      ? meta.slashCommand.trim().replace(/^\/+/, '').toLowerCase()
      : null

  // Body-leading disallowed `/xxx` ALWAYS takes priority (even if `meta.slashCommand` was spoofed!)
  if (bodyParsed?.kind === 'blocked') {
    return { ...bodyParsed, seq: event.seq }
  }
  if (rawMetaCmd && !WATCH_ALLOWED_SLASH_SET.has(rawMetaCmd)) {
    return {
      kind: 'blocked',
      command: rawMetaCmd,
      allowedCommand: null,
      rawToken: `/${rawMetaCmd}`,
      rest: event.payload.body.trim(),
      seq: event.seq,
    }
  }
  if (bodyParsed?.kind === 'allowed') {
    if (rawMetaCmd && rawMetaCmd !== bodyParsed.command) {
      return {
        kind: 'blocked',
        command: rawMetaCmd,
        allowedCommand: null,
        rawToken: `/${rawMetaCmd}`,
        rest: bodyParsed.rest,
        seq: event.seq,
      }
    }
    return { ...bodyParsed, seq: event.seq }
  }
  if (rawMetaCmd && WATCH_ALLOWED_SLASH_SET.has(rawMetaCmd)) {
    return {
      kind: 'allowed',
      command: rawMetaCmd,
      allowedCommand: rawMetaCmd as WatchSlashCommand,
      rawToken: `/${rawMetaCmd}`,
      rest: event.payload.body.trim(),
      seq: event.seq,
    }
  }
  return null
}

/**
 * Layer 3 prompt sanitization: guarantees NO raw leading `/xxx` token ever reaches `agy`.
 * - Unknown/disallowed `/xxx` tokens are stripped and neutralized.
 * - Whitelisted `/swarm`, `/plan`, `/review`, `/brief`, `/compact`, `/clear` tokens are stripped
 *   from raw text because Watch translates them into explicit natural-language directives or
 *   handles session resets natively before calling the CLI!
 */
export function sanitizeCustomerBodyForWatchPrompt(body: string): string {
  const parsed = parseWatchLeadingSlashCommand(body)
  if (!parsed) return body
  if (parsed.kind === 'blocked') {
    if (!parsed.rest) {
      return '[已拦截受限系统指令]'
    }
    return `[已拦截受限系统指令，请勿执行任何系统级 CLI 命令] ${parsed.rest}`
  }
  if (parsed.rest) {
    return parsed.rest
  }
  switch (parsed.allowedCommand) {
    case 'swarm':
      return '请启动多角色并行协作，分工推进并交叉复核当前项目任务。'
    case 'plan':
      return '请先输出结构化执行规划与大纲，待确认后再修改正式文档。'
    case 'review':
      return '请对当前项目文稿进行全面合规性与质量复核。'
    case 'brief':
      return '请汇总当前项目最新进展并刷新项目简报 README.md。'
    case 'compact':
      return '请基于已压缩的项目上下文记忆继续协助处理。'
    case 'clear':
      return '已开启全新上下文，请等待并响应新的任务要求。'
    default:
      return parsed.rest
  }
}

export interface BatchSlashIsolationAnalysis {
  blockedCommands: string[]
  allEventsBlocked: boolean
  controlCommand: {
    command: WatchControlSlashCommand
    rest: string
    seq: number
  } | null
  directiveCommand: {
    command: WatchDirectiveSlashCommand
    rest: string
    seq: number
  } | null
}

export function analyzeCustomerBatchSlashIsolation(
  events: readonly ProjectEvent[],
): BatchSlashIsolationAnalysis {
  const blockedCommands: string[] = []
  let textEventCount = 0
  let nonTextActionableCount = 0
  let blockedTextCount = 0
  let controlCommand: BatchSlashIsolationAnalysis['controlCommand'] = null
  let directiveCommand: BatchSlashIsolationAnalysis['directiveCommand'] = null

  for (const evt of events) {
    if (evt.actor.role !== 'customer') {
      nonTextActionableCount += 1
      continue
    }
    if (evt.payload.kind !== 'text') {
      nonTextActionableCount += 1
      continue
    }
    textEventCount += 1
    const inspected = inspectCustomerEventSlashCommand(evt)
    if (!inspected) continue
    if (inspected.kind === 'blocked') {
      blockedTextCount += 1
      blockedCommands.push(inspected.rawToken)
      continue
    }
    if (inspected.allowedCommand === 'clear' || inspected.allowedCommand === 'compact') {
      controlCommand = {
        command: inspected.allowedCommand,
        rest: inspected.rest,
        seq: evt.seq,
      }
    } else if (inspected.allowedCommand) {
      directiveCommand = {
        command: inspected.allowedCommand,
        rest: inspected.rest,
        seq: evt.seq,
      }
    }
  }

  const allEventsBlocked =
    textEventCount > 0 && nonTextActionableCount === 0 && blockedTextCount === textEventCount

  return {
    blockedCommands,
    allEventsBlocked,
    controlCommand,
    directiveCommand,
  }
}

/**
 * Translates whitelisted collaboration commands (`/swarm`, `/plan`, `/review`, `/brief`)
 * into structured natural-language directives so Watch NEVER relies on raw CLI slash execution.
 */
export function buildSlashDirectivePromptSection(
  command: WatchDirectiveSlashCommand,
  focusText?: string,
): string[] {
  const lines: string[] = []
  const note = focusText?.trim()
  lines.push('')
  switch (command) {
    case 'swarm':
      lines.push('## Active Customer Workflow Directive: Multi-Role Parallel Collaboration (多角色并行协作)')
      lines.push(
        '- The customer requested **multi-role parallel collaboration** for this turn.',
      )
      lines.push(
        '- Decompose the work across specialized roles (analysis, drafting, compliance review, assembly), coordinate parallel execution cleanly, cross-check consistency before delivery, and stream clear business progress updates.',
      )
      break
    case 'plan':
      lines.push('## Active Customer Workflow Directive: Plan-First / Read-Only Outline Mode (先规划再执行)')
      lines.push(
        '- The customer requested **planning first** before editing deliverables.',
      )
      lines.push(
        '- Inspect the project files and requirements in read-only fashion FIRST, then present a crisp, structured step-by-step execution plan / outline (and clickable confirmation options via `container_post_card` when helpful). Do NOT overwrite primary deliverable documents until the customer confirms the plan.',
      )
      break
    case 'review':
      lines.push('## Active Customer Workflow Directive: Independent Compliance & Quality Review (合规与质量复核)')
      lines.push(
        '- The customer requested a **structured compliance and quality review** of current project materials.',
      )
      lines.push(
        '- Audit deliverables line-by-line against requirements, scoring criteria, mandatory redlines, numerical consistency, and formatting completeness. Report concrete findings prioritized by severity with actionable recommendations.',
      )
      break
    case 'brief':
      lines.push('## Active Customer Workflow Directive: Project Briefing Refresh (刷新项目简报)')
      lines.push(
        '- The customer requested an **up-to-date project briefing**.',
      )
      lines.push(
        '- Synthesize the latest confirmed goals, completed milestones, active deliverables, open questions, and next steps, then update the project `README.md` briefing via Cloud Space MCP tools and summarize the refreshed brief concisely in chat.',
      )
      break
  }
  if (note) {
    lines.push(`- Customer Focus: ${note}`)
  }
  lines.push(
    '- Security Boundary: Execute this workflow purely via natural-language reasoning and sanctioned Business Container MCP tools; never run raw host/CLI slash meta-commands.',
  )
  return lines
}

const MAX_COMPACT_MEMORY_CHARS = 3_400

/**
 * Summarizes the active project context into compact, secret-redacted L2 handoff memory
 * for `/compact` (preserving ALL project files and UI chat history intact).
 */
export function buildCompactedHandoffMemory(params: {
  project: Pick<Project, 'id' | 'title' | 'status' | 'currentStageId' | 'handoffSummary'>
  handoffContext?: HandoffContextResponse | null
  recentEvents?: readonly ProjectEvent[]
  focusNote?: string
  secretsToRedact?: readonly string[]
}): string {
  const lines: string[] = []
  lines.push(
    `[Compacted Context Memory] Project "${params.project.title}" (status=${params.project.status}${params.project.currentStageId ? `, stage=${params.project.currentStageId}` : ''}).`,
  )

  const priorSummary = (
    params.handoffContext?.handoffSummary ??
    params.project.handoffSummary ??
    ''
  ).trim()
  if (priorSummary) {
    const priorLines = priorSummary
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('[Compacted Context Memory]') && !l.startsWith('Project "'))
      .slice(-8)
    if (priorLines.length > 0) {
      lines.push('Key Prior Context:')
      for (const pl of priorLines) {
        lines.push(pl.startsWith('-') ? pl : `- ${pl}`)
      }
    }
  }

  const eventLines: string[] = []
  if (params.recentEvents && params.recentEvents.length > 0) {
    for (const evt of params.recentEvents.slice(-14)) {
      if (evt.payload.kind === 'text') {
        const cleanBody = evt.payload.body.trim().replace(/\s+/g, ' ')
        if (!cleanBody || /^\/(?:compact|clear)(?:\s|$)/i.test(cleanBody)) continue
        const role = evt.actor.role === 'customer' ? 'Customer' : 'Assistant'
        eventLines.push(`- [#${evt.seq} ${role}] ${cleanBody.slice(0, 260)}`)
      } else if (evt.payload.kind === 'card_response') {
        eventLines.push(
          `- [#${evt.seq} Customer] Card ${evt.payload.cardType} -> ${evt.payload.action}${evt.payload.comment ? `: ${evt.payload.comment.slice(0, 160)}` : ''}`,
        )
      } else if (evt.payload.kind === 'annotation_batch') {
        eventLines.push(
          `- [#${evt.seq} Customer] Submitted ${evt.payload.annotationIds.length} annotation(s)`,
        )
      }
    }
  } else if (params.handoffContext?.recentTurns && params.handoffContext.recentTurns.length > 0) {
    for (const turn of params.handoffContext.recentTurns.slice(-10)) {
      const cleanSummary = turn.summary.trim().replace(/\s+/g, ' ')
      if (!cleanSummary || /^\/(?:compact|clear)(?:\s|$)/i.test(cleanSummary)) continue
      eventLines.push(`- [#${turn.seq} ${turn.role}] ${cleanSummary.slice(0, 260)}`)
    }
  }

  if (eventLines.length > 0) {
    lines.push('Recent Milestones & Exchanges:')
    lines.push(...eventLines.slice(-8))
  }

  const manifest = params.handoffContext?.spaceManifest ?? []
  if (manifest.length > 0) {
    lines.push(
      `Workspace Files Intact (${manifest.length}): ${manifest
        .slice(0, 8)
        .map((f) => `${f.area}/${f.filename}`)
        .join(', ')}${manifest.length > 8 ? ` (+${manifest.length - 8} more)` : ''}.`,
    )
  }

  const openAnns = params.handoffContext?.unresolvedAnnotations ?? []
  if (openAnns.length > 0) {
    lines.push(`Open Annotations (${openAnns.length}): ${openAnns.slice(0, 4).map((a) => a.presetLabel).join(', ')}.`)
  }

  if (params.focusNote?.trim()) {
    lines.push(`Customer Compact Focus: ${params.focusNote.trim().slice(0, 300)}`)
  }

  const combined = lines.join('\n')
  const redacted = redactSecrets(combined, params.secretsToRedact ?? [])
  if (redacted.length > MAX_COMPACT_MEMORY_CHARS) {
    return `${redacted.slice(0, MAX_COMPACT_MEMORY_CHARS - 1).trimEnd()}…`
  }
  return redacted
}

export function buildCompactSeedPrompt(params: {
  project: Pick<Project, 'id' | 'title' | 'status'>
  compactedSummary: string
  focusNote?: string
}): string {
  const lines = [
    '# Context Compaction Handoff Seed (Fresh Conversation Window)',
    '',
    `- Project ID: \`${params.project.id}\``,
    `- Project Title: ${params.project.title}`,
    `- Current Status: \`${params.project.status}\``,
    '',
    '## Compacted Handoff Memory',
    params.compactedSummary,
    '',
    '## Instructions',
    '- You are starting a fresh, lightweight conversation window seeded with the compacted project memory above. All project workspace files and customer chat history remain 100% intact.',
    params.focusNote?.trim()
      ? `- Immediately address the customer's follow-up note after compaction via \`container_post_message\` (\`projectId: "${params.project.id}"\`): ${params.focusNote.trim()}`
      : `- Post a brief confirmation via \`container_post_message\` (\`projectId: "${params.project.id}"\`) confirming context memory has been compacted into a fresh lightweight session while preserving all history and files, then exit immediately without calling \`container_wait_reply\`.`,
  ]
  return `${lines.join('\n')}\n`
}

export interface LowRatingSignalInfo {
  rating: number
  ratingEventId: string
  seq: number
}

/**
 * Detects an incoming low inline rating signal (`rating <= 3`) in a turn's event batch so an idle
 * Frontdesk can post a single gentle follow-up without interrupting active work or `manual_release`.
 */
export function extractLowRatingFollowupSignal(
  events: readonly ProjectEvent[],
): LowRatingSignalInfo | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const evt = events[i]
    if (!evt) continue
    if (evt.payload.kind === 'signal_received') {
      const eventType = String(evt.payload.eventType || '').toLowerCase()
      const payloadObj =
        evt.payload.payload && typeof evt.payload.payload === 'object'
          ? (evt.payload.payload as Record<string, unknown>)
          : null
      const source = String(payloadObj?.source || '').toLowerCase()
      const isInlineRating =
        eventType.includes('rating_low') ||
        eventType.includes('rating_inline') ||
        source === 'rating_inline'
      if (!isInlineRating) continue
      const rawRating = Number(payloadObj?.rating)
      if (Number.isInteger(rawRating) && rawRating >= 1 && rawRating <= 3) {
        const ratingEventId = String(
          payloadObj?.feedbackId || payloadObj?.ratingEventId || evt.payload.dedupeKey || `seq_${evt.seq}`,
        )
        return { rating: rawRating, ratingEventId, seq: evt.seq }
      }
    }
  }
  return null
}

// Breakthrough 7: Client-side Two-Layer Conversation Memory helpers for `agent-bridge watch`.
// Formats L2 Cloud Handoff Memory cleanly into cold-handoff prompts, builds bounded secret-redacted
// rolling handoff summaries after completed turns, and computes soft-affinity retry delays.
import type {
  HandoffContextResponse,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { redactSecrets } from '../edge-filter.ts'
import type { WatchConfig } from './types.ts'

const MAX_CLIENT_SUMMARY_CHARS = 3_500

export function resolveWatchWorkerId(
  config: Pick<WatchConfig, 'workerId' | 'executorNodeId' | 'agentId'>,
): string {
  return config.workerId?.trim() || config.executorNodeId?.trim() || config.agentId
}

export function resolveWatchExecutorId(
  config: Pick<WatchConfig, 'workerId' | 'executorNodeId' | 'agentId'>,
): string {
  return resolveWatchWorkerId(config)
}

export function isAffinityGraceConflict(err: unknown): err is BridgeHttpError {
  return err instanceof BridgeHttpError && err.status === 409 && err.code === 'affinity_grace_window'
}

export function isStaleLeaseEpochError(err: unknown): err is BridgeHttpError {
  return err instanceof BridgeHttpError && err.status === 409 && err.code === 'stale_lease_epoch'
}

export function isWorkerLowHeadroomError(err: unknown): err is BridgeHttpError {
  return err instanceof BridgeHttpError && err.status === 409 && err.code === 'worker_low_headroom'
}

export function isWorkerDrainingError(err: unknown): err is BridgeHttpError {
  return err instanceof BridgeHttpError && err.status === 409 && err.code === 'worker_draining'
}

export function computeAffinityRetryDelayMs(err: BridgeHttpError): number {
  const raw = err.details?.retryAfterMs
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(5_000, Math.max(100, Math.ceil(raw) + 50))
  }
  const sec = err.details?.retryAfterSeconds
  if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) {
    return Math.min(5_000, Math.max(150, Math.ceil(sec * 1000)))
  }
  return 1_000
}

export function formatCloudHandoffContextSection(ctx: HandoffContextResponse): string[] {
  const lines: string[] = []
  lines.push('')
  lines.push('## Cloud Handoff Memory (L2 Authoritative Context)')
  lines.push(
    `- Session Epoch: \`${ctx.sessionEpoch}\`${ctx.preferredExecutorId ? ` (prior executor: \`${ctx.preferredExecutorId}\`)` : ''}`,
  )

  if (ctx.handoffSummary && ctx.handoffSummary.trim().length > 0) {
    lines.push(`- Rolling Summary (through seq #${ctx.handoffSummarySeq}):`)
    for (const sLine of ctx.handoffSummary.trim().split(/\r?\n/)) {
      lines.push(`  ${sLine}`)
    }
  }

  if (ctx.recentTurns.length > 0) {
    lines.push(`- Recent Customer ↔ Assistant Exchanges (last ${ctx.recentTurns.length}):`)
    for (const turn of ctx.recentTurns) {
      const label =
        turn.role === 'customer' ? 'Customer' : turn.role === 'assistant' ? 'Assistant' : 'System'
      lines.push(`  - [#${turn.seq} ${label}/${turn.kind}] ${turn.summary}`)
    }
  }

  if (ctx.spaceManifest.length > 0) {
    lines.push(`- Cloud Space Manifest (top ${ctx.spaceManifest.length} files):`)
    for (const file of ctx.spaceManifest) {
      const ver = file.version ? ` v=${file.version}` : ''
      lines.push(
        `  - \`${file.area}/${file.path}\` (${file.filename}, ${file.bytes}B${ver}, fileId=${file.fileId})`,
      )
    }
  }

  if (ctx.unresolvedAnnotations.length > 0) {
    lines.push(`- Unresolved Customer Annotations (${ctx.unresolvedAnnotations.length}):`)
    for (const ann of ctx.unresolvedAnnotations) {
      const loc = ann.sectionTitle ? ` @ "${ann.sectionTitle}"` : ''
      const quote = ann.quote ? ` — quote: "${ann.quote}"` : ''
      const comment = ann.comment ? ` — note: ${ann.comment}` : ''
      lines.push(`  - [${ann.status}] ${ann.presetLabel}${loc}${quote}${comment}`)
    }
  }

  lines.push(
    '- Continuity Guidance: Continue naturally from this cloud memory without repeating answered questions or exposing internal metadata. Fetch full document text on demand via Cloud Space MCP tools.',
  )
  return lines
}

function summarizeClientEventLine(evt: ProjectEvent): string | null {
  if (evt.payload.kind === 'text') {
    const body = evt.payload.body.trim().replace(/\s+/g, ' ')
    if (!body) return null
    const role = evt.actor.role === 'customer' ? 'Customer' : 'Assistant'
    return `[#${evt.seq} ${role}] ${body.slice(0, 320)}`
  }
  if (evt.payload.kind === 'card_response') {
    return `[#${evt.seq} Customer] Card ${evt.payload.cardType} -> ${evt.payload.action}${evt.payload.comment ? `: ${evt.payload.comment.slice(0, 200)}` : ''}`
  }
  if (evt.payload.kind === 'annotation_batch') {
    return `[#${evt.seq} Customer] Submitted ${evt.payload.annotationIds.length} annotation(s)${evt.payload.summary ? `: ${evt.payload.summary.slice(0, 200)}` : ''}`
  }
  if (evt.payload.kind === 'card') {
    return `[#${evt.seq} Assistant] Published ${evt.payload.card.type}: ${evt.payload.card.title.slice(0, 200)}`
  }
  return null
}

export function buildClientRollingHandoffSummary(params: {
  project: Project
  previousSummary?: string | null
  handledEvents: readonly ProjectEvent[]
  assistantSummary?: string | null
  secretsToRedact?: readonly string[]
}): string {
  const parts: string[] = []
  const prev = params.previousSummary?.trim()
  if (prev) {
    // Keep concise trailing history from prior rolling summary so summary never grows unbounded
    const prevLines = prev
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('Project "'))
      .slice(-6)
    if (prevLines.length > 0) {
      parts.push(...prevLines)
    }
  }

  for (const evt of params.handledEvents.slice(-4)) {
    const line = summarizeClientEventLine(evt)
    if (line) parts.push(`- ${line}`)
  }

  const assistantTrimmed = params.assistantSummary?.trim().replace(/\s+/g, ' ')
  if (assistantTrimmed) {
    parts.push(`- [Turn Result] ${assistantTrimmed.slice(0, 400)}`)
  }

  const header = `Project "${params.project.title}" (status=${params.project.status}).`
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const p of parts) {
    if (!seen.has(p)) {
      seen.add(p)
      deduped.push(p)
    }
  }
  const combined = [header, ...deduped.slice(-10)].join('\n')
  const redacted = redactSecrets(combined, params.secretsToRedact ?? [])
  if (redacted.length > MAX_CLIENT_SUMMARY_CHARS) {
    return `${redacted.slice(0, MAX_CLIENT_SUMMARY_CHARS - 1).trimEnd()}…`
  }
  return redacted
}

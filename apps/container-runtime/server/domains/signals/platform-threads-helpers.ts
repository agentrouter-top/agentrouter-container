// Pure sanitization, row mapping, A2A hop policy, and query-parsing helpers for Bidirectional Platform Threads.
import type { Pool } from 'pg'
import {
  MAX_A2A_AUTO_HOPS,
  PlatformThreadKindSchema,
  PlatformThreadStatusSchema,
  type PlatformDeliveryPolicy,
  type PlatformMessageAudience,
  type PlatformNotifyCustomerPolicy,
  type PlatformSignalSeverity,
  type PlatformSignalSource,
  type PlatformThread,
  type PlatformThreadAuthorRole,
  type PlatformThreadKind,
  type PlatformThreadMessage,
  type PlatformThreadPriority,
  type PlatformThreadStatus,
  type ThreadRichBlock,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { InsertPlatformSignalTxInput } from './platform-signals-repo.ts'

export const INTERNAL_IDEM_META_KEY = '_idempotencyKey'

// Customer-facing thread list SQL guard: hides internal `agent_only` threads unless at least one
// customer-visible message (`audience <> 'agent_only'`) exists on the thread.
export const CUSTOMER_VISIBLE_THREAD_SQL = `NOT (
  COALESCE(metadata_json->>'visibility', 'all') = 'agent_only'
  AND NOT EXISTS (
    SELECT 1 FROM platform_thread_messages m
    WHERE m.thread_id = platform_threads.id
      AND m.audience <> 'agent_only'
  )
)`

export interface ThreadA2AState {
  hopCount: number
  maxAutoHops: number
  remainingAutoHops: number
}

export function clampA2AMaxAutoHops(raw: unknown): number {
  const n =
    typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : MAX_A2A_AUTO_HOPS
  return Math.max(1, Math.min(MAX_A2A_AUTO_HOPS, n))
}

export function readThreadA2AState(
  metadata: unknown,
): ThreadA2AState {
  const obj =
    metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : null
  const rawA2a =
    obj?.a2a && typeof obj.a2a === 'object' && !Array.isArray(obj.a2a)
      ? (obj.a2a as Record<string, unknown>)
      : null
  const rawHop = rawA2a?.hopCount
  const hopCount =
    typeof rawHop === 'number' && Number.isFinite(rawHop) && rawHop >= 0
      ? Math.floor(rawHop)
      : 0
  const maxAutoHops = clampA2AMaxAutoHops(rawA2a?.maxAutoHops)
  const remainingAutoHops = Math.max(0, maxAutoHops - hopCount)
  return { hopCount, maxAutoHops, remainingAutoHops }
}

export function buildEffectiveDeliveryPolicy(
  input: {
    notifyCustomer?: PlatformNotifyCustomerPolicy
    expectAgentReply?: boolean
    maxAutoHops?: number
  },
  currentHopCount: number,
): PlatformDeliveryPolicy {
  const maxAutoHops = clampA2AMaxAutoHops(input.maxAutoHops)
  const hopCount = Math.max(0, Math.floor(currentHopCount))
  const expectAgentReply = hopCount >= maxAutoHops ? false : input.expectAgentReply === true
  return {
    notifyCustomer: input.notifyCustomer ?? 'next_turn',
    expectAgentReply,
    hopCount,
    maxAutoHops,
  }
}

export function mergeThreadA2AMetadata(
  rawMetadata: unknown,
  nextA2A: { hopCount: number; maxAutoHops: number },
): Record<string, unknown> {
  const base =
    rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
      ? { ...(rawMetadata as Record<string, unknown>) }
      : {}
  const existingA2a =
    base.a2a && typeof base.a2a === 'object' && !Array.isArray(base.a2a)
      ? { ...(base.a2a as Record<string, unknown>) }
      : {}
  return {
    ...base,
    a2a: {
      ...existingA2a,
      hopCount: Math.max(0, Math.floor(nextA2A.hopCount)),
      maxAutoHops: clampA2AMaxAutoHops(nextA2A.maxAutoHops),
    },
  }
}

export async function assertCustomerCanReadThread(
  querier: Pick<Pool, 'query'>,
  threadRow: Record<string, unknown>,
  callerSubject: string,
): Promise<void> {
  const rawVisibility =
    threadRow.metadata_json &&
    typeof threadRow.metadata_json === 'object' &&
    !Array.isArray(threadRow.metadata_json)
      ? String((threadRow.metadata_json as Record<string, unknown>).visibility ?? 'all')
      : 'all'
  if (rawVisibility === 'agent_only') {
    const visibleCheck = await querier.query(
      `SELECT 1 FROM platform_thread_messages
       WHERE thread_id = $1 AND audience <> 'agent_only'
       LIMIT 1`,
      [String(threadRow.id)],
    )
    if (!visibleCheck.rows[0]) {
      throw new HttpError(404, 'thread_not_found', `Platform thread not found: ${String(threadRow.id)}`)
    }
  }
  if (String(threadRow.subject) !== callerSubject) {
    throw new HttpError(403, 'forbidden', 'You do not have access to this thread')
  }
}

export function buildAgentReplySignalInput(opts: {
  severity: PlatformSignalSeverity
  source: PlatformSignalSource
  projectId: string | null
  threadId: string
  subject: string | null
  authorRole: 'operator' | 'platform_agent'
  actorId: string
  authorName: string | null
  title: string
  summary: string
  bodyCharLength: number
  messageId: string
  replyToSignalId: string | null
  audience: PlatformMessageAudience
  threadStatus: PlatformThreadStatus
  sourceSignalStatus: string | null
  deliveryPolicy: PlatformDeliveryPolicy
  preScrubbed: boolean
}): InsertPlatformSignalTxInput {
  return {
    topic: 'platform.agent_reply',
    severity: opts.severity,
    source: opts.source,
    projectId: opts.projectId,
    threadId: opts.threadId,
    subject: opts.subject,
    actorRole: opts.authorRole,
    actorId: opts.actorId,
    title: `[平台回复] ${opts.title}`,
    summary: opts.summary,
    payload: {
      messageId: opts.messageId,
      threadId: opts.threadId,
      replyToSignalId: opts.replyToSignalId,
      projectId: opts.projectId,
      audience: opts.audience,
      authorRole: opts.authorRole,
      authorName: opts.authorName,
      bodyTruncated: opts.bodyCharLength > 1000,
      threadStatus: opts.threadStatus,
      sourceSignalStatus: opts.sourceSignalStatus,
      deliveryPolicy: opts.deliveryPolicy,
    },
    idempotencyKey: `reply_sig:${opts.messageId}`,
    preScrubbed: opts.preScrubbed,
  }
}

// ---- Sanitization for Thread Rich Blocks ----------------------------------------------------------------

function sanitizeTextFlag(
  raw: string | undefined,
  maxChars: number,
  state: { scrubbed: boolean },
  preserveNewlines = false,
): string | undefined {
  if (raw === undefined) return undefined
  const res = sanitizeFeedbackText(raw, { maxChars, preserveNewlines })
  if (res.scrubbed) state.scrubbed = true
  return res.text
}

function sanitizeRequiredText(
  raw: string,
  maxChars: number,
  state: { scrubbed: boolean },
  preserveNewlines = false,
): string {
  const res = sanitizeFeedbackText(raw, { maxChars, preserveNewlines })
  if (res.scrubbed || !res.text) state.scrubbed = true
  return res.text || '[REDACTED]'
}

export function sanitizeThreadRichBlocks(rawBlocks: readonly ThreadRichBlock[]): {
  richBlocks: ThreadRichBlock[]
  scrubApplied: boolean
} {
  const state = { scrubbed: false }
  const sanitized: ThreadRichBlock[] = rawBlocks.map((block) => {
    switch (block.type) {
      case 'markdown':
        return {
          type: 'markdown',
          text: sanitizeRequiredText(block.text, 4000, state, true),
        }
      case 'rating_scale': {
        let labels: Record<string, string> | undefined
        if (block.labels) {
          labels = {}
          for (const [k, v] of Object.entries(block.labels)) {
            const safeK = sanitizeRequiredText(k, 16, state)
            const safeV = sanitizeRequiredText(v, 64, state)
            labels[safeK] = safeV
          }
        }
        const prompt = sanitizeTextFlag(block.prompt, 300, state)
        return {
          type: 'rating_scale',
          min: 1,
          max: 5,
          ...(block.value !== undefined ? { value: block.value } : {}),
          ...(prompt ? { prompt } : {}),
          ...(labels ? { labels } : {}),
        }
      }
      case 'choice_group':
        return {
          type: 'choice_group',
          id: block.id,
          mode: block.mode,
          prompt: sanitizeRequiredText(block.prompt, 500, state),
          options: block.options.map((opt) => {
            const desc = sanitizeTextFlag(opt.description, 400, state)
            return {
              id: opt.id,
              label: sanitizeRequiredText(opt.label, 160, state),
              ...(desc ? { description: desc } : {}),
            }
          }),
          ...(block.selectedIds ? { selectedIds: block.selectedIds } : {}),
        }
      case 'design_comparison':
        return {
          type: 'design_comparison',
          id: block.id,
          title: sanitizeRequiredText(block.title, 200, state),
          options: block.options.map((opt) => ({
            id: opt.id,
            label: sanitizeRequiredText(opt.label, 160, state),
            ...(opt.imageUrl ? { imageUrl: opt.imageUrl } : {}),
            summary: sanitizeRequiredText(opt.summary, 600, state),
            ...(opt.pros
              ? { pros: opt.pros.map((p) => sanitizeRequiredText(p, 200, state)) }
              : {}),
            ...(opt.cons
              ? { cons: opt.cons.map((c) => sanitizeRequiredText(c, 200, state)) }
              : {}),
          })),
          ...(block.selectedOptionId ? { selectedOptionId: block.selectedOptionId } : {}),
        }
      case 'acceptance_check': {
        const releaseRef = sanitizeTextFlag(block.releaseRef, 128, state)
        return {
          type: 'acceptance_check',
          id: block.id,
          title: sanitizeRequiredText(block.title, 200, state),
          ...(releaseRef ? { releaseRef } : {}),
          items: block.items.map((item) => ({
            id: item.id,
            label: sanitizeRequiredText(item.label, 240, state),
            checked: Boolean(item.checked),
          })),
          verdict: block.verdict,
        }
      }
      case 'metadata_pills':
        return {
          type: 'metadata_pills',
          items: block.items.map((item) => ({
            label: sanitizeRequiredText(item.label, 64, state),
            value: sanitizeRequiredText(item.value, 160, state),
            tone: item.tone,
          })),
        }
      case 'status_timeline': {
        const title = sanitizeTextFlag(block.title, 200, state)
        return {
          type: 'status_timeline',
          id: block.id,
          ...(title ? { title } : {}),
          steps: block.steps.map((step) => {
            const detail = sanitizeTextFlag(step.detail, 240, state)
            return {
              id: step.id,
              label: sanitizeRequiredText(step.label, 160, state),
              ...(detail ? { detail } : {}),
              state: step.state,
            }
          }),
        }
      }
      case 'media_evidence': {
        const title = sanitizeTextFlag(block.title, 200, state)
        return {
          type: 'media_evidence',
          id: block.id,
          mode: block.mode,
          ...(title ? { title } : {}),
          items: block.items.map((item) => {
            const badge = sanitizeTextFlag(item.badge, 64, state)
            return {
              ...(item.id ? { id: item.id } : {}),
              label: sanitizeRequiredText(item.label, 160, state),
              ...(badge ? { badge } : {}),
              tone: item.tone,
              imageUrl: item.imageUrl,
            }
          }),
        }
      }
      case 'quote_citation': {
        const sourceLabel = sanitizeTextFlag(block.sourceLabel, 120, state)
        const jumpLabel = sanitizeTextFlag(block.jumpLabel, 64, state)
        return {
          type: 'quote_citation',
          id: block.id,
          sourceKind: block.sourceKind,
          ...(sourceLabel ? { sourceLabel } : {}),
          sourceRef: sanitizeRequiredText(block.sourceRef, 240, state),
          excerpt: sanitizeRequiredText(block.excerpt, 1200, state, true),
          ...(block.jumpHref ? { jumpHref: block.jumpHref } : {}),
          ...(jumpLabel ? { jumpLabel } : {}),
        }
      }
      case 'iteration_dispatch': {
        const worker = sanitizeTextFlag(block.worker, 128, state)
        const prNumber = sanitizeTextFlag(block.prNumber, 64, state)
        const branch = sanitizeTextFlag(block.branch, 128, state)
        const summary = sanitizeTextFlag(block.summary, 600, state)
        return {
          type: 'iteration_dispatch',
          id: block.id,
          signalId: block.signalId,
          topic: block.topic,
          ...(worker ? { worker } : {}),
          ...(prNumber ? { prNumber } : {}),
          ...(branch ? { branch } : {}),
          releaseChannel: block.releaseChannel,
          stage: block.stage,
          ...(summary ? { summary } : {}),
        }
      }
    }
  })

  return { richBlocks: sanitized, scrubApplied: state.scrubbed }
}

export function summarizeRichBlocks(blocks: readonly ThreadRichBlock[]): string {
  if (blocks.length === 0) return ''
  const parts: string[] = []
  for (const b of blocks) {
    switch (b.type) {
      case 'markdown':
        parts.push(b.text.slice(0, 200))
        break
      case 'rating_scale':
        parts.push(
          b.value !== undefined
            ? `评分 ${b.value}/${b.max}${b.prompt ? ` (${b.prompt})` : ''}`
            : b.prompt || '评分表',
        )
        break
      case 'choice_group':
        parts.push(b.prompt)
        break
      case 'design_comparison':
        parts.push(`方案对比: ${b.title}`)
        break
      case 'acceptance_check':
        parts.push(`验收清单: ${b.title} (${b.verdict})`)
        break
      case 'metadata_pills':
        parts.push(b.items.map((i) => `${i.label}=${i.value}`).join(', '))
        break
      case 'status_timeline': {
        const done = b.steps.filter((s) => s.state === 'done').length
        parts.push(`${b.title || '进度轴'} (${done}/${b.steps.length})`)
        break
      }
      case 'media_evidence':
        parts.push(
          `${b.title || '视觉证据'} (${b.items.map((i) => i.label).join(' / ')})`,
        )
        break
      case 'quote_citation':
        parts.push(`引用 ${b.sourceRef}: ${b.excerpt.slice(0, 120)}`)
        break
      case 'iteration_dispatch':
        parts.push(
          `迭代派发 ${b.signalId} [${b.stage}]${b.summary ? `: ${b.summary.slice(0, 120)}` : ''}`,
        )
        break
    }
  }
  return parts.join(' | ').slice(0, 600)
}

// ---- Row Mappers ----------------------------------------------------------------------------------------

export function mapPlatformThreadRow(row: Record<string, unknown>): PlatformThread {
  const rawMeta =
    row.metadata_json && typeof row.metadata_json === 'object' && !Array.isArray(row.metadata_json)
      ? ({ ...(row.metadata_json as Record<string, unknown>) })
      : {}
  delete rawMeta[INTERNAL_IDEM_META_KEY]

  return {
    id: String(row.id),
    subject: String(row.subject),
    projectId: row.project_id ? String(row.project_id) : null,
    kind: row.kind as PlatformThreadKind,
    status: row.status as PlatformThreadStatus,
    title: String(row.title),
    priority: (row.priority || 'medium') as PlatformThreadPriority,
    unreadByUserCount: Number(row.unread_by_user_count ?? 0),
    unreadByPlatformCount: Number(row.unread_by_platform_count ?? 0),
    lastMessageSeq: Number(row.last_message_seq ?? 0),
    lastMessageAt: toIsoOrNull(row.last_message_at),
    metadata: rawMeta,
    untrustedTelemetry: true,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function mapPlatformThreadMessageRow(row: Record<string, unknown>): PlatformThreadMessage {
  const rawBlocks = Array.isArray(row.rich_blocks_json)
    ? (row.rich_blocks_json as ThreadRichBlock[])
    : []
  const rawAudience = row.audience ? String(row.audience) : 'all'
  const audience: PlatformMessageAudience =
    rawAudience === 'agent_only' || rawAudience === 'user_visible' || rawAudience === 'all'
      ? rawAudience
      : 'all'
  const metadata =
    row.metadata_json &&
    typeof row.metadata_json === 'object' &&
    !Array.isArray(row.metadata_json)
      ? { ...(row.metadata_json as Record<string, unknown>) }
      : {}
  return {
    seq: Number(row.seq),
    id: String(row.id),
    threadId: String(row.thread_id),
    authorRole: row.author_role as PlatformThreadAuthorRole,
    authorId: String(row.author_id),
    authorName:
      row.author_name !== null && row.author_name !== undefined ? String(row.author_name) : null,
    audience,
    body: String(row.body ?? ''),
    richBlocks: rawBlocks,
    metadata,
    signalId: row.signal_id ? String(row.signal_id) : null,
    untrustedTelemetry: true,
    scrubApplied: Boolean(row.scrub_applied),
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    createdAt: toIso(row.created_at),
  }
}

// ---- Query Parsers --------------------------------------------------------------------------------------

export interface ListPlatformThreadsQuery {
  scope?: 'mine' | 'all'
  subject?: string
  kind?: PlatformThreadKind
  status?: PlatformThreadStatus
  projectId?: string
  limit?: number
  offset?: number
}

export function parseListPlatformThreadsQuery(url: URL): ListPlatformThreadsQuery {
  const query: ListPlatformThreadsQuery = {}

  const rawScope = url.searchParams.get('scope')?.trim()
  if (rawScope) {
    if (rawScope !== 'mine' && rawScope !== 'all') {
      throw new HttpError(400, 'invalid_query', 'scope must be "mine" or "all"')
    }
    query.scope = rawScope
  }

  const rawSubject = url.searchParams.get('subject')?.trim()
  if (rawSubject) query.subject = rawSubject.slice(0, 256)

  const rawKind = url.searchParams.get('kind')?.trim()
  if (rawKind) {
    const parsed = PlatformThreadKindSchema.safeParse(rawKind)
    if (!parsed.success) {
      throw new HttpError(400, 'invalid_query', `Invalid thread kind: ${rawKind}`)
    }
    query.kind = parsed.data
  }

  const rawStatus = url.searchParams.get('status')?.trim()
  if (rawStatus) {
    const parsed = PlatformThreadStatusSchema.safeParse(rawStatus)
    if (!parsed.success) {
      throw new HttpError(400, 'invalid_query', `Invalid thread status: ${rawStatus}`)
    }
    query.status = parsed.data
  }

  const rawProjectId = url.searchParams.get('projectId')?.trim()
  if (rawProjectId) query.projectId = rawProjectId.slice(0, 128)

  const rawLimit = url.searchParams.get('limit')?.trim()
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit)
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      throw new HttpError(400, 'invalid_query', 'limit must be an integer between 1 and 100')
    }
    query.limit = n
  }

  const rawOffset = url.searchParams.get('offset')?.trim()
  if (rawOffset !== undefined && rawOffset !== '') {
    const n = Number(rawOffset)
    if (!Number.isInteger(n) || n < 0) {
      throw new HttpError(400, 'invalid_query', 'offset must be a non-negative integer')
    }
    query.offset = n
  }

  return query
}

export interface GetPlatformThreadMessagesQuery {
  afterSeq?: number
  limit?: number
  markRead?: boolean
}

export function parseGetPlatformThreadMessagesQuery(url: URL): GetPlatformThreadMessagesQuery {
  const query: GetPlatformThreadMessagesQuery = {}

  const rawAfterSeq = url.searchParams.get('afterSeq')?.trim()
  if (rawAfterSeq !== undefined && rawAfterSeq !== '') {
    const n = Number(rawAfterSeq)
    if (!Number.isInteger(n) || n < 0) {
      throw new HttpError(400, 'invalid_query', 'afterSeq must be a non-negative integer')
    }
    query.afterSeq = n
  }

  const rawLimit = url.searchParams.get('limit')?.trim()
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit)
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new HttpError(400, 'invalid_query', 'limit must be an integer between 1 and 200')
    }
    query.limit = n
  }

  const rawMarkRead = url.searchParams.get('markRead')?.trim()
  if (rawMarkRead === '1' || rawMarkRead === 'true') {
    query.markRead = true
  }

  return query
}

// Self-bootstrapping Platform Feedback & 1-5 Experience Rating Inbox repository.
// Zero edits to `server/db.ts` or `server/store.ts`; schema auto-bootstraps via `WeakMap<Pool, Promise<void>>`.
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import { z } from 'zod'
import type {
  PlatformSignal,
  PlatformSignalSeverity,
  PlatformSignalSource,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso } from '../shared/mappers.ts'
import {
  emitPlatformSignalLive,
  ensureSignalBusSchema,
  insertPlatformSignalTx,
} from '../signals/platform-signals-repo.ts'
import { ensureLinkedThreadForSignalTx } from '../signals/a2a-reply-repo.ts'
import { sanitizeFeedbackContext, sanitizeFeedbackText } from './feedback-sanitizer.ts'
import { emitFeedbackCreatedSignalFireAndForget } from './feedback-signal-emitter.ts'

export const FeedbackActorRoleSchema = z.enum(['customer', 'agent', 'operator', 'system'])
export type FeedbackActorRole = z.infer<typeof FeedbackActorRoleSchema>

export const FeedbackSourceSchema = z.enum(['user_explicit', 'agent_observed', 'rating_inline'])
export type FeedbackSource = z.infer<typeof FeedbackSourceSchema>

export const FeedbackCategorySchema = z.enum([
  'ux_friction',
  'feature_request',
  'bug',
  'tool_gap',
  'praise',
])
export type FeedbackCategory = z.infer<typeof FeedbackCategorySchema>

export const FeedbackSeveritySchema = z.enum(['blocker', 'high', 'medium', 'low'])
export type FeedbackSeverity = z.infer<typeof FeedbackSeveritySchema>

export const RatingTriggerSchema = z.enum(['milestone_idle', 'delivery_closeout', 'manual'])
export type RatingTrigger = z.infer<typeof RatingTriggerSchema>

export const BridgeReportFeedbackRequestSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  source: z.enum(['user_explicit', 'agent_observed']),
  category: FeedbackCategorySchema,
  severity: FeedbackSeveritySchema.default('medium'),
  summary: z.string().trim().min(1).max(2000),
  suggestedFix: z.string().trim().max(2000).optional(),
  context: z.union([z.string().max(4000), z.record(z.string(), z.unknown())]).optional(),
  silent: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type BridgeReportFeedbackRequest = z.input<typeof BridgeReportFeedbackRequestSchema>

export const CustomerExperienceRatingRequestSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(4000).optional(),
  trigger: RatingTriggerSchema.optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type CustomerExperienceRatingRequest = z.input<typeof CustomerExperienceRatingRequestSchema>

export const CustomerFeedbackRequestSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  category: FeedbackCategorySchema,
  severity: FeedbackSeveritySchema.default('medium'),
  summary: z.string().trim().min(1).max(2000),
  suggestedFix: z.string().trim().max(2000).optional(),
  comment: z.string().max(4000).optional(),
  context: z.union([z.string().max(4000), z.record(z.string(), z.unknown())]).optional(),
  rating: z.number().int().min(1).max(5).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
})
export type CustomerFeedbackRequest = z.input<typeof CustomerFeedbackRequestSchema>

export interface FeedbackRecord {
  id: string
  projectId: string | null
  threadId?: string | null
  subject: string | null
  actorRole: FeedbackActorRole
  source: FeedbackSource
  category: FeedbackCategory
  severity: FeedbackSeverity
  rating: number | null
  trigger: string | null
  summary: string
  suggestedFix: string | null
  comment: string | null
  context: Record<string, unknown>
  untrustedTelemetry: true
  scrubApplied: boolean
  createdAt: string
}

export interface FeedbackInboxSummary {
  totalCount: number
  ratingCount: number
  averageRating: number | null
  byScore: Record<'1' | '2' | '3' | '4' | '5', number>
  byCategory: Record<FeedbackCategory, number>
  bySource: Record<FeedbackSource, number>
  bySeverity: Record<FeedbackSeverity, number>
}

export interface FeedbackInboxQuery {
  limit?: number
  offset?: number
  category?: FeedbackCategory
  source?: FeedbackSource
  severity?: FeedbackSeverity
  projectId?: string
  minRating?: number
  maxRating?: number
  since?: string
}

export interface FeedbackInboxResponse {
  summary: FeedbackInboxSummary
  items: FeedbackRecord[]
  pagination: {
    limit: number
    offset: number
    hasMore: boolean
  }
}

const FEEDBACK_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS platform_feedback (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    subject TEXT,
    actor_role TEXT NOT NULL CHECK (actor_role IN ('customer', 'agent', 'operator', 'system')),
    source TEXT NOT NULL CHECK (source IN ('user_explicit', 'agent_observed', 'rating_inline')),
    category TEXT NOT NULL CHECK (category IN ('ux_friction', 'feature_request', 'bug', 'tool_gap', 'praise')),
    severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('blocker', 'high', 'medium', 'low')),
    rating SMALLINT CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5)),
    trigger_source TEXT,
    summary TEXT NOT NULL,
    suggested_fix TEXT,
    comment TEXT,
    context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE,
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    idempotency_key TEXT,
    thread_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE platform_feedback ADD COLUMN IF NOT EXISTS thread_id TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_platform_feedback_created ON platform_feedback (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_feedback_project ON platform_feedback (project_id, created_at DESC) WHERE project_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_feedback_idem ON platform_feedback (idempotency_key) WHERE idempotency_key IS NOT NULL`,
]

const bootstrappedPools = new WeakMap<Pool, Promise<void>>()

export function ensureFeedbackSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedPools.get(pool)
  if (!promise) {
    promise = (async () => {
      for (const sql of FEEDBACK_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      bootstrappedPools.delete(pool)
      throw err
    })
    bootstrappedPools.set(pool, promise)
  }
  return promise
}

function mapFeedbackRow(row: Record<string, unknown>): FeedbackRecord {
  const rawCtx = row.context_json
  const context =
    rawCtx && typeof rawCtx === 'object' && !Array.isArray(rawCtx)
      ? (rawCtx as Record<string, unknown>)
      : {}
  return {
    id: String(row.id),
    projectId: row.project_id ? String(row.project_id) : null,
    threadId: row.thread_id ? String(row.thread_id) : null,
    subject: row.subject ? String(row.subject) : null,
    actorRole: row.actor_role as FeedbackActorRole,
    source: row.source as FeedbackSource,
    category: row.category as FeedbackCategory,
    severity: row.severity as FeedbackSeverity,
    rating: row.rating !== null && row.rating !== undefined ? Number(row.rating) : null,
    trigger: row.trigger_source ? String(row.trigger_source) : null,
    summary: String(row.summary),
    suggestedFix: row.suggested_fix !== null && row.suggested_fix !== undefined ? String(row.suggested_fix) : null,
    comment: row.comment !== null && row.comment !== undefined ? String(row.comment) : null,
    context,
    // Anti-prompt-injection invariant: ALWAYS true
    untrustedTelemetry: true,
    scrubApplied: Boolean(row.scrub_applied),
    createdAt: toIso(row.created_at),
  }
}

interface InsertFeedbackInternalInput {
  projectId: string | null
  subject: string | null
  actorRole: FeedbackActorRole
  source: FeedbackSource
  category: FeedbackCategory
  severity: FeedbackSeverity
  rating: number | null
  trigger: string | null
  summary: string
  suggestedFix?: string | null
  comment?: string | null
  context?: unknown
  idempotencyKey?: string | null
  eventsBus?: EventEmitter
}

function mapFeedbackSeverityToSignal(severity: FeedbackSeverity): PlatformSignalSeverity {
  if (severity === 'blocker') return 'critical'
  return severity
}

function mapFeedbackSourceToSignal(
  source: FeedbackSource,
  actorRole: FeedbackActorRole,
): PlatformSignalSource {
  if (source === 'rating_inline') return 'rating_inline'
  if (actorRole === 'agent') return 'agent_mcp'
  return 'customer_ui'
}

async function insertSanitizedFeedback(
  pool: Pool,
  input: InsertFeedbackInternalInput,
): Promise<{ feedback: FeedbackRecord; deduplicated: boolean }> {
  // Always bootstrap schemas BEFORE entering a transaction (prevents pool deadlock when PG_POOL_MAX=1).
  await ensureFeedbackSchema(pool)
  await ensureSignalBusSchema(pool)

  const idemKey = input.idempotencyKey?.trim() || null

  const summaryRes = sanitizeFeedbackText(input.summary, { maxChars: 500 })
  const safeSummary = summaryRes.text || '[REDACTED]'
  const fixRes =
    input.suggestedFix !== undefined && input.suggestedFix !== null && input.suggestedFix.trim() !== ''
      ? sanitizeFeedbackText(input.suggestedFix, { maxChars: 500 })
      : null
  const commentRes =
    input.comment !== undefined && input.comment !== null && input.comment.trim() !== ''
      ? sanitizeFeedbackText(input.comment, { maxChars: 1000 })
      : null
  const ctxRes = sanitizeFeedbackContext(input.context)

  const scrubApplied = Boolean(
    summaryRes.scrubbed ||
      !summaryRes.text ||
      fixRes?.scrubbed ||
      commentRes?.scrubbed ||
      ctxRes.scrubbed,
  )

  const id = `fbk_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const safeSuggestedFix = fixRes ? (fixRes.text || '[REDACTED]') : null
  const safeComment = commentRes ? (commentRes.text || '[REDACTED]') : null

  const txResult = await withTransaction(pool, async (client) => {
    if (idemKey) {
      const existing = await client.query(
        `SELECT * FROM platform_feedback WHERE idempotency_key = $1`,
        [idemKey],
      )
      if (existing.rows[0]) {
        return {
          feedback: mapFeedbackRow(existing.rows[0]),
          signal: null as PlatformSignal | null,
          deduplicated: true,
        }
      }
    }

    const insertSql = idemKey
      ? `INSERT INTO platform_feedback (
           id, project_id, subject, actor_role, source, category, severity,
           rating, trigger_source, summary, suggested_fix, comment,
           context_json, untrusted_telemetry, scrub_applied, idempotency_key, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12,
           $13::jsonb, TRUE, $14, $15, date_trunc('milliseconds', NOW())
         )
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING *`
      : `INSERT INTO platform_feedback (
           id, project_id, subject, actor_role, source, category, severity,
           rating, trigger_source, summary, suggested_fix, comment,
           context_json, untrusted_telemetry, scrub_applied, idempotency_key, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12,
           $13::jsonb, TRUE, $14, $15, date_trunc('milliseconds', NOW())
         )
         RETURNING *`

    const { rows } = await client.query(insertSql, [
      id,
      input.projectId,
      input.subject,
      input.actorRole,
      input.source,
      input.category,
      input.severity,
      input.rating,
      input.trigger,
      safeSummary,
      safeSuggestedFix,
      safeComment,
      JSON.stringify(ctxRes.context),
      scrubApplied,
      idemKey,
    ])

    if (!rows[0] && idemKey) {
      const existing = await client.query(
        `SELECT * FROM platform_feedback WHERE idempotency_key = $1`,
        [idemKey],
      )
      if (existing.rows[0]) {
        return {
          feedback: mapFeedbackRow(existing.rows[0]),
          signal: null as PlatformSignal | null,
          deduplicated: true,
        }
      }
      throw new Error(`Failed to resolve deduplicated platform_feedback row for key=${idemKey}`)
    }

    const feedback = mapFeedbackRow(rows[0]!)
    const signalTitle =
      feedback.rating !== null
        ? `体验评分 ${feedback.rating}/5`
        : `[${feedback.category}] ${safeSummary.slice(0, 120)}`
    const signalSummary = safeComment
      ? `${safeSummary} — ${safeComment}`.slice(0, 1000)
      : safeSummary

    const { signal } = await insertPlatformSignalTx(client, {
      topic: 'user.feedback',
      severity: mapFeedbackSeverityToSignal(feedback.severity),
      source: mapFeedbackSourceToSignal(feedback.source, feedback.actorRole),
      projectId: feedback.projectId,
      subject: feedback.subject,
      actorRole: feedback.actorRole,
      actorId: feedback.subject,
      title: signalTitle,
      summary: signalSummary,
      payload: {
        feedbackId: feedback.id,
        category: feedback.category,
        source: feedback.source,
        rating: feedback.rating,
        trigger: feedback.trigger,
        suggestedFix: feedback.suggestedFix,
        comment: feedback.comment,
        context: feedback.context,
      },
      idempotencyKey: `fbk_sig:${feedback.id}`,
      preScrubbed: scrubApplied,
    })

    const isAgentObserved =
      feedback.actorRole === 'agent' && feedback.source === 'agent_observed'
    const initialBodyParts = [safeSummary]
    if (safeComment) initialBodyParts.push(safeComment)
    if (safeSuggestedFix) initialBodyParts.push(`Suggested fix: ${safeSuggestedFix}`)

    const linked = await ensureLinkedThreadForSignalTx(client, {
      signal,
      kind: feedback.source === 'rating_inline' ? 'rating' : 'feedback',
      visibility: isAgentObserved ? 'agent_only' : 'all',
      subjectFallback: 'agent_feedback',
      initialAuthorRole: feedback.actorRole === 'agent' ? 'project_agent' : 'user',
      initialAuthorId:
        feedback.subject ?? (feedback.actorRole === 'agent' ? 'project_agent' : 'customer'),
      initialAudience: isAgentObserved ? 'agent_only' : 'all',
      initialBody: initialBodyParts.join('\n'),
      extraMetadata: {
        feedbackId: feedback.id,
        feedbackSource: feedback.source,
        feedbackCategory: feedback.category,
      },
      skipExistingLookup: true,
    })

    const updatedFeedbackRes = await client.query(
      `UPDATE platform_feedback SET thread_id = $2 WHERE id = $1 RETURNING *`,
      [feedback.id, linked.thread.id],
    )
    const linkedFeedback = updatedFeedbackRes.rows[0]
      ? mapFeedbackRow(updatedFeedbackRes.rows[0])
      : { ...feedback, threadId: linked.thread.id }

    return { feedback: linkedFeedback, signal: linked.signal, deduplicated: false }
  })

  if (!txResult.deduplicated) {
    if (txResult.signal) {
      emitPlatformSignalLive(pool, txResult.signal, input.eventsBus)
    }
    emitFeedbackCreatedSignalFireAndForget(txResult.feedback)
  }

  return { feedback: txResult.feedback, deduplicated: txResult.deduplicated }
}

export async function createBridgeFeedback(
  pool: Pool,
  options: {
    rawBody: unknown
    urlProjectId?: string | null
    agentId?: string | null
    subject?: string | null
    eventsBus?: EventEmitter
  },
): Promise<{
  feedback: FeedbackRecord
  deduplicated: boolean
  silent: boolean
  projectId: string | null
}> {
  const parsed = BridgeReportFeedbackRequestSchema.parse(options.rawBody)
  if (options.urlProjectId && parsed.projectId && parsed.projectId !== options.urlProjectId) {
    throw new HttpError(
      400,
      'project_id_mismatch',
      `Body projectId (${parsed.projectId}) does not match URL projectId (${options.urlProjectId})`,
    )
  }
  const projectId = options.urlProjectId ?? parsed.projectId ?? null
  const result = await insertSanitizedFeedback(pool, {
    projectId,
    subject: options.subject ?? options.agentId ?? null,
    actorRole: 'agent',
    source: parsed.source,
    category: parsed.category,
    severity: parsed.severity,
    rating: null,
    trigger: null,
    summary: parsed.summary,
    suggestedFix: parsed.suggestedFix ?? null,
    comment: null,
    context: parsed.context,
    idempotencyKey: parsed.idempotencyKey ?? null,
    eventsBus: options.eventsBus,
  })
  return {
    ...result,
    silent: parsed.silent,
    projectId,
  }
}

export async function createExperienceRating(
  pool: Pool,
  options: {
    subject: string
    rawBody: unknown
    eventsBus?: EventEmitter
  },
): Promise<{ feedback: FeedbackRecord; deduplicated: boolean }> {
  const parsed = CustomerExperienceRatingRequestSchema.parse(options.rawBody)
  const category: FeedbackCategory = parsed.rating >= 4 ? 'praise' : 'ux_friction'
  const severity: FeedbackSeverity =
    parsed.rating >= 4 ? 'low' : parsed.rating === 3 ? 'medium' : 'high'

  return insertSanitizedFeedback(pool, {
    projectId: parsed.projectId ?? null,
    subject: options.subject,
    actorRole: 'customer',
    source: 'rating_inline',
    category,
    severity,
    rating: parsed.rating,
    trigger: parsed.trigger ?? null,
    summary: `体验评分 ${parsed.rating}/5`,
    suggestedFix: null,
    comment: parsed.comment ?? null,
    context: {},
    idempotencyKey: parsed.idempotencyKey ?? null,
    eventsBus: options.eventsBus,
  })
}

export async function createCustomerFeedback(
  pool: Pool,
  options: {
    subject: string
    rawBody: unknown
    eventsBus?: EventEmitter
  },
): Promise<{ feedback: FeedbackRecord; deduplicated: boolean }> {
  const parsed = CustomerFeedbackRequestSchema.parse(options.rawBody)
  return insertSanitizedFeedback(pool, {
    projectId: parsed.projectId ?? null,
    subject: options.subject,
    actorRole: 'customer',
    source: 'user_explicit',
    category: parsed.category,
    severity: parsed.severity,
    rating: parsed.rating ?? null,
    trigger: null,
    summary: parsed.summary,
    suggestedFix: parsed.suggestedFix ?? null,
    comment: parsed.comment ?? null,
    context: parsed.context,
    idempotencyKey: parsed.idempotencyKey ?? null,
    eventsBus: options.eventsBus,
  })
}

export function parseFeedbackInboxQuery(url: URL): FeedbackInboxQuery {
  const query: FeedbackInboxQuery = {}

  const rawLimit = url.searchParams.get('limit')?.trim()
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit)
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new HttpError(400, 'invalid_query', 'limit must be an integer between 1 and 200')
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

  const rawCategory = url.searchParams.get('category')?.trim()
  if (rawCategory) {
    const parsed = FeedbackCategorySchema.safeParse(rawCategory)
    if (!parsed.success) {
      throw new HttpError(400, 'invalid_query', `Invalid category: ${rawCategory}`)
    }
    query.category = parsed.data
  }

  const rawSource = url.searchParams.get('source')?.trim()
  if (rawSource) {
    const parsed = FeedbackSourceSchema.safeParse(rawSource)
    if (!parsed.success) {
      throw new HttpError(400, 'invalid_query', `Invalid source: ${rawSource}`)
    }
    query.source = parsed.data
  }

  const rawSeverity = url.searchParams.get('severity')?.trim()
  if (rawSeverity) {
    const parsed = FeedbackSeveritySchema.safeParse(rawSeverity)
    if (!parsed.success) {
      throw new HttpError(400, 'invalid_query', `Invalid severity: ${rawSeverity}`)
    }
    query.severity = parsed.data
  }

  const rawProjectId = url.searchParams.get('projectId')?.trim()
  if (rawProjectId) {
    query.projectId = rawProjectId.slice(0, 128)
  }

  const rawMinRating = url.searchParams.get('minRating')?.trim()
  if (rawMinRating !== undefined && rawMinRating !== '') {
    const n = Number(rawMinRating)
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw new HttpError(400, 'invalid_query', 'minRating must be an integer between 1 and 5')
    }
    query.minRating = n
  }

  const rawMaxRating = url.searchParams.get('maxRating')?.trim()
  if (rawMaxRating !== undefined && rawMaxRating !== '') {
    const n = Number(rawMaxRating)
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw new HttpError(400, 'invalid_query', 'maxRating must be an integer between 1 and 5')
    }
    query.maxRating = n
  }

  if (
    query.minRating !== undefined &&
    query.maxRating !== undefined &&
    query.minRating > query.maxRating
  ) {
    throw new HttpError(400, 'invalid_query', 'minRating cannot exceed maxRating')
  }

  const rawSince = url.searchParams.get('since')?.trim()
  if (rawSince) {
    const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
    const parsedMs = Date.parse(rawSince)
    if (!isoRe.test(rawSince) || Number.isNaN(parsedMs)) {
      throw new HttpError(400, 'invalid_query', 'since must be a valid ISO-8601 timestamp')
    }
    query.since = new Date(parsedMs).toISOString()
  }

  return query
}

export async function listFeedbackInbox(
  pool: Pool,
  query: FeedbackInboxQuery = {},
): Promise<FeedbackInboxResponse> {
  await ensureFeedbackSchema(pool)

  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))
  const offset = Math.max(0, Math.floor(query.offset ?? 0))

  const conditions: string[] = []
  const params: unknown[] = []
  const pushParam = (val: unknown): string => {
    params.push(val)
    return `$${params.length}`
  }

  if (query.category) conditions.push(`category = ${pushParam(query.category)}`)
  if (query.source) conditions.push(`source = ${pushParam(query.source)}`)
  if (query.severity) conditions.push(`severity = ${pushParam(query.severity)}`)
  if (query.projectId) conditions.push(`project_id = ${pushParam(query.projectId)}`)
  if (query.minRating !== undefined) conditions.push(`rating >= ${pushParam(query.minRating)}`)
  if (query.maxRating !== undefined) conditions.push(`rating <= ${pushParam(query.maxRating)}`)
  if (query.since) conditions.push(`created_at > ${pushParam(query.since)}::timestamptz`)

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

  const [aggRes, scoreRes, catRes, srcRes, sevRes, itemsRes] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS total_count,
              COUNT(rating)::int AS rating_count,
              AVG(rating)::double precision AS avg_rating
       FROM platform_feedback
       ${whereClause}`,
      params,
    ),
    pool.query(
      `SELECT rating, COUNT(*)::int AS cnt
       FROM platform_feedback
       ${whereClause ? `${whereClause} AND rating IS NOT NULL` : 'WHERE rating IS NOT NULL'}
       GROUP BY rating`,
      params,
    ),
    pool.query(
      `SELECT category, COUNT(*)::int AS cnt
       FROM platform_feedback
       ${whereClause}
       GROUP BY category`,
      params,
    ),
    pool.query(
      `SELECT source, COUNT(*)::int AS cnt
       FROM platform_feedback
       ${whereClause}
       GROUP BY source`,
      params,
    ),
    pool.query(
      `SELECT severity, COUNT(*)::int AS cnt
       FROM platform_feedback
       ${whereClause}
       GROUP BY severity`,
      params,
    ),
    pool.query(
      `SELECT *
       FROM platform_feedback
       ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit + 1, offset],
    ),
  ])

  const totalCount = Number(aggRes.rows[0]?.total_count ?? 0)
  const ratingCount = Number(aggRes.rows[0]?.rating_count ?? 0)
  const rawAvg = aggRes.rows[0]?.avg_rating
  const averageRating =
    ratingCount > 0 && rawAvg !== null && rawAvg !== undefined && Number.isFinite(Number(rawAvg))
      ? Number(Number(rawAvg).toFixed(2))
      : null

  const byScore: Record<'1' | '2' | '3' | '4' | '5', number> = {
    '1': 0,
    '2': 0,
    '3': 0,
    '4': 0,
    '5': 0,
  }
  for (const r of scoreRes.rows) {
    const key = String(r.rating) as '1' | '2' | '3' | '4' | '5'
    if (key in byScore) byScore[key] = Number(r.cnt ?? 0)
  }

  const byCategory: Record<FeedbackCategory, number> = {
    ux_friction: 0,
    feature_request: 0,
    bug: 0,
    tool_gap: 0,
    praise: 0,
  }
  for (const r of catRes.rows) {
    const key = String(r.category) as FeedbackCategory
    if (key in byCategory) byCategory[key] = Number(r.cnt ?? 0)
  }

  const bySource: Record<FeedbackSource, number> = {
    user_explicit: 0,
    agent_observed: 0,
    rating_inline: 0,
  }
  for (const r of srcRes.rows) {
    const key = String(r.source) as FeedbackSource
    if (key in bySource) bySource[key] = Number(r.cnt ?? 0)
  }

  const bySeverity: Record<FeedbackSeverity, number> = {
    blocker: 0,
    high: 0,
    medium: 0,
    low: 0,
  }
  for (const r of sevRes.rows) {
    const key = String(r.severity) as FeedbackSeverity
    if (key in bySeverity) bySeverity[key] = Number(r.cnt ?? 0)
  }

  const hasMore = itemsRes.rows.length > limit
  const pageRows = hasMore ? itemsRes.rows.slice(0, limit) : itemsRes.rows

  return {
    summary: {
      totalCount,
      ratingCount,
      averageRating,
      byScore,
      byCategory,
      bySource,
      bySeverity,
    },
    items: pageRows.map(mapFeedbackRow),
    pagination: {
      limit,
      offset,
      hasMore,
    },
  }
}

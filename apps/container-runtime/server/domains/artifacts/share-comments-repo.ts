// Preview/Share Public Feedback Inbox repository (`share_feedback_comments`).
// - Public read/submit on read-only share links (`/api/public/v1/shares/:token/comments`) with
//   passcode verification, bounded sliding-window rate limiting, and anti-prompt-injection sanitization.
// - Lands cleanly into Space Inbox + `platform_signals` / `mesh_deliveries` with default
//   `wakeup_policy: 'passive_index'` (configurable per space to `'when_idle'`).
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  CreatePublicShareCommentResponseSchema,
  CreateShareCommentRequestSchema,
  ProjectShareCommentSchema,
  ProjectShareCommentsListResponseSchema,
  PublicShareCommentSchema,
  PublicShareCommentsListResponseSchema,
  ShareCommentStatusSchema,
  ShareCommentTargetSchema,
  ShareCommentWakeupPolicySchema,
  UpdateShareCommentSettingsRequestSchema,
  UpdateShareCommentStatusRequestSchema,
  formatEndpointUri,
  type CreatePublicShareCommentResponse,
  type ProjectShareComment,
  type ProjectShareCommentsListResponse,
  type PublicShareComment,
  type PublicShareCommentsListResponse,
  type ShareCommentStatus,
  type ShareCommentTarget,
  type ShareCommentWakeupPolicy,
  type SpacePreviewFeedbackSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import {
  emitPlatformSignalLive,
  ensureSignalBusSchema,
  insertPlatformSignalTx,
} from '../signals/platform-signals-repo.ts'
import {
  isShareUnlocked,
  resolveActivePublicShareByToken,
  resolvePublicEntries,
} from './artifact-shares-public.ts'
import type { ArtifactsDomain } from './artifacts-repo.ts'
import { ensureShareCommentsSchema } from './share-comments-schema.ts'

// ---- Bounded Sliding-Window Public Comment Rate Limiter --------------------------------------------------

const RATE_WINDOW_MS = 60_000
const DEFAULT_PER_IP_SHARE_LIMIT = 15
const DEFAULT_PER_SHARE_LIMIT = 60
const MAX_TRACKED_KEYS = 2_000

export class ShareCommentRateLimiter {
  private readonly ipShareWindows = new Map<string, number[]>()
  private readonly shareWindows = new Map<string, number[]>()

  private checkAndRecord(
    store: Map<string, number[]>,
    key: string,
    limit: number,
    nowMs: number,
  ): { ok: true; timestamps: number[] } | { ok: false; retryAfterSeconds: number } {
    const cutoff = nowMs - RATE_WINDOW_MS
    if (store.size >= MAX_TRACKED_KEYS && !store.has(key)) {
      for (const [k, arr] of store.entries()) {
        if (arr.length === 0 || arr[arr.length - 1]! <= cutoff) {
          store.delete(k)
        }
      }
      while (store.size >= MAX_TRACKED_KEYS) {
        const oldestKey = store.keys().next().value
        if (oldestKey === undefined) break
        store.delete(oldestKey)
      }
    }
    const recent = (store.get(key) ?? []).filter((ts) => ts > cutoff)
    if (recent.length >= limit) {
      const oldest = recent[0] ?? nowMs
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - nowMs) / 1_000))
      store.set(key, recent)
      return { ok: false, retryAfterSeconds }
    }
    return { ok: true, timestamps: recent }
  }

  consumeOrThrow(
    clientIp: string,
    shareId: string,
    options: { perIpShareLimit?: number; perShareLimit?: number; nowMs?: number } = {},
  ): void {
    const nowMs = options.nowMs ?? Date.now()
    const perIpShare = Math.max(1, Math.floor(options.perIpShareLimit ?? DEFAULT_PER_IP_SHARE_LIMIT))
    const perShare = Math.max(perIpShare, Math.floor(options.perShareLimit ?? DEFAULT_PER_SHARE_LIMIT))
    const ipKey = `${clientIp || 'unknown'}\0${shareId}`

    const ipRes = this.checkAndRecord(this.ipShareWindows, ipKey, perIpShare, nowMs)
    if (!ipRes.ok) {
      throw new HttpError(
        429,
        'share_comment_rate_limited',
        '反馈提交过于频繁，请稍后再试',
        { retryAfterSeconds: ipRes.retryAfterSeconds },
      )
    }
    const shareRes = this.checkAndRecord(this.shareWindows, shareId, perShare, nowMs)
    if (!shareRes.ok) {
      throw new HttpError(
        429,
        'share_comment_rate_limited',
        '当前分享页面反馈较多，请稍后再试',
        { retryAfterSeconds: shareRes.retryAfterSeconds },
      )
    }
    ipRes.timestamps.push(nowMs)
    shareRes.timestamps.push(nowMs)
    this.ipShareWindows.delete(ipKey)
    this.ipShareWindows.set(ipKey, ipRes.timestamps)
    this.shareWindows.delete(shareId)
    this.shareWindows.set(shareId, shareRes.timestamps)
  }

  reset(): void {
    this.ipShareWindows.clear()
    this.shareWindows.clear()
  }
}

const poolLimiters = new WeakMap<Pool, ShareCommentRateLimiter>()

export function getShareCommentRateLimiter(pool: Pool): ShareCommentRateLimiter {
  let limiter = poolLimiters.get(pool)
  if (!limiter) {
    limiter = new ShareCommentRateLimiter()
    poolLimiters.set(pool, limiter)
  }
  return limiter
}

// ---- Sanitization & Mapping Helpers ----------------------------------------------------------------------

function sanitizeTarget(
  rawTarget: ShareCommentTarget | undefined,
): { target: ShareCommentTarget | null; scrubbed: boolean } {
  if (!rawTarget) return { target: null, scrubbed: false }
  let scrubbed = false
  const out: ShareCommentTarget = {}

  if (rawTarget.selector !== undefined) {
    const res = sanitizeFeedbackText(rawTarget.selector, { maxChars: 240 })
    if (res.scrubbed) scrubbed = true
    if (res.text) out.selector = res.text
  }
  if (rawTarget.pageRef !== undefined) {
    const res = sanitizeFeedbackText(rawTarget.pageRef, { maxChars: 160 })
    if (res.scrubbed) scrubbed = true
    if (res.text) out.pageRef = res.text
  }
  if (rawTarget.quote !== undefined) {
    const res = sanitizeFeedbackText(rawTarget.quote, { maxChars: 240 })
    if (res.scrubbed) scrubbed = true
    if (res.text) out.quote = res.text
  }
  if (rawTarget.artifactId !== undefined) out.artifactId = rawTarget.artifactId
  if (rawTarget.x !== undefined) out.x = Math.round(rawTarget.x * 100) / 100
  if (rawTarget.y !== undefined) out.y = Math.round(rawTarget.y * 100) / 100
  if (rawTarget.xPct !== undefined) out.xPct = Math.round(rawTarget.xPct * 100) / 100
  if (rawTarget.yPct !== undefined) out.yPct = Math.round(rawTarget.yPct * 100) / 100
  if (rawTarget.viewportWidth !== undefined) out.viewportWidth = rawTarget.viewportWidth
  if (rawTarget.viewportHeight !== undefined) out.viewportHeight = rawTarget.viewportHeight

  return {
    target: Object.keys(out).length > 0 ? ShareCommentTargetSchema.parse(out) : null,
    scrubbed,
  }
}

function parseStoredTarget(raw: unknown): ShareCommentTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (Object.keys(raw as Record<string, unknown>).length === 0) return null
  const parsed = ShareCommentTargetSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function mapPublicCommentRow(row: Record<string, unknown>): PublicShareComment {
  return PublicShareCommentSchema.parse({
    id: String(row.id),
    artifactId: row.artifact_id ? String(row.artifact_id) : null,
    authorLabel: String(row.author_label),
    text: String(row.body),
    target: parseStoredTarget(row.target_json),
    status: String(row.status) as ShareCommentStatus,
    createdAt: toIso(row.created_at),
    resolvedAt: toIsoOrNull(row.resolved_at),
  })
}

function mapOwnerCommentRow(row: Record<string, unknown>): ProjectShareComment {
  return ProjectShareCommentSchema.parse({
    id: String(row.id),
    shareId: String(row.share_id),
    shareTitle: String(row.share_title ?? ''),
    projectId: String(row.project_id),
    artifactId: row.artifact_id ? String(row.artifact_id) : null,
    authorLabel: String(row.author_label),
    text: String(row.body),
    target: parseStoredTarget(row.target_json),
    status: String(row.status) as ShareCommentStatus,
    signalId: row.signal_id ? String(row.signal_id) : null,
    scrubApplied: Boolean(row.scrub_applied),
    createdAt: toIso(row.created_at),
    resolvedAt: toIsoOrNull(row.resolved_at),
  })
}

async function resolveSpaceWakeupPolicy(
  pool: Pool,
  projectId: string,
): Promise<ShareCommentWakeupPolicy> {
  const res = await pool.query(
    `SELECT wakeup_policy FROM project_preview_feedback_settings WHERE project_id = $1 LIMIT 1`,
    [projectId],
  )
  const raw = res.rows[0]?.wakeup_policy
  const parsed = ShareCommentWakeupPolicySchema.safeParse(raw)
  return parsed.success ? parsed.data : 'passive_index'
}

// ---- Public Share Comments Read & Submit -----------------------------------------------------------------

export async function listPublicShareCommentsQuery(
  ctx: StoreDomainContext,
  rawToken: string,
  options: { accessToken?: string | null; sessionSecret: string },
): Promise<PublicShareCommentsListResponse> {
  await ensureShareCommentsSchema(ctx.pool)
  const share = await resolveActivePublicShareByToken(ctx, rawToken)
  if (!isShareUnlocked(share, options.accessToken, options.sessionSecret)) {
    throw new HttpError(403, 'passcode_required', '该分享链接受访问密码保护，请先验证密码')
  }

  const { rows } = await ctx.pool.query(
    `SELECT id, artifact_id, author_label, body, target_json, status, created_at, resolved_at
     FROM share_feedback_comments
     WHERE share_id = $1 AND status <> 'dismissed'
     ORDER BY created_at ASC`,
    [share.shareId],
  )
  const comments = rows.map(mapPublicCommentRow)
  const openCount = comments.filter((c) => c.status === 'open').length

  return PublicShareCommentsListResponseSchema.parse({
    comments,
    openCount,
    totalCount: comments.length,
  })
}

export async function createPublicShareCommentQuery(
  ctx: StoreDomainContext,
  artifacts: ArtifactsDomain,
  rawToken: string,
  rawBody: unknown,
  options: {
    clientIp: string
    accessToken?: string | null
    sessionSecret: string
    perIpShareLimit?: number
    perShareLimit?: number
  },
): Promise<CreatePublicShareCommentResponse> {
  await ensureShareCommentsSchema(ctx.pool)
  const share = await resolveActivePublicShareByToken(ctx, rawToken)
  if (!isShareUnlocked(share, options.accessToken, options.sessionSecret)) {
    throw new HttpError(403, 'passcode_required', '该分享链接受访问密码保护，请先验证密码')
  }

  getShareCommentRateLimiter(ctx.pool).consumeOrThrow(options.clientIp, share.shareId, {
    perIpShareLimit: options.perIpShareLimit,
    perShareLimit: options.perShareLimit,
  })

  const parsed = CreateShareCommentRequestSchema.parse(rawBody ?? {})
  const entries = await resolvePublicEntries(ctx, artifacts.getConfig(), share)

  const requestedArtifactId = parsed.artifactId ?? parsed.target?.artifactId ?? null
  let resolvedArtifactId: string | null = null
  if (requestedArtifactId) {
    const matched = entries.find((e) => e.artifactId === requestedArtifactId)
    if (!matched) {
      throw new HttpError(404, 'artifact_not_in_share', '指定的制品不在当前分享范围内')
    }
    resolvedArtifactId = matched.artifactId
  } else if (share.scope === 'single_artifact' && entries[0]) {
    resolvedArtifactId = entries[0].artifactId
  }

  const authorRes = sanitizeFeedbackText(parsed.authorLabel, { maxChars: 64 })
  const cleanAuthorLabel = authorRes.text || '访客审阅人'
  const textRes = sanitizeFeedbackText(parsed.text, { maxChars: 2000, preserveNewlines: true })
  if (!textRes.text) {
    throw new HttpError(400, 'invalid_comment', '反馈内容为空或包含不允许的内容，请重新输入')
  }
  const targetRes = sanitizeTarget(
    parsed.target
      ? {
          ...parsed.target,
          ...(resolvedArtifactId ? { artifactId: resolvedArtifactId } : {}),
        }
      : undefined,
  )
  const scrubApplied = Boolean(authorRes.scrubbed || textRes.scrubbed || targetRes.scrubbed)
  const wakeupPolicy = await resolveSpaceWakeupPolicy(ctx.pool, share.projectId)
  const commentId = `scmt_${randomUUID().replace(/-/g, '').slice(0, 12)}`

  // Emit signal into platform_signals (+ mesh_deliveries) with default `passive_index`
  // (or space-configured `when_idle`) so 10 external reviewers batch cleanly without spamming AI turns.
  let signalId: string | null = null
  try {
    const fromUri = formatEndpointUri({
      kind: 'external_source',
      tenantSubject: share.subject,
      sourceKind: 'webhook',
      endpointId: share.shareId,
    })
    const toUri = formatEndpointUri({
      kind: 'project_agent',
      projectId: share.projectId,
      role: 'frontdesk',
    })
    const meshRes = await sendMeshMessage(
      ctx.pool,
      {
        fromUri,
        toUri,
        topic: 'external.ingest.batch',
        severity: 'info',
        title: `预览分享收到新反馈（${cleanAuthorLabel}）`,
        summary: `分享页「${share.title || share.projectTitle}」收到 1 条外部评审反馈`,
        payload: {
          sourceKind: 'preview_share',
          shareId: share.shareId,
          commentId,
          artifactId: resolvedArtifactId,
          authorLabel: cleanAuthorLabel,
          hasTarget: Boolean(targetRes.target),
          itemCount: 1,
        },
        wakeupPolicy,
        idempotencyKey: `preview_comment:${commentId}`,
      },
      {
        caller: { kind: 'internal', actorId: `preview_share:${share.shareId}` },
        eventsBus: ctx.eventsBus,
        bypassRateLimit: true,
      },
    )
    signalId = meshRes.signal.id
  } catch {
    // Fallback to direct platform_signals insert if tenant subject contains non-URI characters
    await ensureSignalBusSchema(ctx.pool)
    const fallbackSig = await withTransaction(ctx.pool, async (client) => {
      const inserted = await insertPlatformSignalTx(client, {
        topic: 'external.ingest.batch',
        severity: 'info',
        source: 'webhook_intake',
        projectId: share.projectId,
        subject: share.subject,
        actorRole: 'system',
        actorId: `preview_share:${share.shareId}`,
        title: `预览分享收到新反馈（${cleanAuthorLabel}）`,
        summary: `分享页「${share.title || share.projectTitle}」收到 1 条外部评审反馈`,
        payload: {
          sourceKind: 'preview_share',
          shareId: share.shareId,
          commentId,
          artifactId: resolvedArtifactId,
          authorLabel: cleanAuthorLabel,
          hasTarget: Boolean(targetRes.target),
          wakeupPolicy,
        },
        idempotencyKey: `preview_comment:${commentId}`,
        preScrubbed: scrubApplied,
      })
      await client
        .query(
          `UPDATE platform_signals
           SET wakeup_policy = $2, trust_level = 'untrusted_external'
           WHERE id = $1`,
          [inserted.signal.id, wakeupPolicy],
        )
        .catch(() => {})
      return inserted.signal
    })
    emitPlatformSignalLive(ctx.pool, fallbackSig, ctx.eventsBus)
    signalId = fallbackSig.id
  }

  const { rows } = await ctx.pool.query(
    `INSERT INTO share_feedback_comments (
       id, share_id, project_id, artifact_id, author_label, body,
       target_json, status, signal_id, scrub_applied, created_at, resolved_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7::jsonb, 'open', $8, $9, NOW(), NULL
     )
     RETURNING *`,
    [
      commentId,
      share.shareId,
      share.projectId,
      resolvedArtifactId,
      cleanAuthorLabel,
      textRes.text,
      JSON.stringify(targetRes.target ?? {}),
      signalId,
      scrubApplied,
    ],
  )

  const comment = mapPublicCommentRow(rows[0]!)
  return CreatePublicShareCommentResponseSchema.parse({ comment })
}

// ---- Authenticated Space Owner Inbox Queries -------------------------------------------------------------

export async function listProjectShareCommentsQuery(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  query: { status?: string | null; shareId?: string | null } = {},
): Promise<ProjectShareCommentsListResponse> {
  await ensureShareCommentsSchema(ctx.pool)
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)

  const params: unknown[] = [project.id]
  const clauses: string[] = ['c.project_id = $1']
  const rawStatus = query.status?.trim().toLowerCase()
  if (rawStatus && rawStatus !== 'all') {
    const parsedStatus = ShareCommentStatusSchema.parse(rawStatus)
    params.push(parsedStatus)
    clauses.push(`c.status = $${params.length}`)
  }
  const rawShareId = query.shareId?.trim()
  if (rawShareId) {
    params.push(rawShareId)
    clauses.push(`c.share_id = $${params.length}`)
  }

  const [listRes, countsRes, wakeupPolicy] = await Promise.all([
    ctx.pool.query(
      `SELECT c.*, COALESCE(s.title, '') AS share_title
       FROM share_feedback_comments c
       LEFT JOIN artifact_share_links s ON s.id = c.share_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY c.created_at DESC
       LIMIT 200`,
      params,
    ),
    ctx.pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'open')::int AS open_count,
         COUNT(*) FILTER (WHERE status <> 'dismissed')::int AS total_count
       FROM share_feedback_comments
       WHERE project_id = $1`,
      [project.id],
    ),
    resolveSpaceWakeupPolicy(ctx.pool, project.id),
  ])

  return ProjectShareCommentsListResponseSchema.parse({
    projectId: project.id,
    wakeupPolicy,
    openCount: Number(countsRes.rows[0]?.open_count ?? 0),
    totalCount: Number(countsRes.rows[0]?.total_count ?? 0),
    comments: listRes.rows.map(mapOwnerCommentRow),
  })
}

export async function updateProjectShareCommentSettingsQuery(
  ctx: StoreDomainContext,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{ projectId: string; wakeupPolicy: ShareCommentWakeupPolicy }> {
  await ensureShareCommentsSchema(ctx.pool)
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const body = UpdateShareCommentSettingsRequestSchema.parse(rawBody ?? {})

  await ctx.pool.query(
    `INSERT INTO project_preview_feedback_settings (project_id, wakeup_policy, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (project_id) DO UPDATE
     SET wakeup_policy = EXCLUDED.wakeup_policy, updated_at = NOW()`,
    [project.id, body.wakeupPolicy],
  )
  return { projectId: project.id, wakeupPolicy: body.wakeupPolicy }
}

export async function updateProjectShareCommentStatusQuery(
  ctx: StoreDomainContext,
  projectId: string,
  commentId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{ comment: ProjectShareComment }> {
  await ensureShareCommentsSchema(ctx.pool)
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)
  const body = UpdateShareCommentStatusRequestSchema.parse(rawBody ?? {})

  const { rows } = await ctx.pool.query(
    `UPDATE share_feedback_comments c
     SET status = $3,
         resolved_at = CASE WHEN $3 = 'resolved' THEN COALESCE(c.resolved_at, NOW()) ELSE NULL END
     FROM artifact_share_links s
     WHERE c.id = $1 AND c.project_id = $2 AND s.id = c.share_id
     RETURNING c.*, COALESCE(s.title, '') AS share_title`,
    [commentId, project.id, body.status],
  )
  if (!rows[0]) {
    throw new HttpError(404, 'share_comment_not_found', `Share comment not found: ${commentId}`)
  }
  return { comment: mapOwnerCommentRow(rows[0]) }
}

export async function getProjectShareCommentsSummaryQuery(
  pool: Pool,
  projectId: string,
): Promise<SpacePreviewFeedbackSummary> {
  await ensureShareCommentsSchema(pool)
  const [countsRes, wakeupPolicy] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'open')::int AS open_count,
         COUNT(*) FILTER (WHERE status <> 'dismissed')::int AS total_count
       FROM share_feedback_comments
       WHERE project_id = $1`,
      [projectId],
    ),
    resolveSpaceWakeupPolicy(pool, projectId),
  ])
  return {
    openCount: Number(countsRes.rows[0]?.open_count ?? 0),
    totalCount: Number(countsRes.rows[0]?.total_count ?? 0),
    wakeupPolicy,
  }
}

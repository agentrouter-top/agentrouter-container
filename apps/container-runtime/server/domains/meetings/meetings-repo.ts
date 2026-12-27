// Meeting Capture & Long-Audio Ingest Domain Repository (`MeetingsDomain`).
// Cohesive facade for cost estimate, session CRUD, speaker rename PR #96 in-place re-render
// (0 ASR cost), SSE emission, and delegation to `meetings-ingest.ts` & `meetings-handoff.ts`.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  CreateMeetingSessionRequestSchema,
  PatchMeetingSessionRequestSchema,
  resolveAudioIngestSubstrateConfig,
  type AudioIngestSubstrateConfig,
  type MeetingAsrPauseReason,
  type MeetingBookmark,
  type MeetingChunkSummary,
  type MeetingDiarizationMode,
  type MeetingEstimateResponse,
  type MeetingSegment,
  type MeetingSessionDetail,
  type MeetingSessionSummary,
  type MeetingSseChunkTranscribedPayload,
  type MeetingSseSessionFinalizedPayload,
  type MeetingSseSessionUpdatedPayload,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { DualPoolLeasesDomain } from '../billing/dual-pool-leases-repo.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'
import type { TreeCrudDomain } from '../spaces/tree-crud-repo.ts'
import {
  assertValidTargetDeliverableFileId,
  computeMeetingEstimatedCredits,
  logMeetingTelemetry,
  mapMeetingBookmark,
  mapMeetingChunkSummary,
  mapMeetingSessionSummary,
  mergeSpeakerMapPatch,
  parseChunkSegments,
  parseSpeakerMap,
  resolveEffectiveMeetingBillingLane,
} from './meetings-helpers.ts'
import {
  cancelMeetingSession,
  finalizeMeetingSession,
  handoffMeetingSession,
  retryMeetingSession,
  type MeetingHandoffMeshInput,
  type MeetingLifecycleHost,
} from './meetings-handoff.ts'
import {
  completeMeetingImportPresign,
  createMeetingBookmark,
  createMeetingImportPresign,
  deleteMeetingBookmark,
  ingestMeetingChunk,
  type MeetingIngestHost,
} from './meetings-ingest.ts'
import { ensureMeetingsSchema } from './meetings-schema.ts'
import { renderMeetingTranscriptMarkdown } from './transcript-markdown.ts'
import { applySpeakerMapToSegments } from './transcript-stitcher.ts'

export type { MeetingHandoffMeshInput }

const MAX_CONCURRENT_ACTIVE_JOBS_PER_SUBJECT = 3

export interface MeetingsDomainOptions {
  ctx: StoreDomainContext
  dualPoolLeases: DualPoolLeasesDomain
  treeCrud: TreeCrudDomain
  onPostCustomerMessage: (
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    input: {
      body: string
      format?: 'plain' | 'markdown'
      attachments?: Array<{
        fileId: string
        filename: string
        mimeType: string
        bytes: number
        kind?: 'file' | 'voice'
      }>
      meta?: Record<string, unknown>
      idempotencyKey?: string
    },
  ) => Promise<{ event: ProjectEvent; deduplicated: boolean }>
}

function defaultMeetingTitle(): string {
  const cn = new Date(Date.now() + 8 * 3600 * 1000)
  const mm = String(cn.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(cn.getUTCDate()).padStart(2, '0')
  const hh = String(cn.getUTCHours()).padStart(2, '0')
  const min = String(cn.getUTCMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min} 会议记录`
}

export class MeetingsDomain {
  private readonly ctx: StoreDomainContext
  private readonly dualPoolLeases: DualPoolLeasesDomain
  private readonly treeCrud: TreeCrudDomain
  private readonly postCustomerMessageFn: MeetingsDomainOptions['onPostCustomerMessage']
  private workerNudgeFn: (() => void) | null = null
  private meshHandoffEmitter: ((input: MeetingHandoffMeshInput) => Promise<void>) | null = null
  private readonly ingestHost: MeetingIngestHost
  private readonly lifecycleHost: MeetingLifecycleHost

  constructor(options: MeetingsDomainOptions) {
    this.ctx = options.ctx
    this.dualPoolLeases = options.dualPoolLeases
    this.treeCrud = options.treeCrud
    this.postCustomerMessageFn = options.onPostCustomerMessage

    this.ingestHost = {
      ctx: this.ctx,
      getConfig: () => this.getConfig(),
      assertProjectActive: (pid, acc) => this.assertProjectActiveForMeetings(pid, acc),
      loadSessionDetail: (pid, sid) => this.loadSessionDetailQuery(this.ctx.pool, pid, sid),
      emitSessionUpdated: (s) => this.emitSessionUpdated(s),
      emitChunkTranscribed: (p) => this.emitChunkTranscribed(p),
      releaseWorkerDispatchLease: async (pid, did) => {
        await this.dualPoolLeases.releaseWorkerDispatchLease(pid, did)
      },
      nudgeWorker: () => this.nudgeWorker(),
    }

    this.lifecycleHost = {
      ctx: this.ctx,
      dualPoolLeases: this.dualPoolLeases,
      getConfig: () => this.getConfig(),
      assertProjectActive: (pid, acc) => this.assertProjectActiveForMeetings(pid, acc),
      loadSessionDetail: (pid, sid) => this.loadSessionDetailQuery(this.ctx.pool, pid, sid),
      emitSessionUpdated: (s) => this.emitSessionUpdated(s),
      nudgeWorker: () => this.nudgeWorker(),
      postCustomerMessage: (pid, acc, name, inp) => this.postCustomerMessageFn(pid, acc, name, inp),
      emitMeshHandoff: async (inp) => {
        if (this.meshHandoffEmitter) await this.meshHandoffEmitter(inp)
      },
    }
  }

  setWorkerNudge(fn: (() => void) | null): void {
    this.workerNudgeFn = fn
  }

  setMeshHandoffEmitter(fn: ((input: MeetingHandoffMeshInput) => Promise<void>) | null): void {
    this.meshHandoffEmitter = fn
  }

  nudgeWorker(): void {
    try {
      this.workerNudgeFn?.()
    } catch {
      // fail-open
    }
  }

  getConfig(): AudioIngestSubstrateConfig {
    return resolveAudioIngestSubstrateConfig(this.ctx.container.audioIngest)
  }

  emitSessionUpdated(session: MeetingSessionSummary): void {
    const payload: MeetingSseSessionUpdatedPayload = { projectId: session.projectId, session }
    this.ctx.eventsBus.emit(`meeting_session_updated:${session.projectId}`, payload)
  }

  emitChunkTranscribed(payload: MeetingSseChunkTranscribedPayload): void {
    this.ctx.eventsBus.emit(`meeting_chunk_transcribed:${payload.projectId}`, payload)
  }

  emitSessionFinalized(payload: MeetingSseSessionFinalizedPayload): void {
    this.ctx.eventsBus.emit(`meeting_session_finalized:${payload.projectId}`, payload)
  }

  private async assertProjectActiveForMeetings(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<Project> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const stateRes = await this.ctx.pool.query(
      `SELECT purged_at, status FROM projects WHERE id = $1`,
      [project.id],
    )
    const row = stateRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    if (row.purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
    }
    if (row.status === 'cancelled' || project.status === 'cancelled') {
      throw new HttpError(409, 'project_closed', `Project ${project.id} is cancelled`)
    }
    return project
  }

  private async loadSessionDetailQuery(
    queryable: Pool | PoolClient,
    projectId: string,
    sessionId: string,
  ): Promise<MeetingSessionDetail | null> {
    const sRes = await queryable.query(
      `SELECT ms.*, sf.path AS transcript_path
       FROM meeting_sessions ms
       LEFT JOIN sandbox_files sf ON sf.id = ms.transcript_file_id AND sf.purged_at IS NULL AND sf.deleted_at IS NULL
       WHERE ms.id = $1 AND ms.project_id = $2
       LIMIT 1`,
      [sessionId, projectId],
    )
    const row = sRes.rows[0]
    if (!row) return null

    const summary = mapMeetingSessionSummary(row)
    const chunksRes = await queryable.query(
      `SELECT * FROM meeting_audio_chunks WHERE session_id = $1 ORDER BY seq ASC`,
      [sessionId],
    )
    const bookmarksRes = await queryable.query(
      `SELECT * FROM meeting_bookmarks WHERE session_id = $1 ORDER BY offset_ms ASC, created_at ASC`,
      [sessionId],
    )

    const chunks: MeetingChunkSummary[] = []
    const rawSegments: MeetingSegment[] = []
    for (const cRow of chunksRes.rows) {
      chunks.push(mapMeetingChunkSummary(cRow))
      rawSegments.push(...parseChunkSegments(cRow.segments_json))
    }
    const segments = applySpeakerMapToSegments(rawSegments, summary.speakerMap)
    const bookmarks: MeetingBookmark[] = bookmarksRes.rows.map(mapMeetingBookmark)
    return { ...summary, segments, bookmarks, chunks }
  }

  async getSessionDetailInternal(
    projectId: string,
    sessionId: string,
    queryable: Pool | PoolClient = this.ctx.pool,
  ): Promise<MeetingSessionDetail | null> {
    await ensureMeetingsSchema(this.ctx.pool)
    return this.loadSessionDetailQuery(queryable, projectId, sessionId)
  }

  async getEstimate(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    options: { asrEnabled: boolean; durationSec?: number; bytes?: number },
  ): Promise<MeetingEstimateResponse> {
    await ensureMeetingsSchema(this.ctx.pool)
    const project = await this.assertProjectActiveForMeetings(projectId, expectedAccess)
    const cfg = this.getConfig()
    const usageQuotaPolicy = this.ctx.getUsageQuotaPolicy()

    const estDurationSec =
      options.durationSec !== undefined && Number.isFinite(options.durationSec) && options.durationSec > 0
        ? Math.min(cfg.liveCapture.maxSessionDurationSec, Math.round(options.durationSec))
        : options.bytes !== undefined && Number.isFinite(options.bytes) && options.bytes > 0
          ? Math.min(
              cfg.liveCapture.maxSessionDurationSec,
              Math.max(60, Math.round(options.bytes / 16_000)),
            )
          : 3600

    const rates = computeMeetingEstimatedCredits({
      durationSec: estDurationSec,
      audioIngest: cfg,
      usageQuotaPolicy,
    })

    const laneQuota = project.usageSummary?.laneQuota
    let workerQuotaState: 'available' | 'reserve_only' | 'exhausted' = 'available'
    let maxAffordableMinutes: number | null = null

    if (project.deliveryReleaseMode !== 'manual_release' && laneQuota) {
      const effectiveLane = resolveEffectiveMeetingBillingLane(
        cfg.billing.lane,
        this.ctx.resolveLaneQuotaPolicy().policy,
      )
      const laneStatus = laneQuota.spendableByLane?.[effectiveLane]
      if (project.usageSummary?.blocked || laneQuota.workerQuotaState === 'exhausted') {
        workerQuotaState = 'exhausted'
        maxAffordableMinutes = 0
      } else if (
        laneStatus?.state === 'reserve_only' ||
        laneStatus?.state === 'daily_cap_reached' ||
        laneQuota.workerQuotaState === 'reserve_only'
      ) {
        workerQuotaState = 'reserve_only'
        maxAffordableMinutes = 0
      } else {
        const passMins = Math.floor(
          (laneStatus?.spendablePassTokens ?? 0) / Math.max(1, rates.rateTokensPerMin),
        )
        const incMins = Math.floor(
          (laneStatus?.spendableIncludedTokens ?? 0) / Math.max(1, rates.rateTokensPerMin),
        )
        const walletMins = Math.floor(
          (laneStatus?.spendableCredits ?? laneQuota.workerSpendableCredits) /
            Math.max(1, rates.estimatedCreditsPerMin),
        )
        if (
          usageQuotaPolicy?.overageMode === 'metered_overage' ||
          usageQuotaPolicy?.overageMode === 'hard_stop'
        ) {
          maxAffordableMinutes = Math.max(0, passMins + incMins + walletMins)
        }
      }
    }

    return {
      enabled: cfg.enabled && options.asrEnabled,
      asrConfigured: options.asrEnabled,
      rateTokensPerMin: rates.rateTokensPerMin,
      estimatedCreditsPerMin: rates.estimatedCreditsPerMin,
      estimatedYuanPerMin: rates.estimatedYuanPerMin,
      estimatedDurationSec: estDurationSec,
      estimatedTotalCredits: rates.estimatedTotalCredits,
      estimatedTotalYuan: rates.estimatedTotalYuan,
      workerQuotaState,
      maxAffordableMinutes,
      defaultBudgetCeilingCredits: cfg.billing.defaultSessionBudgetCredits,
      maxBudgetCeilingCredits: cfg.billing.maxSessionBudgetCredits,
      chunkDurationSec: cfg.liveCapture.chunkDurationSec,
      overlapSec: cfg.liveCapture.overlapSec,
      maxSessionDurationSec: cfg.liveCapture.maxSessionDurationSec,
      maxChunkBytes: cfg.liveCapture.maxChunkBytes,
      maxFileBytes: cfg.fileImport.maxFileBytes,
      maxDurationSecWithoutFfmpeg: cfg.fileImport.maxDurationSecWithoutFfmpeg,
      silenceAlertSeconds: cfg.liveCapture.silenceAlertSeconds,
      acceptedExtensions: [...cfg.fileImport.acceptedExtensions],
      supportsPresignedDirectUpload: this.ctx.storage.supportsPresignedDirectUpload,
    }
  }

  async listSessions(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    statusFilter: 'active' | 'completed' | 'all' = 'all',
  ): Promise<MeetingSessionSummary[]> {
    await ensureMeetingsSchema(this.ctx.pool)
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)

    let whereClause = `ms.project_id = $1`
    if (statusFilter === 'active') {
      whereClause += ` AND ms.status IN ('recording', 'paused', 'uploading', 'finalizing')`
    } else if (statusFilter === 'completed') {
      whereClause += ` AND ms.status IN ('completed', 'handed_off')`
    } else {
      whereClause += ` AND ms.status <> 'cancelled'`
    }

    const { rows } = await this.ctx.pool.query(
      `SELECT ms.*, sf.path AS transcript_path
       FROM meeting_sessions ms
       LEFT JOIN sandbox_files sf ON sf.id = ms.transcript_file_id AND sf.purged_at IS NULL AND sf.deleted_at IS NULL
       WHERE ${whereClause}
       ORDER BY ms.created_at DESC
       LIMIT 100`,
      [project.id],
    )
    return rows.map((r) => mapMeetingSessionSummary(r))
  }

  async getSessionDetail(
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<MeetingSessionDetail> {
    await ensureMeetingsSchema(this.ctx.pool)
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const detail = await this.loadSessionDetailQuery(this.ctx.pool, project.id, sessionId)
    if (!detail) {
      throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
    }
    return detail
  }

  async createSession(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    options: { asrEnabled: boolean },
  ): Promise<{ session: MeetingSessionDetail }> {
    await ensureMeetingsSchema(this.ctx.pool)
    const body = CreateMeetingSessionRequestSchema.parse(rawBody ?? {})
    const cfg = this.getConfig()
    if (!cfg.enabled) {
      throw new HttpError(403, 'meeting_capture_disabled', '当前应用未启用会议录音与转写功能')
    }
    if (!options.asrEnabled) {
      throw new HttpError(503, 'asr_not_configured', '语音转写服务暂未启用，请稍后重试')
    }
    if (body.sourceKind === 'live_recording' && !cfg.liveCapture.enabled) {
      throw new HttpError(403, 'live_capture_disabled', '当前应用未启用现场录音')
    }
    if (body.sourceKind === 'file_import' && !cfg.fileImport.enabled) {
      throw new HttpError(403, 'file_import_disabled', '当前应用未启用音频导入')
    }

    const project = await this.assertProjectActiveForMeetings(projectId, expectedAccess)
    const sessionId = `mtg_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const initialStatus = body.sourceKind === 'live_recording' ? 'recording' : 'uploading'
    const diarizationMode: MeetingDiarizationMode =
      body.diarizationMode ??
      (body.sourceKind === 'live_recording' ? cfg.liveCapture.defaultDiarizationMode : 'global_pass')
    const budgetCeiling = Math.min(
      cfg.billing.maxSessionBudgetCredits,
      Math.max(100, body.budgetCeilingCredits ?? cfg.billing.defaultSessionBudgetCredits),
    )
    const title = body.title?.trim() || defaultMeetingTitle()
    const expectedDurationSec = body.expectedDurationSec ?? 0
    const rates = computeMeetingEstimatedCredits({
      durationSec: expectedDurationSec,
      audioIngest: cfg,
      usageQuotaPolicy: this.ctx.getUsageQuotaPolicy(),
    })

    await withTransaction(this.ctx.pool, async (client) => {
      await client.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [project.id])

      if (body.sourceKind === 'live_recording') {
        const activeLiveRes = await client.query(
          `SELECT * FROM meeting_sessions
           WHERE project_id = $1 AND source_kind = 'live_recording' AND status IN ('recording', 'paused')
           LIMIT 1`,
          [project.id],
        )
        if (activeLiveRes.rows[0]) {
          const existing = mapMeetingSessionSummary(activeLiveRes.rows[0])
          throw new HttpError(
            409,
            'active_live_meeting_exists',
            '当前项目已有正在进行的现场录音，请继续录音或先结束当前场次',
            { existingSessionId: existing.id, existingSession: existing },
          )
        }
      } else {
        const activeImportCountRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM meeting_sessions
           WHERE subject = $1 AND source_kind <> 'live_recording' AND status IN ('uploading', 'finalizing')`,
          [project.subject],
        )
        const activeCount = Number(activeImportCountRes.rows[0]?.cnt ?? 0)
        if (activeCount >= MAX_CONCURRENT_ACTIVE_JOBS_PER_SUBJECT) {
          throw new HttpError(
            429,
            'too_many_meeting_jobs',
            `同时最多处理 ${MAX_CONCURRENT_ACTIVE_JOBS_PER_SUBJECT} 个音频转写任务，请稍候完成后重试`,
            { activeJobs: activeCount, limit: MAX_CONCURRENT_ACTIVE_JOBS_PER_SUBJECT },
          )
        }
      }

      const targetDeliverableFileId = await assertValidTargetDeliverableFileId(
        client,
        project.id,
        body.targetDeliverableFileId,
      )

      await client.query(
        `INSERT INTO meeting_sessions (
           id, project_id, subject, source_kind, title, status, diarization_mode,
           source_filename, source_mime_type, target_deliverable_file_id,
           expected_duration_sec, budget_ceiling_credits, estimated_credits,
           auto_handoff_on_finalize, started_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10,
           $11, $12, $13,
           $14, NOW(), NOW(), NOW()
         )`,
        [
          sessionId,
          project.id,
          project.subject,
          body.sourceKind,
          title,
          initialStatus,
          diarizationMode,
          body.sourceFilename ?? null,
          body.sourceMimeType ?? null,
          targetDeliverableFileId,
          expectedDurationSec,
          budgetCeiling,
          rates.estimatedTotalCredits,
          body.autoHandoffOnFinalize ?? cfg.handoff.defaultAutoHandoffOnFinalize,
        ],
      )
    })

    // Acquire PR #94 soft-lease on gated lane (if reserve_only/exhausted, mark asr_paused_reason
    // while keeping zero-loss chunk capture open!)
    const { policy: lanePolicy } = this.ctx.resolveLaneQuotaPolicy()
    const effectiveLane = resolveEffectiveMeetingBillingLane(cfg.billing.lane, lanePolicy)
    const dispatchId = `mtg:${sessionId}`
    let asrPausedReason: MeetingAsrPauseReason | null = null
    let leaseDispatchId: string | null = null
    try {
      const lease = await this.dualPoolLeases.acquireWorkerDispatchLease(project.id, {
        dispatchId,
        lane: effectiveLane,
        estimatedCredits: Math.min(budgetCeiling, 200),
        estimatedTokens: 30_000,
        leaseTtlSeconds: 900,
      })
      if (lease.admitted && lease.decision?.allowed !== false) {
        leaseDispatchId = dispatchId
      } else if (lease.reason !== 'manual_release_mode') {
        if (lease.admitted) {
          await this.dualPoolLeases.releaseWorkerDispatchLease(project.id, dispatchId).catch(() => {})
        }
        asrPausedReason =
          lease.workerQuotaState === 'exhausted' || lease.decision?.state === 'exhausted'
            ? 'quota_exhausted'
            : 'reserve_only'
      }
    } catch {
      // Worker re-enforces lease strictly before every MOSS call
    }

    if (leaseDispatchId || asrPausedReason) {
      await this.ctx.pool.query(
        `UPDATE meeting_sessions
         SET lane_lease_dispatch_id = COALESCE($2, lane_lease_dispatch_id),
             asr_paused_reason = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [sessionId, leaseDispatchId, asrPausedReason],
      )
    }

    const detail = (await this.loadSessionDetailQuery(this.ctx.pool, project.id, sessionId))!
    this.emitSessionUpdated(detail)
    logMeetingTelemetry('meeting_session_created', {
      projectId: project.id,
      sessionId: detail.id,
      sourceKind: detail.sourceKind,
      diarizationMode: detail.diarizationMode,
      asrPausedReason: detail.asrPausedReason ?? 'none',
    })
    return { session: detail }
  }

  async patchSession(
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ session: MeetingSessionDetail; reRenderedTranscript: boolean }> {
    await ensureMeetingsSchema(this.ctx.pool)
    const body = PatchMeetingSessionRequestSchema.parse(rawBody ?? {})
    const cfg = this.getConfig()
    const project = await this.assertProjectActiveForMeetings(projectId, expectedAccess)

    let shouldReRender = false
    let shouldNudgeWorker = false

    await withTransaction(this.ctx.pool, async (client) => {
      const sRes = await client.query(
        `SELECT * FROM meeting_sessions WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [sessionId, project.id],
      )
      const row = sRes.rows[0]
      if (!row) {
        throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
      }
      const status = String(row.status)
      if (status === 'cancelled') {
        throw new HttpError(409, 'meeting_cancelled', 'Cancelled meeting session cannot be modified')
      }

      let nextStatus = status
      if (body.action === 'pause') {
        if (status !== 'recording' && status !== 'paused') {
          throw new HttpError(409, 'invalid_meeting_state', `Cannot pause meeting in state "${status}"`)
        }
        nextStatus = 'paused'
      } else if (body.action === 'resume') {
        if (status !== 'paused' && status !== 'recording') {
          throw new HttpError(409, 'invalid_meeting_state', `Cannot resume meeting in state "${status}"`)
        }
        nextStatus = 'recording'
      }

      const nextTitle = body.title?.trim() || String(row.title)
      const prevSpeakers = parseSpeakerMap(row.speaker_map_json)
      const nextSpeakers = body.speakerMap
        ? mergeSpeakerMapPatch(prevSpeakers, body.speakerMap)
        : prevSpeakers

      let nextBudget = Number(row.budget_ceiling_credits)
      let nextPausedReason = row.asr_paused_reason ? String(row.asr_paused_reason) : null
      if (body.budgetCeilingCredits !== undefined) {
        nextBudget = Math.min(cfg.billing.maxSessionBudgetCredits, Math.max(100, body.budgetCeilingCredits))
        if (nextPausedReason === 'budget_ceiling' && nextBudget > Number(row.charged_credits ?? 0)) {
          nextPausedReason = null
          await client.query(
            `UPDATE meeting_audio_chunks
             SET status = 'queued', next_attempt_at = NOW(), updated_at = NOW()
             WHERE session_id = $1 AND status = 'uploaded'`,
            [sessionId],
          )
          shouldNudgeWorker = true
        }
      }

      const nextTargetDeliverable =
        body.targetDeliverableFileId !== undefined
          ? await assertValidTargetDeliverableFileId(client, project.id, body.targetDeliverableFileId)
          : row.target_deliverable_file_id
            ? String(row.target_deliverable_file_id)
            : null

      await client.query(
        `UPDATE meeting_sessions
         SET title = $3,
             status = $4,
             speaker_map_json = $5::jsonb,
             budget_ceiling_credits = $6,
             asr_paused_reason = $7,
             target_deliverable_file_id = $8,
             updated_at = NOW()
         WHERE id = $1 AND project_id = $2`,
        [
          sessionId,
          project.id,
          nextTitle,
          nextStatus,
          JSON.stringify(nextSpeakers),
          nextBudget,
          nextPausedReason,
          nextTargetDeliverable,
        ],
      )

      if (
        row.transcript_file_id &&
        (body.speakerMap !== undefined || (body.title !== undefined && nextTitle !== String(row.title)))
      ) {
        shouldReRender = true
      }
    })

    let reRenderedTranscript = false
    if (shouldReRender) {
      const detailNow = await this.loadSessionDetailQuery(this.ctx.pool, project.id, sessionId)
      if (detailNow?.transcriptFileId) {
        const md = renderMeetingTranscriptMarkdown({
          title: detailNow.title,
          sourceKind: detailNow.sourceKind,
          startedAt: detailNow.startedAt,
          durationSeconds: detailNow.actualAudioSeconds,
          hasSourceAudio: Boolean(detailNow.audioFileId),
          speakerMap: detailNow.speakerMap,
          segments: detailNow.segments,
          bookmarks: detailNow.bookmarks,
        })
        const bytes = Buffer.from(md, 'utf8')
        async function* singleChunk() {
          yield bytes
        }
        await this.treeCrud.replaceFileStream({
          projectId: project.id,
          fileId: detailNow.transcriptFileId,
          expectedAccess,
          mimeType: 'text/markdown; charset=utf-8',
          versionNote: '更新会议发言人或标题（零转写消耗）',
          stream: singleChunk(),
          maxFileBytes: Math.max(bytes.byteLength + 1024, 10 * 1024 * 1024),
        })
        reRenderedTranscript = true
      }
    }

    const updated = (await this.loadSessionDetailQuery(this.ctx.pool, project.id, sessionId))!
    this.emitSessionUpdated(updated)
    if (shouldNudgeWorker) this.nudgeWorker()
    return { session: updated, reRenderedTranscript }
  }

  async pauseSessionForEntitlementCap(
    projectId: string,
    sessionId: string,
  ): Promise<MeetingSessionDetail | null> {
    await ensureMeetingsSchema(this.ctx.pool)
    await this.ctx.pool.query(
      `UPDATE meeting_sessions
       SET asr_paused_reason = 'entitlement_duration_cap',
           status = CASE WHEN status = 'recording' THEN 'paused' ELSE status END,
           updated_at = NOW()
       WHERE id = $1 AND project_id = $2`,
      [sessionId, projectId],
    )
    const updated = await this.loadSessionDetailQuery(this.ctx.pool, projectId, sessionId)
    if (updated) this.emitSessionUpdated(updated)
    return updated
  }

  // ---- Delegated Ingest, Bookmarks & Lifecycle Transitions ----------------------------------------------

  ingestChunk: (
    projectId: string,
    sessionId: string,
    seq: number,
    expectedAccess: string | ProjectAccessContext,
    input: Parameters<typeof ingestMeetingChunk>[5],
  ) => ReturnType<typeof ingestMeetingChunk> = (...args) =>
    ingestMeetingChunk(this.ingestHost, ...args)

  createImportPresign: (
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    options: { sessionSecret: string; expiresInSeconds?: number; maxProjectStorageBytes?: number },
  ) => ReturnType<typeof createMeetingImportPresign> = (...args) =>
    createMeetingImportPresign(this.ingestHost, ...args)

  completeImportPresign: (
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    options: { sessionSecret: string; maxProjectStorageBytes?: number; entitlementMaxMinutes?: number },
  ) => ReturnType<typeof completeMeetingImportPresign> = (...args) =>
    completeMeetingImportPresign(this.ingestHost, ...args)

  createBookmark: (
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ) => ReturnType<typeof createMeetingBookmark> = (...args) =>
    createMeetingBookmark(this.ingestHost, ...args)

  deleteBookmark: (
    projectId: string,
    sessionId: string,
    bookmarkId: string,
    expectedAccess: string | ProjectAccessContext,
  ) => ReturnType<typeof deleteMeetingBookmark> = (...args) =>
    deleteMeetingBookmark(this.ingestHost, ...args)

  finalizeSession: (
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ) => ReturnType<typeof finalizeMeetingSession> = (...args) =>
    finalizeMeetingSession(this.lifecycleHost, ...args)

  handoffSession: (
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
    actorName: string | null,
    rawBody: unknown,
  ) => ReturnType<typeof handoffMeetingSession> = (...args) =>
    handoffMeetingSession(this.lifecycleHost, ...args)

  retrySession: (
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    options?: { entitlementMaxMinutes?: number },
  ) => ReturnType<typeof retryMeetingSession> = (...args) =>
    retryMeetingSession(this.lifecycleHost, ...args)

  cancelSession: (
    projectId: string,
    sessionId: string,
    expectedAccess: string | ProjectAccessContext,
  ) => ReturnType<typeof cancelMeetingSession> = (...args) =>
    cancelMeetingSession(this.lifecycleHost, ...args)
}

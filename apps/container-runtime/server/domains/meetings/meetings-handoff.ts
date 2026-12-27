// Meeting Lifecycle Transitions: Finalize Trigger, Idempotent Frontdesk Handoff (+ PR #101 Mesh),
// Retry Failed/Budget-Paused Chunks, and Clean Cancel with Immediate Blob Purge.
import {
  FinalizeMeetingRequestSchema,
  HandoffMeetingRequestSchema,
  RetryMeetingRequestSchema,
  type AudioIngestSubstrateConfig,
  type MeetingSessionDetail,
  type MeetingSessionSummary,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { DualPoolLeasesDomain } from '../billing/dual-pool-leases-repo.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'
import {
  assertValidTargetDeliverableFileId,
  mapMeetingSessionSummary,
  querySessionCumulativeAudioSecondsTx,
} from './meetings-helpers.ts'
import { ensureMeetingsSchema } from './meetings-schema.ts'

export interface MeetingHandoffMeshInput {
  projectId: string
  subject: string
  sessionId: string
  transcriptFileId: string
  transcriptPath: string
  audioFileId: string | null
  durationSeconds: number
  speakerCount: number
  bookmarkCount: number
  targetDeliverableFileId: string | null
  handoffEventSeq: number
}

export interface MeetingLifecycleHost {
  readonly ctx: StoreDomainContext
  readonly dualPoolLeases: DualPoolLeasesDomain
  getConfig(): AudioIngestSubstrateConfig
  assertProjectActive(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<Project>
  loadSessionDetail(projectId: string, sessionId: string): Promise<MeetingSessionDetail | null>
  emitSessionUpdated(session: MeetingSessionSummary): void
  nudgeWorker(): void
  postCustomerMessage(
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
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }>
  emitMeshHandoff(input: MeetingHandoffMeshInput): Promise<void>
}

export async function finalizeMeetingSession(
  host: MeetingLifecycleHost,
  projectId: string,
  sessionId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<{ session: MeetingSessionDetail; alreadyFinalized: boolean }> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  const body = FinalizeMeetingRequestSchema.parse(rawBody ?? {})
  const project = await host.assertProjectActive(projectId, expectedAccess)

  let alreadyFinalized = false
  await withTransaction(ctx.pool, async (client) => {
    const sRes = await client.query(
      `SELECT * FROM meeting_sessions WHERE id = $1 AND project_id = $2 FOR UPDATE`,
      [sessionId, project.id],
    )
    const row = sRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
    }
    const status = String(row.status)
    if (status === 'completed' || status === 'handed_off') {
      alreadyFinalized = true
      return
    }
    if (status === 'cancelled') {
      throw new HttpError(409, 'meeting_cancelled', 'Cancelled meeting cannot be finalized')
    }

    const chunksRes = await client.query(
      `SELECT seq FROM meeting_audio_chunks WHERE session_id = $1 ORDER BY seq ASC`,
      [sessionId],
    )
    const receivedSet = new Set(chunksRes.rows.map((r) => Number(r.seq)))
    if (body.expectedChunkCount !== undefined && body.expectedChunkCount > 0) {
      const missingSeqs: number[] = []
      for (let i = 0; i < body.expectedChunkCount; i += 1) {
        if (!receivedSet.has(i)) missingSeqs.push(i)
      }
      if (missingSeqs.length > 0) {
        throw new HttpError(
          409,
          'missing_chunks',
          `仍有 ${missingSeqs.length} 段音频尚未上传完成，请稍候自动同步完成后整理`,
          {
            missingSeqs,
            missingChunks: missingSeqs,
            missing_chunks: missingSeqs,
            expectedChunkCount: body.expectedChunkCount,
            receivedChunkCount: receivedSet.size,
          },
        )
      }
    }

    const validatedTargetFileId =
      body.targetDeliverableFileId !== undefined
        ? await assertValidTargetDeliverableFileId(client, project.id, body.targetDeliverableFileId)
        : null

    await client.query(
      `UPDATE meeting_sessions
       SET status = 'finalizing',
           title = COALESCE($3, title),
           auto_handoff_on_finalize = COALESCE($4, auto_handoff_on_finalize),
           target_deliverable_file_id = COALESCE($5, target_deliverable_file_id),
           ended_at = COALESCE(ended_at, NOW()),
           updated_at = NOW()
       WHERE id = $1 AND project_id = $2`,
      [
        sessionId,
        project.id,
        body.title?.trim() || null,
        body.autoHandoff ?? null,
        validatedTargetFileId,
      ],
    )
  })

  const detail = (await host.loadSessionDetail(project.id, sessionId))!
  if (!alreadyFinalized) {
    host.emitSessionUpdated(detail)
    host.nudgeWorker()
  }
  return { session: detail, alreadyFinalized }
}

export async function handoffMeetingSession(
  host: MeetingLifecycleHost,
  projectId: string,
  sessionId: string,
  expectedAccess: string | ProjectAccessContext,
  actorName: string | null,
  rawBody: unknown,
): Promise<{
  session: MeetingSessionDetail
  event: ProjectEvent
  handoffEventSeq: number
  deduplicated: boolean
}> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  const body = HandoffMeetingRequestSchema.parse(rawBody ?? {})
  const project = await host.assertProjectActive(projectId, expectedAccess)

  const detail = await host.loadSessionDetail(project.id, sessionId)
  if (!detail) {
    throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
  }
  if (
    (detail.status !== 'completed' && detail.status !== 'handed_off') ||
    !detail.transcriptFileId
  ) {
    throw new HttpError(
      409,
      'meeting_not_finalized',
      '会议纪要尚在整理中，请等待归档完成后再交给助手提炼变更',
    )
  }

  const fileRes = await ctx.pool.query(
    `SELECT id, filename, path, mime_type, bytes FROM sandbox_files
     WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
    [detail.transcriptFileId, project.id],
  )
  const tf = fileRes.rows[0]
  if (!tf) {
    throw new HttpError(404, 'transcript_file_missing', 'Archived transcript file not found')
  }

  const validatedBodyTarget =
    body.targetDeliverableFileId !== undefined
      ? await assertValidTargetDeliverableFileId(ctx.pool, project.id, body.targetDeliverableFileId)
      : null
  let effectiveTargetFileId = validatedBodyTarget
  if (!effectiveTargetFileId && detail.targetDeliverableFileId) {
    const tCheck = await ctx.pool.query(
      `SELECT id FROM sandbox_files
       WHERE id = $1 AND project_id = $2 AND purged_at IS NULL AND deleted_at IS NULL`,
      [detail.targetDeliverableFileId, project.id],
    )
    if (tCheck.rows[0]) effectiveTargetFileId = String(tCheck.rows[0].id)
  }
  const speakerCount = Object.keys(detail.speakerMap).length
  const bookmarkCount = detail.bookmarks.length
  const customInstr = body.userInstruction?.trim()
  const messageBody = customInstr
    ? `已完成会议录音整理《${detail.title}》，请先通读归档纪要并结合以下要求提出需求变更建议卡片：${customInstr}`
    : `已完成会议录音整理《${detail.title}》，请通读归档的会议纪要，按「新增 / 修改 / 删减 / 明确排除 / 待确认」提炼需求变更建议卡片，待我确认后再修改正式交付文件。`

  const posted = await host.postCustomerMessage(project.id, expectedAccess, actorName, {
    body: messageBody,
    format: 'plain',
    attachments: [
      {
        fileId: String(tf.id),
        filename: String(tf.filename),
        mimeType: String(tf.mime_type),
        bytes: Number(tf.bytes ?? 0),
        kind: 'file',
      },
    ],
    meta: {
      kind: 'meeting_handoff',
      meetingSessionId: detail.id,
      transcriptFileId: String(tf.id),
      transcriptPath: String(tf.path),
      ...(detail.audioFileId ? { audioFileId: detail.audioFileId } : {}),
      durationSeconds: Math.round(detail.actualAudioSeconds),
      speakerCount,
      bookmarkCount,
      ...(effectiveTargetFileId ? { targetDeliverableFileId: effectiveTargetFileId } : {}),
      ...(body.selectedBookmarkIds && body.selectedBookmarkIds.length > 0
        ? { selectedBookmarkIds: body.selectedBookmarkIds }
        : {}),
    },
    idempotencyKey: `meeting_handoff:${detail.id}`,
  })

  await ctx.pool.query(
    `UPDATE meeting_sessions
     SET status = 'handed_off',
         handoff_event_seq = COALESCE(handoff_event_seq, $2),
         target_deliverable_file_id = COALESCE($3, target_deliverable_file_id),
         updated_at = NOW()
     WHERE id = $1`,
    [detail.id, posted.event.seq, effectiveTargetFileId],
  )

  if (!posted.deduplicated) {
    await host
      .emitMeshHandoff({
        projectId: project.id,
        subject: project.subject,
        sessionId: detail.id,
        transcriptFileId: String(tf.id),
        transcriptPath: String(tf.path),
        audioFileId: detail.audioFileId,
        durationSeconds: Math.round(detail.actualAudioSeconds),
        speakerCount,
        bookmarkCount,
        targetDeliverableFileId: effectiveTargetFileId,
        handoffEventSeq: posted.event.seq,
      })
      .catch(() => {})
  }

  const updated = (await host.loadSessionDetail(project.id, sessionId))!
  host.emitSessionUpdated(updated)
  return {
    session: updated,
    event: posted.event,
    handoffEventSeq: posted.event.seq,
    deduplicated: posted.deduplicated,
  }
}

export async function retryMeetingSession(
  host: MeetingLifecycleHost,
  projectId: string,
  sessionId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
  options: { entitlementMaxMinutes?: number } = {},
): Promise<{ session: MeetingSessionDetail; requeuedChunks: number }> {
  const { ctx } = host
  await ensureMeetingsSchema(ctx.pool)
  const body = RetryMeetingRequestSchema.parse(rawBody ?? {})
  const cfg = host.getConfig()
  const project = await host.assertProjectActive(projectId, expectedAccess)

  let requeuedChunks = 0
  await withTransaction(ctx.pool, async (client) => {
    const sRes = await client.query(
      `SELECT * FROM meeting_sessions WHERE id = $1 AND project_id = $2 FOR UPDATE`,
      [sessionId, project.id],
    )
    const row = sRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
    }
    if (String(row.status) === 'cancelled') {
      throw new HttpError(409, 'meeting_cancelled', 'Cancelled meeting cannot be retried')
    }

    const capMin =
      options.entitlementMaxMinutes && options.entitlementMaxMinutes > 0
        ? Math.floor(options.entitlementMaxMinutes)
        : 0
    if (capMin > 0) {
      const cumulativeSec = await querySessionCumulativeAudioSecondsTx(
        client,
        sessionId,
        row.actual_audio_seconds,
      )
      if (cumulativeSec >= capMin * 60) {
        throw new HttpError(
          403,
          'entitlement_required',
          `单场会议录音与转写时长已达当前套餐上限（${capMin} 分钟），请升级套餐后再继续转写`,
          {
            featureKey: 'meetingCaptureMaxMinutes',
            maxMinutes: capMin,
            actualAudioSeconds: cumulativeSec,
            asrPausedReason: 'entitlement_duration_cap',
          },
        )
      }
    }

    const nextBudget =
      body.budgetCeilingCredits !== undefined
        ? Math.min(cfg.billing.maxSessionBudgetCredits, Math.max(100, body.budgetCeilingCredits))
        : Number(row.budget_ceiling_credits)

    const updChunks = await client.query(
      `UPDATE meeting_audio_chunks
       SET status = 'queued',
           attempts = 0,
           locked_by = NULL,
           locked_at = NULL,
           next_attempt_at = NOW(),
           error_code = NULL,
           error_message = NULL,
           updated_at = NOW()
       WHERE session_id = $1 AND status IN ('failed', 'uploaded')`,
      [sessionId],
    )
    requeuedChunks = updChunks.rowCount ?? 0

    const nextStatus = String(row.status) === 'failed' ? 'finalizing' : String(row.status)
    await client.query(
      `UPDATE meeting_sessions
       SET status = $2,
           asr_paused_reason = NULL,
           failed_chunk_count = 0,
           budget_ceiling_credits = $3,
           error_code = NULL,
           error_message = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [sessionId, nextStatus, nextBudget],
    )
  })

  const detail = (await host.loadSessionDetail(project.id, sessionId))!
  host.emitSessionUpdated(detail)
  host.nudgeWorker()
  return { session: detail, requeuedChunks }
}

export async function cancelMeetingSession(
  host: MeetingLifecycleHost,
  projectId: string,
  sessionId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{ deleted: true; sessionId: string; status: 'cancelled' }> {
  const { ctx, dualPoolLeases } = host
  await ensureMeetingsSchema(ctx.pool)
  const project = await ctx.getProjectOrThrow(projectId, expectedAccess)

  const updatedRow = await withTransaction(ctx.pool, async (client) => {
    const sRes = await client.query(
      `SELECT * FROM meeting_sessions WHERE id = $1 AND project_id = $2 FOR UPDATE`,
      [sessionId, project.id],
    )
    const row = sRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'meeting_not_found', `Meeting session not found: ${sessionId}`)
    }
    const existingLeaseId = row.lane_lease_dispatch_id ? String(row.lane_lease_dispatch_id) : null
    const upd = await client.query(
      `UPDATE meeting_sessions
       SET status = 'cancelled',
           lane_lease_dispatch_id = NULL,
           ended_at = COALESCE(ended_at, NOW()),
           raw_chunks_purged_at = COALESCE(raw_chunks_purged_at, NOW()),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [sessionId],
    )
    return { row: upd.rows[0]!, existingLeaseId }
  })

  if (updatedRow.existingLeaseId) {
    await dualPoolLeases
      .releaseWorkerDispatchLease(project.id, updatedRow.existingLeaseId)
      .catch(() => {})
  }
  await ctx.storage
    .deleteMeetingChunksPrefix(project.subject, project.id, sessionId)
    .catch(() => {})

  host.emitSessionUpdated(mapMeetingSessionSummary(updatedRow.row))
  return { deleted: true, sessionId, status: 'cancelled' }
}

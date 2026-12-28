// Operator Control Plane v1 Project Control Mutations:
//   - PATCH /api/operator/v1/projects/:projectId/control
//   - Unified legacy Concierge `PATCH /api/container/v1/operator/projects/:id/release-mode`
// Canonical lock order: operator_audit_logs -> projects -> worker_dispatch_leases -> operator_audit_logs
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OperatorPatchProjectControlRequestSchema,
  StudioStatusSummarySchema,
  UpdateReleaseModeInputSchema,
  type DeliveryReleaseMode,
  type OperatorActorKind,
  type OperatorPatchProjectControlResponse,
  type Project,
  type ProjectStatus,
  type StudioStatusSummary,
} from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../../access-gate.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import {
  checkAuditIdempotencyTx,
  computeOperatorRequestHash,
  insertAuditEntryTx,
  scrubOperatorReason,
} from './operator-audit-repo.ts'
import type { OperatorEnvelopeContext } from './operator-control-repo.ts'

export interface OperatorMutationActor {
  actor: string
  actorKind: OperatorActorKind
}

function makeEnvelope(envCtx: OperatorEnvelopeContext) {
  return {
    schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    containerId: envCtx.containerId,
    appId: envCtx.appId,
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '23505')
}

export class OperatorProjectControlDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async controlProject(params: {
    actor: OperatorMutationActor
    accessGate: AiAccessGateService
    projectId: string
    rawBody: unknown
    envCtx: OperatorEnvelopeContext
  }): Promise<{ status: 200; body: OperatorPatchProjectControlResponse }> {
    const projectId = params.projectId.trim()
    if (!projectId) {
      throw new HttpError(400, 'validation_error', 'projectId is required')
    }
    const body = OperatorPatchProjectControlRequestSchema.parse(params.rawBody)
    const reason = scrubOperatorReason(body.reason)
    const idempotencyKey = body.idempotencyKey?.trim() || null

    const requestHash = computeOperatorRequestHash({
      projectId,
      deliveryReleaseMode: body.deliveryReleaseMode,
      status: body.status,
      releaseStaleLease: body.releaseStaleLease,
      reason,
    })

    const executeTx = () =>
      withTransaction(this.ctx.pool, async (client) => {
        const idem = await checkAuditIdempotencyTx(client, {
          action: 'project.control',
          targetType: 'project',
          targetId: projectId,
          idempotencyKey,
          requestHash,
        })
        if (idem.hit) {
          return {
            body: {
              ...(idem.responseJson as Omit<OperatorPatchProjectControlResponse, 'auditEntry'>),
              ...makeEnvelope(params.envCtx),
              deduplicated: true,
              auditEntry: idem.auditEntry,
            },
            mutated: false,
            resetStudioStatus: null as StudioStatusSummary | null,
            newReleaseMode: null as DeliveryReleaseMode | null,
            releasedStaleLease: false,
          }
        }

        const projRes = await client.query(
          `SELECT * FROM projects WHERE id = $1 FOR UPDATE`,
          [projectId],
        )
        const row = projRes.rows[0]
        if (!row) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        if (row.purged_at) {
          throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
        }

        const existingStudio = row.studio_status
          ? StudioStatusSummarySchema.safeParse(row.studio_status).data ?? null
          : null

        const beforeJson = {
          status: String(row.status),
          archived: row.archived_at !== null && row.archived_at !== undefined,
          archivedAt: toIsoOrNull(row.archived_at),
          deliveryReleaseMode:
            row.delivery_release_mode === 'manual_release' ? 'manual_release' : 'auto',
          claimedBy: row.claimed_by ? String(row.claimed_by) : null,
          leaseExpiresAt: toIsoOrNull(row.lease_expires_at),
          preferredExecutorId: row.preferred_executor_id ? String(row.preferred_executor_id) : null,
          studioState: existingStudio?.state ?? null,
          sessionEpoch: Number(row.session_epoch ?? 1),
        }

        const nextDeliveryReleaseMode: DeliveryReleaseMode =
          body.deliveryReleaseMode ??
          (row.delivery_release_mode === 'manual_release' ? 'manual_release' : 'auto')

        let nextStatus = String(row.status) as ProjectStatus
        let archivedSqlExpr = 'archived_at'
        if (body.status === 'archived') {
          // Preserve schema-valid `projects.status` (ProjectStatusSchema never allows 'archived')
          archivedSqlExpr = 'COALESCE(archived_at, NOW())'
        } else if (body.status === 'in_progress') {
          nextStatus = 'in_progress'
          archivedSqlExpr = 'NULL'
        }

        let nextClaimedBy = row.claimed_by ? String(row.claimed_by) : null
        let nextLeaseExpiresAt = row.lease_expires_at ?? null
        let nextPreferredExecutorId = row.preferred_executor_id
          ? String(row.preferred_executor_id)
          : null
        let nextSessionEpoch = Number(row.session_epoch ?? 1)
        let nextStudioStatusJson: unknown = row.studio_status ?? null
        let resetStudioStatus: StudioStatusSummary | null = null
        let releasedWorkerLeasesCount = 0

        if (body.releaseStaleLease === true) {
          nextClaimedBy = null
          nextLeaseExpiresAt = null
          nextPreferredExecutorId = null
          nextSessionEpoch += 1

          if (existingStudio && existingStudio.state === 'running') {
            const idleStudio: StudioStatusSummary = {
              ...existingStudio,
              state: 'idle',
              coordinatorStage: null,
              activeWave: null,
              updatedAt: new Date().toISOString(),
            }
            nextStudioStatusJson = idleStudio
            resetStudioStatus = idleStudio
          }

          try {
            const leaseRes = await client.query(
              `UPDATE worker_dispatch_leases
               SET status = 'released', updated_at = NOW()
               WHERE project_id = $1 AND status = 'active'
               RETURNING id`,
              [projectId],
            )
            releasedWorkerLeasesCount = leaseRes.rows.length
          } catch {
            releasedWorkerLeasesCount = 0
          }

          try {
            await client.query(
              `UPDATE project_watch_leases
               SET worker_id = NULL,
                   holder_worker_id = NULL,
                   holder_agent_id = NULL,
                   status = 'released',
                   expires_at = NULL,
                   lease_expires_at = NULL,
                   updated_at = NOW()
               WHERE project_id = $1`,
              [projectId],
            )
          } catch {
            // Backward-compatible if table not yet bootstrapped in isolated unit mocks
          }
        }

        const updatedRes = await client.query(
          `UPDATE projects
           SET delivery_release_mode = $2,
               status = $3,
               archived_at = ${archivedSqlExpr},
               claimed_by = $4,
               lease_expires_at = $5,
               preferred_executor_id = $6,
               session_epoch = $7,
               studio_status = $8::jsonb,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            projectId,
            nextDeliveryReleaseMode,
            nextStatus,
            nextClaimedBy,
            nextLeaseExpiresAt,
            nextPreferredExecutorId,
            nextSessionEpoch,
            nextStudioStatusJson !== null ? JSON.stringify(nextStudioStatusJson) : null,
          ],
        )
        const updatedRow = updatedRes.rows[0]!
        const updatedStudio = updatedRow.studio_status
          ? StudioStatusSummarySchema.safeParse(updatedRow.studio_status).data ?? null
          : null

        const projectSummary: OperatorPatchProjectControlResponse['project'] = {
          id: String(updatedRow.id),
          subject: String(updatedRow.subject),
          title: String(updatedRow.title),
          status: updatedRow.status as ProjectStatus,
          archived: updatedRow.archived_at !== null && updatedRow.archived_at !== undefined,
          archivedAt: toIsoOrNull(updatedRow.archived_at),
          deliveryReleaseMode:
            updatedRow.delivery_release_mode === 'manual_release' ? 'manual_release' : 'auto',
          claimedBy: updatedRow.claimed_by ? String(updatedRow.claimed_by) : null,
          leaseExpiresAt: toIsoOrNull(updatedRow.lease_expires_at),
          preferredExecutorId: updatedRow.preferred_executor_id
            ? String(updatedRow.preferred_executor_id)
            : null,
          studioState: updatedStudio?.state ?? null,
          sessionEpoch: Number(updatedRow.session_epoch ?? 1),
          updatedAt: toIso(updatedRow.updated_at),
        }

        const afterJson = {
          status: projectSummary.status,
          archived: projectSummary.archived,
          archivedAt: projectSummary.archivedAt,
          deliveryReleaseMode: projectSummary.deliveryReleaseMode,
          claimedBy: projectSummary.claimedBy,
          leaseExpiresAt: projectSummary.leaseExpiresAt,
          preferredExecutorId: projectSummary.preferredExecutorId,
          studioState: projectSummary.studioState,
          sessionEpoch: projectSummary.sessionEpoch,
          releasedStaleLease: body.releaseStaleLease === true,
          releasedWorkerLeasesCount,
        }

        const baseResponse = {
          ...makeEnvelope(params.envCtx),
          ok: true as const,
          deduplicated: false,
          project: projectSummary,
          releasedStaleLease: body.releaseStaleLease === true,
          releasedWorkerLeasesCount,
        }

        const auditEntry = await insertAuditEntryTx(client, {
          containerId: params.envCtx.containerId,
          actor: params.actor.actor,
          actorKind: params.actor.actorKind,
          action: 'project.control',
          targetType: 'project',
          targetId: projectId,
          beforeJson,
          afterJson,
          reason,
          idempotencyKey,
          requestHash,
          responseJson: baseResponse,
        })

        return {
          body: {
            ...baseResponse,
            auditEntry,
          },
          mutated: true,
          resetStudioStatus,
          newReleaseMode:
            body.deliveryReleaseMode !== undefined ? projectSummary.deliveryReleaseMode : null,
          releasedStaleLease: body.releaseStaleLease === true,
        }
      })

    let txOut: Awaited<ReturnType<typeof executeTx>>
    try {
      txOut = await executeTx()
    } catch (err) {
      if (idempotencyKey && isPgUniqueViolation(err)) {
        const idem = await checkAuditIdempotencyTx(this.ctx.pool, {
          action: 'project.control',
          targetType: 'project',
          targetId: projectId,
          idempotencyKey,
          requestHash,
        })
        if (idem.hit) {
          return {
            status: 200,
            body: {
              ...(idem.responseJson as Omit<OperatorPatchProjectControlResponse, 'auditEntry'>),
              ...makeEnvelope(params.envCtx),
              deduplicated: true,
              auditEntry: idem.auditEntry,
            },
          }
        }
      }
      throw err
    }

    if (txOut.mutated) {
      if (txOut.releasedStaleLease) {
        params.accessGate.clearTurnInFlight(projectId)
      }
      if (txOut.resetStudioStatus) {
        this.ctx.notifyStudioStatus(projectId, txOut.resetStudioStatus)
      }
      if (txOut.newReleaseMode) {
        this.ctx.eventsBus.emit(`release_mode:${projectId}`, txOut.newReleaseMode)
      }
      this.ctx.emitBusinessMutation()
    }

    return { status: 200, body: txOut.body }
  }

  /**
   * Unified handler for legacy Concierge `PATCH /api/container/v1/operator/projects/:id/release-mode`.
   * Preserves exact `{ project }` response shape while writing an immutable `operator_audit_logs` record.
   */
  async updateLegacyReleaseModeWithAudit(params: {
    projectId: string
    rawBody: unknown
    operatorSubject: string
    accessGate: AiAccessGateService
    envCtx: OperatorEnvelopeContext
  }): Promise<{ project: Project }> {
    const parsed = UpdateReleaseModeInputSchema.parse(params.rawBody)
    await this.controlProject({
      actor: {
        actor: `op:${params.operatorSubject}`,
        actorKind: 'legacy_concierge',
      },
      accessGate: params.accessGate,
      projectId: params.projectId,
      rawBody: {
        deliveryReleaseMode: parsed.deliveryReleaseMode,
        reason: 'concierge_ui_release_mode_toggle',
      },
      envCtx: params.envCtx,
    })
    const project = await this.ctx.getProjectOrThrow(params.projectId)
    return { project }
  }
}

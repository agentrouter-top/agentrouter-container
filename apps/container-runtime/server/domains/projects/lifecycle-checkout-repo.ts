import { randomUUID } from 'node:crypto'
import {
  StudioStatusSummarySchema,
  UnlockUploadRequestSchema,
  UpdateStudioStatusRequestSchema,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
  type EventPayload,
  type InteractiveCard,
  type PaymentStatus,
  type Project,
  type ProjectEvent,
  type ProjectUsageSummary,
  type StudioStatusSummary,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import { mapCreditHold, mapProjectEvent, redactEventPayload } from '../shared/mappers.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'

export class ProjectLifecycleDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async devSimulatedCheckout(
    subject: string,
    input: {
      projectId: string
      cardId: string
      paymentMethod: 'alipay' | 'wxpay'
      idempotencyKey?: string
    },
  ): Promise<{
    event: ProjectEvent
    creditHold: CreditHold | null
    creditLedgerEntry: CreditLedgerEntry | null
    project: Project
    simulatedTopupCredits: number
  }> {
    const effectiveKey = input.idempotencyKey?.trim() || `devsim_${randomUUID()}`

    let result: {
      event: ProjectEvent
      creditHold: CreditHold | null
      creditLedgerEntry: CreditLedgerEntry | null
      project: Project
      simulatedTopupCredits: number
      deduplicated: boolean
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }
    try {
      result = await withTransaction(this.ctx.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          input.projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
        }
        const project = this.ctx.mapProjectRow(projRes.rows[0])
        if (project.subject !== subject) {
          throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
        }

        // Idempotent replay check FIRST before state guards or side effects
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [project.id, effectiveKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          let existingHold: CreditHold | null = null
          if (existingEvt.payload.kind === 'card_response' && existingEvt.payload.creditHoldId) {
            const hRes = await client.query(`SELECT * FROM credit_holds WHERE id = $1`, [
              existingEvt.payload.creditHoldId,
            ])
            if (hRes.rows[0]) existingHold = mapCreditHold(hRes.rows[0])
          }
          return {
            event: existingEvt,
            creditHold: existingHold,
            creditLedgerEntry: null,
            project,
            simulatedTopupCredits: 0,
            deduplicated: true,
            unblockedEvents: [] as ProjectEvent[],
            updatedUsageSummary: null as ProjectUsageSummary | null,
          }
        }

        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept card responses`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept card responses`,
          )
        }

        const quotaCheck = await this.ctx.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        const cardEventRes = await client.query(
          `SELECT * FROM project_events
           WHERE project_id = $1 AND card_id = $2 AND payload->>'kind' = 'card'
           ORDER BY seq DESC
           LIMIT 1
           FOR UPDATE`,
          [project.id, input.cardId],
        )
        const cardRow = cardEventRes.rows[0]
        if (!cardRow) {
          throw new HttpError(404, 'card_not_found', `Card not found: ${input.cardId}`)
        }
        const cardPayload = cardRow.payload as Extract<EventPayload, { kind: 'card' }>
        if (cardRow.card_status !== 'open' || cardPayload.status !== 'open') {
          throw new HttpError(
            409,
            'card_already_responded',
            `Card ${input.cardId} is no longer open (status=${String(cardRow.card_status ?? cardPayload.status)})`,
          )
        }
        const card: InteractiveCard = cardPayload.card
        if (card.type !== 'approval_gate') {
          throw new HttpError(
            400,
            'invalid_card_type',
            `Dev simulated checkout only supports approval_gate cards (got ${card.type})`,
          )
        }

        const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRes.rows[0], {
          lockSubscription: false,
        })
        const walletSubject = billingCtx.walletSubject
        const acc = await this.ctx.ensureCreditAccountTx(client, walletSubject)
        const quoteCredits = card.quote?.credits ?? 0
        const neededCredits = Math.max(0, quoteCredits - acc.balanceCredits)
        let simulatedTopupCredits = 0
        let creditLedgerEntry: CreditLedgerEntry | null = null
        let topupLedgerEntry: CreditLedgerEntry | null = null

        if (neededCredits > 0) {
          const topped = await this.ctx.applyCreditDepositTx(
            client,
            walletSubject,
            'topup',
            neededCredits,
            `Dev simulated checkout (${input.paymentMethod})`,
            `devsim:${project.id}:${effectiveKey}`,
            {
              paymentMethod: input.paymentMethod,
              projectId: project.id,
              cardId: input.cardId,
              billingAccountId: billingCtx.account.id,
              actorSubject: subject,
            },
          )
          simulatedTopupCredits = neededCredits
          creditLedgerEntry = topped.entry
          topupLedgerEntry = topped.entry
        }

        let creditHold: CreditHold | null = null
        let nextActiveHoldId = project.activeHoldId
        const mustHold = Boolean(
          quoteCredits > 0 && (card.requireCreditHold || project.workflowMode === 'consult'),
        )

        if (mustHold) {
          if (project.activeHoldId) {
            const activeHoldRes = await client.query(
              `SELECT status FROM credit_holds WHERE id = $1 FOR UPDATE`,
              [project.activeHoldId],
            )
            if (activeHoldRes.rows[0]?.status === 'held') {
              throw new HttpError(
                409,
                'active_hold_exists',
                `Project ${project.id} already has an active credit hold (${project.activeHoldId})`,
              )
            }
          }
          const held = await this.ctx.holdCreditsTx(client, {
            subject: walletSubject,
            projectId: project.id,
            cardId: input.cardId,
            amountCredits: quoteCredits,
            reason: `Hold for approval_gate ${input.cardId}`,
            idempotencyKey: `hold:${project.id}:${effectiveKey}`,
          })
          creditHold = held.hold
          creditLedgerEntry = held.entry
          nextActiveHoldId = held.hold.id
        }

        const nextPaymentStatus: PaymentStatus = creditHold ? 'held' : 'paid'
        const updatedCardPayload: EventPayload = {
          ...cardPayload,
          status: 'responded',
        }
        await client.query(
          `UPDATE project_events SET card_status = 'responded', payload = $2::jsonb WHERE seq = $1`,
          [cardRow.seq, JSON.stringify(updatedCardPayload)],
        )

        const updatedProjRes = await client.query(
          `UPDATE projects
           SET status = 'in_progress', active_hold_id = $2, upload_unlocked = TRUE,
               payment_status = $3, updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [project.id, nextActiveHoldId, nextPaymentStatus],
        )

        const { event, deduplicated } = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: subject },
          {
            kind: 'card_response',
            cardId: input.cardId,
            cardType: 'approval_gate',
            action: 'approve',
            creditHoldId: creditHold?.id,
          },
          effectiveKey,
        )

        if (!deduplicated) {
          const paidAmount = simulatedTopupCredits > 0 ? simulatedTopupCredits : 0
          await enqueueTelemetryEvent(client, {
            idempotencyKey: topupLedgerEntry
              ? `ledger:${topupLedgerEntry.id}`
              : `order:paid:${project.id}:${input.cardId}`,
            occurredAt: event.createdAt,
            eventType: 'order.paid',
            externalOrderId: project.id,
            customerRef: subject,
            revenueFen: paidAmount,
            creditsDelta: paidAmount,
            status: 'paid',
            dimensions: {
              ...this.ctx.telemetryBaseDimensions(),
              livemode: false,
              isSimulated: true,
              paymentMethod: input.paymentMethod,
              cardId: input.cardId,
            },
          })
        }

        const refreshedProjRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [
          project.id,
        ])
        return {
          event,
          creditHold,
          creditLedgerEntry,
          project: this.ctx.mapProjectRow(refreshedProjRes.rows[0] ?? updatedProjRes.rows[0]!),
          simulatedTopupCredits,
          deduplicated,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.ctx.markProjectBlockedInsufficientCredits(input.projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.ctx.markProjectBlockedMemberLimit(input.projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.ctx.notifyProject(input.projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.ctx.notifyUsageStatus(input.projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.ctx.notifyProject(input.projectId, result.event)
    }
    return {
      event: result.event,
      creditHold: result.creditHold,
      creditLedgerEntry: result.creditLedgerEntry,
      project: result.project,
      simulatedTopupCredits: result.simulatedTopupCredits,
    }
  }

  async unlockUpload(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ project: Project }> {
    const body = UnlockUploadRequestSchema.parse(rawBody)

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'container-runtime'

      await client.query(
        `UPDATE projects SET upload_unlocked = TRUE, updated_at = NOW() WHERE id = $1`,
        [project.id],
      )

      const { event } = await this.ctx.appendEventTx(
        client,
        project.id,
        { role: 'system', id: agentId },
        {
          kind: 'milestone',
          stageId: project.currentStageId ?? 'consult',
          label: '材料上传已解锁',
          status: 'completed',
          summary: body.reason?.trim() || '顾问已为您开放材料上传通道，可以直接上传需求文件。',
          lane: 'system',
        },
      )

      const updated = await client.query(`SELECT * FROM projects WHERE id = $1`, [project.id])
      return { project: this.ctx.mapProjectRow(updated.rows[0]!), event }
    })

    this.ctx.notifyProject(projectId, result.event)
    return { project: result.project }
  }

  async updateStudioStatus(
    projectId: string,
    rawBody: unknown,
  ): Promise<{ project: Project; studioStatus: StudioStatusSummary }> {
    const body = UpdateStudioStatusRequestSchema.parse(rawBody)
    const studioStatus = StudioStatusSummarySchema.parse({
      state: body.state,
      taskType: body.taskType ?? null,
      summary: body.summary ?? null,
      startedAt: body.startedAt ?? null,
      updatedAt: new Date().toISOString(),
      ...(body.coordinatorStage !== undefined ? { coordinatorStage: body.coordinatorStage } : {}),
      ...(body.activeWave !== undefined ? { activeWave: body.activeWave } : {}),
      ...(body.specialists !== undefined ? { specialists: body.specialists } : {}),
    })

    const { rows } = await this.ctx.pool.query(
      `UPDATE projects
       SET studio_status = $2::jsonb, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId, JSON.stringify(studioStatus)],
    )
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = this.ctx.mapProjectRow(rows[0])
    this.ctx.notifyStudioStatus(project.id, studioStatus)
    return { project, studioStatus }
  }

  async purgeProject(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{
    purged: true
    project: Project
    releasedHold: CreditHold | null
    event: ProjectEvent
  }> {
    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      const newlyPurged = !projRes.rows[0].purged_at
      this.ctx.requireProjectAccess(project, expectedAccess)
      if (project.kind === 'main') {
        throw new HttpError(
          400,
          'main_assistant_protected',
          'Main assistant cannot be deleted or purged',
        )
      }

      await client.query(
        `UPDATE signal_cases
         SET status = 'closed', updated_at = NOW()
         WHERE project_id = $1 AND status IN ('open', 'mitigated')`,
        [project.id],
      )

      let releasedHold: CreditHold | null = null
      if (project.activeHoldId) {
        const holdRes = await client.query(`SELECT status FROM credit_holds WHERE id = $1`, [
          project.activeHoldId,
        ])
        if (holdRes.rows[0]?.status === 'held') {
          const released = await this.ctx.releaseHoldTx(
            client,
            project.activeHoldId,
            `Release hold on project purge (${project.id})`,
            `release:purge:${project.id}:${project.activeHoldId}`,
          )
          releasedHold = released.hold
        }
      }

      // Redact all prior timeline payloads while preserving ProjectEventSchema validity
      const evtsRes = await client.query(
        `SELECT seq, payload FROM project_events WHERE project_id = $1 ORDER BY seq ASC`,
        [project.id],
      )
      for (const row of evtsRes.rows) {
        const redacted = redactEventPayload(row.payload as EventPayload)
        if (redacted.kind === 'card' || redacted.kind === 'ui_component') {
          await client.query(
            `UPDATE project_events SET card_status = $3, payload = $2::jsonb WHERE seq = $1`,
            [row.seq, JSON.stringify(redacted), redacted.status],
          )
        } else {
          await client.query(
            `UPDATE project_events SET payload = $2::jsonb WHERE seq = $1`,
            [row.seq, JSON.stringify(redacted)],
          )
        }
      }

      // Delete all project annotations on purge
      await client.query(`DELETE FROM project_annotations WHERE project_id = $1`, [project.id])

      // Mark all file rows, folders, versions, and external refs as purged/removed
      await client.query(`DELETE FROM sandbox_file_versions WHERE project_id = $1`, [project.id])
      await client.query(`DELETE FROM project_external_refs WHERE project_id = $1`, [project.id])
      await client.query(
        `UPDATE project_folders SET purged_at = NOW(), updated_at = NOW() WHERE project_id = $1 AND purged_at IS NULL`,
        [project.id],
      )
      await client.query(
        `UPDATE sandbox_files
         SET purged_at = NOW(), filename = '[REDACTED]', path = 'redacted', storage_rel_path = ''
         WHERE project_id = $1 AND purged_at IS NULL`,
        [project.id],
      )

      // Delete physical sandbox files from disk
      await this.ctx.storage.deleteProjectFiles(project.subject, project.id)

      // Update project state
      await client.query(
        `UPDATE projects
         SET status = 'cancelled',
             intake_data = '{}'::jsonb,
             active_hold_id = NULL,
             claimed_by = NULL,
             lease_expires_at = NULL,
             purged_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [project.id],
      )

      // Emit schema-valid system milestone event `project.purged`
      const { event } = await this.ctx.appendEventTx(
        client,
        project.id,
        { role: 'system', id: 'container-runtime' },
        {
          kind: 'milestone',
          stageId: 'project.purged',
          label: 'project.purged',
          status: 'completed',
          summary: 'Project files deleted from disk, payloads redacted, and active holds released.',
        },
      )

      const updatedProjRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [project.id])
      if (newlyPurged && project.kind === 'space') {
        await enqueueTelemetryEvent(client, {
          idempotencyKey: `order:cancelled:${project.id}`,
          occurredAt: event.createdAt,
          eventType: 'order.cancelled',
          externalOrderId: project.id,
          customerRef: project.subject,
          revenueFen: 0,
          creditsDelta: 0,
          status: 'cancelled',
          dimensions: this.ctx.telemetryBaseDimensions(),
        })
      }
      return {
        purged: true as const,
        project: this.ctx.mapProjectRow(updatedProjRes.rows[0]!),
        releasedHold,
        event,
      }
    })

    this.ctx.notifyProject(projectId, result.event)
    return result
  }

}

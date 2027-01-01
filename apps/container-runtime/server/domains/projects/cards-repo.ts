import { randomUUID } from 'node:crypto'
import {
  RespondCardRequestSchema,
  type ApprovalStatus,
  type CreditHold,
  type CreditLedgerEntry,
  type EventPayload,
  type InteractiveCard,
  type ProjectEvent,
  type ProjectStatus,
  type ProjectUsageSummary,
  type VaultItem,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import { mapCreditHold, mapProjectEvent, mapVaultItem } from '../shared/mappers.ts'
import { updateSignalCaseIntakeData } from '../signals/signal-helpers.ts'
import {
  AI_TRIGGERING_CARD_ACTIONS,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import { emitTurnStatusRunningTx } from './turn-status.ts'

export class CardsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async respondToCard(
    projectId: string,
    cardId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{
    event: ProjectEvent
    creditHold: CreditHold | null
    creditLedgerEntry: CreditLedgerEntry | null
    committedVaultItems: VaultItem[]
  }> {
    const body = RespondCardRequestSchema.parse(rawBody)

    let result: {
      event: ProjectEvent
      creditHold: CreditHold | null
      creditLedgerEntry: CreditLedgerEntry | null
      committedVaultItems: VaultItem[]
      deduplicated: boolean
      turnStatusEvent: ProjectEvent | null
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
      enqueuedCallback: boolean
    }
    try {
      result = await withTransaction(this.ctx.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.ctx.mapProjectRow(projRes.rows[0])
        const actingSubject = this.ctx.requireProjectAccess(project, expectedAccess)
        const subject = project.subject

        // Idempotent replay check FIRST before state guards or side effects
        if (body.idempotencyKey) {
          const dupRes = await client.query(
            `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
            [project.id, body.idempotencyKey],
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
              committedVaultItems: [],
              deduplicated: true,
              turnStatusEvent: null as ProjectEvent | null,
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
              enqueuedCallback: false,
            }
          }
        }

        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept card responses`,
          )
        }

        const cardEventRes = await client.query(
          `SELECT * FROM project_events
           WHERE project_id = $1 AND card_id = $2 AND payload->>'kind' = 'card'
           ORDER BY seq DESC
           LIMIT 1
           FOR UPDATE`,
          [project.id, cardId],
        )
        const cardRow = cardEventRes.rows[0]
        if (!cardRow) {
          throw new HttpError(404, 'card_not_found', `Card not found: ${cardId}`)
        }
        const cardPayload = cardRow.payload as Extract<EventPayload, { kind: 'card' }>
        if (
          cardPayload.card.type === 'approval_gate' &&
          cardPayload.card.approvalStatus === 'recovered_upstream'
        ) {
          throw new HttpError(
            409,
            'recovered_upstream',
            `Signal case for card ${cardId} has already recovered upstream`,
          )
        }

        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept card responses`,
          )
        }

        if (cardRow.card_status !== 'open' || cardPayload.status !== 'open') {
          throw new HttpError(
            409,
            'card_already_responded',
            `Card ${cardId} is no longer open (status=${String(cardRow.card_status ?? cardPayload.status)})`,
          )
        }
        const card: InteractiveCard = cardPayload.card

        if (card.type === 'approval_gate') {
          const effectiveDelegationLevel = this.ctx.getEffectiveDelegationLevel()
          if (effectiveDelegationLevel === 'shadow' && body.action === 'approve') {
            throw new HttpError(
              403,
              'shadow_mode_read_only',
              'Shadow delegation level is read-only and blocks approval execution',
            )
          }
          if (
            this.ctx.container.gatePolicy?.requireReasonOnReject &&
            body.action === 'reject' &&
            !body.comment?.trim()
          ) {
            throw new HttpError(
              400,
              'reject_reason_required',
              'A reason comment is required when rejecting this approval gate',
            )
          }
        }

        // Quota gate ONLY on AI-triggering actions; NEVER block accept, reject, commit_vault, dismiss, acknowledge!
        const quotaCheck = AI_TRIGGERING_CARD_ACTIONS.has(body.action)
          ? await this.ctx.assertProjectQuotaAllowsExecutionTx(client, projRes.rows[0], subject)
          : {
              flatRevisionFeeWaived: Boolean(project.usageSummary?.flatRevisionFeeWaived),
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
            }

        const billingCtx = await this.ctx.resolveProjectBillingContextTx(client, projRes.rows[0], {
          lockSubscription: false,
        })
        const walletSubject = billingCtx.walletSubject
        const outcomeFeeWaived = Boolean(
          this.ctx.getBillingMode() === 'payg' ||
            (billingCtx.subscription &&
              billingCtx.subscription.monthlyTokensTotal >
                billingCtx.subscription.monthlyTokensUsed &&
              (billingCtx.matchedPlan ? billingCtx.matchedPlan.waiveOutcomeFee : true)),
        )

        let creditHold: CreditHold | null = null
        let creditLedgerEntry: CreditLedgerEntry | null = null
        const committedVaultItems: VaultItem[] = []
        let chargedCredits: number | undefined
        let nextStatus: ProjectStatus = project.status
        let nextActiveHoldId = project.activeHoldId
        let nextMountedVaultProfileId = project.mountedVaultProfileId
        let nextUploadUnlocked = project.uploadUnlocked
        let nextPaymentStatus = project.paymentStatus
        let updatedCardApprovalStatus: ApprovalStatus | undefined
        let nextIntakeData: Record<string, unknown> | null = null
        let enqueuedCallback = false

        if (card.type === 'approval_gate') {
          const scRes = await client.query(
            `SELECT * FROM signal_cases WHERE project_id = $1 FOR UPDATE`,
            [project.id],
          )
          const signalCaseRow = scRes.rows[0] ?? null
          const nowIso = new Date().toISOString()
          const effectiveDelegationLevel = this.ctx.getEffectiveDelegationLevel()

          const mustHold = Boolean(
            !outcomeFeeWaived &&
              card.quote &&
              card.quote.credits > 0 &&
              (card.requireCreditHold || project.workflowMode === 'consult'),
          )
          if (body.action === 'approve' && mustHold && card.quote) {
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
              cardId,
              amountCredits: card.quote.credits,
              reason: `Hold for approval_gate ${cardId}`,
              idempotencyKey: body.idempotencyKey
                ? `hold:${project.id}:${body.idempotencyKey}`
                : `hold:${cardId}`,
            })
            creditHold = held.hold
            creditLedgerEntry = held.entry
            nextActiveHoldId = held.hold.id
            nextUploadUnlocked = true
            nextPaymentStatus = 'held'
            nextStatus = 'in_progress'
          } else if (body.action === 'reject') {
            if (nextActiveHoldId) {
              await this.ctx.releaseHoldTx(
                client,
                nextActiveHoldId,
                `Release hold on reject ${cardId}`,
                `release:${cardId}`,
              )
              nextActiveHoldId = null
            }
            nextStatus = 'cancelled'
            updatedCardApprovalStatus = 'rejected'
            if (signalCaseRow) {
              await client.query(
                `UPDATE signal_cases SET status = 'closed', updated_at = NOW() WHERE id = $1`,
                [String(signalCaseRow.id)],
              )
              nextIntakeData = updateSignalCaseIntakeData(project.intakeData, {
                status: 'closed',
                lastDecision: {
                  decision: 'rejected',
                  operatorSubject: actingSubject,
                  reason: body.comment?.trim() || null,
                  decidedAt: nowIso,
                  cardId,
                },
              })
            }
          } else if (body.action === 'approve') {
            nextUploadUnlocked = true
            nextPaymentStatus = creditHold ? 'held' : outcomeFeeWaived ? 'waived' : 'paid'
            nextStatus = 'in_progress'
            updatedCardApprovalStatus = 'approved'
          } else {
            nextStatus = 'in_progress'
          }

          if (body.action === 'approve') {
            const callbackMode = this.ctx.approvalCallbackConfig.mode
            const callbackUrl = this.ctx.approvalCallbackConfig.url
            const hasOutboundCallback = callbackMode !== 'none' && Boolean(callbackUrl)

            if (signalCaseRow) {
              const nextCaseStatus =
                hasOutboundCallback || this.ctx.container.gatePolicy?.callbackProtocol !== 'none'
                  ? 'mitigated'
                  : 'resolved'
              await client.query(
                `UPDATE signal_cases SET status = $2, updated_at = NOW() WHERE id = $1`,
                [String(signalCaseRow.id), nextCaseStatus],
              )
              nextIntakeData = updateSignalCaseIntakeData(project.intakeData, {
                status: nextCaseStatus,
                lastDecision: {
                  decision: 'approved',
                  operatorSubject: actingSubject,
                  reason: body.comment?.trim() || null,
                  decidedAt: nowIso,
                  cardId,
                  delegationLevel: effectiveDelegationLevel,
                },
              })
            }

            if (hasOutboundCallback && callbackUrl) {
              const callbackId = `cbk_${randomUUID().slice(0, 12)}`
              const requestId = `req_${randomUUID().slice(0, 16)}`
              const proposed = (card.proposedAction ?? {}) as Record<string, unknown>

              const callbackPayload: Record<string, unknown> =
                callbackMode === 'store_operator'
                  ? {
                      operationId:
                        typeof proposed.operationId === 'string' && proposed.operationId.trim()
                          ? proposed.operationId.trim()
                          : randomUUID(),
                      channelId: proposed.channelId ?? null,
                      expectedStatus: proposed.expectedStatus ?? null,
                      status: proposed.status ?? proposed.toStatus ?? null,
                      operatorSubject: actingSubject,
                      reason: body.comment?.trim() || null,
                      caseId: signalCaseRow ? String(signalCaseRow.id) : null,
                      decidedAt: nowIso,
                    }
                  : {
                      eventType: 'container.approval.decided.v1',
                      projectId: project.id,
                      cardId,
                      caseId: signalCaseRow ? String(signalCaseRow.id) : null,
                      decision: 'approved',
                      reason: body.comment?.trim() || null,
                      operatorSubject: actingSubject,
                      decidedAt: nowIso,
                      proposedAction: card.proposedAction ?? null,
                      delegationLevel: effectiveDelegationLevel,
                      zeroSecretIsolated: true,
                    }

              const insertedCbk = await client.query(
                `INSERT INTO approval_callbacks (
                   id, project_id, card_id, case_id, decision, callback_mode, callback_url,
                   request_id, payload, status, next_attempt_at, created_at, updated_at
                 ) VALUES (
                   $1, $2, $3, $4, 'approved', $5, $6,
                   $7, $8::jsonb, 'pending', NOW(), NOW(), NOW()
                 )
                 ON CONFLICT (project_id, card_id) DO NOTHING
                 RETURNING id`,
                [
                  callbackId,
                  project.id,
                  cardId,
                  signalCaseRow ? String(signalCaseRow.id) : null,
                  callbackMode,
                  callbackUrl,
                  requestId,
                  JSON.stringify(callbackPayload),
                ],
              )
              if ((insertedCbk.rowCount ?? insertedCbk.rows.length) > 0) {
                enqueuedCallback = true
              }
            }
          }
        } else if (card.type === 'clarification_form') {
          nextStatus = 'in_progress'
        } else if (card.type === 'deliverable_bundle' && body.action === 'accept') {
          if (nextActiveHoldId) {
            const activeHoldRes = await client.query(
              `SELECT status FROM credit_holds WHERE id = $1 FOR UPDATE`,
              [nextActiveHoldId],
            )
            if (activeHoldRes.rows[0]?.status === 'held') {
              const settled = await this.ctx.settleHoldTx(
                client,
                nextActiveHoldId,
                project.id,
                `Settle hold on deliverable acceptance (${cardId})`,
                body.idempotencyKey
                  ? `settle:${project.id}:${body.idempotencyKey}`
                  : `settle:accept:${cardId}`,
              )
              creditHold = settled.hold
              creditLedgerEntry = settled.entry
            }
            nextActiveHoldId = null
          }
          // Continuous engineering repo lifecycle: accepting a deliverable settles holds cleanly
          // while NEVER locking the repo into a terminal `completed` dead-end!
          nextStatus = project.status === 'delivered' ? 'delivered' : 'in_progress'
          const closedSc = await client.query(
            `UPDATE signal_cases
             SET status = 'resolved', updated_at = NOW()
             WHERE project_id = $1 AND status IN ('open', 'mitigated')
             RETURNING id`,
            [project.id],
          )
          if (closedSc.rows[0]) {
            nextIntakeData = updateSignalCaseIntakeData(project.intakeData, {
              status: 'resolved',
              resolvedAt: new Date().toISOString(),
            })
          }
        } else if (card.type === 'deliverable_bundle' && body.action === 'request_changes') {
          const comment = body.comment?.trim()
          if (!comment) {
            throw new HttpError(
              400,
              'revision_comment_required',
              'A non-empty comment is required when requesting changes',
            )
          }

          const priorRevRes = await client.query(
            `SELECT COUNT(*)::int AS cnt
             FROM project_events
             WHERE project_id = $1
               AND payload->>'kind' = 'card_response'
               AND payload->>'cardType' = 'deliverable_bundle'
               AND payload->>'action' = 'request_changes'`,
            [project.id],
          )
          const priorRevisionsUsed = Number(priorRevRes.rows[0]?.cnt ?? 0)
          const outcomeFees = this.ctx.container.pricingPolicy?.outcomeFees
          const includedFreeRevisions = outcomeFees?.includedFreeRevisions ?? 0
          const revisionRequestCredits = outcomeFees?.revisionRequestCredits ?? 0
          const flatRevisionFeeWaived =
            outcomeFeeWaived ||
            quotaCheck.flatRevisionFeeWaived ||
            Boolean(project.usageSummary?.flatRevisionFeeWaived)
          const revisionFee = flatRevisionFeeWaived
            ? 0
            : priorRevisionsUsed >= includedFreeRevisions
              ? revisionRequestCredits
              : 0

          if (body.expectedCredits !== undefined && body.expectedCredits !== revisionFee) {
            throw new HttpError(
              409,
              'fee_mismatch',
              `Revision fee mismatch: expected ${body.expectedCredits}, actual ${revisionFee}`,
              { expectedCredits: body.expectedCredits, actualCredits: revisionFee },
            )
          }

          const billingEnabled = this.ctx.container.primitives.some(
            (p) => p.id === 'billing_credits' && p.enabled,
          )
          if (revisionFee > 0 && billingEnabled) {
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
              cardId,
              amountCredits: revisionFee,
              reason: `Escrow hold for revision request on ${card.version}`,
              idempotencyKey: body.idempotencyKey
                ? `hold:${project.id}:${body.idempotencyKey}`
                : `hold:rev:${cardId}:${project.lastEventSeq}`,
            })
            creditHold = held.hold
            creditLedgerEntry = held.entry
            nextActiveHoldId = held.hold.id
          }

          chargedCredits = revisionFee
          nextStatus = 'in_progress'
        } else if (card.type === 'vault_proposal' && body.action === 'commit_vault') {
          const selectedIds = new Set(
            body.approvedItemIds && body.approvedItemIds.length > 0
              ? body.approvedItemIds
              : card.items.map((i) => i.proposalItemId),
          )
          let targetProfileId = card.targetProfileId ?? nextMountedVaultProfileId

          if (targetProfileId) {
            const vpCheck = await client.query(
              `SELECT id FROM vault_profiles WHERE id = $1 AND subject = $2`,
              [targetProfileId, subject],
            )
            if (!vpCheck.rows[0]) {
              targetProfileId = null
            }
          }

          if (!targetProfileId) {
            const autoId = `vpf_${randomUUID().slice(0, 12)}`
            await client.query(
              `INSERT INTO vault_profiles (
                 id, subject, container_id, profile_type, name, metadata, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW(), NOW())`,
              [
                autoId,
                subject,
                this.ctx.container.id,
                this.ctx.container.vaultSchema?.profileType ?? 'default',
                `${subject} Vault`,
              ],
            )
            targetProfileId = autoId
            nextMountedVaultProfileId = autoId
          }

          for (const proposal of card.items) {
            if (!selectedIds.has(proposal.proposalItemId)) continue
            const itemId = `vit_${randomUUID().slice(0, 12)}`
            const itemRes = await client.query(
              `INSERT INTO vault_items (
                 id, profile_id, subject, category, title, summary, content,
                 file_ids, tags, verified, expires_at, created_at, updated_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, TRUE, $10, NOW(), NOW())
               RETURNING *`,
              [
                itemId,
                targetProfileId,
                subject,
                proposal.category,
                proposal.title,
                proposal.summary ?? null,
                JSON.stringify(proposal.content),
                JSON.stringify(proposal.sourceFileIds),
                JSON.stringify(proposal.tags),
                proposal.expiresAt ?? null,
              ],
            )
            committedVaultItems.push(mapVaultItem(itemRes.rows[0]!))
          }
        }

        // Mark original card event as responded
        const updatedCard: InteractiveCard =
          card.type === 'approval_gate' && updatedCardApprovalStatus
            ? { ...card, approvalStatus: updatedCardApprovalStatus }
            : card
        const updatedCardPayload: EventPayload = {
          ...cardPayload,
          status: 'responded',
          card: updatedCard,
        }
        await client.query(
          `UPDATE project_events SET card_status = 'responded', payload = $2::jsonb WHERE seq = $1`,
          [cardRow.seq, JSON.stringify(updatedCardPayload)],
        )

        if (nextIntakeData) {
          await client.query(
            `UPDATE projects
             SET status = $2, active_hold_id = $3, mounted_vault_profile_id = $4,
                 upload_unlocked = $5, payment_status = $6, intake_data = $7::jsonb, updated_at = NOW()
             WHERE id = $1`,
            [
              project.id,
              nextStatus,
              nextActiveHoldId,
              nextMountedVaultProfileId,
              nextUploadUnlocked,
              nextPaymentStatus,
              JSON.stringify(nextIntakeData),
            ],
          )
        } else {
          await client.query(
            `UPDATE projects
             SET status = $2, active_hold_id = $3, mounted_vault_profile_id = $4,
                 upload_unlocked = $5, payment_status = $6, updated_at = NOW()
             WHERE id = $1`,
            [
              project.id,
              nextStatus,
              nextActiveHoldId,
              nextMountedVaultProfileId,
              nextUploadUnlocked,
              nextPaymentStatus,
            ],
          )
        }

        const { event, deduplicated } = await this.ctx.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: actingSubject },
          {
            kind: 'card_response',
            cardId,
            cardType: card.type,
            action: body.action,
            values: body.values,
            approvedItemIds: body.approvedItemIds,
            attachmentFileIds:
              body.attachmentFileIds && body.attachmentFileIds.length > 0
                ? body.attachmentFileIds
                : undefined,
            chargedCredits,
            comment: body.comment,
            creditHoldId: creditHold?.id,
            vaultCommitIds:
              committedVaultItems.length > 0 ? committedVaultItems.map((i) => i.id) : undefined,
          },
          body.idempotencyKey,
        )

        if (!deduplicated && card.type === 'deliverable_bundle' && body.action === 'accept') {
          if (creditLedgerEntry) {
            await enqueueTelemetryEvent(client, {
              idempotencyKey: `ledger:${creditLedgerEntry.id}`,
              occurredAt: creditLedgerEntry.createdAt,
              eventType: 'outcome.settled',
              externalOrderId: project.id,
              customerRef: project.subject,
              revenueFen: 0,
              creditsDelta: creditLedgerEntry.amountCredits,
              status: 'settled',
              dimensions: {
                ...this.ctx.telemetryBaseDimensions(),
                holdId: creditHold?.id ?? null,
                cardId,
                source: 'accept_deliverables',
              },
            })
          }

          await enqueueTelemetryEvent(client, {
            idempotencyKey: `order:completed:${project.id}:${cardId}`,
            occurredAt: event.createdAt,
            eventType: 'order.completed',
            externalOrderId: project.id,
            customerRef: project.subject,
            revenueFen: 0,
            creditsDelta: creditHold?.amountCredits ?? 0,
            status: 'completed',
            dimensions: {
              ...this.ctx.telemetryBaseDimensions(),
              cardId,
            },
          })
        }

        const turnStatusEvent =
          !deduplicated && AI_TRIGGERING_CARD_ACTIONS.has(body.action)
            ? await emitTurnStatusRunningTx(client, this.ctx, project, event)
            : null

        return {
          event,
          creditHold,
          creditLedgerEntry,
          committedVaultItems,
          deduplicated,
          turnStatusEvent,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
          enqueuedCallback,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.ctx.markProjectBlockedInsufficientCredits(projectId)
      } else if (err instanceof HttpError && err.details?.syncMemberBlocked) {
        await this.ctx.markProjectBlockedMemberLimit(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.ctx.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.ctx.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.ctx.notifyProject(projectId, result.event)
    }
    if (result.turnStatusEvent) {
      this.ctx.notifyProject(projectId, result.turnStatusEvent)
    }
    if (result.enqueuedCallback) {
      this.ctx.eventsBus.emit('approval_callback_enqueued')
    }
    return {
      event: result.event,
      creditHold: result.creditHold,
      creditLedgerEntry: result.creditLedgerEntry,
      committedVaultItems: result.committedVaultItems,
    }
  }

}

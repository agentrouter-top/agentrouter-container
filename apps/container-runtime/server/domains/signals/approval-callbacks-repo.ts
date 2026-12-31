import type { PoolClient } from 'pg'
import { z } from 'zod'
import type {
  ApprovalStatus,
  EventPayload,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapProjectEvent } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import { updateSignalCaseIntakeData } from './signal-helpers.ts'

const ApprovalReceiptInputSchema = z.object({
  cardId: z.string().min(1).optional(),
  status: z.enum(['callback_sent', 'callback_failed']).default('callback_sent'),
  summary: z.string().max(1000).optional(),
  receiptRef: z.string().max(256).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
})

export class ApprovalCallbacksDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async updateCardApprovalStatusTx(
    client: PoolClient,
    projectId: string,
    cardId: string,
    approvalStatus: ApprovalStatus,
  ): Promise<void> {
    const cardRes = await client.query(
      `SELECT seq, payload FROM project_events
       WHERE project_id = $1 AND card_id = $2 AND payload->>'kind' = 'card'
       ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
      [projectId, cardId],
    )
    const row = cardRes.rows[0]
    if (!row) return
    const p = row.payload as Extract<EventPayload, { kind: 'card' }>
    if (p.kind === 'card' && p.card.type === 'approval_gate') {
      const nextPayload: EventPayload = {
        ...p,
        card: {
          ...p.card,
          approvalStatus,
        },
      }
      await client.query(`UPDATE project_events SET payload = $2::jsonb WHERE seq = $1`, [
        row.seq,
        JSON.stringify(nextPayload),
      ])
    }
  }

  async markApprovalCallbackSucceeded(input: {
    callbackId: string
    projectId: string
    cardId: string
    caseId: string | null
    attempts: number
    httpStatus: number
    requestId: string
  }): Promise<void> {
    const emitted = await withTransaction(this.ctx.pool, async (client) => {
      await client.query(
        `UPDATE approval_callbacks
         SET status = 'sent',
             attempts = $2,
             http_status = $3,
             last_error = NULL,
             sent_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [input.callbackId, input.attempts, input.httpStatus],
      )

      if (input.caseId) {
        await client.query(
          `UPDATE signal_cases
           SET status = 'resolved', updated_at = NOW()
           WHERE id = $1 AND status IN ('open', 'mitigated')`,
          [input.caseId],
        )
      }

      const projRes = await client.query(`SELECT intake_data FROM projects WHERE id = $1 FOR UPDATE`, [
        input.projectId,
      ])
      if (projRes.rows[0]) {
        const nextIntake = updateSignalCaseIntakeData(
          (projRes.rows[0].intake_data ?? {}) as Record<string, unknown>,
          {
            status: 'resolved',
            callbackStatus: 'sent',
            callbackSentAt: new Date().toISOString(),
          },
        )
        await client.query(
          `UPDATE projects SET status = 'completed', intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [input.projectId, JSON.stringify(nextIntake)],
        )
      }

      await this.updateCardApprovalStatusTx(client, input.projectId, input.cardId, 'callback_sent')

      const { event } = await this.ctx.appendEventTx(
        client,
        input.projectId,
        { role: 'system', id: 'approval_callback', name: '审批回执' },
        {
          kind: 'text',
          body: '已回执：受审计执行端已确认变更生效。',
          format: 'plain',
          attachments: [],
          lane: 'system',
          meta: {
            callbackStatus: 'sent',
            cardId: input.cardId,
            caseId: input.caseId,
            httpStatus: input.httpStatus,
            requestId: input.requestId,
          },
        },
      )
      return event
    })

    this.ctx.notifyProject(input.projectId, emitted)
  }

  async markApprovalCallbackTerminalFailure(input: {
    callbackId: string
    projectId: string
    cardId: string
    caseId: string | null
    status: 'failed' | 'abandoned'
    attempts: number
    httpStatus: number | null
    lastError: string
    requestId: string
  }): Promise<void> {
    const emitted = await withTransaction(this.ctx.pool, async (client) => {
      await client.query(
        `UPDATE approval_callbacks
         SET status = $2,
             attempts = $3,
             http_status = $4,
             last_error = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [input.callbackId, input.status, input.attempts, input.httpStatus, input.lastError],
      )

      const projRes = await client.query(`SELECT intake_data FROM projects WHERE id = $1 FOR UPDATE`, [
        input.projectId,
      ])
      if (projRes.rows[0]) {
        const nextIntake = updateSignalCaseIntakeData(
          (projRes.rows[0].intake_data ?? {}) as Record<string, unknown>,
          {
            callbackStatus: input.status,
            callbackError: input.lastError,
          },
        )
        await client.query(
          `UPDATE projects SET intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [input.projectId, JSON.stringify(nextIntake)],
        )
      }

      await this.updateCardApprovalStatusTx(client, input.projectId, input.cardId, 'callback_failed')

      const { event } = await this.ctx.appendEventTx(
        client,
        input.projectId,
        { role: 'system', id: 'approval_callback', name: '审批回执' },
        {
          kind: 'text',
          body: `回执失败（${input.status}）：${input.lastError}`,
          format: 'plain',
          attachments: [],
          lane: 'system',
          meta: {
            callbackStatus: input.status,
            cardId: input.cardId,
            caseId: input.caseId,
            httpStatus: input.httpStatus,
            requestId: input.requestId,
            error: input.lastError,
          },
        },
      )
      return event
    })

    this.ctx.notifyProject(input.projectId, emitted)
  }

  async recordApprovalReceipt(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    project: Project
    event: ProjectEvent
    cardId: string
    approvalStatus: 'callback_sent' | 'callback_failed'
    deduplicated: boolean
  }> {
    const body = ApprovalReceiptInputSchema.parse(rawBody ?? {})
    const eventIdemKey = body.idempotencyKey ? `receipt:${body.idempotencyKey}` : undefined

    const result = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      if (projRow.purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }

      if (eventIdemKey) {
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [projectId, eventIdemKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          return {
            project: this.ctx.mapProjectRow(projRow),
            event: existingEvt,
            cardId: body.cardId ?? '',
            approvalStatus: body.status,
            deduplicated: true,
          }
        }
      }

      const cardRes = body.cardId
        ? await client.query(
            `SELECT seq, card_id, payload
             FROM project_events
             WHERE project_id = $1 AND card_id = $2 AND payload->>'kind' = 'card'
             ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
            [projectId, body.cardId],
          )
        : await client.query(
            `SELECT seq, card_id, payload
             FROM project_events
             WHERE project_id = $1
               AND card_id IS NOT NULL
               AND payload->>'kind' = 'card'
               AND payload->'card'->>'type' = 'approval_gate'
             ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
            [projectId],
          )
      const cardRow = cardRes.rows[0]
      if (!cardRow || !cardRow.card_id) {
        throw new HttpError(404, 'card_not_found', `Approval gate card not found on project ${projectId}`)
      }
      const cardId = String(cardRow.card_id)

      await this.updateCardApprovalStatusTx(client, projectId, cardId, body.status)

      const scRes = await client.query(
        `SELECT id FROM signal_cases WHERE project_id = $1 FOR UPDATE`,
        [projectId],
      )
      const caseId = scRes.rows[0] ? String(scRes.rows[0].id) : null
      const nowIso = new Date().toISOString()

      if (body.status === 'callback_sent') {
        if (caseId) {
          await client.query(
            `UPDATE signal_cases SET status = 'resolved', updated_at = NOW()
             WHERE id = $1 AND status IN ('open', 'mitigated')`,
            [caseId],
          )
        }
        await client.query(
          `UPDATE approval_callbacks
           SET status = 'sent', sent_at = COALESCE(sent_at, NOW()), updated_at = NOW()
           WHERE project_id = $1 AND card_id = $2`,
          [projectId, cardId],
        )
        const nextIntake = updateSignalCaseIntakeData(
          (projRow.intake_data ?? {}) as Record<string, unknown>,
          {
            status: 'resolved',
            callbackStatus: 'sent',
            callbackSentAt: nowIso,
            ...(body.receiptRef ? { receiptRef: body.receiptRef } : {}),
          },
        )
        await client.query(
          `UPDATE projects
           SET status = 'completed', intake_data = $2::jsonb, updated_at = NOW()
           WHERE id = $1`,
          [projectId, JSON.stringify(nextIntake)],
        )
      } else {
        await client.query(
          `UPDATE approval_callbacks
           SET status = 'failed', last_error = COALESCE($3, last_error), updated_at = NOW()
           WHERE project_id = $1 AND card_id = $2`,
          [projectId, cardId, body.summary ?? null],
        )
        const nextIntake = updateSignalCaseIntakeData(
          (projRow.intake_data ?? {}) as Record<string, unknown>,
          {
            callbackStatus: 'failed',
            ...(body.summary ? { callbackError: body.summary } : {}),
          },
        )
        await client.query(
          `UPDATE projects SET intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [projectId, JSON.stringify(nextIntake)],
        )
      }

      const actorId = agentIdHeader ?? (projRow.claimed_by ? String(projRow.claimed_by) : 'agent')
      const { event } = await this.ctx.appendEventTx(
        client,
        projectId,
        { role: 'system', id: actorId, name: '审批回执' },
        {
          kind: 'text',
          body:
            body.summary?.trim() ||
            (body.status === 'callback_sent'
              ? '已回执：执行端已确认变更生效。'
              : '回执失败：执行端未确认变更生效。'),
          format: 'plain',
          attachments: [],
          lane: 'system',
          meta: {
            callbackStatus: body.status === 'callback_sent' ? 'sent' : 'failed',
            cardId,
            caseId,
            ...(body.receiptRef ? { receiptRef: body.receiptRef } : {}),
          },
        },
        eventIdemKey,
      )

      const updatedProjRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      return {
        project: this.ctx.mapProjectRow(updatedProjRes.rows[0]!),
        event,
        cardId,
        approvalStatus: body.status,
        deduplicated: false,
      }
    })

    if (!result.deduplicated) {
      this.ctx.notifyProject(projectId, result.event)
    }
    return result
  }
}

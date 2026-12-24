import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type {
  CreditAccount,
  CreditHold,
  CreditLedgerEntry,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import {
  mapCreditAccount,
  mapCreditHold,
  mapCreditLedgerEntry,
} from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'

export class WalletHoldsDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async chargeCreditsTx(
    client: PoolClient,
    input: {
      subject: string
      projectId?: string | null
      amountCredits: number
      reason: string
      idempotencyKey: string
      ledgerType?: 'charge' | 'subscription'
      metadata?: Record<string, unknown>
    },
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry; deduplicated: boolean }> {
    if (!Number.isInteger(input.amountCredits) || input.amountCredits <= 0) {
      throw new HttpError(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }
    const acc = await this.ctx.ensureCreditAccountTx(client, input.subject)
    const existing = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [input.subject, input.idempotencyKey],
    )
    if (existing.rows[0] && existing.rows[0].subject === input.subject) {
      return { account: acc, entry: mapCreditLedgerEntry(existing.rows[0]), deduplicated: true }
    }

    if (acc.balanceCredits < input.amountCredits) {
      throw new HttpError(
        402,
        'insufficient_credits',
        `Insufficient credits: need ${input.amountCredits}, available ${acc.balanceCredits}`,
        { requiredCredits: input.amountCredits, availableCredits: acc.balanceCredits },
      )
    }

    const nextBalance = acc.balanceCredits - input.amountCredits
    const updatedAccRes = await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, updated_at = NOW()
       WHERE subject = $1
       RETURNING *`,
      [input.subject, nextBalance],
    )
    const updatedAcc = mapCreditAccount(updatedAccRes.rows[0]!)

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const ledgerType = input.ledgerType ?? 'charge'
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        input.subject,
        ledgerType,
        input.amountCredits,
        updatedAcc.balanceCredits,
        updatedAcc.heldCredits,
        input.projectId ?? null,
        input.idempotencyKey,
        input.reason,
        JSON.stringify(input.metadata ?? {}),
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    if (ledgerType === 'subscription') {
      await enqueueTelemetryEvent(client, {
        idempotencyKey: `ledger:${entry.id}`,
        occurredAt: entry.createdAt,
        eventType: 'custom',
        externalOrderId: input.projectId ?? null,
        customerRef: input.subject,
        revenueFen: 0,
        creditsDelta: -input.amountCredits,
        status: 'subscription',
        dimensions: {
          ...this.ctx.telemetryBaseDimensions(),
          ledgerType: 'subscription',
          livemode: true,
          isSimulated: false,
          ...(typeof input.metadata?.planId === 'string' ? { planId: input.metadata.planId } : {}),
        },
      })
    }
    this.ctx.emitBusinessMutation()
    return {
      account: updatedAcc,
      entry,
      deduplicated: false,
    }
  }

  async holdCreditsTx(
    client: PoolClient,
    input: {
      subject: string
      projectId: string
      cardId?: string
      amountCredits: number
      reason: string
      idempotencyKey: string
    },
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }> {
    const acc = await this.ctx.ensureCreditAccountTx(client, input.subject)
    const existingLedger = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [input.subject, input.idempotencyKey],
    )
    if (existingLedger.rows[0]?.hold_id && existingLedger.rows[0].subject === input.subject) {
      const holdRes = await client.query(
        `SELECT * FROM credit_holds WHERE id = $1`,
        [existingLedger.rows[0].hold_id],
      )
      if (holdRes.rows[0]) {
        const existingHold = mapCreditHold(holdRes.rows[0])
        if (existingHold.projectId !== input.projectId) {
          throw new HttpError(
            409,
            'idempotency_key_conflict',
            'Idempotency key already belongs to another project',
          )
        }
        return {
          hold: existingHold,
          entry: mapCreditLedgerEntry(existingLedger.rows[0]),
        }
      }
    }

    if (acc.balanceCredits < input.amountCredits) {
      throw new HttpError(
        402,
        'insufficient_credits',
        `Insufficient credits: need ${input.amountCredits}, available ${acc.balanceCredits}`,
        { requiredCredits: input.amountCredits, availableCredits: acc.balanceCredits },
      )
    }

    const nextBalance = acc.balanceCredits - input.amountCredits
    const nextHeld = acc.heldCredits + input.amountCredits
    await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, held_credits = $3, updated_at = NOW()
       WHERE subject = $1`,
      [input.subject, nextBalance, nextHeld],
    )

    const holdId = `hld_${randomUUID().slice(0, 12)}`
    const holdRes = await client.query(
      `INSERT INTO credit_holds (id, subject, project_id, card_id, amount_credits, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'held', NOW())
       RETURNING *`,
      [holdId, input.subject, input.projectId, input.cardId ?? null, input.amountCredits],
    )

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, hold_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, 'hold', $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        input.subject,
        input.amountCredits,
        nextBalance,
        nextHeld,
        input.projectId,
        holdId,
        input.idempotencyKey,
        input.reason,
        JSON.stringify(input.cardId ? { cardId: input.cardId } : {}),
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    await enqueueTelemetryEvent(client, {
      idempotencyKey: `ledger:${entry.id}`,
      occurredAt: entry.createdAt,
      eventType: 'custom',
      externalOrderId: input.projectId,
      customerRef: input.subject,
      revenueFen: 0,
      creditsDelta: -input.amountCredits,
      status: 'hold',
      dimensions: {
        ...this.ctx.telemetryBaseDimensions(),
        ledgerType: 'hold',
        holdId,
        livemode: true,
        isSimulated: false,
      },
    })
    this.ctx.emitBusinessMutation()

    return {
      hold: mapCreditHold(holdRes.rows[0]!),
      entry,
    }
  }

  async settleHoldTx(
    client: PoolClient,
    holdId: string,
    expectedProjectId: string,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }> {
    const holdRes = await client.query(
      `SELECT * FROM credit_holds WHERE id = $1 FOR UPDATE`,
      [holdId],
    )
    const holdRow = holdRes.rows[0]
    if (!holdRow) {
      throw new HttpError(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    const hold = mapCreditHold(holdRow)
    if (hold.projectId !== expectedProjectId) {
      throw new HttpError(
        409,
        'hold_project_mismatch',
        `Credit hold ${holdId} belongs to project ${hold.projectId}, not ${expectedProjectId}`,
      )
    }

    const existingLedger = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [hold.subject, idempotencyKey],
    )
    if (existingLedger.rows[0]?.hold_id === hold.id && existingLedger.rows[0].subject === hold.subject) {
      return {
        hold,
        entry: mapCreditLedgerEntry(existingLedger.rows[0]),
      }
    }

    if (hold.status !== 'held') {
      throw new HttpError(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = await this.ctx.ensureCreditAccountTx(client, hold.subject)
    const nextHeld = Math.max(0, acc.heldCredits - hold.amountCredits)
    await client.query(
      `UPDATE credit_accounts SET held_credits = $2, updated_at = NOW() WHERE subject = $1`,
      [hold.subject, nextHeld],
    )

    const updatedHoldRes = await client.query(
      `UPDATE credit_holds SET status = 'settled', resolved_at = NOW() WHERE id = $1 RETURNING *`,
      [holdId],
    )

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, hold_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, 'settle', $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        hold.subject,
        hold.amountCredits,
        acc.balanceCredits,
        nextHeld,
        hold.projectId,
        hold.id,
        idempotencyKey,
        reason,
      ],
    )

    return {
      hold: mapCreditHold(updatedHoldRes.rows[0]!),
      entry: mapCreditLedgerEntry(entryRes.rows[0]!),
    }
  }

  async releaseHoldTx(
    client: PoolClient,
    holdId: string,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ hold: CreditHold; entry: CreditLedgerEntry }> {
    const holdRes = await client.query(
      `SELECT * FROM credit_holds WHERE id = $1 FOR UPDATE`,
      [holdId],
    )
    const holdRow = holdRes.rows[0]
    if (!holdRow) {
      throw new HttpError(404, 'hold_not_found', `Credit hold not found: ${holdId}`)
    }
    const hold = mapCreditHold(holdRow)

    const existingLedger = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [hold.subject, idempotencyKey],
    )
    if (existingLedger.rows[0]?.hold_id === hold.id && existingLedger.rows[0].subject === hold.subject) {
      return {
        hold,
        entry: mapCreditLedgerEntry(existingLedger.rows[0]),
      }
    }

    if (hold.status !== 'held') {
      throw new HttpError(409, 'hold_already_resolved', `Credit hold ${holdId} is already ${hold.status}`)
    }

    const acc = await this.ctx.ensureCreditAccountTx(client, hold.subject)
    const nextHeld = Math.max(0, acc.heldCredits - hold.amountCredits)
    const nextBalance = acc.balanceCredits + hold.amountCredits
    await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, held_credits = $3, updated_at = NOW()
       WHERE subject = $1`,
      [hold.subject, nextBalance, nextHeld],
    )

    const updatedHoldRes = await client.query(
      `UPDATE credit_holds SET status = 'released', resolved_at = NOW() WHERE id = $1 RETURNING *`,
      [holdId],
    )

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, hold_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, 'release', $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        hold.subject,
        hold.amountCredits,
        nextBalance,
        nextHeld,
        hold.projectId,
        hold.id,
        idempotencyKey,
        reason,
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    await enqueueTelemetryEvent(client, {
      idempotencyKey: `ledger:${entry.id}`,
      occurredAt: entry.createdAt,
      eventType: 'custom',
      externalOrderId: hold.projectId,
      customerRef: hold.subject,
      revenueFen: 0,
      creditsDelta: hold.amountCredits,
      status: 'release',
      dimensions: {
        ...this.ctx.telemetryBaseDimensions(),
        ledgerType: 'release',
        holdId: hold.id,
        livemode: true,
        isSimulated: false,
      },
    })
    this.ctx.emitBusinessMutation()

    return {
      hold: mapCreditHold(updatedHoldRes.rows[0]!),
      entry,
    }
  }

}

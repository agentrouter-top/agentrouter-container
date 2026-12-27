import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  TopUpCreditsRequestSchema,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
} from '@agentrouter-top/container-protocol'
import { isSimulatedLedgerKey } from '../../access-gate.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { enqueueTelemetryEvent } from '../../telemetry.ts'
import {
  clearFrozenUnpaidTrialsOnPaidFundingTx,
} from './trial-grants-repo.ts'
import {
  mapCreditAccount,
  mapCreditHold,
  mapCreditLedgerEntry,
  toIso,
  toIsoOrNull,
} from '../shared/mappers.ts'
import type { CreditStatusResult, StoreDomainContext } from '../shared/types.ts'

export class WalletDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async ensureCreditAccountTx(client: PoolClient, subject: string): Promise<CreditAccount> {
    await client.query(
      `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
       VALUES ($1, 0, 0, 'CNY', 100, NOW())
       ON CONFLICT (subject) DO NOTHING`,
      [subject],
    )
    const { rows } = await client.query(
      `SELECT * FROM credit_accounts WHERE subject = $1 FOR UPDATE`,
      [subject],
    )
    return mapCreditAccount(rows[0]!)
  }

  async getCreditStatus(subject: string, displayName?: string | null): Promise<CreditStatusResult> {
    if (this.ctx.autoGrantStarterCredits) {
      await this.ctx.ensurePersonalBillingAccount(subject, displayName)
    } else {
      await this.ctx.pool.query(
        `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
         VALUES ($1, 0, 0, 'CNY', 100, NOW())
         ON CONFLICT (subject) DO NOTHING`,
        [subject],
      )
    }
    const accRes = await this.ctx.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [subject])
    const holdsRes = await this.ctx.pool.query(
      `SELECT * FROM credit_holds WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    const ledgerRes = await this.ctx.pool.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 ORDER BY created_at ASC`,
      [subject],
    )
    return {
      account: mapCreditAccount(accRes.rows[0]!),
      holds: holdsRes.rows.map(mapCreditHold),
      ledger: ledgerRes.rows.map(mapCreditLedgerEntry),
    }
  }

  async grantCredits(input: {
    subject: string
    amountCredits: number
    reason?: string
    idempotencyKey?: string
  }): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    const subject = input.subject.trim()
    if (!subject) throw new HttpError(400, 'invalid_subject', 'subject is required')
    const deposited = await this.applyCreditDeposit(
      subject,
      'grant',
      input.amountCredits,
      input.reason?.trim() || 'Admin credit grant',
      input.idempotencyKey?.trim() || `grant_${randomUUID()}`,
    )
    const reconciled = await this.ctx.reconcileBlockedProjectsForSubject(subject)
    if (reconciled.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.ctx.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
        subject,
      ])
      if (accRes.rows[0]) {
        return { account: mapCreditAccount(accRes.rows[0]), entry: deposited.entry }
      }
    }
    return deposited
  }

  async topUpCredits(
    subject: string,
    rawBody: unknown,
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    const body = TopUpCreditsRequestSchema.parse(rawBody)
    const deposited = await this.applyCreditDeposit(
      subject,
      'topup',
      body.amountCredits,
      body.reason,
      body.idempotencyKey,
    )
    const reconciled = await this.ctx.reconcileBlockedProjectsForSubject(subject)
    if (reconciled.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.ctx.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
        subject,
      ])
      if (accRes.rows[0]) {
        return { account: mapCreditAccount(accRes.rows[0]), entry: deposited.entry }
      }
    }
    return deposited
  }

  async applyCreditDepositTx(
    client: PoolClient,
    subject: string,
    type: 'grant' | 'topup',
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
    metadata: Record<string, unknown> = {},
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    const acc = await this.ensureCreditAccountTx(client, subject)
    const existing = await client.query(
      `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
      [subject, idempotencyKey],
    )
    if (existing.rows[0] && existing.rows[0].subject === subject) {
      return { account: acc, entry: mapCreditLedgerEntry(existing.rows[0]) }
    }

    const nextBalance = acc.balanceCredits + amountCredits
    const updatedAccRes = await client.query(
      `UPDATE credit_accounts
       SET balance_credits = $2, updated_at = NOW()
       WHERE subject = $1
       RETURNING *`,
      [subject, nextBalance],
    )
    const updatedAcc = mapCreditAccount(updatedAccRes.rows[0]!)

    const entryId = `led_${randomUUID().slice(0, 12)}`
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        subject,
        type,
        amountCredits,
        updatedAcc.balanceCredits,
        updatedAcc.heldCredits,
        idempotencyKey,
        reason,
        JSON.stringify(metadata),
      ],
    )
    const entry = mapCreditLedgerEntry(entryRes.rows[0]!)
    const simulated = isSimulatedLedgerKey(idempotencyKey, metadata)
    if (type === 'topup' && amountCredits > 0 && !simulated) {
      await clearFrozenUnpaidTrialsOnPaidFundingTx(client, subject)
    }
    if (type === 'grant') {
      await enqueueTelemetryEvent(client, {
        idempotencyKey: `ledger:${entry.id}`,
        occurredAt: entry.createdAt,
        eventType: 'custom',
        customerRef: subject,
        revenueFen: 0,
        creditsDelta: amountCredits,
        status: 'grant',
        dimensions: {
          ...this.ctx.telemetryBaseDimensions(),
          ledgerType: 'grant',
          livemode: true,
          isSimulated: false,
        },
      })
    } else if (type === 'topup' && !idempotencyKey.startsWith('epay:') && !idempotencyKey.startsWith('devsim:')) {
      await enqueueTelemetryEvent(client, {
        idempotencyKey: `ledger:${entry.id}`,
        occurredAt: entry.createdAt,
        eventType: 'topup.paid',
        customerRef: subject,
        revenueFen: amountCredits,
        creditsDelta: amountCredits,
        status: 'paid',
        dimensions: {
          ...this.ctx.telemetryBaseDimensions(),
          source: simulated ? 'simulated_topup' : 'direct_topup',
          livemode: !simulated,
          isSimulated: simulated,
        },
      })
    }
    this.ctx.emitBusinessMutation()
    return { account: updatedAcc, entry }
  }

  async applyCreditDeposit(
    subject: string,
    type: 'grant' | 'topup',
    amountCredits: number,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    if (!Number.isInteger(amountCredits) || amountCredits <= 0) {
      throw new HttpError(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }

    try {
      return await withTransaction(this.ctx.pool, (client) =>
        this.applyCreditDepositTx(client, subject, type, amountCredits, reason, idempotencyKey),
      )
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        const existing = await this.ctx.pool.query(
          `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
          [subject, idempotencyKey],
        )
        if (existing.rows[0] && existing.rows[0].subject === subject) {
          const accRes = await this.ctx.pool.query(
            `SELECT * FROM credit_accounts WHERE subject = $1`,
            [subject],
          )
          if (accRes.rows[0]) {
            return {
              account: mapCreditAccount(accRes.rows[0]),
              entry: mapCreditLedgerEntry(existing.rows[0]),
            }
          }
        }
      }
      throw err
    }
  }

  async createTopUpOrder(input: {
    subject: string
    amountYuan: number
    paymentType: 'alipay' | 'wxpay'
    idempotencyKey?: string
    buildCheckoutUrl: (order: { orderId: string; outTradeNo: string; amountFen: number }) => string
  }): Promise<{
    orderId: string
    outTradeNo: string
    amountCredits: number
    amountFen: number
    status: string
    checkoutUrl: string
  }> {
    const amountFen = Math.round(input.amountYuan * 100)
    if (
      !Number.isSafeInteger(amountFen) ||
      amountFen <= 0 ||
      Math.abs(amountFen - input.amountYuan * 100) > 1e-6
    ) {
      throw new HttpError(
        400,
        'invalid_amount',
        'amountYuan must be a positive amount with at most 2 decimal places',
      )
    }
    const amountCredits = amountFen // ¥1 = 100 fen = 100 credits

    const outTradeNo = input.idempotencyKey
      ? `tr_${createHash('sha256').update(`${input.subject}:${input.idempotencyKey}`).digest('hex').slice(0, 24)}`
      : `tr_${randomUUID().replace(/-/g, '').slice(0, 24)}`

    if (input.idempotencyKey) {
      const existing = await this.ctx.pool.query(
        `SELECT * FROM topup_orders WHERE out_trade_no = $1`,
        [outTradeNo],
      )
      if (existing.rows[0] && existing.rows[0].subject === input.subject) {
        const row = existing.rows[0]
        return {
          orderId: String(row.id),
          outTradeNo: String(row.out_trade_no),
          amountCredits: Number(row.amount_credits),
          amountFen: Number(row.amount_fen),
          status: String(row.status),
          checkoutUrl: String(row.desk_url ?? ''),
        }
      }
    }

    const orderId = `ord_${randomUUID().slice(0, 12)}`
    const checkoutUrl = input.buildCheckoutUrl({ orderId, outTradeNo, amountFen })

    await this.ctx.pool.query(
      `INSERT INTO topup_orders (
         id, subject, out_trade_no, amount_credits, amount_fen, status, desk_url, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'pending', $6, NOW())`,
      [orderId, input.subject, outTradeNo, amountCredits, amountFen, checkoutUrl],
    )

    return {
      orderId,
      outTradeNo,
      amountCredits,
      amountFen,
      status: 'pending',
      checkoutUrl,
    }
  }

  async getTopUpOrder(
    subject: string,
    orderId: string,
  ): Promise<{
    id: string
    outTradeNo: string
    status: string
    amountCredits: number
    amountFen: number
    createdAt: string
    paidAt: string | null
  }> {
    const { rows } = await this.ctx.pool.query(`SELECT * FROM topup_orders WHERE id = $1`, [orderId])
    if (!rows[0]) {
      throw new HttpError(404, 'order_not_found', `Top-up order not found: ${orderId}`)
    }
    const row = rows[0]
    if (row.subject !== subject) {
      throw new HttpError(403, 'forbidden', 'Top-up order belongs to another subject')
    }
    return {
      id: String(row.id),
      outTradeNo: String(row.out_trade_no),
      status: String(row.status),
      amountCredits: Number(row.amount_credits),
      amountFen: Number(row.amount_fen),
      createdAt: toIso(row.created_at),
      paidAt: toIsoOrNull(row.paid_at),
    }
  }

  async completeEpayTopUpOrder(input: {
    outTradeNo: string
    paidFen: number
    tradeNo?: string
  }): Promise<{ orderId: string; alreadyPaid: boolean }> {
    const txRes = await withTransaction(this.ctx.pool, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM topup_orders WHERE out_trade_no = $1 FOR UPDATE`,
        [input.outTradeNo],
      )
      if (!rows[0]) {
        throw new HttpError(404, 'order_not_found', `Top-up order not found: ${input.outTradeNo}`)
      }
      const row = rows[0]
      const expectedFen = Number(row.amount_fen)
      if (expectedFen !== input.paidFen) {
        throw new HttpError(
          400,
          'amount_mismatch',
          `Paid amount (${input.paidFen} fen) does not match order amount (${expectedFen} fen)`,
        )
      }
      if (row.status === 'paid') {
        return { orderId: String(row.id), subject: String(row.subject), alreadyPaid: true }
      }

      await client.query(
        `UPDATE topup_orders SET status = 'paid', paid_at = NOW() WHERE id = $1`,
        [row.id],
      )

      await this.applyCreditDepositTx(
        client,
        String(row.subject),
        'topup',
        Number(row.amount_credits),
        `Epay top-up (${input.outTradeNo})`,
        `epay:${input.outTradeNo}`,
        input.tradeNo ? { tradeNo: input.tradeNo } : {},
      )

      await enqueueTelemetryEvent(client, {
        idempotencyKey: `topup:${String(row.id)}`,
        occurredAt: new Date().toISOString(),
        eventType: 'topup.paid',
        customerRef: String(row.subject),
        revenueFen: Number(row.amount_fen),
        creditsDelta: Number(row.amount_credits),
        status: 'paid',
        dimensions: {
          ...this.ctx.telemetryBaseDimensions(),
          outTradeNo: input.outTradeNo,
          ...(input.tradeNo ? { tradeNo: input.tradeNo } : {}),
        },
      })

      return { orderId: String(row.id), subject: String(row.subject), alreadyPaid: false }
    })

    if (!txRes.alreadyPaid) {
      const storeAccId = this.ctx.billingAuthority?.resolveStoreAccountId(txRes.subject)
      if (storeAccId) this.ctx.billingAuthority?.invalidateStoreAccountCache(storeAccId)
      await this.ctx.reconcileBlockedProjectsForSubject(txRes.subject)
    }
    return { orderId: txRes.orderId, alreadyPaid: txRes.alreadyPaid }
  }

}

import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  BridgePromoteSpaceFileRequestSchema,
  ClaimProjectRequestSchema,
  CreateProjectInputSchema,
  CreateVaultProfileInputSchema,
  GrantProjectQuotaRequestSchema,
  HeartbeatRequestSchema,
  PostAgentEventInputSchema,
  PromoteProjectFileRequestSchema,
  ProposeVaultRequestSchema,
  PublishDeliverablesRequestSchema,
  ReleaseProjectRequestSchema,
  ReportProjectUsageRequestSchema,
  RespondCardRequestSchema,
  SafeRelativePathSchema,
  SharedSpaceScopeSchema,
  StudioStatusSummarySchema,
  TopUpCreditsRequestSchema,
  UnlockUploadRequestSchema,
  UpdateStudioStatusRequestSchema,
  UpsertVaultItemInputSchema,
  computeBillableTokens,
  evaluateUsageQuotaState,
  isProjectQuotaBlocked,
  type BridgeProjectSpacesResponse,
  type CardResponseAction,
  type ContainerDefinition,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
  type DeliverableFileRef,
  type EventAttachment,
  type EventLane,
  type EventPayload,
  type InteractiveCard,
  type PaymentStatus,
  type Project,
  type ProjectEvent,
  type ProjectQuotaStatus,
  type ProjectStatus,
  type ProjectUsageHistoryItem,
  type ProjectUsageSummary,
  type SandboxArea,
  type SandboxFile,
  type SandboxFileDescriptor,
  type SharedSpaceScope,
  type SharedSpacesSnapshot,
  type SpaceFile,
  type StudioStatusSummary,
  type UsageQuotaPolicy,
  type UsageReportStep,
  type VaultItem,
  type VaultProfile,
  type WorkflowMode,
} from '@agentrouter-top/container-protocol'
import { hashPassword, verifyPassword } from './auth.ts'
import { withTransaction } from './db.ts'
import { HttpError } from './errors.ts'
import type { SandboxStorage } from './storage.ts'

const RegisterLocalAccountSchema = z.object({
  username: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._-]{2,64}$/, 'username must be 2-64 characters of [a-zA-Z0-9._-]'),
  password: z.string().min(6).max(128),
  name: z.string().trim().min(1).max(128).optional(),
  bindGuest: z.boolean().optional(),
})

const LoginLocalAccountSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(128),
})

const AI_TRIGGERING_CARD_ACTIONS = new Set<CardResponseAction>([
  'approve',
  'submit',
  'request_revision',
  'request_changes',
])

const DANGEROUS_SPACE_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.scr',
  '.vbs',
  '.vbe',
  '.ps1',
  '.psm1',
  '.dll',
  '.so',
  '.dylib',
  '.sh',
  '.bash',
  '.jar',
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.js',
  '.mjs',
  '.cjs',
  '.php',
  '.asp',
  '.aspx',
  '.jsp',
])

const DANGEROUS_SPACE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/x-msdownload',
  'application/x-dosexec',
  'application/x-sh',
])

function inferSpaceMimeType(filename: string, rawMime?: string): string {
  const baseMime = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (baseMime && baseMime !== 'application/octet-stream') {
    return rawMime!.trim()
  }
  switch (path.extname(filename).toLowerCase()) {
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.pdf':
      return 'application/pdf'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.doc':
      return 'application/msword'
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.xls':
      return 'application/vnd.ms-excel'
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case '.ppt':
      return 'application/vnd.ms-powerpoint'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.zip':
      return 'application/zip'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    default:
      return baseMime || 'application/octet-stream'
  }
}

function buildAllowedSpaceExtensionSet(configured?: string[]): Set<string> | null {
  if (!configured || configured.length === 0) return null
  const set = new Set<string>()
  for (const raw of configured) {
    const ext = raw.trim().toLowerCase()
    if (!ext) continue
    const normalized = ext.startsWith('.') ? ext : `.${ext}`
    set.add(normalized)
  }
  if (set.has('.jpg')) set.add('.jpeg')
  if (set.has('.jpeg')) set.add('.jpg')
  if (set.has('.md')) set.add('.markdown')
  if (set.has('.xlsx')) {
    set.add('.xls')
    set.add('.csv')
  }
  if (set.has('.pptx')) set.add('.ppt')
  if (set.has('.png') || set.has('.jpg')) set.add('.webp')
  return set
}

export interface CreditStatusResult {
  account: CreditAccount
  holds: CreditHold[]
  ledger: CreditLedgerEntry[]
}

export class ContainerStore {
  readonly pool: Pool
  readonly storage: SandboxStorage
  readonly container: ContainerDefinition
  readonly eventsBus = new EventEmitter()

  constructor(options: {
    pool: Pool
    storage: SandboxStorage
    container: ContainerDefinition
  }) {
    this.pool = options.pool
    this.storage = options.storage
    this.container = options.container
    this.eventsBus.setMaxListeners(200)
  }

  async syncContainerConfig(): Promise<void> {
    await this.pool.query(
      `INSERT INTO container_config (id, version, definition, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE
       SET version = EXCLUDED.version,
           definition = EXCLUDED.definition,
           updated_at = NOW()`,
      [this.container.id, this.container.version, JSON.stringify(this.container)],
    )
  }

  async checkHealth(): Promise<{ dbOk: boolean; storageOk: boolean }> {
    await this.pool.query('SELECT 1')
    await this.storage.checkAccessible()
    return { dbOk: true, storageOk: true }
  }

  private notifyProject(projectId: string, event: ProjectEvent): void {
    this.eventsBus.emit(`project:${projectId}`, event)
  }

  private notifyStudioStatus(projectId: string, studioStatus: StudioStatusSummary): void {
    this.eventsBus.emit(`studio_status:${projectId}`, studioStatus)
  }

  private notifyUsageStatus(projectId: string, usageSummary: ProjectUsageSummary): void {
    this.eventsBus.emit(`usage_status:${projectId}`, usageSummary)
  }

  private getUsageQuotaPolicy(): UsageQuotaPolicy | null {
    const policy = this.container.pricingPolicy?.usageQuota
    return policy?.enabled ? policy : null
  }

  private mapProjectRow(
    row: Record<string, unknown>,
    availableBalanceCredits?: number,
  ): Project {
    return mapProject(row, this.getUsageQuotaPolicy(), availableBalanceCredits)
  }

  // ---- Local Account Auth --------------------------------------------------------------------------------

  async hasCustomerAccount(subject: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`,
      [subject],
    )
    return rows.length > 0
  }

  async registerLocalAccount(
    rawBody: unknown,
    guestSubject?: string | null,
  ): Promise<{
    subject: string
    username: string
    name: string
  }> {
    const body = RegisterLocalAccountSchema.parse(rawBody)
    const shouldBindGuest = Boolean(
      guestSubject && guestSubject.startsWith('gst_') && body.bindGuest !== false,
    )
    if (shouldBindGuest && (await this.hasCustomerAccount(guestSubject!))) {
      throw new HttpError(
        409,
        'guest_already_bound',
        'Guest session is already bound to an account',
      )
    }

    const subject = shouldBindGuest ? guestSubject! : `loc_${body.username}`
    const displayName = body.name ?? body.username
    const passwordHash = await hashPassword(body.password)

    try {
      await this.pool.query(
        `INSERT INTO customer_accounts (subject, username, display_name, password_hash, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [subject, body.username, displayName, passwordHash],
      )
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        if (shouldBindGuest && (await this.hasCustomerAccount(guestSubject!))) {
          throw new HttpError(
            409,
            'guest_already_bound',
            'Guest session is already bound to an account',
          )
        }
        throw new HttpError(409, 'username_taken', `Username "${body.username}" is already taken`)
      }
      throw err
    }

    return { subject, username: body.username, name: displayName }
  }

  async loginLocalAccount(rawBody: unknown): Promise<{
    subject: string
    username: string
    name: string
  }> {
    const body = LoginLocalAccountSchema.parse(rawBody)
    const { rows } = await this.pool.query(
      `SELECT subject, username, display_name, password_hash
       FROM customer_accounts
       WHERE username = $1`,
      [body.username],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(401, 'invalid_credentials', 'Invalid username or password')
    }
    const ok = await verifyPassword(body.password, String(row.password_hash))
    if (!ok) {
      throw new HttpError(401, 'invalid_credentials', 'Invalid username or password')
    }
    return {
      subject: String(row.subject),
      username: String(row.username),
      name: String(row.display_name),
    }
  }

  // ---- Atomic Credit Wallet & Ledger ---------------------------------------------------------------------

  private async ensureCreditAccountTx(client: PoolClient, subject: string): Promise<CreditAccount> {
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

  async getCreditStatus(subject: string): Promise<CreditStatusResult> {
    await this.pool.query(
      `INSERT INTO credit_accounts (subject, balance_credits, held_credits, currency, credits_per_yuan, updated_at)
       VALUES ($1, 0, 0, 'CNY', 100, NOW())
       ON CONFLICT (subject) DO NOTHING`,
      [subject],
    )
    const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [subject])
    const holdsRes = await this.pool.query(
      `SELECT * FROM credit_holds WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    const ledgerRes = await this.pool.query(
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
    const reconciled = await this.reconcileBlockedProjectsForSubject(subject)
    if (reconciled.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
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
    const reconciled = await this.reconcileBlockedProjectsForSubject(subject)
    if (reconciled.some((r) => r.chargedCredits > 0)) {
      const accRes = await this.pool.query(`SELECT * FROM credit_accounts WHERE subject = $1`, [
        subject,
      ])
      if (accRes.rows[0]) {
        return { account: mapCreditAccount(accRes.rows[0]), entry: deposited.entry }
      }
    }
    return deposited
  }

  private async applyCreditDepositTx(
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
    return { account: updatedAcc, entry: mapCreditLedgerEntry(entryRes.rows[0]!) }
  }

  private async applyCreditDeposit(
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
      return await withTransaction(this.pool, (client) =>
        this.applyCreditDepositTx(client, subject, type, amountCredits, reason, idempotencyKey),
      )
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        const existing = await this.pool.query(
          `SELECT * FROM credit_ledger WHERE subject = $1 AND idempotency_key = $2`,
          [subject, idempotencyKey],
        )
        if (existing.rows[0] && existing.rows[0].subject === subject) {
          const accRes = await this.pool.query(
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
      const existing = await this.pool.query(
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

    await this.pool.query(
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
    const { rows } = await this.pool.query(`SELECT * FROM topup_orders WHERE id = $1`, [orderId])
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
    const txRes = await withTransaction(this.pool, async (client) => {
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

      return { orderId: String(row.id), subject: String(row.subject), alreadyPaid: false }
    })

    if (!txRes.alreadyPaid) {
      await this.reconcileBlockedProjectsForSubject(txRes.subject)
    }
    return { orderId: txRes.orderId, alreadyPaid: txRes.alreadyPaid }
  }

  private async chargeCreditsTx(
    client: PoolClient,
    input: {
      subject: string
      projectId: string
      amountCredits: number
      reason: string
      idempotencyKey: string
      metadata?: Record<string, unknown>
    },
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry; deduplicated: boolean }> {
    if (!Number.isInteger(input.amountCredits) || input.amountCredits <= 0) {
      throw new HttpError(400, 'invalid_amount', 'amountCredits must be a positive integer')
    }
    const acc = await this.ensureCreditAccountTx(client, input.subject)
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
    const entryRes = await client.query(
      `INSERT INTO credit_ledger (
         id, subject, type, amount_credits, balance_after, held_after,
         project_id, idempotency_key, reason, metadata, created_at
       ) VALUES ($1, $2, 'charge', $3, $4, $5, $6, $7, $8, $9::jsonb, NOW())
       RETURNING *`,
      [
        entryId,
        input.subject,
        input.amountCredits,
        updatedAcc.balanceCredits,
        updatedAcc.heldCredits,
        input.projectId,
        input.idempotencyKey,
        input.reason,
        JSON.stringify(input.metadata ?? {}),
      ],
    )
    return {
      account: updatedAcc,
      entry: mapCreditLedgerEntry(entryRes.rows[0]!),
      deduplicated: false,
    }
  }

  private async holdCreditsTx(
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
    const acc = await this.ensureCreditAccountTx(client, input.subject)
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

    return {
      hold: mapCreditHold(holdRes.rows[0]!),
      entry: mapCreditLedgerEntry(entryRes.rows[0]!),
    }
  }

  private async settleHoldTx(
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

    const acc = await this.ensureCreditAccountTx(client, hold.subject)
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

  private async releaseHoldTx(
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

    const acc = await this.ensureCreditAccountTx(client, hold.subject)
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

    return {
      hold: mapCreditHold(updatedHoldRes.rows[0]!),
      entry: mapCreditLedgerEntry(entryRes.rows[0]!),
    }
  }

  // ---- Customer Vault ------------------------------------------------------------------------------------

  async listVaultProfiles(subject: string): Promise<VaultProfile[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM vault_profiles WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return rows.map(mapVaultProfile)
  }

  async createVaultProfile(subject: string, rawBody: unknown): Promise<VaultProfile> {
    const body = CreateVaultProfileInputSchema.parse(rawBody)
    const id = `vpf_${randomUUID().slice(0, 12)}`
    const { rows } = await this.pool.query(
      `INSERT INTO vault_profiles (
         id, subject, container_id, profile_type, name, description, metadata, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW(), NOW())
       RETURNING *`,
      [
        id,
        subject,
        this.container.id,
        body.profileType,
        body.name,
        body.description ?? null,
        JSON.stringify(body.metadata),
      ],
    )
    return mapVaultProfile(rows[0]!)
  }

  async getVaultProfileWithItems(
    subject: string,
    profileId: string,
  ): Promise<{ profile: VaultProfile; items: VaultItem[] }> {
    const profRes = await this.pool.query(`SELECT * FROM vault_profiles WHERE id = $1`, [profileId])
    if (!profRes.rows[0]) {
      throw new HttpError(404, 'vault_profile_not_found', `Vault profile not found: ${profileId}`)
    }
    const profile = mapVaultProfile(profRes.rows[0])
    if (profile.subject !== subject) {
      throw new HttpError(403, 'forbidden', 'Vault profile belongs to another subject')
    }
    const itemsRes = await this.pool.query(
      `SELECT * FROM vault_items WHERE profile_id = $1 ORDER BY created_at ASC`,
      [profileId],
    )
    return { profile, items: itemsRes.rows.map(mapVaultItem) }
  }

  async listVaultItems(subject: string, profileId?: string): Promise<VaultItem[]> {
    if (profileId) {
      const { items } = await this.getVaultProfileWithItems(subject, profileId)
      return items
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM vault_items WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return rows.map(mapVaultItem)
  }

  async createVaultItem(
    subject: string,
    profileId: string | undefined,
    rawBody: unknown,
  ): Promise<VaultItem> {
    const body = UpsertVaultItemInputSchema.parse(rawBody)

    return withTransaction(this.pool, async (client) => {
      let resolvedProfileId = profileId
      if (resolvedProfileId) {
        const profRes = await client.query(`SELECT subject FROM vault_profiles WHERE id = $1`, [
          resolvedProfileId,
        ])
        if (!profRes.rows[0]) {
          throw new HttpError(404, 'vault_profile_not_found', `Vault profile not found: ${resolvedProfileId}`)
        }
        if (profRes.rows[0].subject !== subject) {
          throw new HttpError(403, 'forbidden', 'Vault profile belongs to another subject')
        }
      } else {
        const existing = await client.query(
          `SELECT id FROM vault_profiles WHERE subject = $1 ORDER BY created_at ASC LIMIT 1`,
          [subject],
        )
        if (existing.rows[0]) {
          resolvedProfileId = existing.rows[0].id as string
        } else {
          resolvedProfileId = `vpf_${randomUUID().slice(0, 12)}`
          await client.query(
            `INSERT INTO vault_profiles (
               id, subject, container_id, profile_type, name, metadata, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW(), NOW())`,
            [
              resolvedProfileId,
              subject,
              this.container.id,
              this.container.vaultSchema?.profileType ?? 'default',
              `${subject} Vault`,
            ],
          )
        }
      }

      const id = `vit_${randomUUID().slice(0, 12)}`
      const { rows } = await client.query(
        `INSERT INTO vault_items (
           id, profile_id, subject, category, title, summary, content, file_ids, tags, verified, expires_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, TRUE, $10, NOW(), NOW())
         RETURNING *`,
        [
          id,
          resolvedProfileId,
          subject,
          body.category,
          body.title,
          body.summary ?? null,
          JSON.stringify(body.content),
          JSON.stringify(body.fileIds),
          JSON.stringify(body.tags),
          body.expiresAt ?? null,
        ],
      )
      return mapVaultItem(rows[0]!)
    })
  }

  // ---- Projects ------------------------------------------------------------------------------------------

  async listProjectsBySubject(subject: string): Promise<Project[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM projects WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return rows.map((r) => this.mapProjectRow(r))
  }

  async listProjectsForBridge(statuses: ProjectStatus[] | null, limit = 50): Promise<Project[]> {
    const boundedLimit = Math.max(1, Math.min(100, limit))
    if (statuses && statuses.length > 0) {
      const { rows } = await this.pool.query(
        `SELECT * FROM projects WHERE status = ANY($1::text[]) ORDER BY created_at DESC LIMIT $2`,
        [statuses, boundedLimit],
      )
      return rows.map((r) => this.mapProjectRow(r))
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM projects ORDER BY created_at DESC LIMIT $1`,
      [boundedLimit],
    )
    return rows.map((r) => this.mapProjectRow(r))
  }

  async getProjectOrThrow(projectId: string, expectedSubject?: string): Promise<Project> {
    const { rows } = await this.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = this.mapProjectRow(rows[0])
    if (expectedSubject && project.subject !== expectedSubject) {
      throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
    }
    return project
  }

  async createProject(subject: string, rawBody: unknown): Promise<Project> {
    const body = CreateProjectInputSchema.parse(rawBody)
    if (body.mountedVaultProfileId) {
      const vpRes = await this.pool.query(`SELECT subject FROM vault_profiles WHERE id = $1`, [
        body.mountedVaultProfileId,
      ])
      if (!vpRes.rows[0] || vpRes.rows[0].subject !== subject) {
        throw new HttpError(
          403,
          'invalid_vault_profile',
          'Mounted vault profile does not exist or is not owned by subject',
        )
      }
    }

    const id = `prj_${randomUUID().slice(0, 12)}`
    const workflowMode: WorkflowMode = body.workflowMode
    const uploadUnlocked = workflowMode === 'direct'
    const paymentStatus: PaymentStatus = 'unpaid'
    const initialStage =
      workflowMode === 'consult' ? 'consult' : (this.container.stages[0]?.id ?? null)
    const { rows } = await this.pool.query(
      `INSERT INTO projects (
         id, container_id, subject, title, status, workflow_mode, payment_status,
         upload_unlocked, studio_status, current_stage_id, intake_data,
         mounted_vault_profile_id, last_event_seq, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'open', $5, $6, $7, NULL, $8, $9::jsonb, $10, 0, NOW(), NOW())
       RETURNING *`,
      [
        id,
        this.container.id,
        subject,
        body.title,
        workflowMode,
        paymentStatus,
        uploadUnlocked,
        initialStage,
        JSON.stringify(body.intakeData),
        body.mountedVaultProfileId ?? null,
      ],
    )
    return this.mapProjectRow(rows[0]!)
  }

  async claimProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    leaseTtlSeconds: number
    leaseExpiresAt: string
  }> {
    const body = ClaimProjectRequestSchema.parse(rawBody)

    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(rows[0])
      const now = Date.now()
      if (
        project.claimedBy &&
        project.claimedBy !== body.agentId &&
        project.leaseExpiresAt &&
        Date.parse(project.leaseExpiresAt) > now
      ) {
        throw new HttpError(
          409,
          'already_claimed',
          `Project ${projectId} is currently leased by ${project.claimedBy}`,
        )
      }

      const leaseExpiresAt = new Date(now + body.leaseTtlSeconds * 1000).toISOString()
      const nextStatus: ProjectStatus =
        project.status === 'open' || project.status === 'draft' ? 'claimed' : project.status

      const updated = await client.query(
        `UPDATE projects
         SET claimed_by = $2, lease_expires_at = $3, status = $4, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, body.agentId, leaseExpiresAt, nextStatus],
      )
      return {
        project: this.mapProjectRow(updated.rows[0]!),
        leaseTtlSeconds: body.leaseTtlSeconds,
        leaseExpiresAt,
      }
    })
  }

  async heartbeatProject(projectId: string, rawBody: unknown): Promise<{
    projectId: string
    agentId: string
    leaseExpiresAt: string
  }> {
    const body = HeartbeatRequestSchema.parse(rawBody)

    return withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(rows[0])
      if (project.claimedBy && project.claimedBy !== body.agentId) {
        throw new HttpError(409, 'lease_owned_by_other', `Project leased by ${project.claimedBy}`)
      }

      const leaseExpiresAt = new Date(Date.now() + body.leaseTtlSeconds * 1000).toISOString()
      await client.query(
        `UPDATE projects
         SET claimed_by = $2, lease_expires_at = $3, updated_at = NOW()
         WHERE id = $1`,
        [projectId, body.agentId, leaseExpiresAt],
      )
      return { projectId: project.id, agentId: body.agentId, leaseExpiresAt }
    })
  }

  async releaseProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    releasedBy: string
  }> {
    const body = ReleaseProjectRequestSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const { rows } = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(rows[0])
      if (project.claimedBy !== body.agentId) {
        throw new HttpError(
          409,
          'lease_owned_by_other',
          project.claimedBy
            ? `Project leased by ${project.claimedBy}`
            : `Project ${projectId} is not currently claimed by ${body.agentId}`,
        )
      }

      const nextStatus: ProjectStatus = project.status === 'claimed' ? 'open' : project.status
      const updated = await client.query(
        `UPDATE projects
         SET claimed_by = NULL, lease_expires_at = NULL, status = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [projectId, nextStatus],
      )

      const { event } = await this.appendEventTx(
        client,
        project.id,
        { role: 'agent', id: body.agentId },
        {
          kind: 'milestone',
          stageId: project.currentStageId ?? 'handoff',
          label: 'Agent lease released',
          status: 'in_progress',
          summary: body.reason?.trim() || `Lease released by ${body.agentId} for handoff.`,
        },
      )

      return {
        project: this.mapProjectRow(updated.rows[0]!),
        releasedBy: body.agentId,
        event,
      }
    })

    this.notifyProject(projectId, result.event)
    return {
      project: result.project,
      releasedBy: result.releasedBy,
    }
  }

  // ---- Usage Quota, Metered Overage & Auto-Unblock -------------------------------------------------------

  private async markProjectBlockedInsufficientCredits(projectId: string): Promise<void> {
    const policy = this.getUsageQuotaPolicy()
    if (!policy || policy.overageMode !== 'metered_overage') return

    const updated = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      const row = projRes.rows[0]
      if (!row) return null
      const acc = await this.ensureCreditAccountTx(client, String(row.subject))
      const evaluated = evaluateUsageQuotaState({
        policy,
        inputTokens: Number(row.usage_input_tokens ?? 0),
        cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
        outputTokens: Number(row.usage_output_tokens ?? 0),
        billableTokens: Number(row.usage_billable_tokens ?? 0),
        turnCount: Number(row.usage_turn_count ?? 0),
        bonusTokens: Number(row.bonus_tokens ?? 0),
        overageUnitsBilled: Number(row.overage_units_billed ?? 0),
        overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
        availableBalanceCredits: acc.balanceCredits,
        persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
        warnedAt: toIsoOrNull(row.usage_warned_at),
        overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
        blockedAt: toIsoOrNull(row.usage_blocked_at),
        updatedAt: new Date().toISOString(),
      })
      if (evaluated.quotaStatus !== 'blocked_insufficient_credits') return null

      const prevBlocked = isProjectQuotaBlocked((row.quota_status || 'normal') as ProjectQuotaStatus)
      const nowIso = new Date().toISOString()
      await client.query(
        `UPDATE projects
         SET quota_status = 'blocked_insufficient_credits',
             usage_blocked_at = COALESCE(usage_blocked_at, $2),
             usage_updated_at = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nowIso],
      )

      let evt: ProjectEvent | null = null
      if (!prevBlocked) {
        const emitted = await this.appendEventTx(
          client,
          projectId,
          { role: 'system', id: 'usage-quota' },
          {
            kind: 'milestone',
            stageId: 'quota.blocked_insufficient_credits',
            label: '余额不足已暂停自动处理',
            status: 'blocked',
            summary: evaluated.blockReason ?? '账户余额不足以继续按量超额计费，充值后将自动恢复。',
            lane: 'system',
          },
        )
        evt = emitted.event
      }

      const finalRow = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const finalProject = this.mapProjectRow(finalRow.rows[0]!, acc.balanceCredits)
      return { usageSummary: finalProject.usageSummary!, event: evt }
    })

    if (updated) {
      if (updated.event) this.notifyProject(projectId, updated.event)
      this.notifyUsageStatus(projectId, updated.usageSummary)
    }
  }

  private async assertProjectQuotaAllowsExecutionTx(
    client: PoolClient,
    projRow: Record<string, unknown>,
    subject: string,
  ): Promise<{
    flatRevisionFeeWaived: boolean
    unblockedEvents: ProjectEvent[]
    updatedUsageSummary: ProjectUsageSummary | null
  }> {
    const policy = this.getUsageQuotaPolicy()
    if (!policy) {
      return { flatRevisionFeeWaived: false, unblockedEvents: [], updatedUsageSummary: null }
    }

    const projectId = String(projRow.id)
    const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
    const billableTokens = Number(projRow.usage_billable_tokens ?? 0)
    const bonusTokens = Number(projRow.bonus_tokens ?? 0)
    const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)
    const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)
    const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
    const hardCapTokens =
      policy.overageMode === 'hard_stop'
        ? effectiveIncluded
        : policy.hardCapTokensPerProject !== undefined
          ? policy.hardCapTokensPerProject + bonusTokens
          : null

    if (
      prevQuotaStatus === 'blocked_hard_cap' ||
      (hardCapTokens !== null && billableTokens >= hardCapTokens)
    ) {
      const evaluated = evaluateUsageQuotaState({
        policy,
        inputTokens: Number(projRow.usage_input_tokens ?? 0),
        cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
        outputTokens: Number(projRow.usage_output_tokens ?? 0),
        billableTokens,
        turnCount: Number(projRow.usage_turn_count ?? 0),
        bonusTokens,
        overageUnitsBilled: prevUnitsBilled,
        overageCreditsCharged: prevCreditsCharged,
        persistedQuotaStatus: 'blocked_hard_cap',
        warnedAt: toIsoOrNull(projRow.usage_warned_at),
        overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
        blockedAt: toIsoOrNull(projRow.usage_blocked_at),
        updatedAt: toIsoOrNull(projRow.usage_updated_at),
      })
      throw new HttpError(
        403,
        'project_quota_hard_cap',
        evaluated.blockReason ?? '本项目已达到用量上限，已暂停自动处理。',
        {
          quotaStatus: 'blocked_hard_cap',
          billableTokens,
          hardCapTokens: evaluated.hardCapTokens,
          effectiveIncludedTokens: evaluated.effectiveIncludedTokens,
        },
      )
    }

    if (
      policy.overageMode === 'metered_overage' &&
      (prevQuotaStatus === 'blocked_insufficient_credits' ||
        prevQuotaStatus === 'metered_overage' ||
        billableTokens >= effectiveIncluded)
    ) {
      // Strict lock order: caller already holds projects FOR UPDATE; lock credit_accounts SECOND.
      const acc = await this.ensureCreditAccountTx(client, subject)
      const overageTokens = Math.max(0, billableTokens - effectiveIncluded)
      const targetUnits =
        overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
      const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
      const unpaidBefore = Math.max(0, totalDueCredits - prevCreditsCharged)
      const minCredits = policy.minCreditsToContinue ?? policy.overageCreditsPerUnit

      if (prevQuotaStatus === 'blocked_insufficient_credits') {
        if (acc.balanceCredits >= unpaidBefore + minCredits) {
          let nextCreditsCharged = prevCreditsCharged
          let nextUnitsBilled = prevUnitsBilled
          let remainingBalance = acc.balanceCredits
          if (unpaidBefore > 0) {
            const charged = await this.chargeCreditsTx(client, {
              subject,
              projectId,
              amountCredits: unpaidBefore,
              reason: `Inline settle overage arrears (${projectId})`,
              idempotencyKey: `inline-settle:${projectId}:${prevCreditsCharged + unpaidBefore}`,
              metadata: { overageTokens, targetUnits, totalDueCredits },
            })
            remainingBalance = charged.account.balanceCredits
            nextCreditsCharged = prevCreditsCharged + unpaidBefore
            nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
          }

          const nowIso = new Date().toISOString()
          await client.query(
            `UPDATE projects
             SET quota_status = 'metered_overage',
                 overage_credits_charged = $2,
                 overage_units_billed = $3,
                 usage_overage_started_at = COALESCE(usage_overage_started_at, $4),
                 usage_blocked_at = NULL,
                 usage_updated_at = $4,
                 updated_at = NOW()
             WHERE id = $1`,
            [projectId, nextCreditsCharged, nextUnitsBilled, nowIso],
          )

          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '已恢复按量超额处理',
              status: 'completed',
              summary:
                unpaidBefore > 0
                  ? `已结清待结算超额费用（${unpaidBefore} 积分），项目自动处理已恢复。`
                  : '账户余额已满足续费条件，项目自动处理已恢复。',
              lane: 'system',
            },
          )

          const updatedUsageSummary = evaluateUsageQuotaState({
            policy,
            inputTokens: Number(projRow.usage_input_tokens ?? 0),
            cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
            outputTokens: Number(projRow.usage_output_tokens ?? 0),
            billableTokens,
            turnCount: Number(projRow.usage_turn_count ?? 0),
            bonusTokens,
            overageUnitsBilled: nextUnitsBilled,
            overageCreditsCharged: nextCreditsCharged,
            availableBalanceCredits: remainingBalance,
            persistedQuotaStatus: 'metered_overage',
            warnedAt: toIsoOrNull(projRow.usage_warned_at),
            overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at) ?? nowIso,
            blockedAt: null,
            updatedAt: nowIso,
          })
          return {
            flatRevisionFeeWaived: updatedUsageSummary.flatRevisionFeeWaived,
            unblockedEvents: [event],
            updatedUsageSummary,
          }
        }

        throw new HttpError(
          402,
          'insufficient_credits_for_overage',
          '项目已进入按量超额阶段，当前账户余额不足，已暂停自动处理。请充值后继续。',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: unpaidBefore + minCredits,
            unpaidOverageCredits: unpaidBefore,
            minCreditsToContinue: minCredits,
            availableCredits: acc.balanceCredits,
          },
        )
      }

      // Cross-project wallet drain check while in metered_overage
      if (unpaidBefore > 0 || acc.balanceCredits < minCredits) {
        throw new HttpError(
          402,
          'insufficient_credits_for_overage',
          '账户余额不足以继续按量超额计费，已暂停自动处理。请充值后继续。',
          {
            quotaStatus: 'blocked_insufficient_credits',
            requiredCredits: unpaidBefore + minCredits,
            unpaidOverageCredits: unpaidBefore,
            minCreditsToContinue: minCredits,
            availableCredits: acc.balanceCredits,
            syncBlocked: true,
          },
        )
      }

      return {
        flatRevisionFeeWaived: Boolean(policy.waiveFlatRevisionFeeInOverage),
        unblockedEvents: [],
        updatedUsageSummary: null,
      }
    }

    return { flatRevisionFeeWaived: false, unblockedEvents: [], updatedUsageSummary: null }
  }

  async reportProjectUsage(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    project: Project
    usageSummary: ProjectUsageSummary
    deduplicated: boolean
    appliedSteps: number
    deltaBillableTokens: number
    chargedCredits: number
    ledgerEntry: CreditLedgerEntry | null
    emittedEvents: ProjectEvent[]
  }> {
    const body = ReportProjectUsageRequestSchema.parse(rawBody)
    const policy = this.getUsageQuotaPolicy()

    const result = await withTransaction(this.pool, async (client) => {
      // Lock Order #1: projects FOR UPDATE
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      const subject = String(projRow.subject)
      const agentId = agentIdHeader ?? (projRow.claimed_by ? String(projRow.claimed_by) : 'agent')

      // Idempotency check on (project_id, idempotency_key)
      const dupRes = await client.query(
        `SELECT * FROM project_usage_reports WHERE project_id = $1 AND idempotency_key = $2`,
        [projectId, body.idempotencyKey],
      )
      if (dupRes.rows[0]) {
        const rep = dupRes.rows[0]
        let existingLedger: CreditLedgerEntry | null = null
        if (rep.ledger_entry_id) {
          const ledRes = await client.query(`SELECT * FROM credit_ledger WHERE id = $1`, [
            rep.ledger_entry_id,
          ])
          if (ledRes.rows[0]) existingLedger = mapCreditLedgerEntry(ledRes.rows[0])
        }
        let availBalance: number | undefined
        if (policy?.overageMode === 'metered_overage') {
          const acc = await this.ensureCreditAccountTx(client, subject)
          availBalance = acc.balanceCredits
        }
        const existingProject = this.mapProjectRow(projRow, availBalance)
        const existingSummary =
          existingProject.usageSummary ??
          evaluateUsageQuotaState({
            policy,
            inputTokens: Number(projRow.usage_input_tokens ?? 0),
            cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
            outputTokens: Number(projRow.usage_output_tokens ?? 0),
            billableTokens: Number(projRow.usage_billable_tokens ?? 0),
            turnCount: Number(projRow.usage_turn_count ?? 0),
            bonusTokens: Number(projRow.bonus_tokens ?? 0),
            overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
            overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
            availableBalanceCredits: availBalance,
            persistedQuotaStatus: (projRow.quota_status || 'normal') as ProjectQuotaStatus,
          })
        return {
          project: existingProject,
          usageSummary: existingSummary,
          deduplicated: true,
          appliedSteps: Number(rep.applied_steps ?? 0),
          deltaBillableTokens: Number(rep.billable_tokens ?? 0),
          chargedCredits: Number(rep.charged_credits ?? 0),
          ledgerEntry: existingLedger,
          emittedEvents: [] as ProjectEvent[],
        }
      }

      // Compute step deltas with atomic conversation watermark filtering
      let deltaInput = 0
      let deltaCacheRead = 0
      let deltaOutput = 0
      let appliedSteps = 0
      let stepFrom: number | null = null
      let stepTo: number | null = null
      let effectiveModel = body.model ?? null

      if (body.steps && body.steps.length > 0) {
        const dedupedByStep = new Map<number, UsageReportStep>()
        for (const s of body.steps) {
          dedupedByStep.set(s.stepIndex, s)
        }
        const sortedSteps = [...dedupedByStep.values()].sort((a, b) => a.stepIndex - b.stepIndex)

        let watermark = -1
        if (body.conversationId) {
          await client.query(
            `INSERT INTO project_usage_conversations (
               project_id, conversation_id, lane, last_step_index, updated_at
             ) VALUES ($1, $2, $3, -1, NOW())
             ON CONFLICT (project_id, conversation_id) DO NOTHING`,
            [projectId, body.conversationId, body.lane ?? null],
          )
          const convRes = await client.query(
            `SELECT last_step_index FROM project_usage_conversations
             WHERE project_id = $1 AND conversation_id = $2
             FOR UPDATE`,
            [projectId, body.conversationId],
          )
          watermark = Number(convRes.rows[0]?.last_step_index ?? -1)
        }

        const freshSteps = sortedSteps.filter((s) => s.stepIndex > watermark)
        for (const s of freshSteps) {
          deltaInput += s.inputTokens
          deltaCacheRead += s.cacheReadTokens
          deltaOutput += s.outputTokens
          appliedSteps += 1
          if (s.model) effectiveModel = s.model
        }
        if (freshSteps.length > 0) {
          stepFrom = freshSteps[0]!.stepIndex
          stepTo = freshSteps[freshSteps.length - 1]!.stepIndex
          if (body.conversationId) {
            await client.query(
              `UPDATE project_usage_conversations
               SET last_step_index = $3, lane = COALESCE($4, lane), updated_at = NOW()
               WHERE project_id = $1 AND conversation_id = $2`,
              [projectId, body.conversationId, stepTo, body.lane ?? null],
            )
          }
        }
      } else {
        deltaInput = body.inputTokens ?? 0
        deltaCacheRead = body.cacheReadTokens ?? 0
        deltaOutput = body.outputTokens ?? 0
      }

      const effectiveTurnCount =
        body.steps && body.steps.length > 0 && appliedSteps === 0 ? 0 : body.turnCount

      const deltaBillableTokens = computeBillableTokens(
        { inputTokens: deltaInput, cacheReadTokens: deltaCacheRead, outputTokens: deltaOutput },
        policy
          ? {
              cacheReadWeightBps: policy.cacheReadWeightBps,
              outputWeightBps: policy.outputWeightBps,
            }
          : undefined,
      )

      const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
      const nextInput = Number(projRow.usage_input_tokens ?? 0) + deltaInput
      const nextCacheRead = Number(projRow.usage_cache_read_tokens ?? 0) + deltaCacheRead
      const nextOutput = Number(projRow.usage_output_tokens ?? 0) + deltaOutput
      const nextBillable = Number(projRow.usage_billable_tokens ?? 0) + deltaBillableTokens
      const nextTurns = Number(projRow.usage_turn_count ?? 0) + effectiveTurnCount
      const bonusTokens = Number(projRow.bonus_tokens ?? 0)
      const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)
      const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)

      let nextUnitsBilled = prevUnitsBilled
      let nextCreditsCharged = prevCreditsCharged
      let chargedCredits = 0
      let ledgerEntry: CreditLedgerEntry | null = null
      let availableBalanceCredits: number | undefined

      // Lock Order #2: credit_accounts FOR UPDATE (strictly AFTER projects FOR UPDATE)
      if (policy?.overageMode === 'metered_overage') {
        const acc = await this.ensureCreditAccountTx(client, subject)
        availableBalanceCredits = acc.balanceCredits

        const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
        const overageTokens = Math.max(0, nextBillable - effectiveIncluded)
        const targetUnits =
          overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
        const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
        const unpaidBefore = Math.max(0, totalDueCredits - prevCreditsCharged)
        const chargeNow = Math.min(availableBalanceCredits, unpaidBefore)

        if (chargeNow > 0) {
          const charged = await this.chargeCreditsTx(client, {
            subject,
            projectId,
            amountCredits: chargeNow,
            reason: `Metered overage charge (${targetUnits} units, ${projectId})`,
            idempotencyKey: `usage:${projectId}:${body.idempotencyKey}`,
            metadata: {
              overageTokens,
              targetUnits,
              totalDueCredits,
              reportIdempotencyKey: body.idempotencyKey,
              lane: body.lane ?? null,
            },
          })
          chargedCredits = chargeNow
          ledgerEntry = charged.entry
          availableBalanceCredits = charged.account.balanceCredits
          nextCreditsCharged = prevCreditsCharged + chargeNow
          nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
        }
      }

      const nowIso = new Date().toISOString()
      const prevWarnedAt = toIsoOrNull(projRow.usage_warned_at)
      const prevOverageStartedAt = toIsoOrNull(projRow.usage_overage_started_at)
      const prevBlockedAt = toIsoOrNull(projRow.usage_blocked_at)

      const evaluated = evaluateUsageQuotaState({
        policy,
        inputTokens: nextInput,
        cacheReadTokens: nextCacheRead,
        outputTokens: nextOutput,
        billableTokens: nextBillable,
        turnCount: nextTurns,
        bonusTokens,
        overageUnitsBilled: nextUnitsBilled,
        overageCreditsCharged: nextCreditsCharged,
        availableBalanceCredits,
        persistedQuotaStatus: prevQuotaStatus,
        warnedAt: prevWarnedAt,
        overageStartedAt: prevOverageStartedAt,
        blockedAt: prevBlockedAt,
        updatedAt: nowIso,
      })

      const wasBlocked = isProjectQuotaBlocked(prevQuotaStatus)
      const nowBlocked = evaluated.blocked

      let nextWarnedAt = prevWarnedAt
      let nextOverageStartedAt = prevOverageStartedAt
      let nextBlockedAt = nowBlocked ? (prevBlockedAt ?? nowIso) : null
      const emittedEvents: ProjectEvent[] = []

      if (policy) {
        if (!prevWarnedAt && evaluated.quotaStatus === 'warning') {
          nextWarnedAt = nowIso
          const warnSummary =
            policy.overageMode === 'metered_overage'
              ? `本项目包含额度已使用 ${evaluated.usagePercent}%（${nextBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}）。超出包含额度后将自动切换为按量计费（每 ${policy.overageUnitTokens.toLocaleString('en-US')} 计量单位 ¥${(policy.overageCreditsPerUnit / 100).toFixed(2)}）${policy.waiveFlatRevisionFeeInOverage ? '，并免收固定修改费' : ''}。`
              : policy.overageMode === 'hard_stop'
                ? `本项目包含额度已使用 ${evaluated.usagePercent}%（${nextBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}），用完后将暂停自动处理。`
                : `本项目包含额度已使用 ${evaluated.usagePercent}%（${nextBillable.toLocaleString('en-US')} / ${evaluated.effectiveIncludedTokens.toLocaleString('en-US')}）。`
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.warning',
              label: `额度预警（已使用 ${evaluated.usagePercent}%）`,
              status: 'in_progress',
              progress: Math.min(100, evaluated.usagePercent),
              summary: warnSummary,
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }

        if (!prevOverageStartedAt && evaluated.quotaStatus === 'metered_overage') {
          nextOverageStartedAt = nowIso
          if (!nextWarnedAt) nextWarnedAt = nowIso
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.metered_overage',
              label: '已自动切换按量超额计费',
              status: 'in_progress',
              summary: `本项目包含额度已用完，已自动切换为按量超额计费（每 ${policy.overageUnitTokens.toLocaleString('en-US')} 计量单位 ¥${(policy.overageCreditsPerUnit / 100).toFixed(2)}）${evaluated.flatRevisionFeeWaived ? '，后续修订免收固定修改费' : ''}。`,
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }

        if (
          (!wasBlocked && nowBlocked) ||
          (prevQuotaStatus === 'blocked_insufficient_credits' &&
            evaluated.quotaStatus === 'blocked_hard_cap')
        ) {
          nextBlockedAt = nowIso
          if (!nextWarnedAt) nextWarnedAt = nowIso
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId:
                evaluated.quotaStatus === 'blocked_hard_cap'
                  ? 'quota.blocked_hard_cap'
                  : 'quota.blocked_insufficient_credits',
              label:
                evaluated.quotaStatus === 'blocked_hard_cap'
                  ? '项目额度已达上限'
                  : '余额不足已暂停自动处理',
              status: 'blocked',
              summary: evaluated.blockReason ?? '项目自动处理已暂停。',
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        } else if (wasBlocked && !nowBlocked) {
          nextBlockedAt = null
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '项目自动处理已恢复',
              status: 'completed',
              summary: '项目额度/余额已恢复，工作室将继续为您处理。',
              lane: 'system',
            },
          )
          emittedEvents.push(event)
        }
      }

      await client.query(
        `UPDATE projects
         SET quota_status = $2,
             usage_input_tokens = $3,
             usage_cache_read_tokens = $4,
             usage_output_tokens = $5,
             usage_billable_tokens = $6,
             usage_turn_count = $7,
             overage_units_billed = $8,
             overage_credits_charged = $9,
             usage_warned_at = $10,
             usage_overage_started_at = $11,
             usage_blocked_at = $12,
             usage_updated_at = $13,
             updated_at = NOW()
         WHERE id = $1`,
        [
          projectId,
          evaluated.quotaStatus,
          nextInput,
          nextCacheRead,
          nextOutput,
          nextBillable,
          nextTurns,
          nextUnitsBilled,
          nextCreditsCharged,
          nextWarnedAt,
          nextOverageStartedAt,
          nextBlockedAt,
          nowIso,
        ],
      )

      const reportId = `urg_${randomUUID().slice(0, 12)}`
      await client.query(
        `INSERT INTO project_usage_reports (
           id, project_id, subject, agent_id, idempotency_key,
           lane, runner, model, conversation_id, step_from, step_to, applied_steps,
           input_tokens, cache_read_tokens, output_tokens, billable_tokens, turn_count,
           charged_credits, ledger_entry_id, quota_status_after, metadata, created_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10, $11, $12,
           $13, $14, $15, $16, $17,
           $18, $19, $20, $21::jsonb, NOW()
         )`,
        [
          reportId,
          projectId,
          subject,
          agentId,
          body.idempotencyKey,
          body.lane ?? null,
          body.runner ?? null,
          effectiveModel,
          body.conversationId ?? null,
          stepFrom,
          stepTo,
          appliedSteps,
          deltaInput,
          deltaCacheRead,
          deltaOutput,
          deltaBillableTokens,
          effectiveTurnCount,
          chargedCredits,
          ledgerEntry?.id ?? null,
          evaluated.quotaStatus,
          JSON.stringify(body.metadata ?? {}),
        ],
      )

      const refreshed = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const updatedProject = this.mapProjectRow(refreshed.rows[0]!, availableBalanceCredits)
      const finalSummary: ProjectUsageSummary = {
        ...evaluated,
        warnedAt: nextWarnedAt,
        overageStartedAt: nextOverageStartedAt,
        blockedAt: nextBlockedAt,
        updatedAt: nowIso,
      }

      return {
        project: { ...updatedProject, usageSummary: finalSummary },
        usageSummary: finalSummary,
        deduplicated: false,
        appliedSteps,
        deltaBillableTokens,
        chargedCredits,
        ledgerEntry,
        emittedEvents,
      }
    })

    if (!result.deduplicated) {
      for (const evt of result.emittedEvents) {
        this.notifyProject(projectId, evt)
      }
      this.notifyUsageStatus(projectId, result.usageSummary)
    }

    return result
  }

  async reconcileBlockedProjectsForSubject(
    subject: string,
  ): Promise<
    Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }>
  > {
    const policy = this.getUsageQuotaPolicy()
    if (!policy || policy.overageMode !== 'metered_overage') {
      return []
    }

    const candidates = await this.pool.query(
      `SELECT id FROM projects
       WHERE subject = $1
         AND quota_status = 'blocked_insufficient_credits'
         AND purged_at IS NULL
         AND status NOT IN ('cancelled', 'completed')
       ORDER BY updated_at DESC`,
      [subject],
    )
    const results: Array<{
      projectId: string
      unblocked: boolean
      chargedCredits: number
      usageSummary: ProjectUsageSummary
    }> = []

    for (const row of candidates.rows) {
      const projectId = String(row.id)
      const outcome = await withTransaction(this.pool, async (client) => {
        // Strict lock order: projects FOR UPDATE FIRST, credit_accounts FOR UPDATE SECOND
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        const projRow = projRes.rows[0]
        if (
          !projRow ||
          projRow.quota_status !== 'blocked_insufficient_credits' ||
          projRow.purged_at ||
          projRow.status === 'cancelled' ||
          projRow.status === 'completed'
        ) {
          return null
        }

        const acc = await this.ensureCreditAccountTx(client, subject)
        let balance = acc.balanceCredits

        const billableTokens = Number(projRow.usage_billable_tokens ?? 0)
        const bonusTokens = Number(projRow.bonus_tokens ?? 0)
        const prevCreditsCharged = Number(projRow.overage_credits_charged ?? 0)
        const prevUnitsBilled = Number(projRow.overage_units_billed ?? 0)

        const effectiveIncluded = policy.includedTokensPerProject + bonusTokens
        const overageTokens = Math.max(0, billableTokens - effectiveIncluded)
        const targetUnits =
          overageTokens > 0 ? Math.ceil(overageTokens / policy.overageUnitTokens) : 0
        const totalDueCredits = targetUnits * policy.overageCreditsPerUnit
        const unpaidBefore = Math.max(0, totalDueCredits - prevCreditsCharged)
        const chargeNow = Math.min(balance, unpaidBefore)

        let nextCreditsCharged = prevCreditsCharged
        let nextUnitsBilled = prevUnitsBilled

        if (chargeNow > 0) {
          const charged = await this.chargeCreditsTx(client, {
            subject,
            projectId,
            amountCredits: chargeNow,
            reason: `Auto-settle overage arrears on top-up (${projectId})`,
            idempotencyKey: `reconcile:${projectId}:${prevCreditsCharged + chargeNow}`,
            metadata: { overageTokens, targetUnits, totalDueCredits },
          })
          balance = charged.account.balanceCredits
          nextCreditsCharged = prevCreditsCharged + chargeNow
          nextUnitsBilled = Math.floor(nextCreditsCharged / policy.overageCreditsPerUnit)
        }

        const nowIso = new Date().toISOString()
        const evaluated = evaluateUsageQuotaState({
          policy,
          inputTokens: Number(projRow.usage_input_tokens ?? 0),
          cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
          outputTokens: Number(projRow.usage_output_tokens ?? 0),
          billableTokens,
          turnCount: Number(projRow.usage_turn_count ?? 0),
          bonusTokens,
          overageUnitsBilled: nextUnitsBilled,
          overageCreditsCharged: nextCreditsCharged,
          availableBalanceCredits: balance,
          persistedQuotaStatus: 'blocked_insufficient_credits',
          warnedAt: toIsoOrNull(projRow.usage_warned_at),
          overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
          blockedAt: toIsoOrNull(projRow.usage_blocked_at),
          updatedAt: nowIso,
        })

        const unblocked = !evaluated.blocked
        let emittedEvent: ProjectEvent | null = null

        if (unblocked) {
          const nextOverageStartedAt =
            evaluated.quotaStatus === 'metered_overage'
              ? (toIsoOrNull(projRow.usage_overage_started_at) ?? nowIso)
              : toIsoOrNull(projRow.usage_overage_started_at)
          await client.query(
            `UPDATE projects
             SET quota_status = $2,
                 overage_units_billed = $3,
                 overage_credits_charged = $4,
                 usage_overage_started_at = $5,
                 usage_blocked_at = NULL,
                 usage_updated_at = $6,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              projectId,
              evaluated.quotaStatus,
              nextUnitsBilled,
              nextCreditsCharged,
              nextOverageStartedAt,
              nowIso,
            ],
          )
          const { event } = await this.appendEventTx(
            client,
            projectId,
            { role: 'system', id: 'usage-quota' },
            {
              kind: 'milestone',
              stageId: 'quota.unblocked',
              label: '充值到账，项目自动处理已恢复',
              status: 'completed',
              summary:
                chargeNow > 0
                  ? `已自动结算待付超额费用（¥${(chargeNow / 100).toFixed(2)}），工作室将继续处理您的项目。`
                  : '账户余额已充足，工作室将继续处理您的项目。',
              lane: 'system',
            },
          )
          emittedEvent = event
          return {
            projectId,
            unblocked: true,
            chargedCredits: chargeNow,
            usageSummary: {
              ...evaluated,
              overageStartedAt: nextOverageStartedAt,
              blockedAt: null,
              updatedAt: nowIso,
            },
            emittedEvent,
          }
        }

        if (chargeNow > 0) {
          await client.query(
            `UPDATE projects
             SET overage_units_billed = $2,
                 overage_credits_charged = $3,
                 usage_updated_at = $4,
                 updated_at = NOW()
             WHERE id = $1`,
            [projectId, nextUnitsBilled, nextCreditsCharged, nowIso],
          )
          return {
            projectId,
            unblocked: false,
            chargedCredits: chargeNow,
            usageSummary: evaluated,
            emittedEvent: null,
          }
        }

        return null
      })

      if (outcome) {
        if (outcome.emittedEvent) {
          this.notifyProject(outcome.projectId, outcome.emittedEvent)
        }
        this.notifyUsageStatus(outcome.projectId, outcome.usageSummary)
        results.push({
          projectId: outcome.projectId,
          unblocked: outcome.unblocked,
          chargedCredits: outcome.chargedCredits,
          usageSummary: outcome.usageSummary,
        })
      }
    }

    return results
  }

  async grantProjectQuotaBonus(
    projectId: string,
    rawBody: unknown,
  ): Promise<{
    project: Project
    usageSummary: ProjectUsageSummary
    grantedBonusTokens: number
    unblocked: boolean
    emittedEvents: ProjectEvent[]
  }> {
    const body = GrantProjectQuotaRequestSchema.parse(rawBody)
    const policy = this.getUsageQuotaPolicy()

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const projRow = projRes.rows[0]
      const subject = String(projRow.subject)
      const eventIdemKey = body.idempotencyKey ? `quota-grant:${body.idempotencyKey}` : undefined

      let availableBalanceCredits: number | undefined
      if (policy?.overageMode === 'metered_overage') {
        const acc = await this.ensureCreditAccountTx(client, subject)
        availableBalanceCredits = acc.balanceCredits
      }

      if (eventIdemKey) {
        const dupRes = await client.query(
          `SELECT id FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [projectId, eventIdemKey],
        )
        if (dupRes.rows[0]) {
          const existingProject = this.mapProjectRow(projRow, availableBalanceCredits)
          const existingSummary =
            existingProject.usageSummary ??
            evaluateUsageQuotaState({
              policy,
              billableTokens: Number(projRow.usage_billable_tokens ?? 0),
              bonusTokens: Number(projRow.bonus_tokens ?? 0),
              availableBalanceCredits,
            })
          return {
            project: existingProject,
            usageSummary: existingSummary,
            grantedBonusTokens: 0,
            unblocked: false,
            emittedEvents: [] as ProjectEvent[],
            deduplicated: true,
          }
        }
      }

      const prevQuotaStatus = (projRow.quota_status || 'normal') as ProjectQuotaStatus
      const wasBlocked = isProjectQuotaBlocked(prevQuotaStatus)
      const nextBonus = Number(projRow.bonus_tokens ?? 0) + body.bonusTokens
      const nowIso = new Date().toISOString()

      const evaluated = evaluateUsageQuotaState({
        policy,
        inputTokens: Number(projRow.usage_input_tokens ?? 0),
        cacheReadTokens: Number(projRow.usage_cache_read_tokens ?? 0),
        outputTokens: Number(projRow.usage_output_tokens ?? 0),
        billableTokens: Number(projRow.usage_billable_tokens ?? 0),
        turnCount: Number(projRow.usage_turn_count ?? 0),
        bonusTokens: nextBonus,
        overageUnitsBilled: Number(projRow.overage_units_billed ?? 0),
        overageCreditsCharged: Number(projRow.overage_credits_charged ?? 0),
        availableBalanceCredits,
        persistedQuotaStatus: prevQuotaStatus,
        warnedAt: toIsoOrNull(projRow.usage_warned_at),
        overageStartedAt: toIsoOrNull(projRow.usage_overage_started_at),
        blockedAt: toIsoOrNull(projRow.usage_blocked_at),
        updatedAt: nowIso,
      })

      const unblocked = wasBlocked && !evaluated.blocked
      const nextBlockedAt = evaluated.blocked
        ? (toIsoOrNull(projRow.usage_blocked_at) ?? nowIso)
        : null

      await client.query(
        `UPDATE projects
         SET bonus_tokens = $2,
             quota_status = $3,
             usage_blocked_at = $4,
             usage_updated_at = $5,
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, nextBonus, evaluated.quotaStatus, nextBlockedAt, nowIso],
      )

      const { event } = await this.appendEventTx(
        client,
        projectId,
        { role: 'system', id: 'usage-quota' },
        {
          kind: 'milestone',
          stageId: unblocked ? 'quota.unblocked' : 'quota.bonus_granted',
          label: unblocked ? '已扩容并恢复自动处理' : '项目额度已扩容',
          status: 'completed',
          summary: `已为本项目增加 ${body.bonusTokens.toLocaleString('en-US')} 计量额度（${body.reason}）${unblocked ? '，自动处理已恢复' : ''}。`,
          lane: 'system',
        },
        eventIdemKey,
      )

      const refreshed = await client.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
      const updatedProject = this.mapProjectRow(refreshed.rows[0]!, availableBalanceCredits)
      const finalSummary: ProjectUsageSummary = {
        ...evaluated,
        blockedAt: nextBlockedAt,
        updatedAt: nowIso,
      }

      return {
        project: { ...updatedProject, usageSummary: finalSummary },
        usageSummary: finalSummary,
        grantedBonusTokens: body.bonusTokens,
        unblocked,
        emittedEvents: [event],
        deduplicated: false,
      }
    })

    if (!result.deduplicated) {
      for (const evt of result.emittedEvents) {
        this.notifyProject(projectId, evt)
      }
      this.notifyUsageStatus(projectId, result.usageSummary)
    }

    return {
      project: result.project,
      usageSummary: result.usageSummary,
      grantedBonusTokens: result.grantedBonusTokens,
      unblocked: result.unblocked,
      emittedEvents: result.emittedEvents,
    }
  }

  async getProjectUsage(
    projectId: string,
    subject: string,
  ): Promise<{
    projectId: string
    usageSummary: ProjectUsageSummary
    history: ProjectUsageHistoryItem[]
  }> {
    const projRes = await this.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const row = projRes.rows[0]
    if (String(row.subject) !== subject) {
      throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
    }

    const policy = this.getUsageQuotaPolicy()
    let availableBalanceCredits: number | undefined
    if (policy?.overageMode === 'metered_overage') {
      const accRes = await this.pool.query(
        `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
        [subject],
      )
      availableBalanceCredits = accRes.rows[0] ? Number(accRes.rows[0].balance_credits) : 0
    }

    const usageSummary = evaluateUsageQuotaState({
      policy,
      inputTokens: Number(row.usage_input_tokens ?? 0),
      cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
      outputTokens: Number(row.usage_output_tokens ?? 0),
      billableTokens: Number(row.usage_billable_tokens ?? 0),
      turnCount: Number(row.usage_turn_count ?? 0),
      bonusTokens: Number(row.bonus_tokens ?? 0),
      overageUnitsBilled: Number(row.overage_units_billed ?? 0),
      overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
      availableBalanceCredits,
      persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
      warnedAt: toIsoOrNull(row.usage_warned_at),
      overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
      blockedAt: toIsoOrNull(row.usage_blocked_at),
      updatedAt: toIsoOrNull(row.usage_updated_at),
    })

    // Customer-safe history: intentionally omits agent_id, conversation_id, runner, model, metadata
    const histRes = await this.pool.query(
      `SELECT id, lane, input_tokens, cache_read_tokens, output_tokens, billable_tokens,
              turn_count, charged_credits, quota_status_after, created_at
       FROM project_usage_reports
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [projectId],
    )
    const history: ProjectUsageHistoryItem[] = histRes.rows.map((r) => ({
      id: String(r.id),
      lane: (r.lane === 'frontdesk' || r.lane === 'worker' || r.lane === 'system'
        ? r.lane
        : null) as EventLane | null,
      inputTokens: Number(r.input_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      billableTokens: Number(r.billable_tokens ?? 0),
      turnCount: Number(r.turn_count ?? 0),
      chargedCredits: Number(r.charged_credits ?? 0),
      quotaStatusAfter: (r.quota_status_after || 'normal') as ProjectQuotaStatus,
      createdAt: toIso(r.created_at),
    }))

    return { projectId, usageSummary, history }
  }

  // ---- Sandbox Files -------------------------------------------------------------------------------------

  async uploadFile(input: {
    projectId: string
    expectedSubject?: string
    area: SandboxArea
    relativePath: string
    filename: string
    mimeType: string
    version?: string
    uploadedBy: 'customer' | 'agent'
    data: Uint8Array
    expectedSha256?: string
    allowLockedConsultUpload?: boolean
  }): Promise<SandboxFile> {
    let project: Project
    let quotaUnblockedEvents: ProjectEvent[] = []
    let quotaUpdatedSummary: ProjectUsageSummary | null = null

    if (input.uploadedBy === 'customer') {
      try {
        const preCheck = await withTransaction(this.pool, async (client) => {
          const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
            input.projectId,
          ])
          if (!projRes.rows[0]) {
            throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
          }
          const proj = this.mapProjectRow(projRes.rows[0])
          if (input.expectedSubject && proj.subject !== input.expectedSubject) {
            throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
          }
          if (projRes.rows[0].purged_at) {
            throw new HttpError(
              409,
              'project_purged',
              `Project ${proj.id} has been purged and can no longer accept file uploads`,
            )
          }
          if (proj.status === 'cancelled' || proj.status === 'completed') {
            throw new HttpError(
              409,
              'project_closed',
              `Project ${proj.id} is ${proj.status} and can no longer accept file uploads`,
            )
          }
          if (
            !input.allowLockedConsultUpload &&
            proj.workflowMode === 'consult' &&
            !proj.uploadUnlocked
          ) {
            const isZeroCost =
              this.container.pricingPolicy?.outcomeFees?.initialDraftCredits === 0 &&
              !this.container.pricingPolicy?.holdOnApprovalGate
            throw new HttpError(
              403,
              'upload_locked',
              isZeroCost
                ? '当前处于需求沟通阶段，请先确认方案后再上传材料。'
                : '当前处于咨询阶段，请先确认方案并完成付款后再上传材料。',
            )
          }
          const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
            client,
            projRes.rows[0],
            proj.subject,
          )
          return {
            project: proj,
            unblockedEvents: quotaCheck.unblockedEvents,
            updatedUsageSummary: quotaCheck.updatedUsageSummary,
          }
        })
        project = preCheck.project
        quotaUnblockedEvents = preCheck.unblockedEvents
        quotaUpdatedSummary = preCheck.updatedUsageSummary
      } catch (err) {
        if (err instanceof HttpError && err.details?.syncBlocked) {
          await this.markProjectBlockedInsufficientCredits(input.projectId)
        }
        throw err
      }
      for (const evt of quotaUnblockedEvents) {
        this.notifyProject(project.id, evt)
      }
      if (quotaUpdatedSummary) {
        this.notifyUsageStatus(project.id, quotaUpdatedSummary)
      }
    } else {
      const projRes = await this.pool.query(`SELECT * FROM projects WHERE id = $1`, [input.projectId])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
      }
      project = this.mapProjectRow(projRes.rows[0])
      if (input.expectedSubject && project.subject !== input.expectedSubject) {
        throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
      }
    }
    const fileId = `fil_${randomUUID().slice(0, 12)}`
    const stored = await this.storage.writeProjectFile({
      subject: project.subject,
      projectId: project.id,
      area: input.area,
      fileId,
      relativePath: input.relativePath,
      data: input.data,
      expectedSha256: input.expectedSha256,
    })

    const { rows } = await this.pool.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
       RETURNING *`,
      [
        fileId,
        project.id,
        project.subject,
        input.area,
        input.relativePath,
        input.filename,
        input.mimeType,
        stored.bytes,
        stored.sha256,
        input.version ?? null,
        input.uploadedBy,
        stored.storageRelPath,
      ],
    )
    return mapSandboxFile(rows[0]!)
  }

  async listProjectFiles(projectId: string, expectedSubject?: string): Promise<SandboxFile[]> {
    await this.getProjectOrThrow(projectId, expectedSubject)
    const { rows } = await this.pool.query(
      `SELECT * FROM sandbox_files WHERE project_id = $1 AND purged_at IS NULL ORDER BY created_at ASC`,
      [projectId],
    )
    return rows.map(mapSandboxFile)
  }

  async getFileForDownload(
    projectId: string,
    fileId: string,
    expectedSubject?: string,
  ): Promise<{ meta: SandboxFile; bytes: Uint8Array }> {
    await this.getProjectOrThrow(projectId, expectedSubject)
    const { rows } = await this.pool.query(
      `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL`,
      [fileId, projectId],
    )
    if (!rows[0]) {
      throw new HttpError(404, 'file_not_found', `Sandbox file not found: ${fileId}`)
    }
    const meta = mapSandboxFile(rows[0])
    const bytes = await this.storage.readStoredFile(rows[0].storage_rel_path as string, meta.sha256)
    return { meta, bytes }
  }

  async getSandboxManifest(projectId: string): Promise<{
    project: Project
    files: SandboxFileDescriptor[]
    vault: { profile: VaultProfile; items: VaultItem[] } | null
  }> {
    const project = await this.getProjectOrThrow(projectId)
    const files = (await this.listProjectFiles(projectId)).map((meta) => ({
      ...meta,
      downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(project.id)}/sandbox/files/${encodeURIComponent(meta.id)}/content`,
    }))

    let vault: { profile: VaultProfile; items: VaultItem[] } | null = null
    if (project.mountedVaultProfileId) {
      const profRes = await this.pool.query(
        `SELECT * FROM vault_profiles WHERE id = $1 AND subject = $2`,
        [project.mountedVaultProfileId, project.subject],
      )
      if (profRes.rows[0]) {
        const profile = mapVaultProfile(profRes.rows[0])
        const itemsRes = await this.pool.query(
          `SELECT * FROM vault_items WHERE profile_id = $1 ORDER BY created_at ASC`,
          [profile.id],
        )
        vault = { profile, items: itemsRes.rows.map(mapVaultItem) }
      }
    }

    return { project, files, vault }
  }

  // ---- Dual-Layer Spaces (shared_studio + shared_customer + project) -------------------------------------

  private validateAndNormalizeSpaceUpload(input: {
    relativePath: string
    filename: string
    mimeType?: string
    data: Uint8Array
    maxFileBytes?: number
  }): {
    normalizedPath: string
    filename: string
    mimeType: string
  } {
    const maxBytes = input.maxFileBytes ?? this.container.bridgePolicy.maxFileBytes
    if (input.data.byteLength > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `File exceeds maximum allowed size (${maxBytes} bytes)`,
      )
    }

    const normalizedPath = SafeRelativePathSchema.parse(input.relativePath.trim())
    const rawFilename = (input.filename || '').trim() || path.posix.basename(normalizedPath)
    if (
      !rawFilename ||
      rawFilename === '.' ||
      rawFilename === '..' ||
      rawFilename.includes('/') ||
      rawFilename.includes('\\') ||
      rawFilename.includes('\0')
    ) {
      throw new HttpError(400, 'invalid_filename', 'Filename contains unsafe characters or path separators')
    }

    const ext = path.extname(rawFilename).toLowerCase()
    if (ext && DANGEROUS_SPACE_EXTENSIONS.has(ext)) {
      throw new HttpError(400, 'disallowed_file_type', `File type "${ext}" is not permitted in shared spaces`)
    }

    const effectiveMime = inferSpaceMimeType(rawFilename, input.mimeType)
    const baseMime = effectiveMime.split(';')[0]?.trim().toLowerCase() ?? ''
    if (DANGEROUS_SPACE_MIMES.has(baseMime)) {
      throw new HttpError(400, 'disallowed_file_type', `MIME type "${baseMime}" is not permitted in shared spaces`)
    }

    const allowedExts = buildAllowedSpaceExtensionSet(this.container.bridgePolicy.allowedFileExtensions)
    if (allowedExts && ext && !allowedExts.has(ext)) {
      throw new HttpError(
        400,
        'disallowed_file_type',
        `File extension "${ext}" is not allowed by container policy`,
      )
    }

    return {
      normalizedPath,
      filename: rawFilename,
      mimeType: effectiveMime,
    }
  }

  async listSharedSpaces(subject: string): Promise<SharedSpacesSnapshot> {
    const studioRes = await this.pool.query(
      `SELECT * FROM space_files
       WHERE scope = 'shared_studio' AND owner_subject IS NULL
       ORDER BY updated_at DESC, created_at DESC`,
    )
    const customerRes = await this.pool.query(
      `SELECT * FROM space_files
       WHERE scope = 'shared_customer' AND owner_subject = $1
       ORDER BY updated_at DESC, created_at DESC`,
      [subject],
    )
    return {
      studioFiles: studioRes.rows.map(mapSpaceFile),
      customerFiles: customerRes.rows.map(mapSpaceFile),
    }
  }

  async uploadSpaceFile(input: {
    scope: SharedSpaceScope
    ownerSubject: string | null
    relativePath: string
    filename: string
    mimeType?: string
    uploadedBy: 'customer' | 'agent' | 'admin'
    description?: string
    tags?: string[]
    data: Uint8Array
    expectedSha256?: string
    maxFileBytes?: number
  }): Promise<SpaceFile> {
    const scope = SharedSpaceScopeSchema.parse(input.scope)
    const ownerSubject = scope === 'shared_studio' ? null : (input.ownerSubject?.trim() || null)
    if (scope === 'shared_customer' && !ownerSubject) {
      throw new HttpError(400, 'invalid_subject', 'ownerSubject is required for shared_customer files')
    }

    const validated = this.validateAndNormalizeSpaceUpload({
      relativePath: input.relativePath,
      filename: input.filename,
      mimeType: input.mimeType,
      data: input.data,
      maxFileBytes: input.maxFileBytes,
    })

    const cleanTags = Array.isArray(input.tags)
      ? input.tags.map((t) => t.trim()).filter(Boolean).slice(0, 32)
      : []
    const cleanDesc = input.description?.trim() ? input.description.trim().slice(0, 1000) : null

    const fileId = `spf_${randomUUID().slice(0, 12)}`
    const stored = await this.storage.writeSpaceFile({
      scope,
      ownerSubject,
      fileId,
      filename: validated.filename,
      data: input.data,
      expectedSha256: input.expectedSha256,
    })

    const { rows } = await this.pool.query(
      `INSERT INTO space_files (
         id, scope, owner_subject, path, filename, mime_type, size_bytes,
         sha256, storage_rel_path, uploaded_by, description, tags, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, NOW(), NOW())
       RETURNING *`,
      [
        fileId,
        scope,
        ownerSubject,
        validated.normalizedPath,
        validated.filename,
        validated.mimeType,
        stored.bytes,
        stored.sha256,
        stored.storageRelPath,
        input.uploadedBy,
        cleanDesc,
        JSON.stringify(cleanTags),
      ],
    )
    return mapSpaceFile(rows[0]!)
  }

  async getSpaceFileForCustomer(
    subject: string,
    fileId: string,
  ): Promise<{ meta: SpaceFile; bytes: Uint8Array }> {
    const { rows } = await this.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    if (row.scope === 'shared_customer' && String(row.owner_subject) !== subject) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    const meta = mapSpaceFile(row)
    const bytes = await this.storage.readStoredFile(String(row.storage_rel_path), meta.sha256)
    return { meta, bytes }
  }

  async getSpaceFileForBridge(fileId: string): Promise<{ meta: SpaceFile; bytes: Uint8Array }> {
    const { rows } = await this.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    const meta = mapSpaceFile(row)
    const bytes = await this.storage.readStoredFile(String(row.storage_rel_path), meta.sha256)
    return { meta, bytes }
  }

  async deleteSpaceFileAsCustomer(
    subject: string,
    fileId: string,
  ): Promise<{ deleted: true; id: string }> {
    const { rows } = await this.pool.query(`SELECT * FROM space_files WHERE id = $1`, [fileId])
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }
    if (row.scope === 'shared_studio') {
      throw new HttpError(
        403,
        'forbidden',
        'Studio shared files are read-only and cannot be deleted by customers',
      )
    }
    if (String(row.owner_subject) !== subject) {
      throw new HttpError(404, 'space_file_not_found', `Shared space file not found: ${fileId}`)
    }

    await this.pool.query(`DELETE FROM space_files WHERE id = $1 AND owner_subject = $2`, [
      fileId,
      subject,
    ])
    await this.storage.deleteStoredFile(String(row.storage_rel_path))
    return { deleted: true, id: fileId }
  }

  async deleteStudioSpaceFile(fileId: string): Promise<{ deleted: true; id: string }> {
    const { rows } = await this.pool.query(
      `SELECT * FROM space_files WHERE id = $1 AND scope = 'shared_studio'`,
      [fileId],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'space_file_not_found', `Studio shared file not found: ${fileId}`)
    }
    await this.pool.query(`DELETE FROM space_files WHERE id = $1 AND scope = 'shared_studio'`, [
      fileId,
    ])
    await this.storage.deleteStoredFile(String(row.storage_rel_path))
    return { deleted: true, id: fileId }
  }

  async promoteProjectFileToSharedSpace(
    subject: string | undefined,
    projectId: string,
    fileId: string,
    rawOpts: unknown = {},
    options: {
      uploadedBy?: 'customer' | 'agent' | 'admin'
      targetScope?: SharedSpaceScope
      maxFileBytes?: number
    } = {},
  ): Promise<{ spaceFile: SpaceFile; deduplicated: boolean }> {
    const opts = PromoteProjectFileRequestSchema.parse(rawOpts ?? {})
    const project = await this.getProjectOrThrow(projectId, subject)
    const { meta, bytes } = await this.getFileForDownload(projectId, fileId, subject)

    const targetScope: SharedSpaceScope = options.targetScope ?? 'shared_customer'
    const ownerSubject = targetScope === 'shared_studio' ? null : project.subject
    const targetPath = opts.targetPath ?? meta.filename
    const targetFilename = opts.targetPath ? path.posix.basename(opts.targetPath) : meta.filename

    const validated = this.validateAndNormalizeSpaceUpload({
      relativePath: targetPath,
      filename: targetFilename,
      mimeType: meta.mimeType,
      data: bytes,
      maxFileBytes: options.maxFileBytes,
    })

    // Clean deduplication: if identical SHA-256 + filename already exists in target shared space, return it
    const existingRes =
      targetScope === 'shared_studio'
        ? await this.pool.query(
            `SELECT * FROM space_files
             WHERE scope = 'shared_studio' AND owner_subject IS NULL AND sha256 = $1 AND filename = $2
             ORDER BY updated_at DESC LIMIT 1`,
            [meta.sha256, validated.filename],
          )
        : await this.pool.query(
            `SELECT * FROM space_files
             WHERE scope = 'shared_customer' AND owner_subject = $1 AND sha256 = $2 AND filename = $3
             ORDER BY updated_at DESC LIMIT 1`,
            [ownerSubject, meta.sha256, validated.filename],
          )

    if (existingRes.rows[0]) {
      return { spaceFile: mapSpaceFile(existingRes.rows[0]), deduplicated: true }
    }

    const spaceFile = await this.uploadSpaceFile({
      scope: targetScope,
      ownerSubject,
      relativePath: validated.normalizedPath,
      filename: validated.filename,
      mimeType: validated.mimeType,
      uploadedBy: options.uploadedBy ?? 'customer',
      description: opts.description,
      tags: opts.tags,
      data: bytes,
      expectedSha256: meta.sha256,
      maxFileBytes: options.maxFileBytes,
    })
    return { spaceFile, deduplicated: false }
  }

  async promoteProjectFileFromBridge(
    projectId: string,
    rawBody: unknown,
    maxFileBytes?: number,
  ): Promise<{ spaceFile: SpaceFile; deduplicated: boolean }> {
    const body = BridgePromoteSpaceFileRequestSchema.parse(rawBody)
    return this.promoteProjectFileToSharedSpace(
      undefined,
      projectId,
      body.fileId,
      {
        targetPath: body.targetPath,
        description: body.description,
        tags: body.tags,
      },
      {
        uploadedBy: 'agent',
        targetScope: body.scope,
        maxFileBytes,
      },
    )
  }

  async getProjectSpacesForBridge(projectId: string): Promise<BridgeProjectSpacesResponse> {
    const project = await this.getProjectOrThrow(projectId)
    const shared = await this.listSharedSpaces(project.subject)
    const projectFiles = await this.listProjectFiles(projectId)
    return {
      projectId: project.id,
      ownerSubject: project.subject,
      sharedStudio: shared.studioFiles,
      sharedCustomer: shared.customerFiles,
      projectFiles,
    }
  }

  // ---- Events & Interactive Cards ------------------------------------------------------------------------

  async getEvents(
    projectId: string,
    options: { afterSeq?: number; limit?: number; expectedSubject?: string } = {},
  ): Promise<{
    projectId: string
    events: ProjectEvent[]
    lastSeq: number
    hasMore: boolean
  }> {
    await this.getProjectOrThrow(projectId, options.expectedSubject)
    const afterSeq = Math.max(0, Math.floor(options.afterSeq ?? 0))
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)))

    const { rows } = await this.pool.query(
      `SELECT * FROM project_events
       WHERE project_id = $1 AND seq > $2
       ORDER BY seq ASC
       LIMIT $3`,
      [projectId, afterSeq, limit + 1],
    )
    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const events = pageRows.map(mapProjectEvent)
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq

    return { projectId, events, lastSeq, hasMore }
  }

  private async appendEventTx(
    client: PoolClient,
    projectId: string,
    actor: ProjectEvent['actor'],
    payload: EventPayload,
    idempotencyKey?: string,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    if (idempotencyKey) {
      const existing = await client.query(
        `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
        [projectId, idempotencyKey],
      )
      if (existing.rows[0]) {
        return { event: mapProjectEvent(existing.rows[0]), deduplicated: true }
      }
    }

    const eventId = `evt_${randomUUID().slice(0, 12)}`
    const cardId = payload.kind === 'card' ? payload.cardId : null
    const cardStatus = payload.kind === 'card' ? payload.status : null

    const { rows } = await client.query(
      `INSERT INTO project_events (
         id, project_id, actor_role, actor_id, actor_name,
         payload, card_id, card_status, idempotency_key, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, NOW())
       RETURNING *`,
      [
        eventId,
        projectId,
        actor.role,
        actor.id,
        actor.name ?? null,
        JSON.stringify(payload),
        cardId,
        cardStatus,
        idempotencyKey ?? null,
      ],
    )
    const event = mapProjectEvent(rows[0]!)

    await client.query(
      `UPDATE projects SET last_event_seq = $2, updated_at = NOW() WHERE id = $1`,
      [projectId, event.seq],
    )
    return { event, deduplicated: false }
  }

  async postCustomerMessage(
    projectId: string,
    subject: string,
    actorName: string | null,
    input: {
      body: string
      format?: 'plain' | 'markdown'
      lane?: EventLane
      attachments?: EventAttachment[]
      idempotencyKey?: string
    },
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const attachments = input.attachments ?? []
    const trimmed = input.body.trim()
    const normalizedBody = trimmed || (attachments.length > 0 ? '[语音消息]' : '')
    if (!normalizedBody) {
      throw new HttpError(400, 'empty_message', 'Message body cannot be empty')
    }

    let result: {
      event: ProjectEvent
      deduplicated: boolean
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }
    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        if (project.subject !== subject) {
          throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
        }
        if (input.idempotencyKey) {
          const existing = await client.query(
            `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
            [project.id, input.idempotencyKey],
          )
          if (existing.rows[0]) {
            return {
              event: mapProjectEvent(existing.rows[0]),
              deduplicated: true,
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
            }
          }
        }
        if (projRes.rows[0].purged_at) {
          throw new HttpError(
            409,
            'project_purged',
            `Project ${project.id} has been purged and can no longer accept messages`,
          )
        }
        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept messages`,
          )
        }

        const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        if (attachments.length > 0) {
          const fileIds = attachments.map((att) => att.fileId)
          const fileCheck = await client.query(
            `SELECT id FROM sandbox_files
             WHERE project_id = $1 AND purged_at IS NULL AND id = ANY($2::text[])`,
            [project.id, fileIds],
          )
          const foundIds = new Set(fileCheck.rows.map((r) => String(r.id)))
          const missingId = fileIds.find((id) => !foundIds.has(id))
          if (missingId) {
            throw new HttpError(404, 'file_not_found', `Attachment file not found: ${missingId}`)
          }
        }

        const appended = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: subject, name: actorName ?? undefined },
          {
            kind: 'text',
            body: normalizedBody,
            format: input.format ?? 'plain',
            attachments,
            ...(input.lane ? { lane: input.lane } : {}),
          },
          input.idempotencyKey,
        )
        return {
          ...appended,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return { event: result.event, deduplicated: result.deduplicated }
  }

  async postAgentEvent(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const body = PostAgentEventInputSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'

      let payload: EventPayload
      let nextStatus = project.status
      let nextStageId = project.currentStageId

      if (body.payload.kind === 'card') {
        const cardId = body.payload.cardId ?? `crd_${randomUUID().slice(0, 12)}`
        payload = {
          kind: 'card',
          cardId,
          card: body.payload.card,
          status: 'open',
        }
        if (
          body.payload.card.type === 'clarification_form' ||
          body.payload.card.type === 'approval_gate'
        ) {
          nextStatus = 'awaiting_customer'
        }
      } else {
        payload = body.payload
        if (body.payload.kind === 'milestone') {
          nextStageId = body.payload.stageId
          if (nextStatus === 'claimed') nextStatus = 'in_progress'
        }
      }

      const appended = await this.appendEventTx(
        client,
        project.id,
        { role: 'agent', id: agentId },
        payload,
        body.idempotencyKey,
      )

      if (!appended.deduplicated) {
        await client.query(
          `UPDATE projects SET status = $2, current_stage_id = $3, updated_at = NOW() WHERE id = $1`,
          [project.id, nextStatus, nextStageId],
        )
      }
      return appended
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return result
  }

  async publishDeliverables(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{
    event: ProjectEvent
    deliverables: DeliverableFileRef[]
    settledHold: CreditHold | null
    ledgerEntry: CreditLedgerEntry | null
  }> {
    const body = PublishDeliverablesRequestSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'

      if (body.idempotencyKey) {
        const dupRes = await client.query(
          `SELECT * FROM project_events WHERE project_id = $1 AND idempotency_key = $2`,
          [project.id, body.idempotencyKey],
        )
        if (dupRes.rows[0]) {
          const existingEvt = mapProjectEvent(dupRes.rows[0])
          let existingHold: CreditHold | null = null
          let existingDeliverables: DeliverableFileRef[] = []
          if (
            existingEvt.payload.kind === 'card' &&
            existingEvt.payload.card.type === 'deliverable_bundle'
          ) {
            existingDeliverables = existingEvt.payload.card.files
            if (existingEvt.payload.card.settleHoldId) {
              const hRes = await client.query(`SELECT * FROM credit_holds WHERE id = $1`, [
                existingEvt.payload.card.settleHoldId,
              ])
              if (hRes.rows[0]) existingHold = mapCreditHold(hRes.rows[0])
            }
          }
          return {
            event: existingEvt,
            deliverables: existingDeliverables,
            settledHold: existingHold,
            ledgerEntry: null,
            deduplicated: true,
          }
        }
      }

      const deliverables: DeliverableFileRef[] = []
      for (const ref of body.files) {
        const fileRes = await client.query(
          `SELECT * FROM sandbox_files WHERE id = $1 AND project_id = $2 AND purged_at IS NULL`,
          [ref.fileId, project.id],
        )
        if (!fileRes.rows[0]) {
          throw new HttpError(404, 'file_not_found', `Deliverable file not found: ${ref.fileId}`)
        }
        const meta = mapSandboxFile(fileRes.rows[0])
        deliverables.push({
          fileId: meta.id,
          filename: meta.filename,
          path: meta.path,
          mimeType: meta.mimeType,
          bytes: meta.bytes,
          sha256: meta.sha256,
          role: ref.role,
          description: ref.description,
        })
      }

      const priorBundlesRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM project_events
         WHERE project_id = $1
           AND payload->>'kind' = 'card'
           AND payload->'card'->>'type' = 'deliverable_bundle'`,
        [project.id],
      )
      const revisionNumber = body.revisionNumber ?? Number(priorBundlesRes.rows[0]?.cnt ?? 0)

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
      const outcomeFees = this.container.pricingPolicy?.outcomeFees
      const includedFreeRevisions = outcomeFees?.includedFreeRevisions ?? 0
      const includedRevisionsRemaining =
        body.includedRevisionsRemaining ??
        (outcomeFees ? Math.max(0, includedFreeRevisions - priorRevisionsUsed) : undefined)
      const flatRevisionFeeWaived = Boolean(project.usageSummary?.flatRevisionFeeWaived)
      const nextRevisionFeeCredits = flatRevisionFeeWaived
        ? 0
        : (body.nextRevisionFeeCredits ??
          (outcomeFees
            ? priorRevisionsUsed >= includedFreeRevisions
              ? outcomeFees.revisionRequestCredits
              : 0
            : undefined))

      let settledHold: CreditHold | null = null
      let ledgerEntry: CreditLedgerEntry | null = null
      let nextActiveHoldId = project.activeHoldId

      const holdIdToSettle =
        body.settleHoldId ??
        (this.container.pricingPolicy?.settleOnDeliverablePublish
          ? project.activeHoldId ?? undefined
          : undefined)

      if (holdIdToSettle) {
        const settled = await this.settleHoldTx(
          client,
          holdIdToSettle,
          project.id,
          `Settle hold on deliverable ${body.version} (${project.id})`,
          body.idempotencyKey ? `settle:${body.idempotencyKey}` : `settle:${holdIdToSettle}`,
        )
        settledHold = settled.hold
        ledgerEntry = settled.entry
        if (nextActiveHoldId === holdIdToSettle) {
          nextActiveHoldId = null
        }
      }

      const cardId = `crd_${randomUUID().slice(0, 12)}`
      const { event, deduplicated } = await this.appendEventTx(
        client,
        project.id,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'deliverable_bundle',
            version: body.version,
            title: body.title,
            summary: body.summary,
            files: deliverables,
            matrix: body.matrix,
            revisionNumber,
            includedRevisionsRemaining,
            nextRevisionFeeCredits,
            settleHoldId: settledHold?.id,
            settledCredits: settledHold?.amountCredits,
            acceptLabel: 'Accept Deliverables',
            requestChangesLabel: 'Request Changes',
          },
        },
        body.idempotencyKey,
      )

      if (!deduplicated) {
        await client.query(
          `UPDATE projects SET status = 'delivered', active_hold_id = $2, updated_at = NOW() WHERE id = $1`,
          [project.id, nextActiveHoldId],
        )
      }

      return { event, deliverables, settledHold, ledgerEntry, deduplicated }
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return {
      event: result.event,
      deliverables: result.deliverables,
      settledHold: result.settledHold,
      ledgerEntry: result.ledgerEntry,
    }
  }

  async proposeVault(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const body = ProposeVaultRequestSchema.parse(rawBody)

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'
      const cardId = `crd_${randomUUID().slice(0, 12)}`

      return this.appendEventTx(
        client,
        project.id,
        { role: 'agent', id: agentId },
        {
          kind: 'card',
          cardId,
          status: 'open',
          card: {
            type: 'vault_proposal',
            title: body.title,
            summary: body.summary,
            targetProfileId: body.targetProfileId ?? project.mountedVaultProfileId ?? undefined,
            items: body.items,
            approveAllLabel: 'Save Selected to Vault',
            dismissLabel: 'Skip',
          },
        },
        body.idempotencyKey,
      )
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return result
  }

  async respondToCard(
    projectId: string,
    cardId: string,
    subject: string,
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
      unblockedEvents: ProjectEvent[]
      updatedUsageSummary: ProjectUsageSummary | null
    }
    try {
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
        if (project.subject !== subject) {
          throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
        }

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
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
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

        if (project.status === 'cancelled' || project.status === 'completed') {
          throw new HttpError(
            409,
            'project_closed',
            `Project ${project.id} is ${project.status} and can no longer accept card responses`,
          )
        }

        const cardEventRes = await client.query(
          `SELECT * FROM project_events
           WHERE project_id = $1 AND card_id = $2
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
        if (cardRow.card_status !== 'open' || cardPayload.status !== 'open') {
          throw new HttpError(
            409,
            'card_already_responded',
            `Card ${cardId} is no longer open (status=${String(cardRow.card_status ?? cardPayload.status)})`,
          )
        }
        const card: InteractiveCard = cardPayload.card

        // Quota gate ONLY on AI-triggering actions; NEVER block accept, reject, commit_vault, dismiss, acknowledge!
        const quotaCheck = AI_TRIGGERING_CARD_ACTIONS.has(body.action)
          ? await this.assertProjectQuotaAllowsExecutionTx(client, projRes.rows[0], subject)
          : {
              flatRevisionFeeWaived: Boolean(project.usageSummary?.flatRevisionFeeWaived),
              unblockedEvents: [] as ProjectEvent[],
              updatedUsageSummary: null as ProjectUsageSummary | null,
            }

        let creditHold: CreditHold | null = null
        let creditLedgerEntry: CreditLedgerEntry | null = null
        const committedVaultItems: VaultItem[] = []
        let chargedCredits: number | undefined
        let nextStatus: ProjectStatus = project.status
        let nextActiveHoldId = project.activeHoldId
        let nextMountedVaultProfileId = project.mountedVaultProfileId
        let nextUploadUnlocked = project.uploadUnlocked
        let nextPaymentStatus = project.paymentStatus

        if (card.type === 'approval_gate') {
          const mustHold = Boolean(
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
            const held = await this.holdCreditsTx(client, {
              subject,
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
              await this.releaseHoldTx(
                client,
                nextActiveHoldId,
                `Release hold on reject ${cardId}`,
                `release:${cardId}`,
              )
              nextActiveHoldId = null
            }
            nextStatus = 'cancelled'
          } else if (body.action === 'approve') {
            nextUploadUnlocked = true
            nextPaymentStatus = creditHold ? 'held' : 'paid'
            nextStatus = 'in_progress'
          } else {
            nextStatus = 'in_progress'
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
              const settled = await this.settleHoldTx(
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
          nextStatus = 'completed'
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
          const outcomeFees = this.container.pricingPolicy?.outcomeFees
          const includedFreeRevisions = outcomeFees?.includedFreeRevisions ?? 0
          const revisionRequestCredits = outcomeFees?.revisionRequestCredits ?? 0
          const flatRevisionFeeWaived =
            quotaCheck.flatRevisionFeeWaived || Boolean(project.usageSummary?.flatRevisionFeeWaived)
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

          const billingEnabled = this.container.primitives.some(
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
            const held = await this.holdCreditsTx(client, {
              subject,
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
                this.container.id,
                this.container.vaultSchema?.profileType ?? 'default',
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
        const updatedCardPayload: EventPayload = {
          ...cardPayload,
          status: 'responded',
        }
        await client.query(
          `UPDATE project_events SET card_status = 'responded', payload = $2::jsonb WHERE seq = $1`,
          [cardRow.seq, JSON.stringify(updatedCardPayload)],
        )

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

        const { event, deduplicated } = await this.appendEventTx(
          client,
          project.id,
          { role: 'customer', id: subject },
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

        return {
          event,
          creditHold,
          creditLedgerEntry,
          committedVaultItems,
          deduplicated,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return {
      event: result.event,
      creditHold: result.creditHold,
      creditLedgerEntry: result.creditLedgerEntry,
      committedVaultItems: result.committedVaultItems,
    }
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
      result = await withTransaction(this.pool, async (client) => {
        const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
          input.projectId,
        ])
        if (!projRes.rows[0]) {
          throw new HttpError(404, 'project_not_found', `Project not found: ${input.projectId}`)
        }
        const project = this.mapProjectRow(projRes.rows[0])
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

        const quotaCheck = await this.assertProjectQuotaAllowsExecutionTx(
          client,
          projRes.rows[0],
          subject,
        )

        const cardEventRes = await client.query(
          `SELECT * FROM project_events
           WHERE project_id = $1 AND card_id = $2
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

        const acc = await this.ensureCreditAccountTx(client, subject)
        const quoteCredits = card.quote?.credits ?? 0
        const neededCredits = Math.max(0, quoteCredits - acc.balanceCredits)
        let simulatedTopupCredits = 0
        let creditLedgerEntry: CreditLedgerEntry | null = null

        if (neededCredits > 0) {
          const topped = await this.applyCreditDepositTx(
            client,
            subject,
            'topup',
            neededCredits,
            `Dev simulated checkout (${input.paymentMethod})`,
            `devsim:${project.id}:${effectiveKey}`,
            {
              paymentMethod: input.paymentMethod,
              projectId: project.id,
              cardId: input.cardId,
            },
          )
          simulatedTopupCredits = neededCredits
          creditLedgerEntry = topped.entry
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
          const held = await this.holdCreditsTx(client, {
            subject,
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

        const { event, deduplicated } = await this.appendEventTx(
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

        const refreshedProjRes = await client.query(`SELECT * FROM projects WHERE id = $1`, [
          project.id,
        ])
        return {
          event,
          creditHold,
          creditLedgerEntry,
          project: this.mapProjectRow(refreshedProjRes.rows[0] ?? updatedProjRes.rows[0]!),
          simulatedTopupCredits,
          deduplicated,
          unblockedEvents: quotaCheck.unblockedEvents,
          updatedUsageSummary: quotaCheck.updatedUsageSummary,
        }
      })
    } catch (err) {
      if (err instanceof HttpError && err.details?.syncBlocked) {
        await this.markProjectBlockedInsufficientCredits(input.projectId)
      }
      throw err
    }

    for (const evt of result.unblockedEvents) {
      this.notifyProject(input.projectId, evt)
    }
    if (result.updatedUsageSummary) {
      this.notifyUsageStatus(input.projectId, result.updatedUsageSummary)
    }
    if (!result.deduplicated) {
      this.notifyProject(input.projectId, result.event)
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

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'container-runtime'

      await client.query(
        `UPDATE projects SET upload_unlocked = TRUE, updated_at = NOW() WHERE id = $1`,
        [project.id],
      )

      const { event } = await this.appendEventTx(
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
      return { project: this.mapProjectRow(updated.rows[0]!), event }
    })

    this.notifyProject(projectId, result.event)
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
    })

    const { rows } = await this.pool.query(
      `UPDATE projects
       SET studio_status = $2::jsonb, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [projectId, JSON.stringify(studioStatus)],
    )
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = this.mapProjectRow(rows[0])
    this.notifyStudioStatus(project.id, studioStatus)
    return { project, studioStatus }
  }

  async purgeProject(
    projectId: string,
    subject: string,
  ): Promise<{
    purged: true
    project: Project
    releasedHold: CreditHold | null
    event: ProjectEvent
  }> {
    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.mapProjectRow(projRes.rows[0])
      if (project.subject !== subject) {
        throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
      }

      let releasedHold: CreditHold | null = null
      if (project.activeHoldId) {
        const holdRes = await client.query(`SELECT status FROM credit_holds WHERE id = $1`, [
          project.activeHoldId,
        ])
        if (holdRes.rows[0]?.status === 'held') {
          const released = await this.releaseHoldTx(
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
        if (redacted.kind === 'card') {
          await client.query(
            `UPDATE project_events SET card_status = 'expired', payload = $2::jsonb WHERE seq = $1`,
            [row.seq, JSON.stringify(redacted)],
          )
        } else {
          await client.query(
            `UPDATE project_events SET payload = $2::jsonb WHERE seq = $1`,
            [row.seq, JSON.stringify(redacted)],
          )
        }
      }

      // Mark all file rows as purged and scrub metadata
      await client.query(
        `UPDATE sandbox_files
         SET purged_at = NOW(), filename = '[REDACTED]', path = 'redacted', storage_rel_path = ''
         WHERE project_id = $1 AND purged_at IS NULL`,
        [project.id],
      )

      // Delete physical sandbox files from disk
      await this.storage.deleteProjectFiles(project.subject, project.id)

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
      const { event } = await this.appendEventTx(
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
      return {
        purged: true as const,
        project: this.mapProjectRow(updatedProjRes.rows[0]!),
        releasedHold,
        event,
      }
    })

    this.notifyProject(projectId, result.event)
    return result
  }
}

// ---- Redaction helper (keeps every redacted event valid under ProjectEventSchema) ------------------------

function redactEventPayload(payload: EventPayload): EventPayload {
  switch (payload.kind) {
    case 'text':
      return { kind: 'text', body: '[REDACTED]', format: 'plain', attachments: [] }
    case 'milestone':
      return {
        kind: 'milestone',
        stageId: payload.stageId,
        label: payload.stageId === 'project.purged' ? payload.label : '[REDACTED]',
        status: payload.status,
      }
    case 'card_response':
      return {
        kind: 'card_response',
        cardId: payload.cardId,
        cardType: payload.cardType,
        action: payload.action,
        comment: '[REDACTED]',
      }
    case 'card':
      return {
        kind: 'card',
        cardId: payload.cardId,
        status: 'expired',
        card: redactCard(payload.card),
      }
  }
}

function redactCard(card: InteractiveCard): InteractiveCard {
  switch (card.type) {
    case 'analysis_report':
      return {
        type: 'analysis_report',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        severity: 'info',
        metrics: [],
        sections: [{ id: 'redacted', heading: '[REDACTED]', bullets: [], items: [] }],
        risks: [],
      }
    case 'clarification_form':
      return {
        type: 'clarification_form',
        title: '[REDACTED]',
        submitLabel: 'Submit',
        fields: [{ id: 'redacted', label: '[REDACTED]', type: 'text', required: false }],
      }
    case 'approval_gate':
      return {
        type: 'approval_gate',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        scopeItems: [{ label: '[REDACTED]', included: true }],
        requireCreditHold: false,
        approveLabel: 'Approve',
        reviseLabel: 'Revise',
        rejectLabel: 'Cancel',
      }
    case 'deliverable_bundle':
      return {
        type: 'deliverable_bundle',
        version: card.version,
        title: '[REDACTED]',
        summary: '[REDACTED]',
        revisionNumber: card.revisionNumber,
        files: [
          {
            fileId: 'redacted',
            filename: '[REDACTED]',
            path: 'redacted',
            mimeType: 'application/octet-stream',
            bytes: 0,
            sha256: '0'.repeat(64),
          },
        ],
        acceptLabel: 'Accept',
        requestChangesLabel: 'Request Changes',
      }
    case 'vault_proposal':
      return {
        type: 'vault_proposal',
        title: '[REDACTED]',
        summary: '[REDACTED]',
        items: [
          {
            proposalItemId: 'redacted',
            category: 'redacted',
            title: '[REDACTED]',
            content: {},
            sourceFileIds: [],
            tags: [],
            conflictStrategy: 'skip',
          },
        ],
        approveAllLabel: 'Save',
        dismissLabel: 'Skip',
      }
  }
}

// ---- Row Mappers -----------------------------------------------------------------------------------------

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string') return new Date(val).toISOString()
  return new Date().toISOString()
}

function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null
  return toIso(val)
}

function mapProject(
  row: Record<string, unknown>,
  usageQuotaPolicy: UsageQuotaPolicy | null = null,
  availableBalanceCredits?: number,
): Project {
  const hasRecordedUsage =
    Number(row.usage_billable_tokens ?? 0) > 0 ||
    Number(row.usage_turn_count ?? 0) > 0 ||
    Number(row.bonus_tokens ?? 0) > 0 ||
    (row.quota_status !== undefined && row.quota_status !== null && row.quota_status !== 'normal')

  const usageSummary =
    usageQuotaPolicy || hasRecordedUsage
      ? evaluateUsageQuotaState({
          policy: usageQuotaPolicy,
          inputTokens: Number(row.usage_input_tokens ?? 0),
          cacheReadTokens: Number(row.usage_cache_read_tokens ?? 0),
          outputTokens: Number(row.usage_output_tokens ?? 0),
          billableTokens: Number(row.usage_billable_tokens ?? 0),
          turnCount: Number(row.usage_turn_count ?? 0),
          bonusTokens: Number(row.bonus_tokens ?? 0),
          overageUnitsBilled: Number(row.overage_units_billed ?? 0),
          overageCreditsCharged: Number(row.overage_credits_charged ?? 0),
          availableBalanceCredits,
          persistedQuotaStatus: (row.quota_status || 'normal') as ProjectQuotaStatus,
          warnedAt: toIsoOrNull(row.usage_warned_at),
          overageStartedAt: toIsoOrNull(row.usage_overage_started_at),
          blockedAt: toIsoOrNull(row.usage_blocked_at),
          updatedAt: toIsoOrNull(row.usage_updated_at),
        })
      : null

  return {
    id: String(row.id),
    containerId: String(row.container_id),
    subject: String(row.subject),
    title: String(row.title),
    status: row.status as ProjectStatus,
    workflowMode: (row.workflow_mode === 'consult' ? 'consult' : 'direct') as WorkflowMode,
    paymentStatus: (row.payment_status ?? 'unpaid') as PaymentStatus,
    uploadUnlocked: row.upload_unlocked !== undefined ? Boolean(row.upload_unlocked) : true,
    studioStatus: row.studio_status ? StudioStatusSummarySchema.parse(row.studio_status) : null,
    usageSummary,
    currentStageId: row.current_stage_id ? String(row.current_stage_id) : null,
    intakeData: (row.intake_data ?? {}) as Record<string, unknown>,
    mountedVaultProfileId: row.mounted_vault_profile_id ? String(row.mounted_vault_profile_id) : null,
    claimedBy: row.claimed_by ? String(row.claimed_by) : null,
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at),
    activeHoldId: row.active_hold_id ? String(row.active_hold_id) : null,
    lastEventSeq: Number(row.last_event_seq ?? 0),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapProjectEvent(row: Record<string, unknown>): ProjectEvent {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    projectId: String(row.project_id),
    actor: {
      role: row.actor_role as ProjectEvent['actor']['role'],
      id: String(row.actor_id),
      ...(row.actor_name ? { name: String(row.actor_name) } : {}),
    },
    createdAt: toIso(row.created_at),
    payload: row.payload as EventPayload,
  }
}

function mapSandboxFile(row: Record<string, unknown>): SandboxFile {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    subject: String(row.subject),
    area: row.area as SandboxArea,
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    ...(row.version ? { version: String(row.version) } : {}),
    uploadedBy: row.uploaded_by as 'customer' | 'agent',
    createdAt: toIso(row.created_at),
  }
}

function mapVaultProfile(row: Record<string, unknown>): VaultProfile {
  return {
    id: String(row.id),
    subject: String(row.subject),
    ...(row.container_id ? { containerId: String(row.container_id) } : {}),
    profileType: String(row.profile_type ?? 'default'),
    name: String(row.name),
    ...(row.description ? { description: String(row.description) } : {}),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapVaultItem(row: Record<string, unknown>): VaultItem {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    subject: String(row.subject),
    category: String(row.category),
    title: String(row.title),
    ...(row.summary ? { summary: String(row.summary) } : {}),
    content: (row.content ?? {}) as Record<string, unknown>,
    fileIds: Array.isArray(row.file_ids) ? (row.file_ids as string[]) : [],
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    verified: Boolean(row.verified),
    expiresAt: toIsoOrNull(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapCreditAccount(row: Record<string, unknown>): CreditAccount {
  return {
    subject: String(row.subject),
    balanceCredits: Number(row.balance_credits ?? 0),
    heldCredits: Number(row.held_credits ?? 0),
    currency: 'CNY',
    creditsPerYuan: 100,
    updatedAt: toIso(row.updated_at),
  }
}

function mapCreditHold(row: Record<string, unknown>): CreditHold {
  return {
    id: String(row.id),
    subject: String(row.subject),
    projectId: String(row.project_id),
    ...(row.card_id ? { cardId: String(row.card_id) } : {}),
    amountCredits: Number(row.amount_credits),
    status: row.status as CreditHold['status'],
    createdAt: toIso(row.created_at),
    resolvedAt: toIsoOrNull(row.resolved_at),
  }
}

function mapCreditLedgerEntry(row: Record<string, unknown>): CreditLedgerEntry {
  return {
    id: String(row.id),
    subject: String(row.subject),
    type: row.type as CreditLedgerEntry['type'],
    amountCredits: Number(row.amount_credits),
    balanceAfter: Number(row.balance_after),
    heldAfter: Number(row.held_after),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    ...(row.hold_id ? { holdId: String(row.hold_id) } : {}),
    idempotencyKey: String(row.idempotency_key),
    reason: String(row.reason),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: toIso(row.created_at),
  }
}

function mapSpaceFile(row: Record<string, unknown>): SpaceFile {
  return {
    id: String(row.id),
    scope: row.scope as SharedSpaceScope,
    ownerSubject: row.owner_subject ? String(row.owner_subject) : null,
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    uploadedBy: row.uploaded_by as 'customer' | 'agent' | 'admin',
    ...(row.description ? { description: String(row.description) } : {}),
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

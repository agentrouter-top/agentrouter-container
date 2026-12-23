import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import {
  ClaimProjectRequestSchema,
  CreateProjectInputSchema,
  CreateVaultProfileInputSchema,
  HeartbeatRequestSchema,
  PostAgentEventInputSchema,
  ProposeVaultRequestSchema,
  PublishDeliverablesRequestSchema,
  RespondCardRequestSchema,
  TopUpCreditsRequestSchema,
  UpsertVaultItemInputSchema,
  type ContainerDefinition,
  type CreditAccount,
  type CreditHold,
  type CreditLedgerEntry,
  type DeliverableFileRef,
  type EventPayload,
  type InteractiveCard,
  type Project,
  type ProjectEvent,
  type ProjectStatus,
  type SandboxArea,
  type SandboxFile,
  type SandboxFileDescriptor,
  type VaultItem,
  type VaultProfile,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from './db.ts'
import { HttpError } from './errors.ts'
import type { SandboxStorage } from './storage.ts'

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
    return this.applyCreditDeposit(
      subject,
      'grant',
      input.amountCredits,
      input.reason?.trim() || 'Admin credit grant',
      input.idempotencyKey?.trim() || `grant_${randomUUID()}`,
    )
  }

  async topUpCredits(
    subject: string,
    rawBody: unknown,
  ): Promise<{ account: CreditAccount; entry: CreditLedgerEntry }> {
    const body = TopUpCreditsRequestSchema.parse(rawBody)
    return this.applyCreditDeposit(subject, 'topup', body.amountCredits, body.reason, body.idempotencyKey)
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
      return await withTransaction(this.pool, async (client) => {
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
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '{}'::jsonb, NOW())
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
          ],
        )
        return { account: updatedAcc, entry: mapCreditLedgerEntry(entryRes.rows[0]!) }
      })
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
        return {
          hold: mapCreditHold(holdRes.rows[0]),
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
    return rows.map(mapProject)
  }

  async listProjectsForBridge(statuses: ProjectStatus[] | null, limit = 50): Promise<Project[]> {
    const boundedLimit = Math.max(1, Math.min(100, limit))
    if (statuses && statuses.length > 0) {
      const { rows } = await this.pool.query(
        `SELECT * FROM projects WHERE status = ANY($1::text[]) ORDER BY created_at DESC LIMIT $2`,
        [statuses, boundedLimit],
      )
      return rows.map(mapProject)
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM projects ORDER BY created_at DESC LIMIT $1`,
      [boundedLimit],
    )
    return rows.map(mapProject)
  }

  async getProjectOrThrow(projectId: string, expectedSubject?: string): Promise<Project> {
    const { rows } = await this.pool.query(`SELECT * FROM projects WHERE id = $1`, [projectId])
    if (!rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const project = mapProject(rows[0])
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
    const initialStage = this.container.stages[0]?.id ?? null
    const { rows } = await this.pool.query(
      `INSERT INTO projects (
         id, container_id, subject, title, status, current_stage_id, intake_data,
         mounted_vault_profile_id, last_event_seq, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'open', $5, $6::jsonb, $7, 0, NOW(), NOW())
       RETURNING *`,
      [
        id,
        this.container.id,
        subject,
        body.title,
        initialStage,
        JSON.stringify(body.intakeData),
        body.mountedVaultProfileId ?? null,
      ],
    )
    return mapProject(rows[0]!)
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
      const project = mapProject(rows[0])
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
        project: mapProject(updated.rows[0]!),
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
      const project = mapProject(rows[0])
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
  }): Promise<SandboxFile> {
    const project = await this.getProjectOrThrow(input.projectId, input.expectedSubject)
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
      attachments?: Array<{ fileId: string; filename: string; mimeType: string; bytes: number }>
      idempotencyKey?: string
    },
  ): Promise<{ event: ProjectEvent; deduplicated: boolean }> {
    const trimmed = input.body.trim()
    if (!trimmed) {
      throw new HttpError(400, 'empty_message', 'Message body cannot be empty')
    }

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = mapProject(projRes.rows[0])
      if (project.subject !== subject) {
        throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
      }

      return this.appendEventTx(
        client,
        project.id,
        { role: 'customer', id: subject, name: actorName ?? undefined },
        {
          kind: 'text',
          body: trimmed,
          format: input.format ?? 'plain',
          attachments: input.attachments ?? [],
        },
        input.idempotencyKey,
      )
    })

    if (!result.deduplicated) {
      this.notifyProject(projectId, result.event)
    }
    return result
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
      const project = mapProject(projRes.rows[0])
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
      const project = mapProject(projRes.rows[0])
      const agentId = agentIdHeader ?? project.claimedBy ?? 'agent'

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
            settleHoldId: settledHold?.id,
            settledCredits: settledHold?.amountCredits,
            acceptLabel: 'Accept Deliverables',
            requestChangesLabel: 'Request Changes',
          },
        },
        body.idempotencyKey,
      )

      await client.query(
        `UPDATE projects SET status = 'delivered', active_hold_id = $2, updated_at = NOW() WHERE id = $1`,
        [project.id, nextActiveHoldId],
      )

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
      const project = mapProject(projRes.rows[0])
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

    const result = await withTransaction(this.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = mapProject(projRes.rows[0])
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

      let creditHold: CreditHold | null = null
      let creditLedgerEntry: CreditLedgerEntry | null = null
      const committedVaultItems: VaultItem[] = []
      let nextStatus = project.status
      let nextActiveHoldId = project.activeHoldId
      let nextMountedVaultProfileId = project.mountedVaultProfileId

      if (card.type === 'approval_gate') {
        if (
          body.action === 'approve' &&
          card.requireCreditHold &&
          card.quote &&
          card.quote.credits > 0
        ) {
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
            idempotencyKey: body.idempotencyKey ? `hold:${body.idempotencyKey}` : `hold:${cardId}`,
          })
          creditHold = held.hold
          creditLedgerEntry = held.entry
          nextActiveHoldId = held.hold.id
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
        } else {
          nextStatus = 'in_progress'
        }
      } else if (card.type === 'clarification_form') {
        nextStatus = 'in_progress'
      } else if (card.type === 'deliverable_bundle' && body.action === 'accept') {
        nextStatus = 'completed'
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
         SET status = $2, active_hold_id = $3, mounted_vault_profile_id = $4, updated_at = NOW()
         WHERE id = $1`,
        [project.id, nextStatus, nextActiveHoldId, nextMountedVaultProfileId],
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
          comment: body.comment,
          creditHoldId: creditHold?.id,
          vaultCommitIds:
            committedVaultItems.length > 0 ? committedVaultItems.map((i) => i.id) : undefined,
        },
        body.idempotencyKey,
      )

      return { event, creditHold, creditLedgerEntry, committedVaultItems, deduplicated }
    })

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
      const project = mapProject(projRes.rows[0])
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
        project: mapProject(updatedProjRes.rows[0]!),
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

function mapProject(row: Record<string, unknown>): Project {
  return {
    id: String(row.id),
    containerId: String(row.container_id),
    subject: String(row.subject),
    title: String(row.title),
    status: row.status as ProjectStatus,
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

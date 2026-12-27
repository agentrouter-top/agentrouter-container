// Controlled, idempotent, reason-mandated, atomically audited mutations for Operator Control Plane v1:
//   - POST  /api/operator/v1/users/:subject/credits/grant
//   - PATCH /api/operator/v1/users/:subject/overrides
//   - PATCH /api/operator/v1/projects/:projectId/control
//   - Unified legacy Concierge `PATCH /api/container/v1/operator/projects/:id/release-mode`
//
// Canonical Lock Ordering (deadlock-free with billing & Dual-Pool Reserve):
//   - credits/grant:     operator_audit_logs -> credit_accounts -> credit_ledger -> operator_audit_logs
//   - overrides:         operator_audit_logs -> tenant_operator_overrides -> billing_accounts -> operator_audit_logs
//   - projects/control:  operator_audit_logs -> projects -> worker_dispatch_leases -> operator_audit_logs
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  AgentPulseTenantOverrideSchema,
  DEFAULT_LANE_QUOTA_POLICY,
  LaneQuotaPolicySchema,
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OperatorGrantCreditsRequestSchema,
  OperatorLaneQuotaOverrideInputSchema,
  OperatorPatchUserOverridesRequestSchema,
  type AgentPulseTenantOverride,
  type OperatorGrantCreditsResponse,
  type OperatorLaneQuotaOverrideInput,
  type OperatorPatchUserOverridesResponse,
  type OperatorUserOverridesSnapshot,
} from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../../access-gate.ts'
import type { OperatorPrincipal } from '../../auth.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { EntitlementsService } from '../billing/entitlements-service.ts'
import { mapBillingAccountRow } from '../shared/mappers.ts'
import type { BillingAccountRow, StoreDomainContext } from '../shared/types.ts'
import {
  checkAuditIdempotencyTx,
  computeOperatorRequestHash,
  insertAuditEntryTx,
  mapTenantOverrideRow,
  resolveEffectiveAutoReleaseForSubject,
  scrubOperatorReason,
  type TenantOverrideRow,
} from './operator-audit-repo.ts'

export interface OperatorEnvelopeContext {
  containerId: string
  appId: string
}

function makeEnvelope(envCtx: OperatorEnvelopeContext) {
  return {
    schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    containerId: envCtx.containerId,
    appId: envCtx.appId,
  }
}

function parseStoredLaneQuotaOverride(raw: unknown): OperatorLaneQuotaOverrideInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = OperatorLaneQuotaOverrideInputSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function parseStoredPulseOverride(raw: unknown): AgentPulseTenantOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = AgentPulseTenantOverrideSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function validateMergedLaneQuotaOverride(
  ctx: StoreDomainContext,
  override: OperatorLaneQuotaOverrideInput,
): void {
  const recipeDefault = ctx.getUsageQuotaPolicy()?.laneQuota ?? null
  const envOverride = ctx.laneQuotaEnvOverride ?? null
  const merged: Record<string, unknown> = {}
  for (const tier of [DEFAULT_LANE_QUOTA_POLICY, recipeDefault, envOverride, override]) {
    if (!tier || typeof tier !== 'object') continue
    for (const [k, v] of Object.entries(tier)) {
      if (v === undefined) continue
      if (k === 'messages') {
        merged.messages = {
          ...((merged.messages as Record<string, unknown> | undefined) ?? {}),
          ...(v as Record<string, unknown>),
        }
      } else if (k === 'perLaneFairUseDailyCaps') {
        merged.perLaneFairUseDailyCaps = {
          ...((merged.perLaneFairUseDailyCaps as Record<string, unknown> | undefined) ?? {}),
          ...(v as Record<string, unknown>),
        }
      } else {
        merged[k] = v
      }
    }
  }
  const parsed = LaneQuotaPolicySchema.safeParse(merged)
  if (!parsed.success) {
    throw new HttpError(
      400,
      'validation_error',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'laneQuotaOverride'}: ${i.message}`).join('; '),
    )
  }
}

export async function buildUserOverridesSnapshot(params: {
  ctx: StoreDomainContext
  entitlementsService: EntitlementsService
  accessGate: AiAccessGateService
  queryable: Pool | PoolClient
  subject: string
  overrideRow: TenantOverrideRow | null
  billingAccount: BillingAccountRow | null
  isGuest: boolean
  isExplicitOperator: boolean
}): Promise<OperatorUserOverridesSnapshot> {
  const {
    ctx,
    entitlementsService,
    accessGate,
    queryable,
    subject,
    overrideRow,
    billingAccount,
    isGuest,
    isExplicitOperator,
  } = params

  const resolvedEnt = await entitlementsService.resolveForSubject({
    subject,
    isGuest,
    isExplicitOperator,
    billingAccountId: billingAccount?.id ?? null,
    queryable,
  })
  const rawMax = resolvedEnt.values.maxActiveProjects
  const entMax =
    typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 0
  const entSource = resolvedEnt.sources.maxActiveProjects ?? 'default'
  const envLimit = Math.max(0, Math.floor(ctx.maxActiveProjectsPerAccount))
  const effectiveMaxActiveProjects =
    entMax === 0
      ? 0
      : entSource === 'subject_override' || entSource === 'env_override'
        ? entMax
        : Math.max(envLimit, entMax)

  const maxActiveProjectsSource =
    overrideRow?.maxActiveProjects !== null && overrideRow?.maxActiveProjects !== undefined
      ? 'tenant_operator_override'
      : entSource

  const gateCfg = accessGate.getConfig()
  const isAllowlisted = gateCfg.allowlistAccounts
    .map((a) => a.trim().toLowerCase())
    .includes(subject.trim().toLowerCase())
  const effectiveDailyTokenCapExempt = Boolean(
    overrideRow?.dailyTokenCapExempt === true || isExplicitOperator || isAllowlisted,
  )
  const effectiveDailyAccountTokenCap = effectiveDailyTokenCapExempt
    ? 0
    : gateCfg.dailyAccountTokenCap

  const releaseResolved = resolveEffectiveAutoReleaseForSubject({
    dbAutoRelease: overrideRow?.autoRelease ?? null,
    globalDeliveryReleaseMode: ctx.deliveryReleaseMode,
    autoReleaseSubjects: ctx.autoReleaseSubjects,
    subject,
  })

  const laneQuotaOverride = parseStoredLaneQuotaOverride(billingAccount?.laneQuotaOverride)
  const pulseOverride = parseStoredPulseOverride(overrideRow?.pulseOverride)
  const resolvedLane = ctx.resolveLaneQuotaPolicy(billingAccount?.laneQuotaOverride)

  return {
    maxActiveProjects: overrideRow?.maxActiveProjects ?? null,
    dailyTokenCapExempt: overrideRow?.dailyTokenCapExempt ?? null,
    autoRelease: overrideRow?.autoRelease ?? null,
    laneQuotaOverride,
    pulseOverride,
    effective: {
      maxActiveProjects: effectiveMaxActiveProjects,
      maxActiveProjectsSource,
      dailyTokenCapExempt: effectiveDailyTokenCapExempt,
      dailyAccountTokenCap: effectiveDailyAccountTokenCap,
      autoRelease: releaseResolved.autoRelease,
      deliveryReleaseModeDefault: releaseResolved.deliveryReleaseMode,
      laneQuotaSource: resolvedLane.source,
    },
    updatedBy: overrideRow?.updatedBy ?? null,
    updatedReason: overrideRow?.updatedReason ?? null,
    updatedAt: overrideRow?.updatedAt ?? null,
  }
}

async function resolveTargetBillingAccountTx(
  ctx: StoreDomainContext,
  client: PoolClient,
  subject: string,
  billingAccountId?: string,
  options: { createPersonalIfMissing: boolean } = { createPersonalIfMissing: true },
): Promise<BillingAccountRow | null> {
  if (billingAccountId) {
    const res = await client.query(
      `SELECT * FROM billing_accounts WHERE id = $1 FOR UPDATE`,
      [billingAccountId],
    )
    const row = res.rows[0]
    if (!row) {
      throw new HttpError(
        404,
        'billing_account_not_found',
        `Billing account not found: ${billingAccountId}`,
      )
    }
    const account = mapBillingAccountRow(row)
    if (account.type === 'personal') {
      if (account.walletSubject !== subject && account.ownerSubject !== subject) {
        throw new HttpError(
          403,
          'billing_account_subject_mismatch',
          `Personal billing account ${billingAccountId} does not belong to subject ${subject}`,
        )
      }
    } else {
      const memRes = await client.query(
        `SELECT status FROM billing_account_members
         WHERE billing_account_id = $1 AND subject = $2`,
        [account.id, subject],
      )
      const isMember = memRes.rows[0]?.status === 'active'
      if (account.ownerSubject !== subject && !isMember) {
        throw new HttpError(
          403,
          'billing_account_subject_mismatch',
          `Subject ${subject} is not an active member or owner of organization billing account ${billingAccountId}`,
        )
      }
    }
    return account
  }

  if (options.createPersonalIfMissing) {
    // CRITICAL: grantStarter: false so operator actions NEVER trigger unintended starter grants!
    const acc = await ctx.ensurePersonalBillingAccountTx(client, subject, null, {
      grantStarter: false,
    })
    const locked = await client.query(
      `SELECT * FROM billing_accounts WHERE id = $1 FOR UPDATE`,
      [acc.id],
    )
    return locked.rows[0] ? mapBillingAccountRow(locked.rows[0]) : acc
  }

  const existingRes = await client.query(
    `SELECT * FROM billing_accounts
     WHERE type = 'personal' AND wallet_subject = $1
     LIMIT 1`,
    [subject],
  )
  return existingRes.rows[0] ? mapBillingAccountRow(existingRes.rows[0]) : null
}

function isPgUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '23505')
}

export class OperatorControlDomain {
  private readonly ctx: StoreDomainContext
  private readonly entitlementsService: EntitlementsService

  constructor(ctx: StoreDomainContext, entitlementsService: EntitlementsService) {
    this.ctx = ctx
    this.entitlementsService = entitlementsService
  }

  async grantOrAdjustUserCredits(params: {
    principal: OperatorPrincipal
    subject: string
    rawBody: unknown
    envCtx: OperatorEnvelopeContext
  }): Promise<{ status: 200 | 201; body: OperatorGrantCreditsResponse }> {
    const subject = params.subject.trim()
    if (!subject) {
      throw new HttpError(400, 'validation_error', 'subject is required')
    }
    const body = OperatorGrantCreditsRequestSchema.parse(params.rawBody)
    const reason = scrubOperatorReason(body.reason)
    const direction = body.direction
    const action = direction === 'debit' ? ('credits.adjust' as const) : ('credits.grant' as const)
    const idempotencyKey = body.idempotencyKey?.trim() || null

    const requestHash = computeOperatorRequestHash({
      subject,
      amountCredits: body.amountCredits,
      direction,
      billingAccountId: body.billingAccountId ?? null,
      reason,
    })

    // Determine stable targetType / targetId before transaction so idempotency key scoping is deterministic
    let initialTargetType: 'user' | 'billing_account' = 'user'
    let initialTargetId = subject
    if (body.billingAccountId) {
      const peek = await this.ctx.pool.query(
        `SELECT id, type FROM billing_accounts WHERE id = $1`,
        [body.billingAccountId],
      )
      if (!peek.rows[0]) {
        throw new HttpError(
          404,
          'billing_account_not_found',
          `Billing account not found: ${body.billingAccountId}`,
        )
      }
      if (peek.rows[0].type === 'organization') {
        initialTargetType = 'billing_account'
        initialTargetId = String(peek.rows[0].id)
      }
    }

    const executeTx = () =>
      withTransaction(this.ctx.pool, async (client) => {
        const idem = await checkAuditIdempotencyTx(client, {
          action: ['credits.grant', 'credits.adjust'] as const,
          targetType: initialTargetType,
          targetId: initialTargetId,
          idempotencyKey,
          requestHash,
        })
        if (idem.hit) {
          const replayBody: OperatorGrantCreditsResponse = {
            ...(idem.responseJson as Omit<OperatorGrantCreditsResponse, 'auditEntry'>),
            ...makeEnvelope(params.envCtx),
            deduplicated: true,
            auditEntry: idem.auditEntry,
          }
          return {
            status: 200 as const,
            body: replayBody,
            shouldReconcile: false,
            walletSubject: replayBody.walletSubject,
          }
        }

        const account = await resolveTargetBillingAccountTx(
          this.ctx,
          client,
          subject,
          body.billingAccountId,
          { createPersonalIfMissing: true },
        )
        if (!account) {
          throw new HttpError(404, 'billing_account_not_found', 'Failed to resolve billing account')
        }

        const walletSubject = account.walletSubject
        const accBefore = await this.ctx.ensureCreditAccountTx(client, walletSubject)
        const ledgerIdemKey = idempotencyKey
          ? `op:${action}:${initialTargetId}:${idempotencyKey}`
          : `op:${action}:${randomUUID()}`

        let balanceAfterGrant: number
        let heldAfterGrant: number
        let ledgerEntry: OperatorGrantCreditsResponse['ledgerEntry']

        if (direction === 'credit') {
          const deposited = await this.ctx.applyCreditDepositTx(
            client,
            walletSubject,
            'grant',
            body.amountCredits,
            reason,
            ledgerIdemKey,
            {
              operatorActor: params.principal.actor,
              operatorActorKind: params.principal.actorKind,
              billingAccountId: account.id,
              subject,
            },
          )
          balanceAfterGrant = deposited.account.balanceCredits
          heldAfterGrant = deposited.account.heldCredits
          ledgerEntry = deposited.entry
        } else {
          const charged = await this.ctx.chargeCreditsTx(client, {
            subject: walletSubject,
            amountCredits: body.amountCredits,
            reason,
            idempotencyKey: ledgerIdemKey,
            ledgerType: 'charge',
            metadata: {
              operatorActor: params.principal.actor,
              operatorActorKind: params.principal.actorKind,
              billingAccountId: account.id,
              subject,
              operatorAdjustment: true,
            },
          })
          balanceAfterGrant = charged.account.balanceCredits
          heldAfterGrant = charged.account.heldCredits
          ledgerEntry = charged.entry
        }

        const beforeJson = {
          billingAccountId: account.id,
          walletSubject,
          balanceCredits: accBefore.balanceCredits,
          heldCredits: accBefore.heldCredits,
        }
        const afterJson = {
          billingAccountId: account.id,
          walletSubject,
          balanceCredits: balanceAfterGrant,
          heldCredits: heldAfterGrant,
          direction,
          amountCredits: body.amountCredits,
          ledgerEntryId: ledgerEntry.id,
        }

        const baseResponse = {
          ...makeEnvelope(params.envCtx),
          ok: true as const,
          deduplicated: false,
          subject,
          walletSubject,
          billingAccountId: account.id,
          direction,
          amountCredits: body.amountCredits,
          balanceBeforeCredits: accBefore.balanceCredits,
          balanceAfterGrantCredits: balanceAfterGrant,
          balanceAfterReconcileCredits: balanceAfterGrant,
          heldCredits: heldAfterGrant,
          ledgerEntry,
          reconciledProjects: [] as OperatorGrantCreditsResponse['reconciledProjects'],
        }

        const auditEntry = await insertAuditEntryTx(client, {
          containerId: params.envCtx.containerId,
          actor: params.principal.actor,
          actorKind: params.principal.actorKind,
          action,
          targetType: initialTargetType,
          targetId: initialTargetId,
          beforeJson,
          afterJson,
          reason,
          idempotencyKey,
          requestHash,
          responseJson: baseResponse,
        })

        return {
          status: 201 as const,
          body: {
            ...baseResponse,
            auditEntry,
          },
          shouldReconcile: direction === 'credit',
          walletSubject,
        }
      })

    let txOut: Awaited<ReturnType<typeof executeTx>>
    try {
      txOut = await executeTx()
    } catch (err) {
      if (idempotencyKey && isPgUniqueViolation(err)) {
        const idem = await checkAuditIdempotencyTx(this.ctx.pool, {
          action: ['credits.grant', 'credits.adjust'] as const,
          targetType: initialTargetType,
          targetId: initialTargetId,
          idempotencyKey,
          requestHash,
        })
        if (idem.hit) {
          return {
            status: 200,
            body: {
              ...(idem.responseJson as Omit<OperatorGrantCreditsResponse, 'auditEntry'>),
              ...makeEnvelope(params.envCtx),
              deduplicated: true,
              auditEntry: idem.auditEntry,
            },
          }
        }
      }
      throw err
    }

    if (!txOut.shouldReconcile) {
      if (txOut.status === 201) this.ctx.emitBusinessMutation()
      return { status: txOut.status, body: txOut.body }
    }

    const reconciled = await this.ctx.reconcileBlockedProjectsForSubject(txOut.walletSubject)
    let balanceAfterReconcileCredits = txOut.body.balanceAfterGrantCredits
    let heldCredits = txOut.body.heldCredits
    if (reconciled.some((r) => r.chargedCredits > 0)) {
      const postAcc = await this.ctx.pool.query(
        `SELECT balance_credits, held_credits FROM credit_accounts WHERE subject = $1`,
        [txOut.walletSubject],
      )
      if (postAcc.rows[0]) {
        balanceAfterReconcileCredits = Number(postAcc.rows[0].balance_credits ?? 0)
        heldCredits = Number(postAcc.rows[0].held_credits ?? 0)
      }
    }
    this.ctx.emitBusinessMutation()

    return {
      status: 201,
      body: {
        ...txOut.body,
        balanceAfterReconcileCredits,
        heldCredits,
        reconciledProjects: reconciled.map((r) => ({
          projectId: r.projectId,
          unblocked: r.unblocked,
          chargedCredits: r.chargedCredits,
        })),
      },
    }
  }

  async patchUserOverrides(params: {
    principal: OperatorPrincipal
    accessGate: AiAccessGateService
    subject: string
    rawBody: unknown
    envCtx: OperatorEnvelopeContext
  }): Promise<{ status: 200; body: OperatorPatchUserOverridesResponse }> {
    const subject = params.subject.trim()
    if (!subject) {
      throw new HttpError(400, 'validation_error', 'subject is required')
    }
    const body = OperatorPatchUserOverridesRequestSchema.parse(params.rawBody)
    const reason = scrubOperatorReason(body.reason)
    const idempotencyKey = body.idempotencyKey?.trim() || null

    if (body.laneQuotaOverride !== undefined && body.laneQuotaOverride !== null) {
      validateMergedLaneQuotaOverride(this.ctx, body.laneQuotaOverride)
    }

    const requestHash = computeOperatorRequestHash({
      subject,
      maxActiveProjects: body.maxActiveProjects,
      dailyTokenCapExempt: body.dailyTokenCapExempt,
      autoRelease: body.autoRelease,
      laneQuotaOverride: body.laneQuotaOverride,
      pulseOverride: body.pulseOverride,
      billingAccountId: body.billingAccountId ?? null,
      reason,
    })

    const executeTx = () =>
      withTransaction(this.ctx.pool, async (client) => {
        const idem = await checkAuditIdempotencyTx(client, {
          action: 'user.overrides.patch',
          targetType: 'user',
          targetId: subject,
          idempotencyKey,
          requestHash,
        })
        if (idem.hit) {
          return {
            body: {
              ...(idem.responseJson as Omit<OperatorPatchUserOverridesResponse, 'auditEntry'>),
              ...makeEnvelope(params.envCtx),
              deduplicated: true,
              auditEntry: idem.auditEntry,
            },
            reconcileAccountId: null as string | null,
            mutated: false,
          }
        }

        const existingOvRes = await client.query(
          `SELECT * FROM tenant_operator_overrides WHERE subject = $1 FOR UPDATE`,
          [subject],
        )
        const prevOv: TenantOverrideRow | null = existingOvRes.rows[0]
          ? mapTenantOverrideRow(existingOvRes.rows[0])
          : null

        const needsBillingAccount =
          body.laneQuotaOverride !== undefined || body.billingAccountId !== undefined
        let billingAccount = await resolveTargetBillingAccountTx(
          this.ctx,
          client,
          subject,
          body.billingAccountId,
          { createPersonalIfMissing: needsBillingAccount },
        )

        const prevLaneQuotaOverride = parseStoredLaneQuotaOverride(
          billingAccount?.laneQuotaOverride,
        )
        const prevPulseOverride = parseStoredPulseOverride(prevOv?.pulseOverride)

        const beforeJson = {
          maxActiveProjects: prevOv?.maxActiveProjects ?? null,
          dailyTokenCapExempt: prevOv?.dailyTokenCapExempt ?? null,
          autoRelease: prevOv?.autoRelease ?? null,
          billingAccountId: billingAccount?.id ?? null,
          laneQuotaOverride: prevLaneQuotaOverride,
          pulseOverride: prevPulseOverride,
        }

        const nextMaxActiveProjects =
          body.maxActiveProjects !== undefined
            ? body.maxActiveProjects
            : (prevOv?.maxActiveProjects ?? null)
        const nextDailyTokenCapExempt =
          body.dailyTokenCapExempt !== undefined
            ? body.dailyTokenCapExempt
            : (prevOv?.dailyTokenCapExempt ?? null)
        const nextAutoRelease =
          body.autoRelease !== undefined ? body.autoRelease : (prevOv?.autoRelease ?? null)
        const nextPulseOverride =
          body.pulseOverride !== undefined ? body.pulseOverride : prevPulseOverride

        const upsertedRes = await client.query(
          `INSERT INTO tenant_operator_overrides (
             subject, max_active_projects, daily_token_cap_exempt, auto_release,
             pulse_override_json, updated_by, updated_reason, updated_at
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, NOW())
           ON CONFLICT (subject) DO UPDATE SET
             max_active_projects = EXCLUDED.max_active_projects,
             daily_token_cap_exempt = EXCLUDED.daily_token_cap_exempt,
             auto_release = EXCLUDED.auto_release,
             pulse_override_json = EXCLUDED.pulse_override_json,
             updated_by = EXCLUDED.updated_by,
             updated_reason = EXCLUDED.updated_reason,
             updated_at = NOW()
           RETURNING *`,
          [
            subject,
            nextMaxActiveProjects,
            nextDailyTokenCapExempt,
            nextAutoRelease,
            nextPulseOverride === null ? null : JSON.stringify(nextPulseOverride),
            params.principal.actor,
            reason,
          ],
        )
        const nextOv = mapTenantOverrideRow(upsertedRes.rows[0]!)

        if (body.laneQuotaOverride !== undefined && billingAccount) {
          const updatedAccRes = await client.query(
            `UPDATE billing_accounts
             SET lane_quota_override = $2::jsonb, updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [
              billingAccount.id,
              body.laneQuotaOverride === null ? null : JSON.stringify(body.laneQuotaOverride),
            ],
          )
          if (updatedAccRes.rows[0]) {
            billingAccount = mapBillingAccountRow(updatedAccRes.rows[0])
          }
        }

        const custRes = await client.query(
          `SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`,
          [subject],
        )
        const isGuest = subject.startsWith('gst_') && custRes.rows.length === 0
        const isExplicitOperator =
          !isGuest && !subject.startsWith('gst_') && this.ctx.operatorSubjects.includes(subject)

        const overridesSnapshot = await buildUserOverridesSnapshot({
          ctx: this.ctx,
          entitlementsService: this.entitlementsService,
          accessGate: params.accessGate,
          queryable: client,
          subject,
          overrideRow: nextOv,
          billingAccount,
          isGuest,
          isExplicitOperator,
        })

        const afterJson = {
          maxActiveProjects: overridesSnapshot.maxActiveProjects,
          dailyTokenCapExempt: overridesSnapshot.dailyTokenCapExempt,
          autoRelease: overridesSnapshot.autoRelease,
          billingAccountId: billingAccount?.id ?? null,
          laneQuotaOverride: overridesSnapshot.laneQuotaOverride,
          pulseOverride: overridesSnapshot.pulseOverride ?? null,
        }

        const baseResponse = {
          ...makeEnvelope(params.envCtx),
          ok: true as const,
          deduplicated: false,
          subject,
          billingAccountId: billingAccount?.id ?? null,
          overrides: overridesSnapshot,
        }

        const auditEntry = await insertAuditEntryTx(client, {
          containerId: params.envCtx.containerId,
          actor: params.principal.actor,
          actorKind: params.principal.actorKind,
          action: 'user.overrides.patch',
          targetType: 'user',
          targetId: subject,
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
          reconcileAccountId:
            body.laneQuotaOverride !== undefined && billingAccount ? billingAccount.id : null,
          mutated: true,
        }
      })

    let txOut: Awaited<ReturnType<typeof executeTx>>
    try {
      txOut = await executeTx()
    } catch (err) {
      if (idempotencyKey && isPgUniqueViolation(err)) {
        const idem = await checkAuditIdempotencyTx(this.ctx.pool, {
          action: 'user.overrides.patch',
          targetType: 'user',
          targetId: subject,
          idempotencyKey,
          requestHash,
        })
        if (idem.hit) {
          return {
            status: 200,
            body: {
              ...(idem.responseJson as Omit<OperatorPatchUserOverridesResponse, 'auditEntry'>),
              ...makeEnvelope(params.envCtx),
              deduplicated: true,
              auditEntry: idem.auditEntry,
            },
          }
        }
      }
      throw err
    }

    if (txOut.reconcileAccountId) {
      await this.ctx.reconcileBlockedProjectsForBillingAccount(txOut.reconcileAccountId)
    }
    if (txOut.mutated) {
      if (body.autoRelease !== undefined) {
        this.ctx.eventsBus.emit(`auto_release_override:${subject}`, body.autoRelease)
      }
      this.ctx.emitBusinessMutation()
    }

    return { status: 200, body: txOut.body }
  }
}

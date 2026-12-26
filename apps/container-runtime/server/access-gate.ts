// Domain-agnostic Public AI Access Gate & 3-Tier Hard Usage Circuit Breakers.
// Enforced server-side BEFORE persisting or dispatching AI turns so public Storefront /
// 3D Hero / starter template previews remain 100% browsable while unauthorized compute is blocked.
import type { Pool } from 'pg'
import type { AiAccessGateConfig, AiAccessGateMode, RuntimeConfig } from './config.ts'
import { withTransaction } from './db.ts'
import { HttpError } from './errors.ts'
import { enqueueTelemetryEvent } from './telemetry.ts'

export interface AiAccessEvaluation {
  gateMode: AiAccessGateMode
  allowed: boolean
  reason:
    | 'open'
    | 'operator'
    | 'allowlist'
    | 'invite'
    | 'paid_balance'
    | 'authenticated'
    | 'requires_invite'
    | 'requires_signin'
  requiresSignIn: boolean
  canRedeemInvite: boolean
  allowlisted: boolean
  hasInvite: boolean
  hasRealPaidBalance: boolean
}

export interface RedeemInviteResult {
  redeemed: boolean
  alreadyRedeemed: boolean
  code: string
  subject: string
  remainingUses: number
}

export interface TurnGateCheckInput {
  projectId: string
  subject: string
  clientIp: string
  isGuest: boolean
  isOperator: boolean
  skipConcurrentTurnLock?: boolean
  studioStatus?: {
    state?: string
    coordinatorStage?: string | null
    updatedAt?: string | null
  } | null
}

const SLIDING_WINDOW_MS = 60_000
// Only pre-reply Lane 1 Frontdesk stages count as an active frontdesk turn.
// `dispatching` and `replying` are post-reply completion stages and MUST NOT block new customer messages.
const ACTIVE_FRONTDESK_COORDINATOR_STAGES = new Set(['received', 'triaging'])
const MAX_TRACKED_CLEARED_TURNS = 2_000

function utcDayStartIso(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
}

function nextUtcDayStartIso(now = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  ).toISOString()
}

function utcDayKey(now = new Date()): string {
  return utcDayStartIso(now).slice(0, 10)
}

export function isSimulatedLedgerKey(idempotencyKey: string, metadata: Record<string, unknown> | null): boolean {
  const key = idempotencyKey.toLowerCase()
  if (
    key.startsWith('devsim:') ||
    key.startsWith('sim_topup_') ||
    key.startsWith('simtopup:') ||
    key.startsWith('dev_topup_')
  ) {
    return true
  }
  if (metadata && (metadata.simulated === true || metadata.isSimulated === true || metadata.livemode === false)) {
    return true
  }
  return false
}

export class AiAccessGateService {
  private readonly pool: Pool
  private readonly config: AiAccessGateConfig
  private readonly runtimeMeta: Pick<RuntimeConfig, 'container' | 'executionMode' | 'containerAppId'>
  private readonly allowlistSet: Set<string>
  private readonly accountTimestamps = new Map<string, number[]>()
  private readonly ipTimestamps = new Map<string, number[]>()
  private readonly inFlightTurns = new Map<string, number>()
  private readonly lastTurnClearedAt = new Map<string, number>()

  constructor(
    pool: Pool,
    config: AiAccessGateConfig,
    runtimeMeta: Pick<RuntimeConfig, 'container' | 'executionMode' | 'containerAppId'>,
  ) {
    this.pool = pool
    this.config = config
    this.runtimeMeta = runtimeMeta
    this.allowlistSet = new Set(config.allowlistAccounts.map((a) => a.trim().toLowerCase()).filter(Boolean))
  }

  getConfig(): AiAccessGateConfig {
    return this.config
  }

  async syncConfiguredInviteCodes(): Promise<void> {
    if (this.config.inviteCodes.length === 0) return
    for (const seed of this.config.inviteCodes) {
      const normalized = seed.code.trim().toUpperCase()
      if (!normalized) continue
      await this.pool.query(
        `INSERT INTO ai_invite_codes (code, max_uses, label, active, updated_at)
         VALUES ($1, $2, 'env-configured', TRUE, NOW())
         ON CONFLICT (code) DO UPDATE
           SET max_uses = GREATEST(ai_invite_codes.max_uses, EXCLUDED.max_uses),
               active = TRUE,
               updated_at = NOW()`,
        [normalized, seed.maxUses],
      )
    }
  }

  async hasRealPaidCashBalance(subject: string): Promise<boolean> {
    const accRes = await this.pool.query(
      `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
      [subject],
    )
    const balance = Number(accRes.rows[0]?.balance_credits ?? 0)
    if (balance <= 0) return false

    // Check verified real cash orders (epay paid orders)
    const epayRes = await this.pool.query(
      `SELECT COALESCE(SUM(amount_credits), 0)::bigint AS paid_credits
       FROM topup_orders
       WHERE subject = $1 AND status = 'paid'`,
      [subject],
    )
    let realPaidDeposits = Number(epayRes.rows[0]?.paid_credits ?? 0)

    // Also include non-simulated direct real topups (excluding epay already counted above and simulated/dev topups)
    const ledgerRes = await this.pool.query(
      `SELECT type, amount_credits, idempotency_key, metadata
       FROM credit_ledger
       WHERE subject = $1
       ORDER BY created_at ASC`,
      [subject],
    )

    let paidLot = 0
    let grantLot = 0
    for (const row of ledgerRes.rows) {
      const type = String(row.type)
      const amt = Math.max(0, Number(row.amount_credits ?? 0))
      const key = String(row.idempotency_key ?? '')
      const meta = (row.metadata && typeof row.metadata === 'object' ? row.metadata : null) as
        | Record<string, unknown>
        | null

      if (type === 'topup') {
        if (isSimulatedLedgerKey(key, meta)) {
          grantLot += amt
        } else {
          paidLot += amt
        }
      } else if (type === 'grant') {
        grantLot += amt
      } else if (type === 'charge' || type === 'subscription' || type === 'hold') {
        let rem = amt
        const fromGrant = Math.min(grantLot, rem)
        grantLot -= fromGrant
        rem -= fromGrant
        const fromPaid = Math.min(paidLot, rem)
        paidLot -= fromPaid
      } else if (type === 'release') {
        paidLot += amt
      }
    }

    if (realPaidDeposits > 0 && paidLot > 0) return true
    return Math.min(balance, paidLot) > 0
  }

  async hasRedeemedInvite(subject: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT code FROM ai_invite_redemptions WHERE subject = $1`,
      [subject],
    )
    return Boolean(res.rows[0])
  }

  private async resolveUsername(subject: string): Promise<string | null> {
    const res = await this.pool.query(
      `SELECT username FROM customer_accounts WHERE subject = $1`,
      [subject],
    )
    return res.rows[0]?.username ? String(res.rows[0].username) : null
  }

  private async isAllowlistedSubject(subject: string, isGuest: boolean): Promise<boolean> {
    if (this.allowlistSet.size === 0) return false
    const subjLower = subject.trim().toLowerCase()
    if (this.allowlistSet.has(subjLower)) return true
    if (isGuest) return false
    const username = await this.resolveUsername(subject)
    return Boolean(username && this.allowlistSet.has(username.trim().toLowerCase()))
  }

  async hasFundedBalanceOrActiveSubscription(
    subject: string,
    projectId: string,
  ): Promise<{ hasCreditBalance: boolean; hasActiveSubscription: boolean }> {
    const res = await this.pool.query(
      `SELECT
         (
           EXISTS (
             SELECT 1 FROM credit_accounts
             WHERE subject = $1 AND balance_credits > 0
           )
           OR EXISTS (
             SELECT 1
             FROM projects p
             INNER JOIN billing_accounts ba ON ba.id = p.billing_account_id
             INNER JOIN credit_accounts ca ON ca.subject = ba.wallet_subject
             LEFT JOIN billing_account_members m
               ON m.billing_account_id = ba.id AND m.subject = $1
             WHERE p.id = $2
               AND ca.balance_credits > 0
               AND (
                 (ba.type = 'personal' AND ba.wallet_subject = $1)
                 OR (ba.type = 'organization' AND m.status = 'active')
               )
           )
           OR EXISTS (
             SELECT 1
             FROM user_billing_context u
             INNER JOIN billing_accounts ba ON ba.id = u.active_billing_account_id
             INNER JOIN credit_accounts ca ON ca.subject = ba.wallet_subject
             LEFT JOIN billing_account_members m
               ON m.billing_account_id = ba.id AND m.subject = $1
             WHERE u.subject = $1
               AND ca.balance_credits > 0
               AND (
                 (ba.type = 'personal' AND ba.wallet_subject = $1)
                 OR (ba.type = 'organization' AND m.status = 'active')
               )
           )
         ) AS has_credit_balance,
         EXISTS (
           SELECT 1
           FROM billing_subscriptions s
           INNER JOIN billing_accounts ba ON ba.id = s.billing_account_id
           LEFT JOIN billing_account_members m
             ON m.billing_account_id = ba.id AND m.subject = $1
           WHERE s.status = 'active'
             AND s.period_end > NOW()
             AND (
               (ba.type = 'personal' AND ba.wallet_subject = $1)
               OR (ba.type = 'organization' AND m.status = 'active')
             )
             AND (
               ba.type = 'personal'
               OR ba.id = (SELECT billing_account_id FROM projects WHERE id = $2)
               OR ba.id = (SELECT active_billing_account_id FROM user_billing_context WHERE subject = $1)
             )
         ) AS has_active_subscription`,
      [subject, projectId],
    )
    return {
      hasCreditBalance: Boolean(res.rows[0]?.has_credit_balance),
      hasActiveSubscription: Boolean(res.rows[0]?.has_active_subscription),
    }
  }

  private logGateBlocked(fields: {
    code: string
    status: number
    subjectId: string
    projectId?: string
    scope?: string
    current?: number
    limit?: number
    reason?: string
  }): void {
    const payload: Record<string, unknown> = {
      event: 'access_gate_blocked',
      code: fields.code,
      status: fields.status,
      subjectId: fields.subjectId,
      ...(fields.projectId !== undefined ? { projectId: fields.projectId } : {}),
      ...(fields.scope !== undefined ? { scope: fields.scope } : {}),
      ...(fields.current !== undefined ? { current: fields.current } : {}),
      ...(fields.limit !== undefined ? { limit: fields.limit } : {}),
      ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
      timestamp: new Date().toISOString(),
    }
    console.warn(JSON.stringify(payload))
  }

  async evaluateAccess(params: {
    subject: string | null
    isGuest: boolean
    isOperator: boolean
  }): Promise<AiAccessEvaluation> {
    const mode = this.config.mode
    if (mode === 'open') {
      return {
        gateMode: mode,
        allowed: true,
        reason: 'open',
        requiresSignIn: false,
        canRedeemInvite: false,
        allowlisted: false,
        hasInvite: false,
        hasRealPaidBalance: false,
      }
    }

    if (params.isOperator) {
      return {
        gateMode: mode,
        allowed: true,
        reason: 'operator',
        requiresSignIn: false,
        canRedeemInvite: false,
        allowlisted: true,
        hasInvite: false,
        hasRealPaidBalance: false,
      }
    }

    if (!params.subject) {
      return {
        gateMode: mode,
        allowed: false,
        reason: mode === 'authenticated' ? 'requires_signin' : 'requires_invite',
        requiresSignIn: true,
        canRedeemInvite: mode === 'allowlist_or_invite',
        allowlisted: false,
        hasInvite: false,
        hasRealPaidBalance: false,
      }
    }

    const subjLower = params.subject.trim().toLowerCase()
    const username = !params.isGuest ? await this.resolveUsername(params.subject) : null
    const allowlisted =
      this.allowlistSet.has(subjLower) ||
      Boolean(username && this.allowlistSet.has(username.trim().toLowerCase()))

    if (allowlisted) {
      return {
        gateMode: mode,
        allowed: true,
        reason: 'allowlist',
        requiresSignIn: false,
        canRedeemInvite: false,
        allowlisted: true,
        hasInvite: false,
        hasRealPaidBalance: false,
      }
    }

    if (mode === 'authenticated') {
      if (params.isGuest) {
        return {
          gateMode: mode,
          allowed: false,
          reason: 'requires_signin',
          requiresSignIn: true,
          canRedeemInvite: false,
          allowlisted: false,
          hasInvite: false,
          hasRealPaidBalance: false,
        }
      }
      return {
        gateMode: mode,
        allowed: true,
        reason: 'authenticated',
        requiresSignIn: false,
        canRedeemInvite: false,
        allowlisted: false,
        hasInvite: false,
        hasRealPaidBalance: false,
      }
    }

    // allowlist_or_invite mode: check invite redemption OR verified real paid balance
    const hasInvite = await this.hasRedeemedInvite(params.subject)
    if (hasInvite) {
      return {
        gateMode: mode,
        allowed: true,
        reason: 'invite',
        requiresSignIn: false,
        canRedeemInvite: false,
        allowlisted: false,
        hasInvite: true,
        hasRealPaidBalance: false,
      }
    }

    if (!params.isGuest) {
      const hasRealPaidBalance = await this.hasRealPaidCashBalance(params.subject)
      if (hasRealPaidBalance) {
        return {
          gateMode: mode,
          allowed: true,
          reason: 'paid_balance',
          requiresSignIn: false,
          canRedeemInvite: false,
          allowlisted: false,
          hasInvite: false,
          hasRealPaidBalance: true,
        }
      }
    }

    return {
      gateMode: mode,
      allowed: false,
      reason: 'requires_invite',
      requiresSignIn: params.isGuest,
      canRedeemInvite: true,
      allowlisted: false,
      hasInvite: false,
      hasRealPaidBalance: false,
    }
  }

  async redeemInviteCode(subject: string, rawCode: string): Promise<RedeemInviteResult> {
    const code = rawCode.trim().toUpperCase()
    if (!code || code.length > 64) {
      throw new HttpError(400, 'INVALID_INVITE_CODE', '请输入有效的邀请码')
    }

    return withTransaction(this.pool, async (client) => {
      const existingRedemption = await client.query(
        `SELECT code FROM ai_invite_redemptions WHERE subject = $1`,
        [subject],
      )
      if (existingRedemption.rows[0]) {
        const prevCode = String(existingRedemption.rows[0].code)
        const codeRow = await client.query(
          `SELECT max_uses, used_count FROM ai_invite_codes WHERE code = $1`,
          [prevCode],
        )
        const remainingUses = codeRow.rows[0]
          ? Math.max(0, Number(codeRow.rows[0].max_uses) - Number(codeRow.rows[0].used_count))
          : 0
        return {
          redeemed: true,
          alreadyRedeemed: true,
          code: prevCode,
          subject,
          remainingUses,
        }
      }

      const codeRes = await client.query(
        `SELECT * FROM ai_invite_codes WHERE code = $1 FOR UPDATE`,
        [code],
      )
      const row = codeRes.rows[0]
      if (!row || row.active !== true) {
        throw new HttpError(400, 'INVALID_INVITE_CODE', '邀请码无效或已停用，请检查后重试')
      }
      if (row.expires_at && Date.parse(String(row.expires_at)) <= Date.now()) {
        throw new HttpError(400, 'INVITE_CODE_EXPIRED', '该邀请码已过期')
      }
      const maxUses = Number(row.max_uses)
      const usedCount = Number(row.used_count)
      if (usedCount >= maxUses) {
        throw new HttpError(409, 'INVITE_CODE_EXHAUSTED', '该邀请码名额已用完')
      }

      await client.query(
        `UPDATE ai_invite_codes
         SET used_count = used_count + 1, updated_at = NOW()
         WHERE code = $1`,
        [code],
      )
      await client.query(
        `INSERT INTO ai_invite_redemptions (subject, code, redeemed_at)
         VALUES ($1, $2, NOW())`,
        [subject, code],
      )

      return {
        redeemed: true,
        alreadyRedeemed: false,
        code,
        subject,
        remainingUses: Math.max(0, maxUses - (usedCount + 1)),
      }
    })
  }

  markTurnInFlight(projectId: string, nowMs = Date.now()): void {
    if (!this.config.concurrentTurnLockEnabled) return
    this.lastTurnClearedAt.delete(projectId)
    this.inFlightTurns.set(projectId, nowMs)
  }

  clearTurnInFlight(projectId: string, nowMs = Date.now()): void {
    this.inFlightTurns.delete(projectId)
    if (this.lastTurnClearedAt.size >= MAX_TRACKED_CLEARED_TURNS && !this.lastTurnClearedAt.has(projectId)) {
      const ttlMs = this.config.inFlightTurnTtlSeconds * 1000
      for (const [key, clearedAt] of this.lastTurnClearedAt) {
        if (nowMs - clearedAt >= ttlMs) {
          this.lastTurnClearedAt.delete(key)
        }
        if (this.lastTurnClearedAt.size < MAX_TRACKED_CLEARED_TURNS) break
      }
      if (this.lastTurnClearedAt.size >= MAX_TRACKED_CLEARED_TURNS) {
        const oldestKey = this.lastTurnClearedAt.keys().next().value
        if (oldestKey !== undefined) this.lastTurnClearedAt.delete(oldestKey)
      }
    }
    this.lastTurnClearedAt.set(projectId, nowMs)
  }

  private checkProjectTurnInFlight(
    projectId: string,
    studioStatus: TurnGateCheckInput['studioStatus'],
    nowMs: number,
  ): { inFlight: boolean; reason?: string } {
    const ttlMs = this.config.inFlightTurnTtlSeconds * 1000
    const trackedAt = this.inFlightTurns.get(projectId)
    if (trackedAt !== undefined) {
      if (nowMs - trackedAt < ttlMs) {
        return { inFlight: true, reason: 'in_flight_turn' }
      }
      this.inFlightTurns.delete(projectId)
    }

    // IMPORTANT: `studioStatus.state === 'running'` tracks asynchronous Lane 2 background specialist
    // workers (which legitimately run for minutes while Lane 1 Frontdesk accepts new customer turns).
    // Never treat `studioStatus.state === 'running'` as a Frontdesk turn lock; only check genuine
    // pre-reply Frontdesk coordinator stages (`received` / `triaging`) that have not already been
    // superseded by a subsequent Frontdesk reply (`clearTurnInFlight`).
    if (studioStatus) {
      const updatedMs = studioStatus.updatedAt ? Date.parse(studioStatus.updatedAt) : Number.NaN
      const fresh = Number.isFinite(updatedMs) ? nowMs - updatedMs < ttlMs : false
      const clearedAt = this.lastTurnClearedAt.get(projectId)
      const supersededByReply = clearedAt !== undefined && updatedMs <= clearedAt
      if (
        fresh &&
        !supersededByReply &&
        studioStatus.coordinatorStage &&
        ACTIVE_FRONTDESK_COORDINATOR_STAGES.has(studioStatus.coordinatorStage)
      ) {
        return { inFlight: true, reason: `coordinator_stage:${studioStatus.coordinatorStage}` }
      }
    }

    return { inFlight: false }
  }

  private checkSlidingWindow(
    bucketMap: Map<string, number[]>,
    key: string,
    limit: number,
    nowMs: number,
  ): { ok: boolean; current: number; retryAfterSeconds: number } {
    if (limit <= 0) return { ok: true, current: 0, retryAfterSeconds: 0 }
    const cutoff = nowMs - SLIDING_WINDOW_MS
    const existing = (bucketMap.get(key) ?? []).filter((ts) => ts > cutoff)
    if (existing.length >= limit) {
      const oldest = existing[0]!
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + SLIDING_WINDOW_MS - nowMs) / 1000))
      bucketMap.set(key, existing)
      return { ok: false, current: existing.length, retryAfterSeconds }
    }
    existing.push(nowMs)
    bucketMap.set(key, existing)
    return { ok: true, current: existing.length, retryAfterSeconds: 0 }
  }

  async assertAiTurnAllowed(input: TurnGateCheckInput): Promise<AiAccessEvaluation> {
    const now = new Date()
    const nowMs = now.getTime()

    // 0. Public Access Gate
    const access = await this.evaluateAccess({
      subject: input.subject,
      isGuest: input.isGuest,
      isOperator: input.isOperator,
    })
    if (!access.allowed) {
      this.logGateBlocked({
        code: 'AI_ACCESS_REQUIRES_INVITE',
        status: 403,
        subjectId: input.subject,
        projectId: input.projectId,
        scope: 'access_mode',
        reason: access.reason,
      })
      throw new HttpError(
        403,
        'AI_ACCESS_REQUIRES_INVITE',
        input.isGuest
          ? '当前工作空间仅向已登录授权账号或受邀用户开放 AI 协作，请先登录账号或输入邀请码。'
          : '当前账号尚未开通 AI 协作权限，请输入邀请码或完成账户充值后继续使用。',
        {
          gateMode: access.gateMode,
          requiresSignIn: access.requiresSignIn,
          canRedeemInvite: access.canRedeemInvite,
        },
      )
    }

    // Tier 1a: Per-project Frontdesk concurrency guard (max 1 active pre-reply Frontdesk turn per
    // project; skipped in manual_release mode; never blocks when only Lane 2 background workers run)
    if (!input.skipConcurrentTurnLock && this.config.concurrentTurnLockEnabled) {
      const inFlightCheck = this.checkProjectTurnInFlight(input.projectId, input.studioStatus, nowMs)
      if (inFlightCheck.inFlight) {
        this.logGateBlocked({
          code: 'CONCURRENT_TURN_ACTIVE',
          status: 429,
          subjectId: input.subject,
          projectId: input.projectId,
          scope: 'project_concurrency',
          current: 1,
          limit: 1,
          reason: inFlightCheck.reason,
        })
        throw new HttpError(
          429,
          'CONCURRENT_TURN_ACTIVE',
          '当前项目上一轮请求仍在处理中，请稍候片刻再发送新消息。',
          {
            projectId: input.projectId,
            retryAfterSeconds: 5,
          },
        )
      }
    }

    // Tier 1b: Per-account & per-IP rate limit
    if (this.config.rateLimitTurnsPerMinute > 0) {
      const accCheck = this.checkSlidingWindow(
        this.accountTimestamps,
        input.subject,
        this.config.rateLimitTurnsPerMinute,
        nowMs,
      )
      if (!accCheck.ok) {
        this.logGateBlocked({
          code: 'RATE_LIMIT_EXCEEDED',
          status: 429,
          subjectId: input.subject,
          projectId: input.projectId,
          scope: 'account',
          current: accCheck.current,
          limit: this.config.rateLimitTurnsPerMinute,
        })
        throw new HttpError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `请求过于频繁，请 ${accCheck.retryAfterSeconds} 秒后再试。`,
          { scope: 'account', retryAfterSeconds: accCheck.retryAfterSeconds },
        )
      }
    }

    if (this.config.rateLimitIpTurnsPerMinute > 0 && input.clientIp) {
      const ipCheck = this.checkSlidingWindow(
        this.ipTimestamps,
        input.clientIp,
        this.config.rateLimitIpTurnsPerMinute,
        nowMs,
      )
      if (!ipCheck.ok) {
        this.logGateBlocked({
          code: 'RATE_LIMIT_EXCEEDED',
          status: 429,
          subjectId: input.subject,
          projectId: input.projectId,
          scope: 'ip',
          current: ipCheck.current,
          limit: this.config.rateLimitIpTurnsPerMinute,
        })
        throw new HttpError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `当前网络请求过于频繁，请 ${ipCheck.retryAfterSeconds} 秒后再试。`,
          { scope: 'ip', retryAfterSeconds: ipCheck.retryAfterSeconds },
        )
      }
    }

    const dayStart = utcDayStartIso(now)
    const resetsAt = nextUtcDayStartIso(now)

    // Tier 2a: Per-account daily billable token cap.
    // Free-trial cap (`dailyAccountTokenCap`) applies ONLY to unfunded free-trial accounts.
    // Operators and allowlisted accounts are exempt from per-account caps; accounts with positive
    // credit balance (> 0) or an active paid/monthly subscription are exempt from the free-trial
    // cap and only bounded if an explicit `paidDailyAccountTokenCap` (> 0) is configured.
    const freeAccountCap = this.config.dailyAccountTokenCap
    const paidAccountCap = this.config.paidDailyAccountTokenCap ?? 0
    if (freeAccountCap > 0 || paidAccountCap > 0) {
      const isPrivileged =
        input.isOperator ||
        access.reason === 'operator' ||
        access.allowlisted ||
        (await this.isAllowlistedSubject(input.subject, input.isGuest))

      if (!isPrivileged) {
        const funding = await this.hasFundedBalanceOrActiveSubscription(
          input.subject,
          input.projectId,
        )
        const isFunded = funding.hasCreditBalance || funding.hasActiveSubscription
        const effectiveAccountCap = isFunded ? paidAccountCap : freeAccountCap
        if (effectiveAccountCap > 0) {
          const accUsageRes = await this.pool.query(
            `SELECT COALESCE(SUM(billable_tokens), 0)::bigint AS used
             FROM project_usage_reports
             WHERE subject = $1 AND created_at >= $2::timestamptz`,
            [input.subject, dayStart],
          )
          const used = Number(accUsageRes.rows[0]?.used ?? 0)
          if (used >= effectiveAccountCap) {
            this.logGateBlocked({
              code: 'DAILY_QUOTA_EXCEEDED',
              status: 429,
              subjectId: input.subject,
              projectId: input.projectId,
              scope: 'account_tokens',
              current: used,
              limit: effectiveAccountCap,
              reason: isFunded ? 'paid_daily_cap' : 'free_trial_daily_cap',
            })
            throw new HttpError(
              429,
              'DAILY_QUOTA_EXCEEDED',
              '您的账户今日 AI 算力调用已达上限，将于明日 UTC 00:00 自动重置。',
              {
                scope: 'account_tokens',
                tier: isFunded ? 'paid' : 'free_trial',
                used,
                cap: effectiveAccountCap,
                resetsAt,
              },
            )
          }
        }
      }
    }

    // Tier 2b: Per-project daily turn cap
    if (this.config.dailyProjectTurnCap > 0) {
      const projTurnsRes = await this.pool.query(
        `SELECT COUNT(*)::int AS turns
         FROM project_events
         WHERE project_id = $1
           AND actor_role = 'customer'
           AND payload->>'kind' IN ('text', 'annotation_batch')
           AND created_at >= $2::timestamptz`,
        [input.projectId, dayStart],
      )
      const turns = Number(projTurnsRes.rows[0]?.turns ?? 0)
      if (turns >= this.config.dailyProjectTurnCap) {
        this.logGateBlocked({
          code: 'DAILY_QUOTA_EXCEEDED',
          status: 429,
          subjectId: input.subject,
          projectId: input.projectId,
          scope: 'project_turns',
          current: turns,
          limit: this.config.dailyProjectTurnCap,
        })
        throw new HttpError(
          429,
          'DAILY_QUOTA_EXCEEDED',
          '当前项目今日对话轮次已达上限，将于明日 UTC 00:00 自动重置。',
          {
            scope: 'project_turns',
            used: turns,
            cap: this.config.dailyProjectTurnCap,
            resetsAt,
          },
        )
      }
    }

    // Tier 3: Global daily site kill-switch
    if (this.config.globalDailyTokenCap > 0) {
      const globalRes = await this.pool.query(
        `SELECT COALESCE(SUM(billable_tokens), 0)::bigint AS used
         FROM project_usage_reports
         WHERE created_at >= $1::timestamptz`,
        [dayStart],
      )
      const globalUsed = Number(globalRes.rows[0]?.used ?? 0)
      if (globalUsed >= this.config.globalDailyTokenCap) {
        this.logGateBlocked({
          code: 'SITE_DAILY_BUDGET_REACHED',
          status: 503,
          subjectId: input.subject,
          projectId: input.projectId,
          scope: 'global_daily_tokens',
          current: globalUsed,
          limit: this.config.globalDailyTokenCap,
        })
        // Emit idempotent alert event into telemetry_outbox so Store gets notified once per day
        await enqueueTelemetryEvent(this.pool, {
          idempotencyKey: `alert:site_daily_budget:${utcDayKey(now)}`,
          occurredAt: now,
          eventType: 'custom',
          externalOrderId: input.projectId,
          customerRef: input.subject,
          billableTokens: globalUsed,
          status: 'site_daily_budget_reached',
          dimensions: {
            alertKind: 'site_daily_budget_reached',
            appId: this.runtimeMeta.containerAppId,
            recipe: this.runtimeMeta.container.id,
            executionMode: this.runtimeMeta.executionMode,
            globalDailyTokenCap: this.config.globalDailyTokenCap,
            globalUsedTokens: globalUsed,
            resetsAt,
          },
        }).catch(() => {})

        throw new HttpError(
          503,
          'SITE_DAILY_BUDGET_REACHED',
          '站点今日总算力配额已达保护阈值，AI 协作服务已临时熔断，将于明日 UTC 00:00 自动恢复。',
          {
            used: globalUsed,
            cap: this.config.globalDailyTokenCap,
            resetsAt,
          },
        )
      }
    }

    return access
  }

  async evaluateDailyCapForLane(
    subject: string,
    projectId: string,
    isGuest = false,
    isOperator = false,
  ): Promise<{
    effectiveCap: number
    used: number
    isFunded: boolean
    isPrivileged: boolean
  }> {
    const freeAccountCap = this.config.dailyAccountTokenCap
    const paidAccountCap = this.config.paidDailyAccountTokenCap ?? 0
    if (freeAccountCap <= 0 && paidAccountCap <= 0) {
      return { effectiveCap: 0, used: 0, isFunded: false, isPrivileged: isOperator }
    }
    const isPrivileged = isOperator || (await this.isAllowlistedSubject(subject, isGuest))
    if (isPrivileged) {
      return { effectiveCap: 0, used: 0, isFunded: true, isPrivileged: true }
    }
    const funding = await this.hasFundedBalanceOrActiveSubscription(subject, projectId)
    const isFunded = funding.hasCreditBalance || funding.hasActiveSubscription
    const effectiveCap = isFunded ? paidAccountCap : freeAccountCap
    if (effectiveCap <= 0) {
      return { effectiveCap: 0, used: 0, isFunded, isPrivileged: false }
    }
    const accUsageRes = await this.pool.query(
      `SELECT COALESCE(SUM(billable_tokens), 0)::bigint AS used
       FROM project_usage_reports
       WHERE subject = $1 AND created_at >= $2::timestamptz`,
      [subject, utcDayStartIso(new Date())],
    )
    return {
      effectiveCap,
      used: Number(accUsageRes.rows[0]?.used ?? 0),
      isFunded,
      isPrivileged: false,
    }
  }

  buildPolicySnapshotRules(): Record<string, unknown> {
    return {
      aiAccessGateMode: this.config.mode,
      allowlistCount: this.config.allowlistAccounts.length,
      inviteCodesConfigured: this.config.inviteCodes.length,
      rateLimitTurnsPerMinute: this.config.rateLimitTurnsPerMinute,
      rateLimitIpTurnsPerMinute: this.config.rateLimitIpTurnsPerMinute,
      concurrentTurnLockEnabled: this.config.concurrentTurnLockEnabled,
      inFlightTurnTtlSeconds: this.config.inFlightTurnTtlSeconds,
      dailyAccountTokenCap: this.config.dailyAccountTokenCap,
      paidDailyAccountTokenCap: this.config.paidDailyAccountTokenCap ?? 0,
      dailyProjectTurnCap: this.config.dailyProjectTurnCap,
      globalDailyTokenCap: this.config.globalDailyTokenCap,
    }
  }
}

// Domain-agnostic Public AI Access Gate & 3-Tier Hard Usage Circuit Breakers.
// Enforced server-side BEFORE persisting or dispatching AI turns so public Storefront /
// 3D Hero / starter template previews remain 100% browsable while unauthorized compute is blocked.
// Thin facade delegating to focused submodules under `./access-gate/*`.
import type { Pool, PoolClient } from 'pg'
import type { AiAccessGateConfig } from './config.ts'
import { HttpError } from './errors.ts'
import {
  evaluateAiAccess,
  hasRealPaidCashBalance,
} from './access-gate/entitlement-queries.ts'
import { GateEventAuditTracker, HttpErrorRingBuffer } from './access-gate/event-audit.ts'
import {
  hasRedeemedInvite,
  redeemInviteCode,
  syncConfiguredInviteCodes,
} from './access-gate/invite-codes.ts'
import {
  enforceDailyQuotasAndSiteBudget,
  evaluateDailyCapForLane,
  resolveEffectiveFundingStatus,
} from './access-gate/quota-enforcer.ts'
import { TurnConcurrencyAndRateLimiter } from './access-gate/rate-limiter.ts'
import {
  isSimulatedLedgerKey,
  type AiAccessEvaluation,
  type ExternalFundingResolver,
  type FundingStatusResult,
  type GateEventPersistenceOptions,
  type GateRuntimeMeta,
  type RecentGateMemoryStats,
  type RedeemInviteResult,
  type TurnGateCheckInput,
} from './access-gate/types.ts'

export {
  HttpErrorRingBuffer,
  isSimulatedLedgerKey,
  type AiAccessEvaluation,
  type ExternalFundingResolver,
  type FundingStatusResult,
  type GateEventPersistenceOptions,
  type RecentGateMemoryStats,
  type RedeemInviteResult,
  type TurnGateCheckInput,
}

export class AiAccessGateService {
  private readonly pool: Pool
  private readonly config: AiAccessGateConfig
  private readonly runtimeMeta: GateRuntimeMeta
  private readonly allowlistSet: Set<string>
  private externalFundingResolver: ExternalFundingResolver | null = null
  private readonly audit: GateEventAuditTracker
  private readonly limiter: TurnConcurrencyAndRateLimiter

  constructor(
    pool: Pool,
    config: AiAccessGateConfig,
    runtimeMeta: GateRuntimeMeta,
    persistenceOptions: GateEventPersistenceOptions = {},
  ) {
    this.pool = pool
    this.config = config
    this.runtimeMeta = runtimeMeta
    this.allowlistSet = new Set(
      config.allowlistAccounts.map((a) => a.trim().toLowerCase()).filter(Boolean),
    )
    this.audit = new GateEventAuditTracker(pool, runtimeMeta.container.id, persistenceOptions)
    this.limiter = new TurnConcurrencyAndRateLimiter(config)
  }

  stop(): void {
    this.audit.stop()
  }

  recordHttp5xx(nowMs = Date.now()): void {
    this.audit.recordHttp5xx(nowMs)
  }

  getHttp5xxCount(windowMinutes: number, nowMs = Date.now()): number {
    return this.audit.getHttp5xxCount(windowMinutes, nowMs)
  }

  getInFlightTurnCount(nowMs = Date.now()): number {
    return this.limiter.getInFlightTurnCount(nowMs)
  }

  flushPendingGateWrites(): Promise<void> {
    return this.audit.flushPendingGateWrites()
  }

  pruneAccessGateEvents(): Promise<{ deletedExpired: number; deletedOverflow: number }> {
    return this.audit.pruneAccessGateEvents()
  }

  getRecentGateStats(windowMinutes: number, nowMs = Date.now()): RecentGateMemoryStats {
    return this.audit.getRecentGateStats(windowMinutes, nowMs)
  }

  recordExternalGateBlock(fields: {
    code: string
    status: 402 | 403 | 429 | 503
    subjectId: string
    projectId?: string
    scope?: string
    current?: number
    limit?: number
    reason?: string
  }): Promise<void> {
    return this.audit.logGateBlocked(fields)
  }

  getConfig(): AiAccessGateConfig {
    return this.config
  }

  syncConfiguredInviteCodes(): Promise<void> {
    return syncConfiguredInviteCodes(this.pool, this.config.inviteCodes)
  }

  hasRealPaidCashBalance(subject: string): Promise<boolean> {
    return hasRealPaidCashBalance(this.pool, subject)
  }

  hasRedeemedInvite(subject: string): Promise<boolean> {
    return hasRedeemedInvite(this.pool, subject)
  }

  setExternalFundingResolver(resolver: ExternalFundingResolver | null): void {
    this.externalFundingResolver = resolver
  }

  hasFundedBalanceOrActiveSubscription(
    subject: string,
    projectId: string,
    queryable: Pool | PoolClient = this.pool,
    isGuest = false,
  ): Promise<FundingStatusResult> {
    return resolveEffectiveFundingStatus(
      queryable,
      subject,
      projectId,
      isGuest,
      this.externalFundingResolver,
    )
  }

  evaluateAccess(params: {
    subject: string | null
    isGuest: boolean
    isOperator: boolean
  }): Promise<AiAccessEvaluation> {
    return evaluateAiAccess(this.pool, this.config, this.allowlistSet, params)
  }

  redeemInviteCode(subject: string, rawCode: string): Promise<RedeemInviteResult> {
    return redeemInviteCode(this.pool, subject, rawCode)
  }

  markTurnInFlight(projectId: string, nowMs = Date.now()): void {
    this.limiter.markTurnInFlight(projectId, nowMs)
  }

  clearTurnInFlight(projectId: string, nowMs = Date.now()): void {
    this.limiter.clearTurnInFlight(projectId, nowMs)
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
      await this.audit.logGateBlocked({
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

    // Tier 1a: Per-project Frontdesk concurrency guard
    if (!input.skipConcurrentTurnLock && this.config.concurrentTurnLockEnabled) {
      const inFlightCheck = this.limiter.checkProjectTurnInFlight(
        input.projectId,
        input.studioStatus,
        nowMs,
      )
      if (inFlightCheck.inFlight) {
        await this.audit.logGateBlocked({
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

    // Tier 1b: Per-account & per-IP sliding-window rate limits
    if (this.config.rateLimitTurnsPerMinute > 0) {
      const accCheck = this.limiter.checkAccountRateLimit(input.subject, nowMs)
      if (!accCheck.ok) {
        await this.audit.logGateBlocked({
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
      const ipCheck = this.limiter.checkIpRateLimit(input.clientIp, nowMs)
      if (!ipCheck.ok) {
        await this.audit.logGateBlocked({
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

    // Tier 2a, 2b & Tier 3: Daily token/turn quotas & global site budget kill-switch
    await enforceDailyQuotasAndSiteBudget(
      {
        pool: this.pool,
        config: this.config,
        runtimeMeta: this.runtimeMeta,
        allowlistSet: this.allowlistSet,
        logGateBlocked: (fields) => this.audit.logGateBlocked(fields),
        resolveExternalFunding: this.externalFundingResolver,
      },
      input,
      access,
      now,
    )

    return access
  }

  evaluateDailyCapForLane(
    subject: string,
    projectId: string,
    isGuest = false,
    isOperator = false,
    queryable: Pool | PoolClient = this.pool,
  ): Promise<{
    effectiveCap: number
    used: number
    isFunded: boolean
    isPrivileged: boolean
  }> {
    return evaluateDailyCapForLane(
      this.config,
      this.allowlistSet,
      subject,
      projectId,
      isGuest,
      isOperator,
      queryable,
      this.externalFundingResolver,
    )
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
      paidDailyProjectTurnCap: this.config.paidDailyProjectTurnCap ?? 0,
      globalDailyTokenCap: this.config.globalDailyTokenCap,
    }
  }
}

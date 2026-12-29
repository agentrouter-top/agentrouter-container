import {
  DelegationLevelSchema,
  DeliveryReleaseModeSchema,
  MeshSameTenantPolicySchema,
  type ContainerDefinition,
  type DelegationLevel,
  type DeliveryReleaseMode,
  type MeshSameTenantPolicy,
} from '@agentrouter-top/container-protocol'
import {
  parseCsvList,
  parseNonNegCap,
  parseOptionalEnvBoolean,
  parseOptionalEnvInt,
  parseOptionalHttpUrl,
} from './env-helpers.ts'
import type {
  AiAccessGateConfig,
  AiAccessGateMode,
  AiInviteCodeSeed,
  ApprovalCallbackConfig,
  ApprovalCallbackMode,
  EnvMap,
  SignalIntakeConfig,
} from './types.ts'

export interface SignalsAndCallbacksConfigSlice {
  signalIntake: SignalIntakeConfig
  approvalCallback: ApprovalCallbackConfig
}

export interface AccessGateConfigSlice {
  delegationLevelOverride: DelegationLevel | null
  deliveryReleaseMode: DeliveryReleaseMode
  aiAccessGate: AiAccessGateConfig
  accessGateEventsRetentionDays: number
  accessGateEventsMaxRows: number
  accessGateEventCoalesceMs: number
}

export interface ExecutorAndShutdownConfigSlice {
  executorAffinityGraceMs: number
  executorOnlineTtlMs: number
  strictLeaseFencing: boolean
  minClaimHeadroomPct: number
  quotaYieldDeltaPct: number
  affinityMinHeadroomPct: number
  watchWorkerRoutingTtlMs: number
  ssePollIntervalMs: number
  sseKeepaliveIntervalMs: number
  shutdownPrestopDelayMs: number
  shutdownMaxDrainMs: number
}

export interface ImAndMeshConfigSlice {
  imFriendCardSecret?: string
  meshSameTenantPolicy: MeshSameTenantPolicy
  meshRateLimitPairPerMin: number
  wechatAllowFundedPilotGuests: boolean
}

export function loadSignalsAndCallbacksConfig(
  env: EnvMap,
  container: ContainerDefinition,
): SignalsAndCallbacksConfigSlice {
  const replayWindowRaw = parseOptionalEnvInt(env, 'SIGNAL_REPLAY_WINDOW_SECONDS')
  const replayWindowSeconds = replayWindowRaw ?? 300
  if (replayWindowSeconds < 10 || replayWindowSeconds > 86_400) {
    throw new Error(
      `Invalid SIGNAL_REPLAY_WINDOW_SECONDS="${replayWindowSeconds}" (expected integer 10..86400)`,
    )
  }

  const signalIntake: SignalIntakeConfig = {
    webhookSecret: env.SIGNAL_WEBHOOK_SECRET?.trim() || null,
    replayWindowSeconds,
    defaultOwnerSubject:
      env.SIGNAL_DEFAULT_OWNER_SUBJECT?.trim() ||
      container.eventCatalog?.defaultOwnerSubject ||
      'ops_operator',
  }

  const rawCallbackMode = (env.APPROVAL_CALLBACK_MODE?.trim() || 'none') as string
  if (
    rawCallbackMode !== 'none' &&
    rawCallbackMode !== 'webhook' &&
    rawCallbackMode !== 'store_operator'
  ) {
    throw new Error(
      `Invalid APPROVAL_CALLBACK_MODE="${rawCallbackMode}" (expected "none", "webhook", or "store_operator")`,
    )
  }
  const approvalCallbackMode: ApprovalCallbackMode = rawCallbackMode
  const rawCallbackUrl = parseOptionalHttpUrl(
    env.APPROVAL_CALLBACK_URL?.trim() || null,
    'APPROVAL_CALLBACK_URL',
  )

  // Strictly isolated from SIGNAL_WEBHOOK_SECRET — no fallback!
  const approvalCallbackSecret = env.APPROVAL_CALLBACK_SECRET?.trim() || null
  const storeOperatorToken = env.STORE_OPERATOR_API_TOKEN?.trim() || null

  if (approvalCallbackMode === 'webhook' && !approvalCallbackSecret) {
    throw new Error(
      'APPROVAL_CALLBACK_MODE="webhook" requires APPROVAL_CALLBACK_SECRET (must not reuse SIGNAL_WEBHOOK_SECRET)',
    )
  }
  if (approvalCallbackMode === 'store_operator' && !storeOperatorToken) {
    throw new Error('APPROVAL_CALLBACK_MODE="store_operator" requires STORE_OPERATOR_API_TOKEN')
  }

  const callbackTimeoutRaw = parseOptionalEnvInt(env, 'APPROVAL_CALLBACK_TIMEOUT_MS')
  const callbackTimeoutMs = callbackTimeoutRaw ?? 10_000
  if (callbackTimeoutMs < 500) {
    throw new Error(`Invalid APPROVAL_CALLBACK_TIMEOUT_MS="${callbackTimeoutMs}" (expected >= 500)`)
  }

  const callbackPollRaw = parseOptionalEnvInt(env, 'APPROVAL_CALLBACK_POLL_INTERVAL_MS')
  const callbackPollIntervalMs = callbackPollRaw ?? 2_000
  if (callbackPollIntervalMs < 50) {
    throw new Error(
      `Invalid APPROVAL_CALLBACK_POLL_INTERVAL_MS="${callbackPollIntervalMs}" (expected >= 50)`,
    )
  }

  const approvalCallback: ApprovalCallbackConfig = {
    mode: approvalCallbackMode,
    url: rawCallbackUrl,
    secret: approvalCallbackSecret,
    storeOperatorToken,
    timeoutMs: callbackTimeoutMs,
    pollIntervalMs: callbackPollIntervalMs,
  }

  return {
    signalIntake,
    approvalCallback,
  }
}

export function loadAccessGateConfig(env: EnvMap): AccessGateConfigSlice {
  const rawDelegationOverride = env.DELEGATION_LEVEL_OVERRIDE?.trim()
  const delegationLevelOverride = rawDelegationOverride
    ? DelegationLevelSchema.parse(rawDelegationOverride)
    : null

  const rawDeliveryReleaseMode = env.DELIVERY_RELEASE_MODE?.trim() || 'auto'
  const parsedDeliveryReleaseMode = DeliveryReleaseModeSchema.safeParse(rawDeliveryReleaseMode)
  if (!parsedDeliveryReleaseMode.success) {
    throw new Error(
      `Invalid DELIVERY_RELEASE_MODE "${rawDeliveryReleaseMode}": expected "auto" or "manual_release"`,
    )
  }
  const deliveryReleaseMode: DeliveryReleaseMode = parsedDeliveryReleaseMode.data

  const rawGateMode = (env.AI_ACCESS_GATE_MODE?.trim() || 'open') as string
  if (
    rawGateMode !== 'open' &&
    rawGateMode !== 'authenticated' &&
    rawGateMode !== 'allowlist_or_invite'
  ) {
    throw new Error(
      `Invalid AI_ACCESS_GATE_MODE "${rawGateMode}": expected "open", "authenticated", or "allowlist_or_invite"`,
    )
  }
  const aiGateMode: AiAccessGateMode = rawGateMode

  const allowlistAccounts = parseCsvList(env.AI_ALLOWLIST_ACCOUNTS)

  const inviteCodes: AiInviteCodeSeed[] = []
  for (const token of parseCsvList(env.AI_INVITE_CODES)) {
    const sepIdx = token.lastIndexOf(':')
    let code = token
    let maxUses = 100
    if (sepIdx > 0) {
      const maybeCount = Number(token.slice(sepIdx + 1))
      if (Number.isInteger(maybeCount) && maybeCount > 0) {
        code = token.slice(0, sepIdx).trim()
        maxUses = maybeCount
      }
    }
    if (code) {
      inviteCodes.push({ code, maxUses })
    }
  }

  const concurrentLockEnv = parseOptionalEnvBoolean(env, 'CONCURRENT_TURN_LOCK_ENABLED')
  const inFlightTurnTtlSeconds = Math.max(
    10,
    parseNonNegCap(env, 'INFLIGHT_TURN_LOCK_TTL_SECONDS', 180),
  )

  const aiAccessGate: AiAccessGateConfig = {
    mode: aiGateMode,
    allowlistAccounts,
    inviteCodes,
    rateLimitTurnsPerMinute: parseNonNegCap(env, 'RATE_LIMIT_TURNS_PER_MINUTE', 12),
    rateLimitIpTurnsPerMinute: parseNonNegCap(env, 'RATE_LIMIT_IP_TURNS_PER_MINUTE', 30),
    concurrentTurnLockEnabled: concurrentLockEnv ?? aiGateMode !== 'open',
    inFlightTurnTtlSeconds,
    dailyAccountTokenCap: parseNonNegCap(env, 'DAILY_ACCOUNT_TOKEN_CAP', 0),
    paidDailyAccountTokenCap: parseNonNegCap(env, 'PAID_DAILY_ACCOUNT_TOKEN_CAP', 0),
    dailyProjectTurnCap: parseNonNegCap(env, 'DAILY_PROJECT_TURN_CAP', 0),
    paidDailyProjectTurnCap: parseNonNegCap(env, 'PAID_DAILY_PROJECT_TURN_CAP', 0),
    globalDailyTokenCap: parseNonNegCap(env, 'GLOBAL_DAILY_TOKEN_CAP', 0),
  }

  const rawGateRetentionDays = parseOptionalEnvInt(env, 'ACCESS_GATE_EVENTS_RETENTION_DAYS')
  const accessGateEventsRetentionDays = rawGateRetentionDays ?? 7
  if (accessGateEventsRetentionDays < 1 || accessGateEventsRetentionDays > 30) {
    throw new Error(
      `Invalid ACCESS_GATE_EVENTS_RETENTION_DAYS="${accessGateEventsRetentionDays}" (expected integer 1..30)`,
    )
  }

  const rawGateMaxRows = parseOptionalEnvInt(env, 'ACCESS_GATE_EVENTS_MAX_ROWS')
  const accessGateEventsMaxRows = rawGateMaxRows ?? 50_000
  if (accessGateEventsMaxRows < 1000 || accessGateEventsMaxRows > 500_000) {
    throw new Error(
      `Invalid ACCESS_GATE_EVENTS_MAX_ROWS="${accessGateEventsMaxRows}" (expected integer 1000..500000)`,
    )
  }

  const rawGateCoalesceMs = parseOptionalEnvInt(env, 'ACCESS_GATE_EVENT_COALESCE_MS')
  const accessGateEventCoalesceMs = rawGateCoalesceMs ?? 5_000
  if (accessGateEventCoalesceMs < 0 || accessGateEventCoalesceMs > 60_000) {
    throw new Error(
      `Invalid ACCESS_GATE_EVENT_COALESCE_MS="${accessGateEventCoalesceMs}" (expected integer 0..60000)`,
    )
  }

  return {
    delegationLevelOverride,
    deliveryReleaseMode,
    aiAccessGate,
    accessGateEventsRetentionDays,
    accessGateEventsMaxRows,
    accessGateEventCoalesceMs,
  }
}

export function loadExecutorAndShutdownConfig(env: EnvMap): ExecutorAndShutdownConfigSlice {
  const executorAffinityGraceMs = parseNonNegCap(env, 'AR_EXECUTOR_AFFINITY_GRACE_MS', 4_000)
  if (executorAffinityGraceMs > 60_000) {
    throw new Error(
      `Invalid AR_EXECUTOR_AFFINITY_GRACE_MS="${executorAffinityGraceMs}" (expected 0..60000)`,
    )
  }
  const executorOnlineTtlMs = Math.max(
    1_000,
    parseNonNegCap(env, 'AR_EXECUTOR_ONLINE_TTL_MS', 90_000),
  )
  const strictLeaseFencing = parseOptionalEnvBoolean(env, 'AR_STRICT_LEASE_FENCING') ?? false
  const minClaimHeadroomPct = Math.max(
    0,
    Math.min(100, parseOptionalEnvInt(env, 'AR_MIN_CLAIM_HEADROOM_PCT') ?? 10),
  )
  const quotaYieldDeltaPct = Math.max(
    1,
    Math.min(100, parseOptionalEnvInt(env, 'AR_QUOTA_YIELD_DELTA_PCT') ?? 15),
  )
  const affinityMinHeadroomPct = Math.max(
    0,
    Math.min(100, parseOptionalEnvInt(env, 'AR_AFFINITY_MIN_HEADROOM_PCT') ?? 15),
  )
  const watchWorkerRoutingTtlMs = Math.max(
    1_000,
    parseNonNegCap(env, 'AR_WATCH_WORKER_ROUTING_TTL_MS', 45_000),
  )

  const defaultShutdownPrestopDelayMs = env.NODE_ENV === 'production' ? 5_000 : 0
  const shutdownPrestopDelayMs = parseNonNegCap(
    env,
    'SHUTDOWN_PRESTOP_DELAY_MS',
    defaultShutdownPrestopDelayMs,
  )
  const shutdownMaxDrainMs = parseNonNegCap(env, 'SHUTDOWN_MAX_DRAIN_MS', 15_000)

  return {
    executorAffinityGraceMs,
    executorOnlineTtlMs,
    strictLeaseFencing,
    minClaimHeadroomPct,
    quotaYieldDeltaPct,
    affinityMinHeadroomPct,
    watchWorkerRoutingTtlMs,
    ssePollIntervalMs: Math.max(100, Number(env.SSE_POLL_INTERVAL_MS ?? '1000')),
    sseKeepaliveIntervalMs: Math.max(1000, Number(env.SSE_KEEPALIVE_INTERVAL_MS ?? '15000')),
    shutdownPrestopDelayMs,
    shutdownMaxDrainMs,
  }
}

export function loadImAndMeshConfig(env: EnvMap): ImAndMeshConfigSlice {
  const imFriendCardSecret = env.IM_FRIEND_CARD_SECRET?.trim() || undefined

  const rawMeshPolicy = env.MESH_SAME_TENANT_POLICY?.trim() || 'explicit_links_only'
  const parsedMeshPolicy = MeshSameTenantPolicySchema.safeParse(rawMeshPolicy)
  if (!parsedMeshPolicy.success) {
    throw new Error(
      `Invalid MESH_SAME_TENANT_POLICY "${rawMeshPolicy}": expected "explicit_links_only" or "allow_same_tenant"`,
    )
  }
  const meshSameTenantPolicy: MeshSameTenantPolicy = parsedMeshPolicy.data

  const rawMeshRateLimit = parseOptionalEnvInt(env, 'MESH_RATE_LIMIT_PAIR_PER_MIN')
  const meshRateLimitPairPerMin = rawMeshRateLimit ?? 20
  if (meshRateLimitPairPerMin < 1 || meshRateLimitPairPerMin > 10_000) {
    throw new Error(
      `Invalid MESH_RATE_LIMIT_PAIR_PER_MIN="${meshRateLimitPairPerMin}" (expected integer 1..10000)`,
    )
  }

  const wechatAllowFundedPilotGuests =
    parseOptionalEnvBoolean(env, 'WECHAT_ALLOW_FUNDED_PILOT_GUESTS') ?? false

  return {
    ...(imFriendCardSecret ? { imFriendCardSecret } : {}),
    meshSameTenantPolicy,
    meshRateLimitPairPerMin,
    wechatAllowFundedPilotGuests,
  }
}

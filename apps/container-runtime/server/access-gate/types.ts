// Shared types and pure helpers for the Public AI Access Gate & Usage Circuit Breakers.
import type { AiAccessGateMode, RuntimeConfig } from '../config.ts'

export type GateRuntimeMeta = Pick<RuntimeConfig, 'container' | 'executionMode' | 'containerAppId'>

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

export interface GateEventPersistenceOptions {
  retentionDays?: number
  maxRows?: number
  coalesceMs?: number
  enablePruneTimer?: boolean
}

export interface RecentGateMemoryStats {
  total429: number
  total403: number
  total402: number
  total503: number
  skipped429: number
  skipped403: number
  skipped402: number
  skipped503: number
  totalByCode: Record<string, number>
  skippedByCode: Record<string, number>
}

export interface FundingStatusResult {
  hasCreditBalance: boolean
  hasActiveSubscription: boolean
}

export type ExternalFundingResolver = (params: {
  subject: string
  projectId: string
  isGuest?: boolean
}) => Promise<FundingStatusResult | null>

export interface GateBlockedEventFields {
  code: string
  status: number
  subjectId: string
  projectId?: string
  scope?: string
  current?: number
  limit?: number
  reason?: string
}

export function utcDayStartIso(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
}

export function nextUtcDayStartIso(now = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  ).toISOString()
}

export function utcDayKey(now = new Date()): string {
  return utcDayStartIso(now).slice(0, 10)
}

export function isSimulatedLedgerKey(
  idempotencyKey: string,
  metadata: Record<string, unknown> | null,
): boolean {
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

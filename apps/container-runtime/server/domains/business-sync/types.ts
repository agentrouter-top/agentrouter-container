// Shared types, deterministic normalization helpers, and secret-redacting error sanitizer for Store business-sync.

export const SYNC_STATE_ROW_ID = 'store_business_sync'

export interface FifoLedgerRow {
  type: string
  amountCredits: number
  idempotencyKey: string
  metadata: Record<string, unknown> | null
}

export interface FifoBalanceSplit {
  paidCreditsBalance: number
  grantCreditsBalance: number
}

export interface FifoDeltaResult {
  paidCreditsDelta: number
  grantCreditsDelta: number
}

export interface BusinessSyncPayload {
  appId: string
  syncMode: 'incremental' | 'snapshot_backfill'
  sourceSeq: number
  sourceEpoch: string
  checksum: string
  pendingOutboxCount: number
  manifest?: Record<string, unknown>
  customers: Array<Record<string, unknown>>
  plans: Array<Record<string, unknown>>
  members: Array<Record<string, unknown>>
  financialEntries: Array<Record<string, unknown>>
  dailyActivity: Array<Record<string, unknown>>
}

export interface BusinessSyncRunResult {
  ok: boolean
  configured: boolean
  batchesSent: number
  sourceSeq: number
  counts: {
    customers: number
    plans: number
    members: number
    financialEntries: number
    dailyActivity: number
  }
  status?: number
  response?: unknown
  error?: string
}

export type DbRow = Record<string, unknown>

export interface BusinessSyncQueryData {
  stateRows: DbRow[]
  outboxRows: DbRow[]
  billingAccountsRows: DbRow[]
  creditAccountsRows: DbRow[]
  customerAccountsRows: DbRow[]
  projectsRows: DbRow[]
  usageReportsRows: DbRow[]
  ledgerRows: DbRow[]
  subsRows: DbRow[]
  membersRows: DbRow[]
  memberUsageRows: DbRow[]
  topupsRows: DbRow[]
  trafficDailyRows: DbRow[]
}

export interface CustomerAccumulator {
  customerRef: string
  accountType: 'personal' | 'organization'
  authKind: 'guest' | 'local' | 'registered' | 'organization' | 'external'
  displayLabel: string
  ownerRef: string | null
  walletSubject: string
  quotaStatus: string
  memberCount: number
  blockedMemberCount: number
  orderCount: number
  deliveredOrderCount: number
  completedOrderCount: number
  cancelledOrderCount: number
  totalBillableTokens: number
  totalInputTokens: number
  totalCacheReadTokens: number
  totalOutputTokens: number
  totalTurnCount: number
  firstSeenAt: string
  lastActiveAt: string | null
  sourceUpdatedAt: string
}

export interface DailyActivityEntry {
  customerRef: string
  dayUtc: string
  ordersCreated: number
  ordersPaid: number
  ordersDelivered: number
  ordersCompleted: number
  ordersCancelled: number
  ordersBlocked: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  billableTokens: number
  passTokens: number
  turnCount: number
  trafficBytesIn?: number
  trafficBytesOut?: number
  subagentRunsCount?: number
  modelTokens: Record<
    string,
    { inputTokens: number; cacheReadTokens: number; outputTokens: number; billableTokens: number }
  >
}

export function toIso(val: unknown, fallback?: string): string {
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return fallback ?? new Date().toISOString()
}

export function toInt(val: unknown, fallback = 0): number {
  const n = Number(val ?? fallback)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

export function toNonNegInt(val: unknown, fallback = 0): number {
  return Math.max(0, toInt(val, fallback))
}

export function deriveVerticalKind(recipeId: string): string {
  const lower = recipeId.toLowerCase()
  if (lower.includes('bid') || lower.includes('doc')) return 'doc_studio'
  if (lower.includes('supply') || lower.includes('ops')) return 'internal_ops'
  if (lower.includes('video')) return 'video_studio'
  return 'general'
}

export function mapPlanBillingMode(
  planId: string,
  accountType: 'personal' | 'organization',
): 'payg' | 'personal_monthly' | 'team_monthly' | 'custom' {
  const lower = planId.toLowerCase()
  if (
    accountType === 'organization' ||
    lower.includes('team') ||
    lower.includes('enterprise') ||
    lower.includes('org')
  ) {
    return 'team_monthly'
  }
  if (
    lower.includes('personal') ||
    lower.includes('month') ||
    lower.includes('pass') ||
    lower.includes('pro')
  ) {
    return 'personal_monthly'
  }
  if (lower.includes('payg')) return 'payg'
  return 'custom'
}

export function mapPlanTier(
  planId: string,
  accountType: 'personal' | 'organization',
): 'free' | 'starter' | 'personal' | 'team' | 'enterprise' | 'standard' | 'custom' {
  const lower = planId.toLowerCase()
  if (lower.includes('enterprise')) return 'enterprise'
  if (accountType === 'organization' || lower.includes('team')) return 'team'
  if (lower.includes('personal') || lower.includes('pro')) return 'personal'
  if (lower.includes('starter')) return 'starter'
  if (lower.includes('free')) return 'free'
  return 'standard'
}

/**
 * Redacts configured telemetry tokens, Bearer headers, `art_`/`sk-` keys, and query secrets
 * from outbound sync error messages before persisting or returning them.
 */
export function sanitizeSyncError(message: string, secretToken: string | null): string {
  let out = String(message ?? '').replace(/[\r\n\t\u0000-\u001F\u007F]+/g, ' ')
  if (secretToken) {
    out = out.split(secretToken).join('[REDACTED]')
    const encoded = encodeURIComponent(secretToken)
    if (encoded && encoded !== secretToken) {
      out = out.split(encoded).join('[REDACTED]')
    }
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]')
    .replace(/\bart_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/(\b(?:token|api_key|apikey|secret|authorization)\s*[=:]\s*)[^\s&;,"']{4,}/gi, '$1[REDACTED]')
  return out.trim().slice(0, 500)
}

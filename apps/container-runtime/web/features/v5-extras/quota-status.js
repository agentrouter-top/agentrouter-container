import { isMonthlyPassOnlyConfig, sanitizeExternalCheckoutUrl } from './plans-store-checkout.js'

export const QUOTA_LOW_THRESHOLD_PCT = 10

export function deriveQuotaGuardStatus(config = null, usageSummary = null) {
  const limit = Math.max(
    1,
    Number(usageSummary?.monthlyPassTokensTotal || usageSummary?.hardCapCredits || config?.usage?.limit || 25000),
  )
  const used = Math.max(
    0,
    Number(usageSummary?.monthlyPassTokensUsed ?? usageSummary?.spentCredits ?? config?.usage?.used ?? 0),
  )
  const remaining = Math.max(0, limit - used)
  const remainingPct = Math.max(0, Math.min(100, Math.round((remaining / limit) * 1000) / 10))
  const rawStatus = String(usageSummary?.quotaStatus ?? usageSummary?.state ?? usageSummary?.status ?? '').toLowerCase()

  const isExplicitBlocked =
    usageSummary?.blocked === true ||
    rawStatus === 'exhausted' ||
    rawStatus === 'blocked' ||
    rawStatus === 'blocked_insufficient_credits' ||
    rawStatus === 'blocked_member_limit' ||
    rawStatus === 'blocked_hard_cap'

  const monthlyPassOnly = isMonthlyPassOnlyConfig(usageSummary) || isMonthlyPassOnlyConfig(config)
  const autoBalanceFallback = monthlyPassOnly ? false : Boolean(config?.autoBalanceFallback)
  const sharedBalanceCny = String(config?.usage?.sharedBalanceCny ?? '0.00')
  const hasSharedBalance = monthlyPassOnly ? false : Number(sharedBalanceCny) > 0
  const storeTopUpUrl = monthlyPassOnly ? '' : sanitizeExternalCheckoutUrl(usageSummary?.storeCheckout?.topUpUrl || config?.storeCheckout?.topUpUrl)
  const storeCheckoutUrl = sanitizeExternalCheckoutUrl(usageSummary?.storeCheckout?.checkoutUrl || config?.storeCheckout?.checkoutUrl)

  const laneQuota = usageSummary?.laneQuota ?? (config?.laneQuota?.enabled ? config.laneQuota : null)
  const workerQuotaState =
    laneQuota?.enabled !== false ? (laneQuota?.workerQuotaState ?? usageSummary?.workerQuotaState ?? null) : null

  let state = 'ok'
  if (isExplicitBlocked) state = 'exhausted'
  else if (workerQuotaState === 'reserve_only') state = 'reserve_only'
  else if (remaining <= 0 && !autoBalanceFallback) state = 'exhausted'
  else if (rawStatus === 'low' || rawStatus === 'warning' || (remaining > 0 && remainingPct <= QUOTA_LOW_THRESHOLD_PCT)) {
    state = 'low'
  }

  return {
    state, used, limit, remaining, remainingPct,
    sharedBalanceCny, hasSharedBalance, autoBalanceFallback, monthlyPassOnly, workerQuotaState,
    storeTopUpUrl, storeCheckoutUrl,
  }
}

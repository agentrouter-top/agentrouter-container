// Capability resolver, billing tab selector, account display helpers, and quota normalization.

const OPAQUE_ID_RE = /^[a-z]{2,6}_[a-f0-9]{10,}$/i

function findPrimitive(definition, primitiveId) {
  const list = Array.isArray(definition?.primitives) ? definition.primitives : []
  return list.find((p) => p && p.id === primitiveId) || null
}

function isZeroCostPricing(definition, billingEnabled) {
  if (!billingEnabled) return true
  const pp = definition?.pricingPolicy
  if (!pp) return false
  if (pp.billingMode === 'payg') return false
  if (pp.holdOnApprovalGate) return false
  const fees = pp.outcomeFees
  if (fees) {
    if (
      Number(fees.initialDraftCredits || 0) > 0 ||
      Number(fees.revisionRequestCredits || 0) > 0 ||
      Number(fees.analysisCredits || 0) > 0 ||
      Number(fees.finalAcceptanceCredits || 0) > 0
    ) {
      return false
    }
  }
  const tiers = Array.isArray(pp.tiers) ? pp.tiers : []
  if (tiers.some((t) => Number(t?.credits || 0) > 0)) {
    return false
  }
  return Boolean(fees || tiers.length > 0)
}

export function isOpaqueAccountId(value) {
  return OPAQUE_ID_RE.test(String(value || ''))
}

export function formatFriendlyMemberName(member, fallbackLabel = '团队成员') {
  if (member?.displayName) return String(member.displayName)
  const id = String(member?.subject || '')
  if (!isOpaqueAccountId(id)) return id || fallbackLabel
  return id.startsWith('gst_') ? '体验成员' : fallbackLabel
}

export function formatDiscreetAccountHandle(id) {
  const raw = String(id || '')
  if (!raw) return ''
  return isOpaqueAccountId(raw) ? `账号尾号 ${raw.slice(-4)}` : raw
}

export function normalizeQuotaKind(usage) {
  if (!usage) return 'none'
  const raw = String(usage.quotaStatus ?? usage.state ?? usage.status ?? 'normal').toLowerCase()
  if (
    usage.blocked === true ||
    raw === 'blocked_insufficient_credits' ||
    raw === 'blocked_member_limit' ||
    raw === 'blocked_hard_cap' ||
    raw === 'blocked' ||
    raw === 'exhausted'
  ) {
    return 'blocked'
  }
  if (raw === 'metered_overage' || raw === 'metered' || raw === 'overage') {
    return 'metered'
  }
  if (raw === 'warning') {
    return 'warning'
  }
  return 'normal'
}

export function resolveUsagePercent(usage) {
  const candidate = Number(usage?.usagePercent ?? usage?.percentUsed ?? usage?.usedPercent)
  if (!Number.isFinite(candidate)) return 0
  return Math.max(0, Math.min(100, Math.round(candidate)))
}

export function getMonthlyPassRemainingPercent(usage) {
  const total = Number(usage?.monthlyPassTokensTotal || 0)
  const used = Number(usage?.monthlyPassTokensUsed || 0)
  if (total <= 0) return 0
  const rem = Math.max(0, total - used)
  return Math.max(0, Math.min(100, Math.round((rem / total) * 100)))
}

/**
 * Pure capability resolver driven 100% by server/Store manifest & live billing payloads.
 * Cleanly disables billing/compute chrome when `billing_credits` / `model_compute` are disabled.
 */
export function resolveCommerceCapabilities(definition = null, { billing = null, me = null } = {}) {
  const billingPrim = findPrimitive(definition, 'billing_credits')
  const computePrim = findPrimitive(definition, 'model_compute')
  const frontdoorPrim = findPrimitive(definition, 'frontdoor')
  const storagePrim = findPrimitive(definition, 'sandbox_storage')

  const billingEnabled = billingPrim ? billingPrim.enabled !== false : true
  const modelComputeEnabled = computePrim ? computePrim.enabled === true : false
  const frontdoorEnabled = frontdoorPrim ? frontdoorPrim.enabled !== false : true
  const allowSelfSignup = frontdoorPrim?.config?.allowSelfSignup !== false
  const vaultEnabled = Boolean(
    storagePrim?.config?.vaultEnabled ||
      definition?.vaultSchema ||
      definition?.intake?.vaultMount?.enabled,
  )
  const sharedSpaceEnabled = definition?.spacePolicy?.sharedSpaceEnabled !== false
  const storefrontEnabled = definition?.canvasPolicy?.storefrontEnabled !== false
  const intakeSignalsEnabled = Boolean(definition?.eventCatalog?.intakeEnabled)
  const isOperatorShared = definition?.spacePolicy?.workspaceAccess === 'operator_shared'

  const rawBillingMode = billing?.billingMode || definition?.pricingPolicy?.billingMode || null
  const isPayg = billingEnabled && rawBillingMode === 'payg'
  const isZeroCost = !billingEnabled || (isZeroCostPricing(definition, billingEnabled) && !isPayg)
  const billingMode = !billingEnabled
    ? 'disabled'
    : isPayg
      ? 'payg'
      : isZeroCost
        ? 'zero_cost'
        : rawBillingMode || 'outcome_hybrid'

  const creditsPerYuan = Number(
    billing?.creditsPerYuan || definition?.pricingPolicy?.creditsPerYuan || 100,
  ) || 100
  const currency = String(definition?.pricingPolicy?.currency || 'CNY')

  const plans = Array.isArray(billing?.monthlyPlans)
    ? billing.monthlyPlans
    : Array.isArray(definition?.pricingPolicy?.monthlyPlans)
      ? definition.pricingPolicy.monthlyPlans
      : []
  const allowOrganizationBilling =
    billingEnabled && definition?.pricingPolicy?.allowOrganizationBilling !== false
  const topupCfg = billing?.topupConfig || {}
  const allowSimulatedTopUp = Boolean(
    billingEnabled && (topupCfg.allowDevSimulatedPayment || topupCfg.allowDevSelfTopup),
  )
  const epayEnabled = Boolean(billingEnabled && topupCfg.epayEnabled)

  return {
    billingEnabled,
    modelComputeEnabled,
    frontdoorEnabled,
    allowSelfSignup,
    vaultEnabled,
    sharedSpaceEnabled,
    storefrontEnabled,
    intakeSignalsEnabled,
    isOperatorShared,
    billingMode,
    isZeroCost,
    isPayg,
    creditsPerYuan,
    currency,
    hasMonthlyPlans: billingEnabled && plans.length > 0,
    allowOrganizationBilling,
    allowSimulatedTopUp,
    epayEnabled,
    authMode: me?.authMode || 'local_account',
    showBillingChrome: billingEnabled,
    showPlansTab: billingEnabled,
    showTeamBillingTab: allowOrganizationBilling,
    showPricingTab: billingEnabled,
    showQuotaBanner: billingEnabled,
    showQuotaMeter: billingEnabled,
    showAccountWalletRow: billingEnabled,
    showTopUpActions: allowSimulatedTopUp || epayEnabled,
    showComputeTelemetry: billingEnabled || modelComputeEnabled,
  }
}

export function selectBillingTabs(capabilities) {
  const caps = capabilities || resolveCommerceCapabilities()
  if (!caps.billingEnabled) return []
  const tabs = [{ id: 'wallet', label: '余额与月卡' }]
  if (caps.showTeamBillingTab) {
    tabs.push({ id: 'team', label: '企业团队与限额' })
  }
  if (caps.showPricingTab) {
    tabs.push({ id: 'pricing', label: '透明计费说明' })
  }
  return tabs
}

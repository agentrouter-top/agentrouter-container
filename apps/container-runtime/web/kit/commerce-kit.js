// Reusable, Recipe-Agnostic Commerce & Entitlement Kit.
// Pure Headless Selectors + Reactive Controller + Mountable UI Adapters + Optional Custom Elements.
// Driven 100% by server/Store capabilities (`definition.primitives`, `pricingPolicy`, `spacePolicy`)
// and live billing/session payloads — zero vertical copy, zero hardcoded plan prices, zero framework lock-in.

import {
  formatCompactTokens,
  formatYuan,
  formatYuanShort,
} from '../modules/state.js'

const OPAQUE_ID_RE = /^[a-z]{2,6}_[a-f0-9]{10,}$/i

const registeredAdapters = {
  renderBillingModal: null,
  openBillingModal: null,
  renderQuotaBanner: null,
  renderQuotaDrawerSection: null,
  renderAccountSection: null,
  renderProjectSwitcher: null,
  renderCreditsModalContent: null,
  renderVaultContent: null,
  deriveTeamState: null,
  renderLiveTeamBar: null,
  renderLiveOpsFeed: null,
  renderCoordinatorReceiptCard: null,
}

export function registerCommerceAdapters(adapters = {}) {
  if (!adapters || typeof adapters !== 'object') return getRegisteredCommerceAdapters()
  for (const key of Object.keys(registeredAdapters)) {
    if (typeof adapters[key] === 'function') {
      registeredAdapters[key] = adapters[key]
    }
  }
  return getRegisteredCommerceAdapters()
}

export function getRegisteredCommerceAdapters() {
  return { ...registeredAdapters }
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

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

const FORBIDDEN_ENTITLEMENT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeEntitlementKey(key) {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_ENTITLEMENT_KEYS.has(key)
}

function normalizeDefinitionsCatalog(catalog) {
  const list = []
  const byKey = new Map()
  if (Array.isArray(catalog)) {
    for (const def of catalog) {
      if (def && isSafeEntitlementKey(def.key)) {
        list.push(def)
        byKey.set(def.key, def)
      }
    }
  } else if (catalog && typeof catalog === 'object') {
    if (Array.isArray(catalog.definitions)) {
      return normalizeDefinitionsCatalog(catalog.definitions)
    }
    if (Array.isArray(catalog.entitlementDefinitions)) {
      return normalizeDefinitionsCatalog(catalog.entitlementDefinitions)
    }
    for (const [key, def] of Object.entries(catalog)) {
      if (!isSafeEntitlementKey(key) || !def || typeof def !== 'object') continue
      const normalized = { key, ...def }
      list.push(normalized)
      byKey.set(key, normalized)
    }
  }
  return { list, byKey }
}

function normalizePlanEntitlementMap(plan) {
  const out = {}
  if (plan?.entitlements && typeof plan.entitlements === 'object' && !Array.isArray(plan.entitlements)) {
    for (const [k, v] of Object.entries(plan.entitlements)) {
      if (!isSafeEntitlementKey(k)) continue
      out[k] = Array.isArray(v) ? [...v] : v
    }
  }
  if (
    out.maxActiveProjects === undefined &&
    typeof plan?.maxActiveProjects === 'number' &&
    Number.isFinite(plan.maxActiveProjects) &&
    plan.maxActiveProjects >= 0
  ) {
    out.maxActiveProjects = Math.floor(plan.maxActiveProjects)
  }
  return out
}

function sortPlansByTierOrder(plans) {
  if (!Array.isArray(plans)) return []
  return plans
    .filter((p) => p && typeof p === 'object' && p.id)
    .map((plan, index) => ({ plan, index }))
    .sort((a, b) => {
      const tierA = typeof a.plan.tierOrder === 'number' ? a.plan.tierOrder : null
      const tierB = typeof b.plan.tierOrder === 'number' ? b.plan.tierOrder : null
      if (tierA !== null && tierB !== null && tierA !== tierB) return tierA - tierB
      const priceA = Number.isFinite(Number(a.plan.priceCredits))
        ? Number(a.plan.priceCredits)
        : Number.MAX_SAFE_INTEGER
      const priceB = Number.isFinite(Number(b.plan.priceCredits))
        ? Number(b.plan.priceCredits)
        : Number.MAX_SAFE_INTEGER
      if (priceA !== priceB) return priceA - priceB
      const tokA = Number.isFinite(Number(a.plan.monthlyTokens))
        ? Number(a.plan.monthlyTokens)
        : Number.MAX_SAFE_INTEGER
      const tokB = Number.isFinite(Number(b.plan.monthlyTokens))
        ? Number(b.plan.monthlyTokens)
        : Number.MAX_SAFE_INTEGER
      if (tokA !== tokB) return tokA - tokB
      return a.index - b.index
    })
    .map((entry) => entry.plan)
}

function evaluateSingleEntitlementValue(currentValue, { requestedValue, currentUsage, kind }) {
  if (
    kind === 'limit' ||
    typeof currentValue === 'number' ||
    (currentValue === undefined && (currentUsage !== undefined || typeof requestedValue === 'number'))
  ) {
    const reqVal =
      requestedValue !== undefined
        ? requestedValue
        : currentUsage !== undefined
          ? Math.max(1, Math.floor(Number(currentUsage)) + 1)
          : 1
    if (typeof currentValue !== 'number' || !Number.isFinite(currentValue) || currentValue < 0) {
      return { allowed: false, reason: 'entitlement_missing', requiredValue: reqVal }
    }
    if (currentValue === 0) {
      return { allowed: true, reason: 'allowed', requiredValue: reqVal }
    }
    if (currentUsage !== undefined && Number.isFinite(Number(currentUsage))) {
      const usage = Math.max(0, Math.floor(Number(currentUsage)))
      return usage < currentValue
        ? { allowed: true, reason: 'allowed', requiredValue: usage + 1 }
        : { allowed: false, reason: 'limit_reached', requiredValue: usage + 1 }
    }
    if (typeof requestedValue === 'number' && Number.isFinite(requestedValue)) {
      return requestedValue <= currentValue
        ? { allowed: true, reason: 'allowed', requiredValue: requestedValue }
        : { allowed: false, reason: 'limit_reached', requiredValue: requestedValue }
    }
    return {
      allowed: currentValue > 0,
      reason: currentValue > 0 ? 'allowed' : 'limit_reached',
      requiredValue: reqVal,
    }
  }

  if (kind === 'enum_set' || Array.isArray(currentValue)) {
    if (!Array.isArray(currentValue)) {
      return { allowed: false, reason: 'entitlement_missing', requiredValue: requestedValue }
    }
    if (requestedValue !== undefined) {
      if (Array.isArray(requestedValue)) {
        const allOk = requestedValue.every((item) => currentValue.includes(item))
        return {
          allowed: allOk,
          reason: allOk ? 'allowed' : 'value_not_included',
          requiredValue: requestedValue,
        }
      }
      const target = String(requestedValue)
      const ok = currentValue.includes(target)
      return {
        allowed: ok,
        reason: ok ? 'allowed' : 'value_not_included',
        requiredValue: target,
      }
    }
    return {
      allowed: currentValue.length > 0,
      reason: currentValue.length > 0 ? 'allowed' : 'value_not_included',
      requiredValue: requestedValue,
    }
  }

  if (kind === 'boolean' || typeof currentValue === 'boolean') {
    const expected = typeof requestedValue === 'boolean' ? requestedValue : true
    if (typeof currentValue !== 'boolean') {
      return {
        allowed: expected === false,
        reason: expected === false ? 'allowed' : 'entitlement_missing',
        requiredValue: expected,
      }
    }
    return {
      allowed: currentValue === expected,
      reason: currentValue === expected ? 'allowed' : 'feature_disabled',
      requiredValue: expected,
    }
  }

  if (typeof currentValue === 'string') {
    if (requestedValue !== undefined) {
      const target = String(requestedValue)
      return {
        allowed: currentValue === target,
        reason: currentValue === target ? 'allowed' : 'value_mismatch',
        requiredValue: target,
      }
    }
    return {
      allowed: currentValue.trim().length > 0,
      reason: currentValue.trim().length > 0 ? 'allowed' : 'value_mismatch',
      requiredValue: requestedValue,
    }
  }

  if (requestedValue === false) {
    return { allowed: true, reason: 'allowed', requiredValue: false }
  }
  return {
    allowed: false,
    reason: 'entitlement_missing',
    requiredValue: requestedValue !== undefined ? requestedValue : true,
  }
}

function extractEntitlementRuntimeContext(state = {}) {
  const s = state && typeof state === 'object' ? state : {}
  const resolved = s.entitlements || s.me?.entitlements || s.billing?.entitlements || null
  const plans = Array.isArray(s.plans)
    ? s.plans
    : Array.isArray(s.billing?.monthlyPlans)
      ? s.billing.monthlyPlans
      : Array.isArray(s.definition?.pricingPolicy?.monthlyPlans)
        ? s.definition.pricingPolicy.monthlyPlans
        : []
  const rawDefs =
    s.entitlementDefinitions ||
    s.billing?.entitlementDefinitions ||
    s.me?.entitlementDefinitions ||
    s.catalog ||
    []
  const { list: definitions, byKey: defByKey } = normalizeDefinitionsCatalog(rawDefs)
  const defaultEntitlements =
    s.defaultEntitlements && typeof s.defaultEntitlements === 'object'
      ? s.defaultEntitlements
      : {}

  const isOperator = Boolean(
    resolved?.isOperator ??
      (s.me?.isExplicitOperator && !s.me?.isGuest && !String(s.me?.subject || '').startsWith('gst_')),
  )

  let values = {}
  if (resolved?.values && typeof resolved.values === 'object') {
    values = resolved.values
  } else {
    for (const def of definitions) {
      values[def.key] = Array.isArray(def.defaultValue) ? [...def.defaultValue] : def.defaultValue
    }
    for (const [k, v] of Object.entries(defaultEntitlements)) {
      if (isSafeEntitlementKey(k)) {
        values[k] = Array.isArray(v) ? [...v] : v
      }
    }
    const activePlanId =
      s.activePlanId ||
      s.billing?.activeAccount?.activeSubscription?.planId ||
      null
    if (activePlanId) {
      const matched = plans.find((p) => p && p.id === activePlanId)
      if (matched) {
        Object.assign(values, normalizePlanEntitlementMap(matched))
      }
    }
  }

  const upgradeTargets =
    resolved?.upgradeTargets || resolved?.upgradePathByFeature || {}

  return {
    resolved,
    plans,
    definitions,
    defByKey,
    defaultEntitlements,
    values,
    upgradeTargets,
    isOperator,
  }
}

function findUnlockingPlanInCatalog(plans, key, { requestedValue, currentUsage, kind, defaultEntitlements }) {
  const sorted = sortPlansByTierOrder(plans)
  const fallbackVal =
    defaultEntitlements && Object.prototype.hasOwnProperty.call(defaultEntitlements, key)
      ? defaultEntitlements[key]
      : undefined
  for (const plan of sorted) {
    const planEnt = normalizePlanEntitlementMap(plan)
    const candidateVal = Object.prototype.hasOwnProperty.call(planEnt, key)
      ? planEnt[key]
      : fallbackVal
    const check = evaluateSingleEntitlementValue(candidateVal, {
      requestedValue,
      currentUsage,
      kind,
    })
    if (check.allowed && candidateVal !== undefined) {
      return {
        planId: String(plan.id),
        planName: String(plan.label || plan.id),
        value: candidateVal,
      }
    }
  }
  return null
}

/**
 * Pure, declarative entitlement decision evaluator driven 100% by resolved server entitlements,
 * plan catalogs, and developer-declared `entitlementDefinitions`.
 */
export function getEntitlementDecision(state, key, opts = {}) {
  const normalizedOpts =
    opts !== null && typeof opts === 'object' && !Array.isArray(opts)
      ? opts
      : opts !== undefined
        ? { requestedValue: opts }
        : {}

  const requestedValue =
    normalizedOpts.requestedValue !== undefined
      ? normalizedOpts.requestedValue
      : normalizedOpts.value
  const currentUsage = normalizedOpts.currentUsage
  const ctx = extractEntitlementRuntimeContext(state)
  const def = ctx.defByKey.get(key) || null
  const featureLabel = def?.label || String(key || '')
  const requestedValueLabel =
    typeof requestedValue === 'string'
      ? (def?.valueLabels?.[requestedValue] || requestedValue)
      : null
  const currentValue =
    isSafeEntitlementKey(key) && Object.prototype.hasOwnProperty.call(ctx.values, key)
      ? ctx.values[key]
      : undefined

  if (ctx.isOperator) {
    return {
      allowed: true,
      reason: 'operator_exempt',
      key: String(key || ''),
      currentValue,
      requiredValue: requestedValue !== undefined ? requestedValue : true,
      requiredPlanId: null,
      requiredPlanName: null,
      upgradeSuggested: false,
      featureLabel,
      requestedValueLabel,
      message: '',
      definition: def,
    }
  }

  const check = evaluateSingleEntitlementValue(currentValue, {
    requestedValue,
    currentUsage,
    kind: def?.kind,
  })

  if (check.allowed) {
    return {
      allowed: true,
      reason: 'allowed',
      key: String(key || ''),
      currentValue,
      requiredValue: check.requiredValue,
      requiredPlanId: null,
      requiredPlanName: null,
      upgradeSuggested: false,
      featureLabel,
      requestedValueLabel,
      message: '',
      definition: def,
    }
  }

  let requiredPlanId = null
  let requiredPlanName = null

  if (ctx.plans.length > 0) {
    const found = findUnlockingPlanInCatalog(ctx.plans, key, {
      requestedValue,
      currentUsage,
      kind: def?.kind,
      defaultEntitlements: ctx.defaultEntitlements,
    })
    if (found) {
      requiredPlanId = found.planId
      requiredPlanName = found.planName
    }
  }

  if (!requiredPlanId && isSafeEntitlementKey(key)) {
    const target = Object.prototype.hasOwnProperty.call(ctx.upgradeTargets, key)
      ? ctx.upgradeTargets[key]
      : null
    if (target) {
      if (
        typeof requestedValue === 'string' &&
        target.byValue &&
        Object.prototype.hasOwnProperty.call(target.byValue, requestedValue)
      ) {
        requiredPlanId = target.byValue[requestedValue].planId
        requiredPlanName = target.byValue[requestedValue].planName
      } else if (
        currentUsage !== undefined &&
        typeof target.value === 'number' &&
        target.value > 0 &&
        Number(currentUsage) >= target.value
      ) {
        requiredPlanId = null
        requiredPlanName = null
      } else {
        requiredPlanId = target.planId || null
        requiredPlanName = target.planName || null
      }
    }
  }

  const subjectPhrase = requestedValueLabel
    ? `「${requestedValueLabel}」（${featureLabel}）`
    : `「${featureLabel}」`
  let message = ''
  if (check.reason === 'limit_reached') {
    const cap = typeof currentValue === 'number' ? currentValue : 0
    const unit = def?.unit || ''
    message = requiredPlanName
      ? `${featureLabel}已达当前套餐上限（${cap}${unit}），升级至「${requiredPlanName}」即可解锁更高额度。`
      : `${featureLabel}已达当前套餐上限（${cap}${unit}）。`
  } else {
    message = requiredPlanName
      ? `当前套餐暂未包含${subjectPhrase}，升级至「${requiredPlanName}」即可立即解锁。`
      : `当前套餐暂未包含${subjectPhrase}，暂无法使用该能力。`
  }

  return {
    allowed: false,
    reason: check.reason,
    key: String(key || ''),
    currentValue,
    requiredValue: check.requiredValue,
    requiredPlanId,
    requiredPlanName,
    upgradeSuggested: Boolean(requiredPlanId),
    featureLabel,
    requestedValueLabel,
    message,
    definition: def,
  }
}

/**
 * Boolean convenience check over `getEntitlementDecision(state, key, value)`.
 */
export function hasEntitlement(state, key, value = undefined) {
  return Boolean(getEntitlementDecision(state, key, value).allowed)
}

/**
 * Declarative entitlement guard for any interactive action or UI control.
 * When allowed -> invokes `onAllowed(decision)`.
 * When blocked -> invokes `onBlocked(decision, unlockContext)` AND opens the billing modal
 * focused on the exact `requiredPlanId` with a contextual unlock banner.
 */
export function requireEntitlement(state, key, opts = {}, handlers = {}) {
  const normalizedOpts =
    opts !== null && typeof opts === 'object' && !Array.isArray(opts)
      ? opts
      : opts !== undefined
        ? { requestedValue: opts }
        : {}
  const mergedHandlers = {
    onAllowed: handlers?.onAllowed ?? normalizedOpts.onAllowed,
    onBlocked: handlers?.onBlocked ?? normalizedOpts.onBlocked,
    openBillingModal: handlers?.openBillingModal ?? normalizedOpts.openBillingModal,
    autoOpenModal:
      handlers?.autoOpenModal !== undefined
        ? handlers.autoOpenModal
        : normalizedOpts.autoOpenModal !== false,
    tabsEl: handlers?.tabsEl ?? normalizedOpts.tabsEl ?? null,
    bodyEl: handlers?.bodyEl ?? normalizedOpts.bodyEl ?? null,
    modalEl: handlers?.modalEl ?? normalizedOpts.modalEl ?? null,
    modalProps: handlers?.modalProps ?? normalizedOpts.modalProps ?? null,
  }

  const decision = getEntitlementDecision(state, key, normalizedOpts)
  if (decision.allowed) {
    mergedHandlers.onAllowed?.(decision)
    return { allowed: true, decision, unlockContext: null }
  }

  const unlockContext = {
    featureKey: decision.key,
    featureLabel: decision.featureLabel,
    requestedValue: decision.requiredValue,
    requestedValueLabel: decision.requestedValueLabel,
    reason: decision.reason,
    requiredPlanId: decision.requiredPlanId,
    requiredPlanName: decision.requiredPlanName,
    message: decision.message,
    decision,
  }

  mergedHandlers.onBlocked?.(decision, unlockContext)

  if (mergedHandlers.autoOpenModal) {
    const openFn = mergedHandlers.openBillingModal || registeredAdapters.openBillingModal
    if (typeof openFn === 'function') {
      openFn({
        tab: 'wallet',
        highlightPlanId: decision.requiredPlanId,
        unlockContext,
        decision,
      })
    } else if (typeof document !== 'undefined') {
      const modalEl = mergedHandlers.modalEl || document.getElementById?.('credits-modal') || null
      const tabsEl = mergedHandlers.tabsEl || document.getElementById?.('credits-modal-tabs') || null
      const bodyEl = mergedHandlers.bodyEl || document.getElementById?.('credits-modal-body') || null
      if (modalEl?.classList?.remove) {
        modalEl.classList.remove('hidden')
      }
      if (tabsEl && bodyEl && typeof registeredAdapters.renderBillingModal === 'function') {
        registeredAdapters.renderBillingModal({
          tabsEl,
          bodyEl,
          activeTab: 'wallet',
          billing: state?.billing || null,
          credits: state?.credits || null,
          definition: state?.definition || null,
          selectedOrgId: state?.selectedOrgId || null,
          orgUsage: state?.orgUsage || null,
          highlightPlanId: decision.requiredPlanId,
          unlockContext,
          ...(mergedHandlers.modalProps || {}),
        })
      }
    }
  }

  return { allowed: false, decision, unlockContext }
}

/**
 * Pure declarative formatter that turns any plan's `entitlements` + `featureHighlights`
 * and optional `catalog` (`EntitlementDefinition[]`) into crisp UI badge descriptors.
 */
export function formatPlanEntitlementBadges(plan, catalog = [], options = {}) {
  if (!plan || typeof plan !== 'object') return []
  const includeDisabled = Boolean(options?.includeDisabled)
  const { list: defList, byKey: defByKey } = normalizeDefinitionsCatalog(catalog)
  const entMap = normalizePlanEntitlementMap(plan)

  const orderedKeys = []
  const seenKeys = new Set()
  for (const def of defList) {
    if (Object.prototype.hasOwnProperty.call(entMap, def.key)) {
      orderedKeys.push(def.key)
      seenKeys.add(def.key)
    }
  }
  for (const key of Object.keys(entMap)) {
    if (!seenKeys.has(key)) {
      orderedKeys.push(key)
      seenKeys.add(key)
    }
  }

  const badges = []
  const seenTexts = new Set()

  for (const key of orderedKeys) {
    const value = entMap[key]
    const def = defByKey.get(key) || null
    const label = def?.label || key

    if (typeof value === 'boolean') {
      if (!value && !includeDisabled) continue
      const text = value ? label : `${label}: 未包含`
      if (!seenTexts.has(text)) {
        seenTexts.add(text)
        badges.push({
          key,
          kind: 'boolean',
          label,
          valueText: value ? '已包含' : '未包含',
          text,
          tone: value ? 'included' : 'muted',
          unlocked: value,
          isHighlight: false,
        })
      }
      continue
    }

    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      const unit = def?.unit || ''
      const valueText = value === 0 ? '不限' : `${value}${unit}`
      const text = `${label}: ${valueText}`
      if (!seenTexts.has(text)) {
        seenTexts.add(text)
        badges.push({
          key,
          kind: 'limit',
          label,
          valueText,
          text,
          tone: value === 0 ? 'unlimited' : 'limit',
          unlocked: true,
          isHighlight: false,
        })
      }
      continue
    }

    if (Array.isArray(value)) {
      if (value.length === 0 && !includeDisabled) continue
      const mapped = value.map((item) => def?.valueLabels?.[item] || String(item))
      const valueText = mapped.join(' / ')
      const text = valueText ? `${label}: ${valueText}` : `${label}: 未包含`
      if (!seenTexts.has(text)) {
        seenTexts.add(text)
        badges.push({
          key,
          kind: 'enum_set',
          label,
          valueText,
          text,
          tone: value.length > 0 ? 'included' : 'muted',
          unlocked: value.length > 0,
          isHighlight: false,
        })
      }
      continue
    }

    if (typeof value === 'string' && value.trim()) {
      const valueText = def?.valueLabels?.[value] || value.trim()
      const text = `${label}: ${valueText}`
      if (!seenTexts.has(text)) {
        seenTexts.add(text)
        badges.push({
          key,
          kind: 'string',
          label,
          valueText,
          text,
          tone: 'included',
          unlocked: true,
          isHighlight: false,
        })
      }
    }
  }

  const highlights = Array.isArray(plan.featureHighlights) ? plan.featureHighlights : []
  highlights.forEach((rawText, idx) => {
    const text = String(rawText || '').trim()
    if (!text || seenTexts.has(text)) return
    seenTexts.add(text)
    badges.push({
      key: `highlight:${idx}`,
      kind: 'highlight',
      label: text,
      valueText: '',
      text,
      tone: 'highlight',
      unlocked: true,
      isHighlight: true,
    })
  })

  return badges
}

/**
 * Pure headless formatter for monthly / recurring plan cards from server catalog.
 */
export function formatPlanCards({
  plans = [],
  activeSubscription = null,
  creditsPerYuan = 100,
  canManageActive = true,
  allowSimulated = false,
  currency = 'CNY',
  periodLabel = '月',
  entitlementDefinitions = [],
  highlightPlanId = null,
} = {}) {
  if (!Array.isArray(plans) || plans.length === 0) return []
  const cpy = Number(creditsPerYuan || 100) || 100

  return plans
    .filter((p) => p && p.id)
    .map((plan) => {
      const isCurrent = Boolean(activeSubscription && activeSubscription.planId === plan.id)
      const isHighlighted = Boolean(highlightPlanId && String(plan.id) === String(highlightPlanId))
      const priceCredits = Number(plan.priceCredits || 0)
      const monthlyTokens = Number(plan.monthlyTokens || 0)
      const priceShort = formatYuanShort(priceCredits, cpy)
      const priceFormatted = `${priceShort} / ${periodLabel}`
      const quotaLabel = `含 ${formatCompactTokens(monthlyTokens)} 计费算力`
      const ctaLabel = !canManageActive
        ? '仅企业管理员可开通'
        : isCurrent
          ? allowSimulated
            ? '一键续费叠加（模拟支付）'
            : '余额续费叠加'
          : allowSimulated
            ? '一键开通（体验模拟）'
            : '余额立即开通'

      return {
        id: String(plan.id),
        label: String(plan.label || plan.id),
        summary: String(plan.summary || ''),
        currency,
        priceCredits,
        priceShort,
        priceFormatted,
        billingPeriodLabel: periodLabel,
        monthlyTokens,
        quotaLabel,
        waiveOutcomeFee: Boolean(plan.waiveOutcomeFee),
        allowImmediateUpload: Boolean(plan.allowImmediateUpload),
        entitlements: normalizePlanEntitlementMap(plan),
        featureHighlights: Array.isArray(plan.featureHighlights) ? [...plan.featureHighlights] : [],
        entitlementBadges: formatPlanEntitlementBadges(plan, entitlementDefinitions),
        isCurrent,
        isHighlighted,
        disabled: !canManageActive,
        ctaLabel,
        ctaVariant: isCurrent ? 'secondary' : 'primary',
      }
    })
}

/**
 * Pure headless entitlement & access gate selector across paid external apps,
 * free internal apps, operator-shared spaces, and invited pilot guests.
 */
export function selectEntitlementGateState({
  definition = null,
  me = null,
  project = null,
  billing = null,
  usageSummary = null,
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition, { billing, me })
  const authenticated = Boolean(me?.authenticated)
  const isGuest = Boolean(me?.isGuest)
  const isOperator = Boolean(me?.isOperator)
  const isExplicitOperator = Boolean(me?.isExplicitOperator)
  const isManualRelease = Boolean(
    project?.deliveryReleaseMode === 'manual_release' ||
      (!project && me?.deliveryReleaseMode === 'manual_release'),
  )
  const isClosedProject = Boolean(
    project && (project.purgedAt || project.status === 'completed' || project.status === 'cancelled'),
  )
  const uploadLocked = Boolean(project && project.workflowMode === 'consult' && !project.uploadUnlocked)
  const effectiveUsage = usageSummary || project?.usageSummary || null
  const quotaKind = caps.billingEnabled && !isManualRelease ? normalizeQuotaKind(effectiveUsage) : 'none'
  const quotaStatus =
    caps.billingEnabled && !isManualRelease
      ? String(effectiveUsage?.quotaStatus || 'normal')
      : 'disabled'
  const usagePercent = caps.billingEnabled && effectiveUsage ? resolveUsagePercent(effectiveUsage) : 0

  const aiAccess = me?.aiAccess || null
  const aiAccessAllowed = aiAccess ? aiAccess.allowed !== false : true
  const isInvitedGuest = Boolean(
    authenticated &&
      isGuest &&
      aiAccessAllowed &&
      (aiAccess?.source === 'invite' || isManualRelease || Boolean(aiAccess?.inviteCode)),
  )
  const canBindAccount = Boolean(
    !caps.isOperatorShared && caps.authMode === 'local_account' && (!authenticated || isGuest),
  )

  const base = {
    capabilities: caps,
    authenticated,
    isGuest,
    isOperator,
    isExplicitOperator,
    isInvitedGuest,
    isManualRelease,
    isClosedProject,
    canDownloadAssets: !project?.purgedAt,
    canOpenBilling: caps.billingEnabled,
    canBindAccount,
    showBillingChrome: caps.showBillingChrome,
    showQuotaBanner: false,
    showQuotaMeter: Boolean(caps.showQuotaMeter && project && effectiveUsage),
    quotaStatus,
    quotaKind,
    quotaBlocked: false,
    usagePercent,
    requiresInvite: false,
    ctaAction: null,
    ctaTab: null,
    tone: 'normal',
    reasonCode: null,
    title: '',
    message: '',
    ctaLabel: '',
  }

  // 1. Operator-shared workspace access gate
  if (caps.isOperatorShared && (!authenticated || isGuest || !isOperator)) {
    const reasonCode = isGuest
      ? 'operator_guest_forbidden'
      : authenticated
        ? 'operator_unauthorized'
        : 'operator_login_required'
    return {
      ...base,
      gateKind: 'operator_auth_required',
      allowed: false,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      showQuotaMeter: false,
      ctaAction: 'operator_login',
      tone: 'warn',
      reasonCode,
      title: authenticated && !isGuest ? '当前账号未授权访问' : '请登录已授权账号',
      message: isGuest
        ? '访客会话无权访问共享工作空间，请切换已授权账号登录。'
        : authenticated
          ? '当前账号不在授权名单中，请退出并切换已授权账号。'
          : '请使用已授权账号登录后继续查看与操作。',
      ctaLabel: '登录授权账号',
    }
  }

  // 2. OIDC sign-in gate
  if (!authenticated && caps.authMode === 'oidc') {
    return {
      ...base,
      gateKind: 'oidc_auth_required',
      allowed: false,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      showQuotaMeter: false,
      ctaAction: 'oidc_login',
      tone: 'warn',
      reasonCode: 'oidc_required',
      title: '请先完成统一身份认证',
      message: '当前空间启用了统一身份认证，登录后即可继续使用。',
      ctaLabel: '前往统一登录',
    }
  }

  // 3. Invite / AI access gate (e.g., pilot guest before redeeming invite code)
  if (!aiAccessAllowed) {
    return {
      ...base,
      gateKind: 'invite_required',
      allowed: false,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      requiresInvite: true,
      ctaAction: 'redeem_invite',
      tone: 'warn',
      reasonCode: aiAccess?.reason || 'AI_ACCESS_REQUIRES_INVITE',
      title: '需要授权或邀请码解锁',
      message: isGuest
        ? '当前工作空间仅向已登录授权账号或受邀用户开放协作，请先登录账号或输入邀请码。'
        : '当前账号尚未开通协作权限，请输入邀请码或完成账户充值后继续使用。',
      ctaLabel: '输入邀请码解锁',
    }
  }

  // 4. Closed project state
  if (isClosedProject) {
    return {
      ...base,
      gateKind: 'project_closed',
      allowed: true,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      showQuotaBanner: false,
      tone: 'normal',
      reasonCode: project?.purgedAt ? 'project_purged' : `project_${project?.status || 'closed'}`,
    }
  }

  // 5. Billing / Quota gates (ONLY when billing_credits is enabled and NOT manual_release)
  if (caps.billingEnabled && !isManualRelease && effectiveUsage) {
    if (quotaKind === 'blocked') {
      if (quotaStatus === 'blocked_member_limit') {
        return {
          ...base,
          gateKind: 'quota_blocked_member_limit',
          allowed: false,
          canSendMessage: false,
          canUploadFiles: !uploadLocked,
          canRunAi: false,
          quotaBlocked: true,
          showQuotaBanner: true,
          ctaAction: 'open_billing_team',
          ctaTab: 'team',
          tone: 'blocked',
          reasonCode: 'member_monthly_limit_reached',
          title: '个人月限额已达上限',
          message:
            effectiveUsage.blockReason ||
            '您本月的个人可用算力已达企业管理员设置的上限，已暂停自动处理（不影响团队其他成员）。成稿下载、预览与导出始终畅通。',
          ctaLabel: '查看团队限额',
        }
      }
      if (quotaStatus === 'blocked_insufficient_credits') {
        return {
          ...base,
          gateKind: 'quota_blocked_insufficient_credits',
          allowed: false,
          canSendMessage: false,
          canUploadFiles: !uploadLocked,
          canRunAi: false,
          quotaBlocked: true,
          showQuotaBanner: true,
          ctaAction: 'open_billing_wallet',
          ctaTab: 'wallet',
          tone: 'blocked',
          reasonCode: 'insufficient_credits',
          title: '余额不足请充值',
          message:
            effectiveUsage.blockReason ||
            '当前账户余额不足已暂停自动处理，充值或开通月卡后立即自动恢复；成稿下载、预览与验收不受影响。',
          ctaLabel: '前往充值 / 开月卡',
        }
      }
      return {
        ...base,
        gateKind: 'quota_blocked_hard_cap',
        allowed: false,
        canSendMessage: false,
        canUploadFiles: !uploadLocked,
        canRunAi: false,
        quotaBlocked: true,
        showQuotaBanner: true,
        ctaAction: 'open_usage_details',
        tone: 'blocked',
        reasonCode: 'project_quota_hard_cap',
        title: '本项目算力额度已用完',
        message:
          effectiveUsage.blockReason ||
          '已暂停自动处理，您仍可随时查看历史记录并下载已生成的成果文件。',
        ctaLabel: '查看用量明细',
      }
    }

    if (quotaKind === 'warning') {
      const payerPrefix =
        effectiveUsage.payerType === 'organization' && effectiveUsage.payerName
          ? `企业统一账户 · ${effectiveUsage.payerName} · `
          : ''
      const modeHint =
        effectiveUsage.overageMode === 'metered_overage'
          ? `${payerPrefix}超出后将自动切换按量计费（每 ${formatCompactTokens(effectiveUsage.overageUnitTokens)} 算力 ${formatYuan(effectiveUsage.overageCreditsPerUnit, caps.creditsPerYuan)}）；成稿下载与验收始终畅通。`
          : '用完后将暂停自动处理，已生成成稿下载与验收始终畅通。'
      return {
        ...base,
        gateKind: 'quota_warning',
        allowed: true,
        canSendMessage: true,
        canUploadFiles: !uploadLocked,
        canRunAi: true,
        showQuotaBanner: true,
        ctaAction: 'open_usage_details',
        tone: 'warning',
        reasonCode: 'quota_warning',
        title: `项目包含算力已用 ${usagePercent}%`,
        message: modeHint,
        ctaLabel: '查看用量明细',
      }
    }
  }

  return {
    ...base,
    gateKind: 'open',
    allowed: true,
    canSendMessage: true,
    canUploadFiles: !uploadLocked,
    canRunAi: true,
  }
}

/**
 * Pure headless selector driving Quota Banner & Studio Drawer Quota Meter.
 */
export function selectQuotaSurfaceState({
  project = null,
  usageSummary = null,
  definition = null,
  billing = null,
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition, { billing })
  const isClosed = Boolean(
    project && (project.purgedAt || project.status === 'completed' || project.status === 'cancelled'),
  )
  const isManualRelease = Boolean(project && project.deliveryReleaseMode === 'manual_release')

  if (!caps.billingEnabled || !project || !usageSummary) {
    return {
      capabilities: caps,
      banner: { visible: false, kind: 'normal', title: '', message: '', ctaLabel: '', ctaAction: null, ctaTab: null },
      meter: { visible: false },
    }
  }

  const gate = selectEntitlementGateState({
    definition,
    project,
    billing,
    usageSummary,
    capabilities: caps,
  })

  const bannerVisible =
    !isClosed && !isManualRelease && gate.showQuotaBanner && (gate.tone === 'warning' || gate.tone === 'blocked')

  const hasPass = Number(usageSummary.monthlyPassTokensTotal || 0) > 0
  const hasMetrics =
    Number(usageSummary.effectiveIncludedTokens || 0) > 0 ||
    Number(usageSummary.billableTokens || 0) > 0 ||
    hasPass ||
    usageSummary.billingMode === 'payg' ||
    usageSummary.quotaStatus !== 'normal'

  return {
    capabilities: caps,
    banner: {
      visible: bannerVisible,
      kind: bannerVisible ? gate.tone : 'normal',
      quotaStatus: usageSummary.quotaStatus || 'normal',
      title: gate.title,
      message: gate.message,
      ctaLabel: gate.ctaLabel,
      ctaAction: gate.ctaAction,
      ctaTab: gate.ctaTab,
    },
    meter: {
      visible: Boolean(hasMetrics),
      kind: normalizeQuotaKind(usageSummary),
      usagePercent: resolveUsagePercent(usageSummary),
      passRemainingPercent: getMonthlyPassRemainingPercent(usageSummary),
      creditsPerYuan: caps.creditsPerYuan,
      isZeroCost: caps.isZeroCost,
    },
  }
}

/**
 * Pure headless selector for Account Pill & Account Identity Summary.
 */
export function selectAccountSummary({
  me = null,
  definition = null,
  billing = null,
  credits = null,
  projects = [],
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition, { billing, me })
  const authenticated = Boolean(me?.authenticated)
  const isGuest = Boolean(me?.isGuest)
  const isUnauthorizedOperator = Boolean(caps.isOperatorShared && authenticated && !isGuest && !me?.isOperator)
  const hasGuestProjects = Boolean(!caps.isOperatorShared && isGuest && (projects?.length || 0) > 0)
  const activeAccount = billing?.activeAccount || null
  const cpy = Number(billing?.creditsPerYuan || credits?.account?.creditsPerYuan || caps.creditsPerYuan) || 100
  const balanceCredits = activeAccount
    ? Number(activeAccount.balanceCredits || 0)
    : Number(credits?.account?.balanceCredits || 0)
  const activeSub = activeAccount?.activeSubscription || null
  const hasActivePass = Boolean(activeSub && Number(activeSub.monthlyTokensRemaining || 0) > 0)

  let pillPrefix = ''
  let pillSuffix = ''
  let pillText = ''

  if (!authenticated) {
    pillText = caps.isOperatorShared ? '操作员登录' : '登录 / 账户'
  } else if (!caps.billingEnabled) {
    pillText = isGuest
      ? caps.isOperatorShared
        ? '受限访客'
        : '体验账户'
      : me?.name || me?.subject || '已登录账号'
  } else if (activeAccount) {
    const yuan = formatYuanShort(activeAccount.balanceCredits, cpy)
    if (activeAccount.type === 'organization') {
      const name = String(activeAccount.name || '')
      const shortOrg = name.length > 6 ? `${name.slice(0, 6)}…` : name
      pillPrefix = `企业·${shortOrg}`
      pillSuffix = hasActivePass ? '月卡' : yuan
    } else {
      pillPrefix = isGuest ? '体验账户' : me?.name || '账户'
      pillSuffix = hasActivePass ? '月卡' : yuan
    }
    pillText = `${pillPrefix} · ${pillSuffix}`
  } else if (caps.isZeroCost) {
    pillText = isGuest ? '体验账户' : me?.name || '我的账户'
  } else if (credits?.account) {
    pillPrefix = isGuest ? '体验账户' : me?.name || '账户'
    pillSuffix = formatYuanShort(credits.account.balanceCredits, cpy)
    pillText = `${pillPrefix} · ${pillSuffix}`
  } else {
    pillText = isGuest ? '体验账户' : me?.name || '我的账户'
  }

  return {
    capabilities: caps,
    authenticated,
    isGuest,
    isUnauthorizedOperator,
    hasGuestProjects,
    authMode: caps.authMode,
    showWalletRow: Boolean(caps.showAccountWalletRow && authenticated && (activeAccount || credits?.account)),
    balanceCredits,
    balanceFormatted: formatYuan(balanceCredits, cpy),
    creditsPerYuan: cpy,
    activeAccount,
    hasActivePass,
    activePassLabel: hasActivePass ? activeSub.planLabel : null,
    pillPrefix,
    pillSuffix,
    pillText,
  }
}

/**
 * Pure headless selector for Team / Organization Billing Seats & Member Caps.
 */
export function selectTeamSeatsSummary({
  billing = null,
  orgUsage = null,
  selectedOrgId = null,
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(null, { billing })
  const accounts = Array.isArray(billing?.accounts) ? billing.accounts : []
  const organizations = accounts.filter((a) => a && a.type === 'organization')
  const activeAccountId = billing?.activeAccount?.id || null

  if (!caps.billingEnabled || organizations.length === 0) {
    return {
      enabled: caps.showTeamBillingTab,
      organizations: [],
      currentOrg: null,
      isAdmin: false,
      isCurrentActive: false,
      members: [],
      canCreateOrg: caps.showTeamBillingTab,
    }
  }

  const currentOrg =
    organizations.find((o) => o.id === selectedOrgId) ||
    organizations.find((o) => o.id === activeAccountId) ||
    organizations[0]
  const isAdmin = currentOrg.role === 'owner' || currentOrg.role === 'admin'
  const isCurrentActive = currentOrg.id === activeAccountId
  const rawMembers = Array.isArray(orgUsage?.members) ? orgUsage.members : []

  const members = rawMembers.map((m) => {
    const hasCap = m.monthlyTokenLimit !== null && m.monthlyTokenLimit !== undefined
    const used = Number(m.monthlyTokensUsed || 0)
    const cap = hasCap ? Number(m.monthlyTokenLimit) : null
    const capReached = Boolean(hasCap && cap !== null && used >= cap)
    const percentUsed = hasCap && cap && cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0
    return {
      ...m,
      friendlyName: formatFriendlyMemberName(m),
      discreetHandle: formatDiscreetAccountHandle(m.subject),
      hasCap,
      usedTokens: used,
      limitTokens: cap,
      capReached,
      percentUsed,
      mode: hasCap ? 'capped' : 'shared',
    }
  })

  return {
    enabled: caps.showTeamBillingTab,
    organizations,
    currentOrg,
    isAdmin,
    isCurrentActive,
    members,
    canCreateOrg: caps.showTeamBillingTab,
  }
}

/**
 * Pure headless selector for Team Ops telemetry & subagent stream tier policy.
 */
export function selectTeamTelemetryPolicy({ definition = null, capabilities = null } = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition)
  const cliStreamProfile = definition?.agentProfile?.cliStreamProfile || null
  const tier = cliStreamProfile?.tier ?? 'L1'
  const allowSubagentTree =
    (tier === 'L2' || tier === 'L3') && cliStreamProfile?.includeSubagentTree !== false
  const showNodeTokenMetrics = cliStreamProfile?.showTokens !== false
  return {
    tier,
    allowSubagentTree,
    showNodeTokenMetrics,
    showComputeTelemetry: caps.showComputeTelemetry,
    coordinatorLabel: definition?.agentProfile?.coordinatorLabel || '专属顾问',
    qaLoopEnabled: Boolean(definition?.agentProfile?.qaLoopEnabled),
  }
}

/**
 * Built-in safe DOM renderer for a standalone plan card grid (no innerHTML).
 */
export function renderCommercePlanGrid(
  containerEl,
  planCards = [],
  { onSelectPlan = null } = {},
) {
  if (!containerEl) return
  containerEl.replaceChildren()
  if (!Array.isArray(planCards) || planCards.length === 0) return

  const grid = makeEl('div', 'billing-plan-grid')
  for (const plan of planCards) {
    const card = makeEl(
      'article',
      `billing-plan-card${plan.isCurrent ? ' is-current' : ''}${plan.isHighlighted ? ' is-highlighted' : ''}`,
    )
    card.dataset.planId = plan.id
    if (plan.isHighlighted) {
      card.dataset.highlighted = 'true'
    }
    const top = makeEl('div', 'billing-plan-top')
    const titleEl = makeEl('div', 'billing-plan-title', plan.label)
    if (plan.isCurrent) {
      titleEl.appendChild(makeEl('span', 'billing-plan-current', '使用中'))
    } else if (plan.isHighlighted) {
      titleEl.appendChild(makeEl('span', 'billing-plan-recommended', '推荐升级'))
    }
    top.append(titleEl, makeEl('div', 'billing-plan-price', plan.priceFormatted))

    const quota = makeEl('div', 'billing-plan-quota', plan.quotaLabel)
    const desc = makeEl('p', 'billing-plan-summary', plan.summary)

    let badgesWrap = null
    if (Array.isArray(plan.entitlementBadges) && plan.entitlementBadges.length > 0) {
      badgesWrap = makeEl('div', 'billing-plan-entitlements')
      for (const badge of plan.entitlementBadges) {
        const pill = makeEl('span', `billing-entitlement-badge is-${badge.tone || 'included'}`, badge.text)
        pill.dataset.entitlementKey = badge.key
        badgesWrap.appendChild(pill)
      }
    }

    const btn = makeEl(
      'button',
      `btn ${plan.ctaVariant === 'secondary' ? 'btn-secondary' : 'btn-primary'} btn-touch full-width`,
      plan.ctaLabel,
    )
    btn.type = 'button'
    btn.disabled = Boolean(plan.disabled)
    btn.dataset.planId = plan.id
    btn.addEventListener('click', async () => {
      if (btn.disabled) return
      btn.disabled = true
      try {
        await onSelectPlan?.(plan)
      } finally {
        btn.disabled = Boolean(plan.disabled)
      }
    })

    if (badgesWrap) {
      card.append(top, quota, badgesWrap, desc, btn)
    } else {
      card.append(top, quota, desc, btn)
    }
    grid.appendChild(card)
  }
  containerEl.appendChild(grid)
}

/**
 * Built-in safe DOM renderer for the topbar account / wallet summary pill.
 */
export function renderCommerceTopbarPill(labelEl, summary) {
  if (!labelEl || !summary) return
  labelEl.textContent = ''
  if (summary.pillPrefix && summary.pillSuffix) {
    const preEl = makeEl('span', 'account-pill-prefix', `${summary.pillPrefix} · `)
    const balEl = makeEl('span', 'account-pill-balance', summary.pillSuffix)
    labelEl.append(preEl, balEl)
    return
  }
  labelEl.textContent = summary.pillText || '账户'
}

function renderBuiltInQuotaBanner(bannerEl, surface, { onOpenUsageDetails, onOpenCredits } = {}) {
  if (!bannerEl) return
  bannerEl.classList.remove(
    'is-normal',
    'is-warning',
    'is-metered',
    'is-metered_overage',
    'is-blocked',
    'is-pass',
    'is-payg',
  )
  delete bannerEl.dataset.tone

  if (!surface?.banner?.visible) {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const { kind, title, message, ctaLabel, ctaAction, ctaTab } = surface.banner
  bannerEl.classList.remove('hidden')
  bannerEl.classList.add(`is-${kind}`)
  bannerEl.dataset.state = kind
  bannerEl.setAttribute('aria-hidden', 'false')

  const inner = makeEl('div', 'quota-banner-inner')
  const text = makeEl('p', 'quota-banner-text')
  text.append(makeEl('span', 'quota-banner-title', title), document.createTextNode(message))
  const action = makeEl('button', 'quota-banner-action', ctaLabel || '查看详情')
  action.type = 'button'
  action.addEventListener('click', () => {
    if (ctaAction === 'open_billing_team' || ctaAction === 'open_billing_wallet') {
      onOpenCredits?.(ctaTab || 'wallet')
    } else {
      onOpenUsageDetails?.()
    }
  })
  inner.append(text, action)
  bannerEl.replaceChildren(inner)
}

/**
 * Create a reusable, framework-free Headless Commerce Kit controller with mountable DOM adapters.
 * Ready for extraction to an external `packages/app-kit` package (Vue/React/Nuxt embeddable).
 */
export function createCommerceKit({
  initialState = {},
  getState: externalGetState = null,
  adapters = {},
  transport = {},
} = {}) {
  let internalState = {
    definition: null,
    me: null,
    billing: null,
    credits: null,
    project: null,
    usageSummary: null,
    orgUsage: null,
    selectedOrgId: null,
    billingModalTab: 'wallet',
    projects: [],
    ...initialState,
  }
  const listeners = new Set()

  function readState() {
    if (typeof externalGetState === 'function') {
      return { ...internalState, ...(externalGetState() || {}) }
    }
    return { ...internalState }
  }

  function notify() {
    const snap = readState()
    const derived = {
      state: snap,
      capabilities: getCapabilities(snap),
      entitlement: getEntitlementState(snap),
    }
    for (const fn of listeners) {
      try {
        fn(derived)
      } catch {
        // isolate subscriber errors
      }
    }
  }

  function setState(patch = {}) {
    if (!patch || typeof patch !== 'object') return readState()
    internalState = { ...internalState, ...patch }
    notify()
    return readState()
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function getCapabilities(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return resolveCommerceCapabilities(s.definition, { billing: s.billing, me: s.me })
  }

  function getEntitlementState(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectEntitlementGateState({
      definition: s.definition,
      me: s.me,
      project: s.project,
      billing: s.billing,
      usageSummary: s.usageSummary,
      capabilities: overrides.capabilities,
    })
  }

  function getBillingTabs(overrides = {}) {
    return selectBillingTabs(getCapabilities(overrides))
  }

  function getPlanCards(overrides = {}) {
    const s = { ...readState(), ...overrides }
    const caps = getCapabilities(s)
    if (!caps.billingEnabled) return []
    const activeAccount = s.billing?.activeAccount || null
    const isOrg = activeAccount?.type === 'organization'
    const canManageActive =
      overrides.canManageActive !== undefined
        ? Boolean(overrides.canManageActive)
        : !isOrg || activeAccount?.role === 'owner' || activeAccount?.role === 'admin'
    const plans = Array.isArray(overrides.plans)
      ? overrides.plans
      : Array.isArray(s.billing?.monthlyPlans)
        ? s.billing.monthlyPlans
        : Array.isArray(s.definition?.pricingPolicy?.monthlyPlans)
          ? s.definition.pricingPolicy.monthlyPlans
          : []
    return formatPlanCards({
      plans,
      activeSubscription: overrides.activeSubscription ?? activeAccount?.activeSubscription ?? null,
      creditsPerYuan: overrides.creditsPerYuan ?? caps.creditsPerYuan,
      canManageActive,
      allowSimulated: overrides.allowSimulated ?? caps.allowSimulatedTopUp,
      currency: caps.currency,
      entitlementDefinitions:
        overrides.entitlementDefinitions ??
        s.entitlementDefinitions ??
        s.billing?.entitlementDefinitions ??
        s.me?.entitlementDefinitions ??
        [],
      highlightPlanId: overrides.highlightPlanId ?? null,
    })
  }

  function hasEntitlementForState(key, value = undefined, overrides = {}) {
    const s = { ...readState(), ...overrides }
    return hasEntitlement(s, key, value)
  }

  function getEntitlementDecisionForState(key, opts = {}, overrides = {}) {
    const s = { ...readState(), ...overrides }
    return getEntitlementDecision(s, key, opts)
  }

  function requireEntitlementForState(key, opts = {}, handlers = {}, overrides = {}) {
    const s = { ...readState(), ...overrides }
    return requireEntitlement(s, key, opts, {
      openBillingModal: resolveAdapter('openBillingModal'),
      ...handlers,
    })
  }

  function getQuotaState(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectQuotaSurfaceState({
      project: s.project,
      usageSummary: s.usageSummary,
      definition: s.definition,
      billing: s.billing,
    })
  }

  function getAccountSummary(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectAccountSummary({
      me: s.me,
      definition: s.definition,
      billing: s.billing,
      credits: s.credits,
      projects: s.projects,
    })
  }

  function getTeamSummary(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectTeamSeatsSummary({
      billing: s.billing,
      orgUsage: s.orgUsage,
      selectedOrgId: s.selectedOrgId,
      capabilities: getCapabilities(s),
    })
  }

  function getTeamTelemetryPolicy(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectTeamTelemetryPolicy({
      definition: s.definition,
      capabilities: getCapabilities(s),
    })
  }

  function resolveAdapter(name) {
    return adapters[name] || registeredAdapters[name] || null
  }

  const actions = {
    selectBillingTab(tabId) {
      const tabs = getBillingTabs()
      const valid = tabs.some((t) => t.id === tabId) ? tabId : tabs[0]?.id || 'wallet'
      setState({ billingModalTab: valid })
      return valid
    },
    async switchPayer(billingAccountId) {
      if (!getCapabilities().billingEnabled) return null
      return transport.switchBillingContext?.(billingAccountId) ?? null
    },
    async subscribePlan(payload) {
      if (!getCapabilities().billingEnabled) return null
      return transport.subscribeMonthlyPlan?.(payload) ?? null
    },
    async topUp(payload) {
      if (!getCapabilities().billingEnabled) return null
      return transport.topUp?.(payload) ?? null
    },
    async createOrganization(payload) {
      if (!getCapabilities().showTeamBillingTab) return null
      return transport.createOrganization?.(payload) ?? null
    },
    selectOrganization(orgId) {
      setState({ selectedOrgId: orgId || null })
      return orgId || null
    },
    async addMember(orgId, payload) {
      if (!getCapabilities().showTeamBillingTab) return null
      return transport.addOrganizationMember?.(orgId, payload) ?? null
    },
    async updateMemberLimit(orgId, subject, monthlyTokenLimit) {
      if (!getCapabilities().showTeamBillingTab) return null
      return transport.updateOrganizationMember?.(orgId, subject, { monthlyTokenLimit }) ?? null
    },
    async redeemInvite(code) {
      const res = (await transport.redeemInviteCode?.(code)) ?? null
      if (res?.aiAccess) {
        const cur = readState()
        setState({ me: cur.me ? { ...cur.me, aiAccess: res.aiAccess } : cur.me })
      }
      return res
    },
  }

  const mount = {
    billingModal(opts = {}) {
      const s = readState()
      const caps = getCapabilities(s)
      const tabsEl = opts.tabsEl || null
      const bodyEl = opts.bodyEl || null
      if (!caps.billingEnabled) {
        tabsEl?.replaceChildren()
        bodyEl?.replaceChildren()
        return { visible: false, capabilities: caps }
      }
      const fn = resolveAdapter('renderBillingModal')
      if (fn) {
        fn({
          activeTab: s.billingModalTab || 'wallet',
          billing: s.billing,
          credits: s.credits,
          definition: s.definition,
          selectedOrgId: s.selectedOrgId,
          orgUsage: s.orgUsage,
          ...opts,
        })
      } else if (bodyEl) {
        renderCommercePlanGrid(bodyEl, getPlanCards(s), {
          onSelectPlan: (plan) => opts.onSubscribePlan?.({ planId: plan.id }),
        })
      }
      return { visible: true, capabilities: caps }
    },
    planGrid(containerEl, opts = {}) {
      const cards = getPlanCards(opts)
      renderCommercePlanGrid(containerEl, cards, opts)
      return cards
    },
    quotaBanner(bannerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderQuotaBanner')
      if (fn) {
        fn(bannerEl, {
          project: s.project,
          usageSummary: s.usageSummary,
          definition: s.definition,
          billing: s.billing,
          ...opts,
        })
      } else {
        renderBuiltInQuotaBanner(bannerEl, getQuotaState(s), opts)
      }
      return getQuotaState(s)
    },
    quotaMeter(containerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderQuotaDrawerSection')
      if (fn) {
        fn(containerEl, {
          project: s.project,
          usageSummary: s.usageSummary,
          definition: s.definition,
          billing: s.billing,
          ...opts,
        })
      } else if (containerEl && !getCapabilities(s).billingEnabled) {
        containerEl.replaceChildren()
      }
      return getQuotaState(s)
    },
    accountDrawer(containerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderAccountSection')
      if (fn) {
        fn(containerEl, {
          me: s.me,
          definition: s.definition,
          projects: s.projects,
          credits: s.credits,
          billing: s.billing,
          ...opts,
        })
      }
      return getAccountSummary(s)
    },
    projectSwitcher(containerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderProjectSwitcher')
      if (fn) {
        fn(containerEl, {
          projects: s.projects,
          me: s.me,
          definition: s.definition,
          ...opts,
        })
      }
    },
    topbarAccountPill(labelEl, overrides = {}) {
      const summary = getAccountSummary(overrides)
      renderCommerceTopbarPill(labelEl, summary)
      return summary
    },
    teamBar(barEl, opts = {}) {
      const fn = resolveAdapter('renderLiveTeamBar')
      return fn ? fn(barEl, opts) : { shouldHide: true }
    },
    teamOpsFeed(feedEl, opts = {}) {
      const fn = resolveAdapter('renderLiveOpsFeed')
      if (fn) fn(feedEl, opts)
    },
  }

  return {
    getState: readState,
    setState,
    subscribe,
    getCapabilities,
    getEntitlementState,
    hasEntitlement: hasEntitlementForState,
    getEntitlementDecision: getEntitlementDecisionForState,
    requireEntitlement: requireEntitlementForState,
    formatPlanEntitlementBadges,
    getBillingTabs,
    getPlanCards,
    getQuotaState,
    getAccountSummary,
    getTeamSummary,
    getTeamTelemetryPolicy,
    actions,
    mount,
    destroy() {
      listeners.clear()
    },
  }
}

/**
 * Optional Custom Element wrappers (`<ar-quota-banner>`, `<ar-billing-modal>`,
 * `<ar-account-panel>`, `<ar-plan-grid>`) for embedding inside external Vue/React/Nuxt/HTML apps.
 * Safe no-op in SSR or Node environments without CustomElementRegistry.
 */
export function defineCommerceElements({
  registry = typeof globalThis !== 'undefined' ? globalThis.customElements : null,
  BaseElement = typeof globalThis !== 'undefined' ? globalThis.HTMLElement : null,
  prefix = 'ar',
} = {}) {
  const cleanPrefix = String(prefix || 'ar').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'ar'
  const tags = {
    quotaBanner: `${cleanPrefix}-quota-banner`,
    billingModal: `${cleanPrefix}-billing-modal`,
    accountPanel: `${cleanPrefix}-account-panel`,
    planGrid: `${cleanPrefix}-plan-grid`,
  }

  if (!registry || typeof registry.define !== 'function' || typeof BaseElement !== 'function') {
    return { supported: false, defined: [], tags }
  }

  const defined = []
  const defineIfMissing = (tagName, ctor) => {
    if (typeof registry.get === 'function' && registry.get(tagName)) {
      return
    }
    registry.define(tagName, ctor)
    defined.push(tagName)
  }

  const emitCustomEvent = (host, name, detail) => {
    if (typeof host.dispatchEvent !== 'function') return
    const EvtCtor = typeof globalThis.CustomEvent === 'function' ? globalThis.CustomEvent : null
    if (EvtCtor) {
      host.dispatchEvent(new EvtCtor(name, { detail, bubbles: true, composed: true }))
    } else {
      host.dispatchEvent({ type: name, detail })
    }
  }

  class ArQuotaBannerElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.quotaBanner(this, {
        onOpenUsageDetails: () => emitCustomEvent(this, 'ar-open-usage', {}),
        onOpenCredits: (tab) => emitCustomEvent(this, 'ar-open-credits', { tab }),
      })
    }
  }

  class ArBillingModalElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
      this._tabsEl = null
      this._bodyEl = null
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      if (!this._tabsEl && typeof document !== 'undefined') {
        this._tabsEl = makeEl('div', 'segmented-tabs segmented-tabs-3')
        this._bodyEl = makeEl('div', 'studio-modal-body stack')
        this.replaceChildren?.(this._tabsEl, this._bodyEl)
      }
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.billingModal({
        tabsEl: this._tabsEl,
        bodyEl: this._bodyEl,
        onSelectTab: (tab) => {
          this._props = { ...this._props, billingModalTab: tab }
          emitCustomEvent(this, 'ar-select-tab', { tab })
          this.render()
        },
        onSwitchContext: (billingAccountId) =>
          emitCustomEvent(this, 'ar-switch-payer', { billingAccountId }),
        onSubscribePlan: (payload) => emitCustomEvent(this, 'ar-subscribe-plan', payload),
        onQuickTopUp: (payload) => emitCustomEvent(this, 'ar-quick-topup', payload),
        onEpayTopUp: (payload) => emitCustomEvent(this, 'ar-epay-topup', payload),
        onCreateOrg: (payload) => emitCustomEvent(this, 'ar-create-org', payload),
        onSelectOrg: (orgId) => emitCustomEvent(this, 'ar-select-org', { orgId }),
        onAddMember: (orgId, payload) => emitCustomEvent(this, 'ar-add-member', { orgId, payload }),
        onUpdateMemberLimit: (orgId, subject, monthlyTokenLimit) =>
          emitCustomEvent(this, 'ar-update-member-limit', { orgId, subject, monthlyTokenLimit }),
        onTopUpOrg: (orgId, amountCredits) =>
          emitCustomEvent(this, 'ar-topup-org', { orgId, amountCredits }),
      })
    }
  }

  class ArAccountPanelElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.accountDrawer(this, {
        onBindRegister: (payload) => emitCustomEvent(this, 'ar-bind-register', payload),
        onLogin: (payload) => emitCustomEvent(this, 'ar-login', payload),
        onDevSession: (payload) => emitCustomEvent(this, 'ar-dev-session', payload),
        onLogout: () => emitCustomEvent(this, 'ar-logout', {}),
        onOpenCredits: (tab) => emitCustomEvent(this, 'ar-open-credits', { tab }),
      })
    }
  }

  class ArPlanGridElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.planGrid(this, {
        plans: this._props.plans,
        activeSubscription: this._props.activeSubscription,
        creditsPerYuan: this._props.creditsPerYuan,
        canManageActive: this._props.canManageActive,
        allowSimulated: this._props.allowSimulated,
        onSelectPlan: (plan) => emitCustomEvent(this, 'ar-select-plan', { plan }),
      })
    }
  }

  defineIfMissing(tags.quotaBanner, ArQuotaBannerElement)
  defineIfMissing(tags.billingModal, ArBillingModalElement)
  defineIfMissing(tags.accountPanel, ArAccountPanelElement)
  defineIfMissing(tags.planGrid, ArPlanGridElement)

  return { supported: true, defined, tags }
}

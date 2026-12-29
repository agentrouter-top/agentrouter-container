// Declarative entitlement decision evaluator and interactive unlock guard.

import { registeredAdapters } from './adapters.js'
import {
  evaluateSingleEntitlementValue,
  extractEntitlementRuntimeContext,
  findUnlockingPlanInCatalog,
  isSafeEntitlementKey,
} from './entitlement-core.js'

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

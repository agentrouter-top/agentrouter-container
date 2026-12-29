// Core entitlement catalog normalization, value evaluation, runtime context extraction & tier lookup.

const FORBIDDEN_ENTITLEMENT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function isSafeEntitlementKey(key) {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_ENTITLEMENT_KEYS.has(key)
}

export function normalizeDefinitionsCatalog(catalog) {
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

export function normalizePlanEntitlementMap(plan) {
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

export function sortPlansByTierOrder(plans) {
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

export function evaluateSingleEntitlementValue(currentValue, { requestedValue, currentUsage, kind }) {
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

export function extractEntitlementRuntimeContext(state = {}) {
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

export function findUnlockingPlanInCatalog(plans, key, { requestedValue, currentUsage, kind, defaultEntitlements }) {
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

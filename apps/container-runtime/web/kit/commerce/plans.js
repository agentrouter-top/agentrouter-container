// Pure declarative plan card and entitlement badge formatters.

import { formatCompactTokens, formatYuanShort } from '../../modules/state.js'
import { normalizeDefinitionsCatalog, normalizePlanEntitlementMap } from './entitlement-core.js'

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

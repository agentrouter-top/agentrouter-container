// Entitlement config normalization, quota ribbon, and tier comparison cards for `plans-view.js`.
// Pure createElement + textContent via `h()` — pure createElement/textContent only.

import { readStoredAutoFallback } from './api-extras.js'
import { h } from './dom-utils.js'
import {
  cloneLaneQuota,
  formatCnyCredits as formatCnyFromCredits,
  normalizeLaneQuotaFromApi,
  normalizeProjectUsageRows,
} from './dual-pool-meter.js'
import { cloneBillingSnapshot, normalizeBillingSnapshotFromApi } from './entitlements-matrix.js'
import {
  buildExternalCheckoutLink,
  buildTierStoreCheckoutUrl,
  cloneStoreCheckout,
  normalizeStoreCheckoutFromApi,
  resolveLocalPaymentAvailable,
  shouldUseStoreCheckout,
} from './plans-store-checkout.js'

export const DEFAULT_ENTITLEMENT_CONFIG = Object.freeze({
  appName: '序章',
  billingHost: 'AgentRouter',
  billingAuthorityMode: 'standalone',
  localPaymentAvailable: true,
  storeCheckout: null,
  creditsPerYuan: 100,
  currentTierId: 'basic',
  billingCycle: 'monthly',
  autoBalanceFallback: true,
  usage: { used: 0, limit: 6000, renewDate: '', sharedBalanceCny: '0.00' },
  projectUsage: [],
  tiers: [
    {
      id: 'basic', name: '基础版', badge: '个人单兵',
      desc: '适合个人独立起草文书与日常资料整理，单主 Agent 深度协作。',
      monthlyPrice: 99, annualPrice: 82, monthlyQuota: 6000, swarmEnabled: false,
      entitlements: [
        { lead: '6,000', text: ' 月度协同额度', ok: true },
        { text: '单主 Agent 深度撰稿与校核', ok: true },
        { text: '独立工程仓库 · 个人空间 10 GB', ok: true },
        { text: '标准 A4 / 多格式预览与版本留痕', ok: true },
        { text: 'Swarm 专家团多角色并行协同', ok: false },
      ],
    },
    {
      id: 'pro', name: '专业协同版 · Pro', badge: '推荐协同',
      desc: '解锁 Swarm 专家团并行分工，面向标书、可研与复杂长文书交付。',
      monthlyPrice: 299, annualPrice: 249, monthlyQuota: 25000, swarmEnabled: true, highlight: true,
      entitlements: [
        { lead: '25,000', text: ' 月度协同额度', ok: true, accent: true },
        { prefix: '解锁 ', lead: 'Swarm 专家团', text: '（12 并发）', ok: true, accent: true },
        { text: '独立工程仓库 · 个人空间 100 GB', ok: true },
        { text: '定时巡检 Cron 与跨项目异步提醒', ok: true },
        { text: '支持 AgentRouter 余额平滑续接', ok: true },
      ],
    },
    {
      id: 'enterprise', name: '企业尊享版', badge: '高阶团队',
      desc: '面向高并发项目制团队，提供独立容器隔离、大额配额与审计归档。',
      monthlyPrice: 980, annualPrice: 820, monthlyQuota: 100000, swarmEnabled: true,
      entitlements: [
        { lead: '100,000', text: ' 月度协同额度', ok: true },
        { text: 'Swarm 专家团优先并发算力席位', ok: true },
        { text: '团队共享知识库与全链路审计', ok: true },
        { text: '独立容器隔离与自定义模型路由', ok: true },
        { text: '专属架构支持与企业级发票对公', ok: true },
      ],
    },
  ],
})

export function cloneEntitlementConfig(base = DEFAULT_ENTITLEMENT_CONFIG) {
  const tiers = Array.isArray(base?.tiers) && base.tiers.length > 0 ? base.tiers : DEFAULT_ENTITLEMENT_CONFIG.tiers
  return {
    appName: String(base?.appName || '序章'),
    billingHost: String(base?.billingHost || 'AgentRouter'),
    billingAuthorityMode: String(base?.billingAuthorityMode || 'standalone'),
    localPaymentAvailable: base?.localPaymentAvailable !== false,
    storeCheckout: cloneStoreCheckout(base?.storeCheckout),
    creditsPerYuan: Math.max(1, Number(base?.creditsPerYuan || 100) || 100),
    currentTierId: String(base?.currentTierId || 'basic'),
    billingCycle: base?.billingCycle === 'annual' ? 'annual' : 'monthly',
    autoBalanceFallback: Boolean(base?.autoBalanceFallback ?? true),
    usage: {
      used: Math.max(0, Number(base?.usage?.used || 0)),
      limit: Math.max(1, Number(base?.usage?.limit || 6000)),
      renewDate: String(base?.usage?.renewDate || ''),
      sharedBalanceCny: String(base?.usage?.sharedBalanceCny ?? '0.00'),
      planKind: String(base?.usage?.planKind || ''),
      resetPolicy: String(base?.usage?.resetPolicy || ''),
      nextResetAt: String(base?.usage?.nextResetAt || ''),
      expiresAt: String(base?.usage?.expiresAt || ''),
    },
    projectUsage: normalizeProjectUsageRows(base?.projectUsage),
    laneQuota: cloneLaneQuota(base?.laneQuota),
    billingSnapshot: cloneBillingSnapshot(base?.billingSnapshot),
    tiers: tiers.map((t) => ({
      ...t, entitlements: Array.isArray(t.entitlements) ? t.entitlements.map((e) => ({ ...e })) : [],
    })),
  }
}

export function sanitizeCsvCell(val) {
  const raw = String(val ?? '')
  return `"${(/^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw).replace(/"/g, '""')}"`
}

function inferTierIdFromPlan(planId, tiers, swarmAllowed) {
  const raw = String(planId || '').toLowerCase()
  if (raw) {
    if (raw.includes('trial')) return raw
    const exact = tiers.find((t) => t.id.toLowerCase() === raw)
    if (exact) return exact.id
    if (raw.includes('ent') || raw.includes('team') || raw.includes('org')) {
      return tiers.find((t) => t.id === 'enterprise')?.id || tiers[tiers.length - 1].id
    }
    if (raw.includes('pro') || raw.includes('swarm') || raw.includes('plus')) {
      return tiers.find((t) => t.id === 'pro')?.id || tiers[1]?.id || tiers[0].id
    }
    if (raw.includes('basic') || raw.includes('free') || raw.includes('starter') || raw.includes('standard')) {
      return tiers.find((t) => t.id === 'basic')?.id || tiers[0].id
    }
  }
  return swarmAllowed ? tiers.find((t) => t.swarmEnabled)?.id || tiers[0].id : tiers[0].id
}

function normalizeServerTiers(serverPlans, fallbackTiers, creditsPerYuan = 100) {
  if (!Array.isArray(serverPlans) || serverPlans.length < 3) return fallbackTiers
  return serverPlans.slice(0, 3).map((plan, idx) => {
    const fb = fallbackTiers[idx] || fallbackTiers[0]
    const monthlyPrice = Number.isFinite(Number(plan.monthlyPrice))
      ? Number(plan.monthlyPrice)
      : Number.isFinite(Number(plan.priceCredits))
        ? Math.round(Number(plan.priceCredits) / creditsPerYuan)
        : fb.monthlyPrice
    const annualPrice = Number.isFinite(Number(plan.annualPrice)) ? Number(plan.annualPrice) : Math.round(monthlyPrice * 0.83)
    const modes = plan.entitlements?.collaborationModes
    const swarmEnabled = Array.isArray(modes) ? modes.includes('swarm') : Boolean(fb.swarmEnabled)
    const highlights = Array.isArray(plan.featureHighlights) && plan.featureHighlights.length > 0
      ? plan.featureHighlights.map((text) => ({ text: String(text), ok: true }))
      : fb.entitlements
    return {
      id: String(plan.id || fb.id), name: String(plan.label || plan.name || fb.name),
      badge: String(plan.badge || fb.badge), desc: String(plan.summary || plan.desc || fb.desc),
      monthlyPrice, annualPrice,
      monthlyQuota: Number(plan.monthlyTokens || plan.monthlyQuota || fb.monthlyQuota || 6000),
      swarmEnabled, highlight: Boolean(plan.highlight ?? idx === 1), entitlements: highlights,
    }
  })
}

export function hydrateEntitlementConfigFromApi(
  { billing = null, entitlements = null, baseConfig = DEFAULT_ENTITLEMENT_CONFIG, storage = null } = {},
) {
  const cfg = cloneEntitlementConfig(baseConfig)
  const cpy = Number(billing?.creditsPerYuan || entitlements?.creditsPerYuan || 100) || 100
  cfg.creditsPerYuan = cpy

  const serverPlans =
    (Array.isArray(billing?.tiers) && billing.tiers) ||
    (Array.isArray(billing?.monthlyPlans) && billing.monthlyPlans) ||
    (Array.isArray(entitlements?.plans) && entitlements.plans) || []
  cfg.tiers = normalizeServerTiers(serverPlans, cfg.tiers, cpy)

  const resolvedEnt = entitlements?.entitlements || billing?.entitlements || entitlements || null
  const entValues = resolvedEnt?.values || resolvedEnt || {}
  const collabModes = Array.isArray(entValues?.collaborationModes) ? entValues.collaborationModes : []
  const swarmAllowed = Boolean(resolvedEnt?.isOperator) || Boolean(entValues?.swarmEnabled) || collabModes.includes('swarm')

  const activeAccount = billing?.activeAccount || null
  const activeSub = activeAccount?.activeSubscription || billing?.activeSubscription || null
  const snap = normalizeBillingSnapshotFromApi({ billing, entitlements })
  if (snap) cfg.billingSnapshot = snap

  cfg.billingAuthorityMode = String(billing?.billingAuthorityMode || snap?.authorityMode || cfg.billingAuthorityMode || 'standalone')
  cfg.storeCheckout = normalizeStoreCheckoutFromApi(billing, cfg.storeCheckout, entitlements)
  cfg.localPaymentAvailable = resolveLocalPaymentAvailable(billing, cfg.localPaymentAvailable)

  const serverTierId =
    billing?.currentTierId || billing?.planId || snap?.activePlan?.planId || activeSub?.planId || resolvedEnt?.planId || null
  cfg.currentTierId = inferTierIdFromPlan(serverTierId, cfg.tiers, swarmAllowed)
  const activeTier = cfg.tiers.find((t) => t.id === cfg.currentTierId) || cfg.tiers[0]
  if (activeTier && swarmAllowed && activeTier.id === cfg.currentTierId) activeTier.swarmEnabled = true

  const primarySnapPool = snap?.pools?.find((p) => p.totalAmount > 0) || snap?.pools?.[0] || null
  const inferredKind = primarySnapPool?.planKind || snap?.activePlan?.planKind || activeSub?.planKind || ''
  const inferredReset = primarySnapPool?.resetPolicy || activeSub?.resetPolicy || ''
  const inferredNextReset = primarySnapPool?.nextResetAt || activeSub?.nextResetAt || ''
  const inferredExpires =
    primarySnapPool?.expiresAt || snap?.activePlan?.periodEnd || activeSub?.periodEnd || activeSub?.currentPeriodEnd || ''
  cfg.usage.planKind = String(inferredKind)
  cfg.usage.resetPolicy = String(inferredReset)
  cfg.usage.nextResetAt = String(inferredNextReset)
  cfg.usage.expiresAt = String(inferredExpires)

  const pickRenewDate = (fallbackIso) => {
    if (inferredReset === 'never' || inferredKind === 'project_pack' || inferredKind === 'trial_welcome' || inferredKind === 'referral_trial') return ''
    const iso = inferredNextReset || fallbackIso || ''
    return iso ? String(iso).slice(0, 10) : ''
  }

  if (billing?.usage && typeof billing.usage === 'object') {
    const u = billing.usage
    cfg.usage.used = Math.max(0, Number(u.used ?? 0))
    cfg.usage.limit = Math.max(1, Number(u.limit ?? activeTier?.monthlyQuota ?? 6000))
    cfg.usage.renewDate = String(u.renewDate || pickRenewDate(''))
    if (u.sharedBalanceCny !== undefined && u.sharedBalanceCny !== null) cfg.usage.sharedBalanceCny = Number(u.sharedBalanceCny).toFixed(2)
  } else if (primarySnapPool && primarySnapPool.unit === 'points') {
    cfg.usage.limit = Math.max(1, primarySnapPool.totalAmount)
    cfg.usage.used = Math.min(cfg.usage.limit, primarySnapPool.usedAmount)
    cfg.usage.renewDate = pickRenewDate(primarySnapPool.nextResetAt || '')
  } else if (activeSub && Number(activeSub.monthlyTokensTotal || 0) > 0) {
    const limit = Number(activeSub.monthlyTokensTotal)
    cfg.usage.limit = limit
    cfg.usage.used = Math.min(limit, Math.max(0, Number(activeSub.monthlyTokensUsed ?? 0)))
    cfg.usage.renewDate = pickRenewDate(activeSub.periodEnd || activeSub.currentPeriodEnd)
  } else if (activeSub && Number(activeSub.monthlyTokensIncluded || 0) > 0) {
    const limit = Number(activeSub.monthlyTokensIncluded)
    const remaining = Math.max(0, Number(activeSub.monthlyTokensRemaining ?? limit))
    cfg.usage.limit = limit
    cfg.usage.used = Math.max(0, limit - remaining)
    cfg.usage.renewDate = pickRenewDate(activeSub.currentPeriodEnd || activeSub.periodEnd)
  } else if (primarySnapPool) {
    cfg.usage.limit = Math.max(1, primarySnapPool.totalAmount)
    cfg.usage.used = Math.min(cfg.usage.limit, primarySnapPool.usedAmount)
    cfg.usage.renewDate = pickRenewDate(primarySnapPool.nextResetAt || '')
  } else {
    cfg.usage.limit = Math.max(1, Number(activeTier?.monthlyQuota || 6000))
    cfg.usage.used = Math.max(0, Number(billing?.usedQuota || 0))
  }

  const hasUsageBalance = billing?.usage?.sharedBalanceCny != null && Number.isFinite(Number(billing.usage.sharedBalanceCny))
  const hasRawWallet = Boolean(billing?.billingSnapshot?.wallet || entitlements?.billingSnapshot?.wallet)
  if (billing?.sharedBalanceCny != null && Number.isFinite(Number(billing.sharedBalanceCny))) {
    cfg.usage.sharedBalanceCny = Number(billing.sharedBalanceCny).toFixed(2)
  } else if (activeAccount?.balanceCredits != null && Number.isFinite(Number(activeAccount.balanceCredits))) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(activeAccount.balanceCredits, cpy)
  } else if (billing?.balanceCredits != null && Number.isFinite(Number(billing.balanceCredits))) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(billing.balanceCredits, cpy)
  } else if (
    snap?.wallet?.effectiveTotalBalancePoints != null &&
    Number.isFinite(Number(snap.wallet.effectiveTotalBalancePoints)) &&
    (hasRawWallet || !hasUsageBalance)
  ) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(snap.wallet.effectiveTotalBalancePoints, cpy)
  }

  if (Array.isArray(billing?.projectUsage)) cfg.projectUsage = normalizeProjectUsageRows(billing.projectUsage)
  const hydratedLaneQuota = normalizeLaneQuotaFromApi(billing)
  if (hydratedLaneQuota) cfg.laneQuota = hydratedLaneQuota

  const storedFallback = readStoredAutoFallback(storage)
  if (typeof billing?.autoBalanceFallback === 'boolean') cfg.autoBalanceFallback = billing.autoBalanceFallback
  else if (storedFallback !== null) cfg.autoBalanceFallback = storedFallback
  if (billing?.billingCycle === 'annual' || billing?.billingCycle === 'monthly') cfg.billingCycle = billing.billingCycle
  return cfg
}

export function getActiveTier(config) {
  const tiers = Array.isArray(config?.tiers) ? config.tiers : DEFAULT_ENTITLEMENT_CONFIG.tiers
  return tiers.find((t) => t.id === config?.currentTierId) || tiers[0]
}

function buildEntitlementItemNode(d, item) {
  const markClass = item.ok ? (item.accent ? 'v5x-tier-mark is-ind' : 'v5x-tier-mark') : 'v5x-tier-mark is-off'
  const textWrap = h('span', {}, [], d)
  if (item.prefix) textWrap.appendChild(d.createTextNode(String(item.prefix)))
  if (item.lead) textWrap.appendChild(h('strong', { text: String(item.lead) }, [], d))
  if (item.text) textWrap.appendChild(d.createTextNode(String(item.text)))
  return h('li', { class: item.ok ? '' : 'is-muted' }, [
    h('span', { class: markClass, text: item.ok ? '✓' : '—', 'aria-hidden': 'true' }, [], d), textWrap,
  ], d)
}

export function buildTiersSectionNode(d, config, { isAnnual, highlightTierId, busyTierId, onSelectTier }) {
  const currentIdx = config.tiers.findIndex((t) => t.id === config.currentTierId)
  const useStoreDirect = shouldUseStoreCheckout(config) && !config.localPaymentAvailable
  const tierCards = config.tiers.map((t, idx) => {
    const isCur = t.id === config.currentTierId
    const isHighlighted = !isCur && Boolean(highlightTierId) && t.id === highlightTierId
    const isBusy = busyTierId === t.id
    const price = isAnnual ? t.annualPrice : t.monthlyPrice
    const isUpgrade = idx > currentIdx
    const ctaClass = isCur ? 'is-current-btn' : (isHighlighted || (isUpgrade && (idx === config.tiers.length - 1 || t.highlight))) ? 'is-solid' : 'is-outline'
    const baseName = t.name.split(' · ')[0]
    const ctaLabel = isBusy ? '处理中…' : isCur ? '当前使用中' : isUpgrade ? `升级至${baseName}` : `切换至${baseName}`
    const directHref = !isCur && useStoreDirect ? buildTierStoreCheckoutUrl(config, t.id) : ''

    const ctaEl = directHref
      ? buildExternalCheckoutLink(d, {
          href: directHref,
          className: `v5x-tier-cta ${ctaClass}`,
          testId: `v5x-store-tier-cta-${t.id}`,
          dataset: { selectTier: t.id },
          text: `${ctaLabel} ↗`,
        })
      : h('button', {
          type: 'button', class: `v5x-tier-cta ${ctaClass}`, disabled: isCur || Boolean(busyTierId),
          dataset: { selectTier: t.id }, text: ctaLabel, on: { click: () => void onSelectTier(t) },
        }, [], d)

    return h('div', { class: `v5x-tier-card${isCur ? ' is-current' : ''}${isHighlighted ? ' is-highlighted' : ''}`, dataset: { tierId: t.id, ...(isHighlighted ? { highlighted: 'true' } : {}) } }, [
      h('div', { class: 'v5x-tier-head' }, [
        h('span', { class: 'v5x-tier-name', text: t.name }, [], d),
        h('span', { class: `v5x-tier-pill${isCur ? '' : ' is-subtle'}`, text: isCur ? '当前方案' : t.badge }, [], d),
      ], d),
      h('p', { class: 'v5x-tier-desc', text: t.desc }, [], d),
      h('div', { class: 'v5x-tier-price-row' }, [
        h('span', { class: 'v5x-tier-cur', text: '¥' }, [], d),
        h('span', { class: 'v5x-tier-price', text: String(price) }, [], d),
        h('span', { class: 'v5x-tier-unit', text: `/ 月${isAnnual ? ' · 按年计费' : ''}` }, [], d),
      ], d),
      h('ul', { class: 'v5x-tier-list' }, t.entitlements.map((it) => buildEntitlementItemNode(d, it)), d),
      ctaEl,
    ], d)
  })

  return h('section', { class: 'v5x-tiers-section', 'aria-label': '三档方案对比' }, [
    h('div', { class: 'v5x-ledger-title-wrap' }, [
      h('h2', { class: 'v5x-ledger-h2', text: '套餐档位与协同权益' }, [], d),
      h('span', { class: 'v5x-ledger-meta', text: '应用权益与 AgentRouter 统一余额解耦，随时平滑升级' }, [], d),
    ], d),
    h('div', { class: 'v5x-tier-grid' }, tierCards, d),
  ], d)
}

// Entitlement config normalization & live Store tier cards for `plans-view.js` (pure DOM via `h()`).

import { readStoredAutoFallback } from './api-extras.js'
import { h } from './dom-utils.js'
import { cloneLaneQuota, formatCnyCredits as formatCnyFromCredits, normalizeLaneQuotaFromApi, normalizeProjectUsageRows } from './dual-pool-meter.js'
import { cloneBillingSnapshot, normalizeBillingSnapshotFromApi } from './entitlements-matrix.js'
import {
  buildExternalCheckoutLink, buildTierStoreCheckoutUrl, cloneStoreCheckout,
  isMonthlyPassOnlyConfig, normalizeStoreCheckoutFromApi, resolveLocalPaymentAvailable, shouldUseStoreCheckout,
} from './plans-store-checkout.js'

export const DEFAULT_ENTITLEMENT_CONFIG = Object.freeze({
  appName: '序章',
  billingHost: 'AgentRouter',
  billingAuthorityMode: 'standalone',
  allowWalletDraw: true,
  monthlyPassOnly: false,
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
      id: 'basic', name: '基础版', badge: '单人', desc: '单主 Agent 协作起草与资料整理。',
      monthlyPrice: 99, annualPrice: 82, monthlyQuota: 6000, swarmEnabled: false,
      entitlements: [{ lead: '6,000', text: ' 额度', ok: true }, { text: 'Swarm 专家团', ok: false }],
    },
    {
      id: 'pro', name: '专业协同版 · Pro', badge: '推荐', desc: '解锁 Swarm 专家团并行协同。',
      monthlyPrice: 299, annualPrice: 249, monthlyQuota: 25000, swarmEnabled: true, highlight: true,
      entitlements: [{ lead: '25,000', text: ' 额度', ok: true, accent: true }, { text: 'Swarm 专家团', ok: true, accent: true }],
    },
    {
      id: 'enterprise', name: '企业尊享版', badge: '团队', desc: '高并发团队隔离与大额配额。',
      monthlyPrice: 980, annualPrice: 820, monthlyQuota: 100000, swarmEnabled: true,
      entitlements: [{ lead: '100,000', text: ' 额度', ok: true }, { text: 'Swarm 优先并发与审计', ok: true }],
    },
  ],
})

const toNum = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null)

export function cloneEntitlementConfig(base = DEFAULT_ENTITLEMENT_CONFIG) {
  const mode = String(base?.billingAuthorityMode || 'standalone')
  const tiers = Array.isArray(base?.tiers) && (base.tiers.length > 0 || mode === 'platform_shared')
    ? base.tiers
    : DEFAULT_ENTITLEMENT_CONFIG.tiers
  return {
    appName: String(base?.appName || '序章'),
    billingHost: String(base?.billingHost || 'AgentRouter'),
    billingAuthorityMode: mode,
    allowWalletDraw: base?.allowWalletDraw !== false && base?.monthlyPassOnly !== true,
    monthlyPassOnly: Boolean(base?.monthlyPassOnly === true || base?.allowWalletDraw === false),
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
    tiers: tiers.map((t) => ({ ...t, entitlements: Array.isArray(t.entitlements) ? t.entitlements.map((e) => ({ ...e })) : [] })),
  }
}

export function sanitizeCsvCell(val) {
  const raw = String(val ?? '')
  return `"${(/^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw).replace(/"/g, '""')}"`
}

function inferTierIdFromPlan(planId, tiers, swarmAllowed) {
  const raw = String(planId || '').toLowerCase()
  if (!Array.isArray(tiers) || tiers.length === 0) return raw
  if (raw) {
    if (raw.includes('trial')) return raw
    const exact = tiers.find((t) => t.id.toLowerCase() === raw || String(t.offerId || '').toLowerCase() === raw)
    if (exact) return exact.id
    if (/ent|team|org/.test(raw)) return tiers.find((t) => t.id === 'enterprise')?.id || tiers[tiers.length - 1].id
    if (/pro|swarm|plus/.test(raw)) return tiers.find((t) => t.id === 'pro')?.id || tiers[1]?.id || tiers[0].id
    if (/basic|free|starter|standard/.test(raw)) return tiers.find((t) => t.id === 'basic')?.id || tiers[0].id
  }
  return swarmAllowed ? tiers.find((t) => t.swarmEnabled)?.id || tiers[0].id : tiers[0].id
}

function resolveOfferPriceCny(p, cpy) {
  for (const k of ['monthlyPrice', 'priceCny', 'priceYuan']) { const n = toNum(p[k]); if (n !== null) return n }
  for (const k of ['amountCents', 'priceFen', 'priceCents']) { const n = toNum(p[k]); if (n !== null) return Math.round(n) / 100 }
  const cr = toNum(p.priceCredits)
  return cr !== null ? Math.round(cr / cpy) : null
}

function normalizeServerTiers(serverPlans, fallbackTiers, creditsPerYuan, isPlatformShared, keepExistingPlatformTiers) {
  if (!Array.isArray(serverPlans) || serverPlans.length === 0) {
    return isPlatformShared ? (keepExistingPlatformTiers ? fallbackTiers : []) : fallbackTiers
  }
  return serverPlans.map((p, idx) => {
    const id = String(p.id || p.planId || p.offerId || `plan_${idx + 1}`)
    const offerId = String(p.offerId || p.id || p.planId || id)
    const monthlyPrice = resolveOfferPriceCny(p, creditsPerYuan)
    const annualPrice = toNum(p.annualPrice)
    const modes = p.entitlements?.collaborationModes
    const swarmEnabled = typeof p.swarmEnabled === 'boolean' ? p.swarmEnabled : (Array.isArray(modes) && modes.includes('swarm'))
    const quota = Number(p.monthlyTokens || p.monthlyQuota || p.includedPoints || p.quotaPoints || 0) || 0
    const cycleLabel = String(p.cycleLabel || (p.billingCycle === 'annual' ? '/ 年' : p.durationDays && Number(p.durationDays) !== 30 ? `/ ${p.durationDays} 天` : '/ 月'))
    const rawH = Array.isArray(p.featureHighlights) ? p.featureHighlights : Array.isArray(p.highlights) ? p.highlights : []
    const entitlements = rawH.length > 0
      ? rawH.map((x) => (typeof x === 'object' && x ? { ...x, ok: x.ok !== false } : { text: String(x), ok: true }))
      : [
          ...(quota > 0 ? [{ lead: quota.toLocaleString('en-US'), text: ' 额度', ok: true }] : []),
          ...(swarmEnabled ? [{ text: 'Swarm 专家团', ok: true, accent: true }] : []),
          ...(p.scope === 'universal' ? [{ text: '全站通用', ok: true }] : []),
        ]
    return {
      id, offerId,
      name: String(p.label || p.title || p.name || id),
      badge: String(p.badge || (p.scope === 'universal' ? '全站通用' : p.termLabel || '套餐')),
      desc: String(p.summary || p.description || p.desc || ''),
      monthlyPrice: monthlyPrice ?? 0,
      hasPrice: monthlyPrice !== null,
      annualPrice,
      cycleLabel,
      monthlyQuota: quota,
      swarmEnabled,
      highlight: Boolean(p.highlight ?? p.recommended ?? false),
      entitlements,
    }
  })
}

export function hydrateEntitlementConfigFromApi({ billing = null, entitlements = null, baseConfig = DEFAULT_ENTITLEMENT_CONFIG, storage = null } = {}) {
  const wasPlatformShared = baseConfig?.billingAuthorityMode === 'platform_shared'
  const cfg = cloneEntitlementConfig(baseConfig)
  const cpy = Number(billing?.creditsPerYuan || entitlements?.creditsPerYuan || 100) || 100
  cfg.creditsPerYuan = cpy

  const resolvedEnt = entitlements?.entitlements || billing?.entitlements || entitlements || null
  const entValues = resolvedEnt?.values || resolvedEnt || {}
  const collabModes = Array.isArray(entValues?.collaborationModes) ? entValues.collaborationModes : []
  const swarmAllowed = Boolean(resolvedEnt?.isOperator) || Boolean(entValues?.swarmEnabled) || collabModes.includes('swarm')

  const activeAccount = billing?.activeAccount || null
  const activeSub = activeAccount?.activeSubscription || billing?.activeSubscription || null
  const snap = normalizeBillingSnapshotFromApi({ billing, entitlements })
  if (snap) cfg.billingSnapshot = snap

  cfg.billingAuthorityMode = String(billing?.billingAuthorityMode || snap?.authorityMode || cfg.billingAuthorityMode || 'standalone')
  const explicitPolicy =
    typeof billing?.allowWalletDraw === 'boolean' || typeof billing?.monthlyPassOnly === 'boolean' ||
    typeof entitlements?.allowWalletDraw === 'boolean' || typeof entitlements?.monthlyPassOnly === 'boolean' ||
    typeof billing?.laneQuota?.allowWalletDraw === 'boolean' || typeof billing?.laneQuota?.monthlyPassOnly === 'boolean' ||
    typeof billing?.billingSnapshot?.wallet?.allowWalletDraw === 'boolean' || typeof entitlements?.billingSnapshot?.wallet?.allowWalletDraw === 'boolean'
  const passOnly = explicitPolicy
    ? (isMonthlyPassOnlyConfig(billing) || isMonthlyPassOnlyConfig(entitlements) || isMonthlyPassOnlyConfig(snap ? { billingSnapshot: snap } : null))
    : Boolean(cfg.monthlyPassOnly)
  cfg.monthlyPassOnly = passOnly
  cfg.allowWalletDraw = !passOnly
  cfg.storeCheckout = normalizeStoreCheckoutFromApi(billing, cfg.storeCheckout, entitlements)
  if (passOnly && cfg.storeCheckout) {
    cfg.storeCheckout = cfg.storeCheckout.checkoutUrl ? { checkoutUrl: cfg.storeCheckout.checkoutUrl, topUpUrl: '' } : null
  }
  cfg.localPaymentAvailable = passOnly ? false : resolveLocalPaymentAvailable(billing, cfg.localPaymentAvailable)

  const planArrays = [
    billing?.tiers, billing?.monthlyPlans, billing?.plans, billing?.catalog, billing?.offers,
    entitlements?.plans, entitlements?.monthlyPlans, entitlements?.catalog, entitlements?.offers,
  ].filter(Array.isArray)
  const serverPlans = planArrays.find((a) => a.length > 0) || null
  const keepExisting = wasPlatformShared && planArrays.length === 0 && cfg.tiers.length > 0
  cfg.tiers = normalizeServerTiers(serverPlans, cfg.tiers, cpy, cfg.billingAuthorityMode === 'platform_shared', keepExisting)

  const serverTierId = billing?.currentTierId || billing?.planId || snap?.activePlan?.planId || activeSub?.planId || resolvedEnt?.planId || null
  cfg.currentTierId = inferTierIdFromPlan(serverTierId, cfg.tiers, swarmAllowed)
  const activeTier = cfg.tiers.find((t) => t.id === cfg.currentTierId) || cfg.tiers[0] || null
  if (activeTier && swarmAllowed && activeTier.id === cfg.currentTierId) activeTier.swarmEnabled = true

  const primarySnapPool = snap?.pools?.find((p) => p.totalAmount > 0) || snap?.pools?.[0] || null
  const inferredKind = primarySnapPool?.planKind || snap?.activePlan?.planKind || activeSub?.planKind || ''
  const inferredReset = primarySnapPool?.resetPolicy || activeSub?.resetPolicy || ''
  const inferredNextReset = primarySnapPool?.nextResetAt || activeSub?.nextResetAt || ''
  const inferredExpires = primarySnapPool?.expiresAt || snap?.activePlan?.periodEnd || activeSub?.periodEnd || activeSub?.currentPeriodEnd || ''
  cfg.usage.planKind = String(inferredKind); cfg.usage.resetPolicy = String(inferredReset)
  cfg.usage.nextResetAt = String(inferredNextReset); cfg.usage.expiresAt = String(inferredExpires)

  const pickRenewDate = (fbIso) => {
    if (inferredReset === 'never' || inferredKind === 'project_pack' || inferredKind === 'trial_welcome' || inferredKind === 'referral_trial') return ''
    const iso = inferredNextReset || fbIso || ''
    return iso ? String(iso).slice(0, 10) : ''
  }

  if (billing?.usage && typeof billing.usage === 'object') {
    const u = billing.usage
    cfg.usage.used = Math.max(0, Number(u.used ?? 0))
    cfg.usage.limit = Math.max(1, Number(u.limit ?? activeTier?.monthlyQuota ?? 6000))
    cfg.usage.renewDate = String(u.renewDate || pickRenewDate(''))
    if (u.sharedBalanceCny != null) cfg.usage.sharedBalanceCny = Number(u.sharedBalanceCny).toFixed(2)
  } else if (primarySnapPool && primarySnapPool.unit === 'points') {
    cfg.usage.limit = Math.max(1, primarySnapPool.totalAmount)
    cfg.usage.used = Math.min(cfg.usage.limit, primarySnapPool.usedAmount)
    cfg.usage.renewDate = pickRenewDate(primarySnapPool.nextResetAt || '')
  } else if (activeSub && Number(activeSub.monthlyTokensTotal || 0) > 0) {
    cfg.usage.limit = Number(activeSub.monthlyTokensTotal)
    cfg.usage.used = Math.min(cfg.usage.limit, Math.max(0, Number(activeSub.monthlyTokensUsed ?? 0)))
    cfg.usage.renewDate = pickRenewDate(activeSub.periodEnd || activeSub.currentPeriodEnd)
  } else if (activeSub && Number(activeSub.monthlyTokensIncluded || 0) > 0) {
    const limit = Number(activeSub.monthlyTokensIncluded)
    cfg.usage.limit = limit
    cfg.usage.used = Math.max(0, limit - Math.max(0, Number(activeSub.monthlyTokensRemaining ?? limit)))
    cfg.usage.renewDate = pickRenewDate(activeSub.currentPeriodEnd || activeSub.periodEnd)
  } else if (primarySnapPool) {
    cfg.usage.limit = Math.max(1, primarySnapPool.totalAmount)
    cfg.usage.used = Math.min(cfg.usage.limit, primarySnapPool.usedAmount)
    cfg.usage.renewDate = pickRenewDate(primarySnapPool.nextResetAt || '')
  } else {
    cfg.usage.limit = Math.max(1, Number(activeTier?.monthlyQuota || 6000))
    cfg.usage.used = Math.max(0, Number(billing?.usedQuota || 0))
  }

  const hasUsageBal = toNum(billing?.usage?.sharedBalanceCny) !== null
  const hasRawWallet = Boolean(billing?.billingSnapshot?.wallet || entitlements?.billingSnapshot?.wallet)
  if (toNum(billing?.sharedBalanceCny) !== null) cfg.usage.sharedBalanceCny = Number(billing.sharedBalanceCny).toFixed(2)
  else if (toNum(activeAccount?.balanceCredits) !== null) cfg.usage.sharedBalanceCny = formatCnyFromCredits(activeAccount.balanceCredits, cpy)
  else if (toNum(billing?.balanceCredits) !== null) cfg.usage.sharedBalanceCny = formatCnyFromCredits(billing.balanceCredits, cpy)
  else if (toNum(snap?.wallet?.effectiveTotalBalancePoints) !== null && (hasRawWallet || !hasUsageBal)) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(snap.wallet.effectiveTotalBalancePoints, cpy)
  }

  if (Array.isArray(billing?.projectUsage)) cfg.projectUsage = normalizeProjectUsageRows(billing.projectUsage)
  const hydratedLaneQuota = normalizeLaneQuotaFromApi(billing)
  if (hydratedLaneQuota) cfg.laneQuota = hydratedLaneQuota
  const storedFallback = readStoredAutoFallback(storage)
  if (cfg.monthlyPassOnly) cfg.autoBalanceFallback = false
  else if (typeof billing?.autoBalanceFallback === 'boolean') cfg.autoBalanceFallback = billing.autoBalanceFallback
  else if (storedFallback !== null) cfg.autoBalanceFallback = storedFallback
  if (billing?.billingCycle === 'annual' || billing?.billingCycle === 'monthly') cfg.billingCycle = billing.billingCycle
  return cfg
}

export function getActiveTier(config) {
  const tiers = Array.isArray(config?.tiers) ? config.tiers : DEFAULT_ENTITLEMENT_CONFIG.tiers
  const hit = tiers.find((t) => t.id === config?.currentTierId) || tiers[0]
  if (hit) return hit
  return {
    id: String(config?.currentTierId || 'free'),
    name: String(config?.billingSnapshot?.activePlan?.planLabel || config?.billingSnapshot?.entitlements?.planName || '当前方案'),
    swarmEnabled: false,
    monthlyQuota: Math.max(0, Number(config?.usage?.limit || 0)),
    entitlements: [],
  }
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
  const tiers = Array.isArray(config.tiers) ? config.tiers : []
  const head = h('div', { class: 'v5x-ledger-title-wrap' }, [
    h('h2', { class: 'v5x-ledger-h2', text: '套餐档位与协同权益' }, [], d),
    h('span', { class: 'v5x-ledger-meta', text: config.monthlyPassOnly ? '月卡与免费体验额度独立核算 · 绝不扣除按量钱包' : '应用权益与 AgentRouter 统一余额解耦，随时平滑升级' }, [], d),
  ], d)

  if (tiers.length === 0) {
    const emptyLink = config.storeCheckout?.checkoutUrl
      ? buildExternalCheckoutLink(d, {
          href: config.storeCheckout.checkoutUrl,
          className: 'v5x-tier-cta is-solid',
          testId: 'v5x-store-empty-catalog-cta',
          text: '前往商店选购套餐 ↗',
        })
      : null
    return h('section', { class: 'v5x-tiers-section', 'aria-label': '套餐方案对比' }, [
      head,
      h('div', { class: 'v5x-tier-card', dataset: { testid: 'v5x-store-empty-catalog' } }, [
        h('p', { class: 'v5x-tier-desc', text: '当前套餐由 AgentRouter 商店实时提供，请前往查看在售方案。' }, [], d),
        ...(emptyLink ? [emptyLink] : []),
      ], d),
    ], d)
  }

  const currentIdx = tiers.findIndex((t) => t.id === config.currentTierId)
  const useStoreDirect = shouldUseStoreCheckout(config) && !config.localPaymentAvailable
  const tierCards = tiers.map((t, idx) => {
    const isCur = t.id === config.currentTierId
    const isHighlighted = !isCur && Boolean(highlightTierId) && t.id === highlightTierId
    const isBusy = busyTierId === t.id
    const showAnnual = isAnnual && Number.isFinite(t.annualPrice)
    const price = showAnnual ? t.annualPrice : t.monthlyPrice
    const isUpgrade = currentIdx < 0 || idx > currentIdx
    const ctaClass = isCur ? 'is-current-btn' : (isHighlighted || (isUpgrade && (idx === tiers.length - 1 || t.highlight))) ? 'is-solid' : 'is-outline'
    const baseName = t.name.split(' · ')[0]
    const ctaLabel = isBusy ? '处理中…' : isCur ? '当前使用中' : isUpgrade ? `升级至${baseName}` : `切换至${baseName}`
    const directHref = !isCur && useStoreDirect ? buildTierStoreCheckoutUrl(config, t.offerId || t.id) : ''

    const ctaEl = directHref
      ? buildExternalCheckoutLink(d, { href: directHref, className: `v5x-tier-cta ${ctaClass}`, testId: `v5x-store-tier-cta-${t.id}`, dataset: { selectTier: t.id }, text: `${ctaLabel} ↗` })
      : h('button', { type: 'button', class: `v5x-tier-cta ${ctaClass}`, disabled: isCur || Boolean(busyTierId), dataset: { selectTier: t.id }, text: ctaLabel, on: { click: () => void onSelectTier(t) } }, [], d)

    return h('div', { class: `v5x-tier-card${isCur ? ' is-current' : ''}${isHighlighted ? ' is-highlighted' : ''}`, dataset: { tierId: t.id, ...(isHighlighted ? { highlighted: 'true' } : {}) } }, [
      h('div', { class: 'v5x-tier-head' }, [
        h('span', { class: 'v5x-tier-name', text: t.name }, [], d),
        h('span', { class: `v5x-tier-pill${isCur ? '' : ' is-subtle'}`, text: isCur ? '当前方案' : t.badge }, [], d),
      ], d),
      ...(t.desc ? [h('p', { class: 'v5x-tier-desc', text: t.desc }, [], d)] : []),
      ...(t.hasPrice !== false ? [h('div', { class: 'v5x-tier-price-row' }, [
        h('span', { class: 'v5x-tier-cur', text: '¥' }, [], d),
        h('span', { class: 'v5x-tier-price', text: String(price) }, [], d),
        h('span', { class: 'v5x-tier-unit', text: `${t.cycleLabel || '/ 月'}${showAnnual ? ' · 按年计费' : ''}` }, [], d),
      ], d)] : []),
      ...(t.entitlements.length > 0 ? [h('ul', { class: 'v5x-tier-list' }, t.entitlements.map((it) => buildEntitlementItemNode(d, it)), d)] : []),
      ctaEl,
    ], d)
  })

  return h('section', { class: 'v5x-tiers-section', 'aria-label': '套餐方案对比' }, [head, h('div', { class: 'v5x-tier-grid' }, tierCards, d)], d)
}

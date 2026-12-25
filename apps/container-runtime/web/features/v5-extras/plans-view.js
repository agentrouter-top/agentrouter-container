// Modular Plans, Monthly Tiers & Entitlements Sheet (`套餐与额度`, Addendum C · supp-08).
// Config-driven `ENTITLEMENT_CONFIG` decoupling app-level monthly tiers from unified AgentRouter credits.
// Hydrates cleanly from real billing/entitlement APIs with graceful fallback to Basic tier.
// Pure porcelain surfaces: zero blur filters, zero native dialogs, pure DOM builders only.

import {
  fetchBillingAndEntitlementsSnapshot,
  persistAutoBalanceFallback,
  readStoredAutoFallback,
  subscribeMonthlyTier,
} from './api-extras.js'
import { clearEl, dispatchWindowEvent, h, resolveDoc, resolveWin } from './dom-utils.js'

export const DEFAULT_ENTITLEMENT_CONFIG = Object.freeze({
  appName: '序章',
  billingHost: 'AgentRouter',
  currentTierId: 'basic',
  billingCycle: 'monthly', // 'monthly' | 'annual'
  autoBalanceFallback: true,
  usage: {
    used: 0,
    limit: 6000,
    renewDate: '',
    sharedBalanceCny: '0.00',
  },
  tiers: [
    {
      id: 'basic',
      name: '基础版',
      badge: '个人单兵',
      desc: '适合个人独立起草文书与日常资料整理，单主 Agent 深度协作。',
      monthlyPrice: 99,
      annualPrice: 82,
      monthlyQuota: 6000,
      swarmEnabled: false,
      entitlements: [
        { lead: '6,000', text: ' 月度协同额度', ok: true },
        { text: '单主 Agent 深度撰稿与校核', ok: true },
        { text: '独立工程仓库 · 个人空间 10 GB', ok: true },
        { text: '标准 A4 / 多格式预览与版本留痕', ok: true },
        { text: 'Swarm 专家团多角色并行协同', ok: false },
      ],
    },
    {
      id: 'pro',
      name: '专业协同版 · Pro',
      badge: '推荐协同',
      desc: '解锁 Swarm 专家团并行分工，面向标书、可研与复杂长文书交付。',
      monthlyPrice: 299,
      annualPrice: 249,
      monthlyQuota: 25000,
      swarmEnabled: true,
      highlight: true,
      entitlements: [
        { lead: '25,000', text: ' 月度协同额度', ok: true, accent: true },
        { prefix: '解锁 ', lead: 'Swarm 专家团', text: '（12 并发）', ok: true, accent: true },
        { text: '独立工程仓库 · 个人空间 100 GB', ok: true },
        { text: '定时巡检 Cron 与跨项目异步提醒', ok: true },
        { text: '支持 AgentRouter 余额平滑续接', ok: true },
      ],
    },
    {
      id: 'enterprise',
      name: '企业尊享版',
      badge: '高阶团队',
      desc: '面向高并发项目制团队，提供独立容器隔离、大额配额与审计归档。',
      monthlyPrice: 980,
      annualPrice: 820,
      monthlyQuota: 100000,
      swarmEnabled: true,
      entitlements: [
        { lead: '100,000', text: ' 月度协同额度', ok: true },
        { text: 'Swarm 专家团优先并发算力通道', ok: true },
        { text: '团队共享知识库与全链路审计', ok: true },
        { text: '独立容器隔离与自定义模型路由', ok: true },
        { text: '专属架构支持与企业级发票对公', ok: true },
      ],
    },
  ],
})

export function cloneEntitlementConfig(base = DEFAULT_ENTITLEMENT_CONFIG) {
  return {
    appName: String(base?.appName || '序章'),
    billingHost: String(base?.billingHost || 'AgentRouter'),
    currentTierId: String(base?.currentTierId || 'basic'),
    billingCycle: base?.billingCycle === 'annual' ? 'annual' : 'monthly',
    autoBalanceFallback: Boolean(base?.autoBalanceFallback ?? true),
    usage: {
      used: Math.max(0, Number(base?.usage?.used || 0)),
      limit: Math.max(1, Number(base?.usage?.limit || 6000)),
      renewDate: String(base?.usage?.renewDate || ''),
      sharedBalanceCny: String(base?.usage?.sharedBalanceCny ?? '0.00'),
    },
    tiers: (Array.isArray(base?.tiers) && base.tiers.length > 0
      ? base.tiers
      : DEFAULT_ENTITLEMENT_CONFIG.tiers
    ).map((t) => ({
      ...t,
      entitlements: Array.isArray(t.entitlements) ? t.entitlements.map((e) => ({ ...e })) : [],
    })),
  }
}

function inferTierIdFromPlan(planId, tiers, swarmAllowed) {
  const raw = String(planId || '').toLowerCase()
  if (raw) {
    const exact = tiers.find((t) => t.id.toLowerCase() === raw)
    if (exact) return exact.id
    if (raw.includes('ent') || raw.includes('team') || raw.includes('org')) {
      return tiers.find((t) => t.id === 'enterprise')?.id || tiers[tiers.length - 1].id
    }
    if (raw.includes('pro') || raw.includes('swarm') || raw.includes('plus')) {
      return tiers.find((t) => t.id === 'pro')?.id || tiers[1]?.id || tiers[0].id
    }
    if (raw.includes('basic') || raw.includes('free') || raw.includes('starter')) {
      return tiers.find((t) => t.id === 'basic')?.id || tiers[0].id
    }
  }
  if (swarmAllowed) {
    return tiers.find((t) => t.swarmEnabled)?.id || tiers[0].id
  }
  return tiers[0].id
}

function formatCnyFromCredits(credits, creditsPerYuan = 100) {
  const n = Number(credits)
  if (!Number.isFinite(n)) return '0.00'
  const cpy = Number(creditsPerYuan) > 0 ? Number(creditsPerYuan) : 100
  return Math.max(0, n / cpy).toFixed(2)
}

function normalizeServerTiers(serverPlans, fallbackTiers, creditsPerYuan = 100) {
  if (!Array.isArray(serverPlans) || serverPlans.length === 0) return fallbackTiers
  // Only replace default tiers when the server supplies a full multi-tier catalog (>= 3 plans)
  if (serverPlans.length < 3) return fallbackTiers
  return serverPlans.slice(0, 3).map((plan, idx) => {
    const fb = fallbackTiers[idx] || fallbackTiers[0]
    const monthlyPrice = Number.isFinite(Number(plan.monthlyPrice))
      ? Number(plan.monthlyPrice)
      : Number.isFinite(Number(plan.priceCredits))
        ? Math.round(Number(plan.priceCredits) / creditsPerYuan)
        : fb.monthlyPrice
    const annualPrice = Number.isFinite(Number(plan.annualPrice))
      ? Number(plan.annualPrice)
      : Math.round(monthlyPrice * 0.83)
    const modes = plan.entitlements?.collaborationModes
    const swarmEnabled = Array.isArray(modes) ? modes.includes('swarm') : Boolean(fb.swarmEnabled)
    const highlights = Array.isArray(plan.featureHighlights) && plan.featureHighlights.length > 0
      ? plan.featureHighlights.map((text) => ({ text: String(text), ok: true }))
      : fb.entitlements
    return {
      id: String(plan.id || fb.id),
      name: String(plan.label || plan.name || fb.name),
      badge: String(plan.badge || fb.badge),
      desc: String(plan.summary || plan.desc || fb.desc),
      monthlyPrice,
      annualPrice,
      monthlyQuota: Number(plan.monthlyTokens || plan.monthlyQuota || fb.monthlyQuota || 6000),
      swarmEnabled,
      highlight: Boolean(plan.highlight ?? idx === 1),
      entitlements: highlights,
    }
  })
}

/**
 * Hydrates `EntitlementConfig` cleanly from `/billing/me` (or `/billing/summary`)
 * + `/entitlements` (or `/billing/plans`). Falls back cleanly to Basic tier if fields are absent.
 */
export function hydrateEntitlementConfigFromApi(
  { billing = null, entitlements = null, baseConfig = DEFAULT_ENTITLEMENT_CONFIG, storage = null } = {},
) {
  const cfg = cloneEntitlementConfig(baseConfig)
  const cpy = Number(billing?.creditsPerYuan || entitlements?.creditsPerYuan || 100) || 100

  const serverPlans =
    (Array.isArray(billing?.tiers) && billing.tiers) ||
    (Array.isArray(billing?.monthlyPlans) && billing.monthlyPlans) ||
    (Array.isArray(entitlements?.plans) && entitlements.plans) ||
    []
  cfg.tiers = normalizeServerTiers(serverPlans, cfg.tiers, cpy)

  const resolvedEnt =
    entitlements?.entitlements ||
    billing?.entitlements ||
    entitlements ||
    null
  const entValues = resolvedEnt?.values || resolvedEnt || {}
  const collabModes = Array.isArray(entValues?.collaborationModes)
    ? entValues.collaborationModes
    : []
  const swarmAllowed =
    Boolean(resolvedEnt?.isOperator) ||
    Boolean(entValues?.swarmEnabled) ||
    collabModes.includes('swarm')

  const activeAccount = billing?.activeAccount || null
  const activeSub = activeAccount?.activeSubscription || billing?.activeSubscription || null
  const serverTierId =
    billing?.currentTierId ||
    billing?.planId ||
    activeSub?.planId ||
    resolvedEnt?.planId ||
    null

  cfg.currentTierId = inferTierIdFromPlan(serverTierId, cfg.tiers, swarmAllowed)
  const activeTier = cfg.tiers.find((t) => t.id === cfg.currentTierId) || cfg.tiers[0]
  if (activeTier && swarmAllowed) {
    activeTier.swarmEnabled = true
  }

  // Usage hydration
  if (billing?.usage && typeof billing.usage === 'object') {
    const u = billing.usage
    cfg.usage.used = Math.max(0, Number(u.used ?? 0))
    cfg.usage.limit = Math.max(1, Number(u.limit ?? activeTier?.monthlyQuota ?? 6000))
    cfg.usage.renewDate = String(u.renewDate || '')
    if (u.sharedBalanceCny !== undefined && u.sharedBalanceCny !== null) {
      cfg.usage.sharedBalanceCny = Number(u.sharedBalanceCny).toFixed(2)
    }
  } else if (activeSub && Number(activeSub.monthlyTokensIncluded || 0) > 0) {
    const limit = Number(activeSub.monthlyTokensIncluded)
    const remaining = Math.max(0, Number(activeSub.monthlyTokensRemaining ?? limit))
    cfg.usage.limit = limit
    cfg.usage.used = Math.max(0, limit - remaining)
    cfg.usage.renewDate = activeSub.currentPeriodEnd
      ? String(activeSub.currentPeriodEnd).slice(0, 10)
      : ''
  } else {
    cfg.usage.limit = Math.max(1, Number(activeTier?.monthlyQuota || 6000))
    cfg.usage.used = Math.max(0, Number(billing?.usedQuota || 0))
  }

  // Unified AgentRouter shared credit balance
  if (billing?.sharedBalanceCny !== undefined && billing?.sharedBalanceCny !== null) {
    cfg.usage.sharedBalanceCny = Number(billing.sharedBalanceCny).toFixed(2)
  } else if (activeAccount?.balanceCredits !== undefined) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(activeAccount.balanceCredits, cpy)
  } else if (billing?.balanceCredits !== undefined) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(billing.balanceCredits, cpy)
  }

  // Auto-fallback preference: server value -> localStorage -> default true
  const storedFallback = readStoredAutoFallback(storage)
  if (typeof billing?.autoBalanceFallback === 'boolean') {
    cfg.autoBalanceFallback = billing.autoBalanceFallback
  } else if (storedFallback !== null) {
    cfg.autoBalanceFallback = storedFallback
  }

  if (billing?.billingCycle === 'annual' || billing?.billingCycle === 'monthly') {
    cfg.billingCycle = billing.billingCycle
  }

  return cfg
}

export function getActiveTier(config) {
  const tiers = Array.isArray(config?.tiers) ? config.tiers : DEFAULT_ENTITLEMENT_CONFIG.tiers
  return tiers.find((t) => t.id === config?.currentTierId) || tiers[0]
}

export function createPlansViewController({
  initialConfig = DEFAULT_ENTITLEMENT_CONFIG,
  doc = null,
  win = null,
  storage = null,
  fetchImpl = null,
  onBack = null,
  onConfigChange = null,
  onOpenBillingPortal = null,
  onOpenUsageDetails = null,
  onShowToast = null,
} = {}) {
  let config = cloneEntitlementConfig(initialConfig)
  let hostEl = null
  let busyTierId = null
  let statusNotice = ''
  let statusTone = 'info' // 'info' | 'ok' | 'warn'

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  function emitToast(msg, tone = 'info') {
    statusNotice = msg
    statusTone = tone
    onShowToast?.(msg, tone)
  }

  function notifyConfigUpdated() {
    onConfigChange?.(config)
    const remaining = Math.max(0, config.usage.limit - config.usage.used)
    const remainingPct = config.usage.limit > 0
      ? Math.round((remaining / config.usage.limit) * 1000) / 10
      : 0
    dispatchWindowEvent(
      'xuzhang:quota-status',
      {
        state: remaining <= 0 ? 'exhausted' : remainingPct <= 10 ? 'low' : 'ok',
        used: config.usage.used,
        limit: config.usage.limit,
        remaining,
        remainingPct,
        sharedBalanceCny: config.usage.sharedBalanceCny,
        autoBalanceFallback: config.autoBalanceFallback,
        currentTierId: config.currentTierId,
      },
      getWin(),
    )
  }

  async function hydrateFromServer() {
    const snap = await fetchBillingAndEntitlementsSnapshot({ fetchImpl })
    if (snap.billing || snap.entitlements) {
      config = hydrateEntitlementConfigFromApi({
        billing: snap.billing,
        entitlements: snap.entitlements,
        baseConfig: config,
        storage,
      })
      notifyConfigUpdated()
      if (hostEl) render(hostEl)
    }
    return config
  }

  async function handleSelectTier(tier) {
    if (!tier || tier.id === config.currentTierId || busyTierId) return
    busyTierId = tier.id
    if (hostEl) render(hostEl)
    try {
      await subscribeMonthlyTier(
        { planId: tier.id, billingCycle: config.billingCycle },
        { fetchImpl },
      )
      config.currentTierId = tier.id
      if (Number(tier.monthlyQuota) > 0) {
        config.usage.limit = Number(tier.monthlyQuota)
      }
      emitToast(`已切换至「${tier.name}」，权益已立即生效`, 'ok')
      notifyConfigUpdated()
    } catch (err) {
      if (err?.status === 402 || err?.code === 'insufficient_credits') {
        emitToast(`当前 AgentRouter 余额不足，请先充值后再升级「${tier.name}」`, 'warn')
        onOpenBillingPortal?.({ tierId: tier.id, billingCycle: config.billingCycle })
      } else if (err?.status === 401 || err?.status === 403 || err?.status === 404) {
        emitToast(`已为您准备「${tier.name}」升级方案，请前往 AgentRouter 账单中心确认`, 'info')
        onOpenBillingPortal?.({ tierId: tier.id, billingCycle: config.billingCycle })
      } else {
        emitToast(err?.message || `切换「${tier.name}」失败，请稍后重试`, 'warn')
      }
    } finally {
      busyTierId = null
      if (hostEl) render(hostEl)
    }
  }

  async function handleToggleAutoFallback() {
    config.autoBalanceFallback = !config.autoBalanceFallback
    if (hostEl) render(hostEl)
    await persistAutoBalanceFallback(config.autoBalanceFallback, {
      storage,
      fetchImpl,
    })
    emitToast(
      config.autoBalanceFallback
        ? '已开启 AgentRouter 余额自动续接'
        : '已关闭余额自动续接，额度用尽后将静默暂停',
      'ok',
    )
    notifyConfigUpdated()
  }

  function buildEntitlementItemNode(d, item) {
    const markClass = item.ok
      ? item.accent
        ? 'v5x-tier-mark is-ind'
        : 'v5x-tier-mark'
      : 'v5x-tier-mark is-off'
    const textWrap = h('span', {}, [], d)
    if (item.prefix) textWrap.appendChild(d.createTextNode(String(item.prefix)))
    if (item.lead) textWrap.appendChild(h('strong', { text: String(item.lead) }, [], d))
    if (item.text) textWrap.appendChild(d.createTextNode(String(item.text)))
    return h('li', { class: item.ok ? '' : 'is-muted' }, [
      h('span', { class: markClass, text: item.ok ? '✓' : '—', 'aria-hidden': 'true' }, [], d),
      textWrap,
    ], d)
  }

  function render(targetEl = hostEl) {
    const d = getDoc()
    if (!d || !targetEl) return null
    hostEl = targetEl
    clearEl(targetEl)

    const isAnnual = config.billingCycle === 'annual'
    const activeTier = getActiveTier(config)
    const used = Math.max(0, Number(config.usage.used || 0))
    const limit = Math.max(1, Number(config.usage.limit || 1))
    const pct = Math.min(100, Math.round((used / limit) * 1000) / 10)
    const renewText = config.usage.renewDate
      ? `本月已用 ${pct}% · ${config.usage.renewDate} 自动重置`
      : `本月已用 ${pct}% · 次月 1 日自动重置`

    const headRow = h('div', { class: 'v5x-plans-head-row' }, [
      h('div', {}, [
        h('div', { class: 'v5x-plans-kicker', text: 'PLANS & ENTITLEMENTS · AGENTROUTER UNIFIED BILLING' }, [], d),
        h('h1', { class: 'v5x-plans-h1', text: '套餐与额度' }, [], d),
      ], d),
      h('div', { class: 'v5x-plans-head-r' }, [
        h('div', { class: 'v5x-cycle-seg', role: 'tablist', 'aria-label': '计费周期' }, [
          h('button', {
            id: 'v5x-cycle-monthly',
            type: 'button',
            role: 'tab',
            'aria-selected': String(!isAnnual),
            class: `v5x-cycle-btn${!isAnnual ? ' is-active' : ''}`,
            dataset: { cycle: 'monthly' },
            text: '按月订阅',
            on: {
              click: () => {
                config.billingCycle = 'monthly'
                render(hostEl)
              },
            },
          }, [], d),
          h('button', {
            id: 'v5x-cycle-annual',
            type: 'button',
            role: 'tab',
            'aria-selected': String(isAnnual),
            class: `v5x-cycle-btn${isAnnual ? ' is-active' : ''}`,
            dataset: { cycle: 'annual' },
            on: {
              click: () => {
                config.billingCycle = 'annual'
                render(hostEl)
              },
            },
          }, [
            h('span', { text: '按年订阅' }, [], d),
            h('span', { class: 'v5x-cycle-save', text: '省 17%' }, [], d),
          ], d),
        ], d),
        h('button', {
          id: 'v5x-plans-back',
          type: 'button',
          class: 'v5x-whisper-back',
          text: '← 返回文档',
          on: { click: () => onBack?.() },
        }, [], d),
      ], d),
    ], d)

    const quotaRibbon = h('section', { class: 'v5x-quota-ribbon', 'aria-label': '当前套餐与共享余额' }, [
      h('div', { class: 'v5x-qr-col' }, [
        h('div', { class: 'v5x-qr-top' }, [
          h('span', { class: 'v5x-qr-label' }, [
            h('span', { text: activeTier.name }, [], d),
            h('span', {
              class: `v5x-qr-tier-tag${activeTier.swarmEnabled ? '' : ' is-basic'}`,
              text: activeTier.swarmEnabled ? '专家团已解锁' : '单 Agent 协作',
            }, [], d),
          ], d),
          h('span', {
            id: 'v5x-qr-usage-num',
            class: 'v5x-qr-num',
            text: `${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}`,
          }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-bar-bg' }, [
          h('div', {
            id: 'v5x-qr-bar-fill',
            class: 'v5x-qr-bar-fill',
            style: { width: `${pct}%` },
          }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-foot' }, [
          h('span', { class: 'v5x-mono', text: renewText }, [], d),
          h('button', {
            type: 'button',
            class: 'v5x-qr-link',
            text: '消耗明细 ↗',
            on: { click: () => onOpenUsageDetails?.(config) },
          }, [], d),
        ], d),
      ], d),
      h('div', { class: 'v5x-qr-vsep', 'aria-hidden': 'true' }, [], d),
      h('div', { class: 'v5x-qr-col' }, [
        h('div', { class: 'v5x-qr-top' }, [
          h('span', { class: 'v5x-qr-label', text: `${config.billingHost} 统一余额` }, [], d),
          h('span', {
            id: 'v5x-qr-shared-balance',
            class: 'v5x-qr-bal-val',
            text: `¥ ${config.usage.sharedBalanceCny}`,
          }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-foot v5x-qr-foot-bal' }, [
          h('span', { text: '全平台跨应用共享 · 额度耗尽可无缝续接' }, [], d),
          h('button', {
            type: 'button',
            class: 'v5x-qr-link',
            text: '账单与充值 ↗',
            on: { click: () => onOpenBillingPortal?.({ tab: 'wallet' }) },
          }, [], d),
        ], d),
      ], d),
    ], d)

    const currentIdx = config.tiers.findIndex((t) => t.id === config.currentTierId)
    const tierCards = config.tiers.map((t, idx) => {
      const isCur = t.id === config.currentTierId
      const isBusy = busyTierId === t.id
      const price = isAnnual ? t.annualPrice : t.monthlyPrice
      const isUpgrade = idx > currentIdx
      const ctaClass = isCur
        ? 'is-current-btn'
        : isUpgrade && idx === config.tiers.length - 1
          ? 'is-solid'
          : isUpgrade && t.highlight
            ? 'is-solid'
            : 'is-outline'
      const ctaLabel = isBusy
        ? '处理中…'
        : isCur
          ? '当前使用中'
          : isUpgrade
            ? `升级至${t.name.split(' · ')[0]}`
            : `切换至${t.name.split(' · ')[0]}`

      return h('div', {
        class: `v5x-tier-card${isCur ? ' is-current' : ''}`,
        dataset: { tierId: t.id },
      }, [
        h('div', { class: 'v5x-tier-head' }, [
          h('span', { class: 'v5x-tier-name', text: t.name }, [], d),
          h('span', {
            class: `v5x-tier-pill${isCur ? '' : ' is-subtle'}`,
            text: isCur ? '当前方案' : t.badge,
          }, [], d),
        ], d),
        h('p', { class: 'v5x-tier-desc', text: t.desc }, [], d),
        h('div', { class: 'v5x-tier-price-row' }, [
          h('span', { class: 'v5x-tier-cur', text: '¥' }, [], d),
          h('span', { class: 'v5x-tier-price', text: String(price) }, [], d),
          h('span', {
            class: 'v5x-tier-unit',
            text: `/ 月${isAnnual ? ' · 按年计费' : ''}`,
          }, [], d),
        ], d),
        h('ul', { class: 'v5x-tier-list' }, t.entitlements.map((it) => buildEntitlementItemNode(d, it)), d),
        h('button', {
          type: 'button',
          class: `v5x-tier-cta ${ctaClass}`,
          disabled: isCur || Boolean(busyTierId),
          dataset: { selectTier: t.id },
          text: ctaLabel,
          on: { click: () => void handleSelectTier(t) },
        }, [], d),
      ], d)
    })

    const footRow = h('div', { class: 'v5x-plans-foot-row' }, [
      h('div', { class: 'v5x-pf-copy' }, [
        h('span', { class: 'v5x-pf-title', text: `额度用尽时自动使用 ${config.billingHost} 余额续接` }, [], d),
        h('span', {
          class: 'v5x-pf-sub',
          text: '开启后，长文书校核与多 Agent 协作不会在月度额度耗尽时中断，按量从共享余额平滑扣减。',
        }, [], d),
      ], d),
      h('button', {
        id: 'v5x-btn-toggle-fallback',
        type: 'button',
        role: 'switch',
        'aria-checked': String(config.autoBalanceFallback),
        'aria-label': '开启余额自动续接',
        class: `v5x-calm-switch${config.autoBalanceFallback ? ' is-on' : ''}`,
        on: { click: () => void handleToggleAutoFallback() },
      }, [], d),
    ], d)

    const children = [
      headRow,
      quotaRibbon,
      h('section', { class: 'v5x-tier-grid', 'aria-label': '三档方案对比' }, tierCards, d),
      footRow,
    ]
    if (statusNotice) {
      children.push(
        h('div', {
          class: `v5x-plans-notice is-${statusTone}`,
          role: 'status',
          text: statusNotice,
        }, [], d),
      )
    }

    const desk = h('div', { class: 'v5x-desk-scroll' }, [
      h('article', {
        id: 'v5x-plans-sheet',
        class: 'v5x-plans-sheet',
        'aria-label': '套餐与额度',
      }, children, d),
    ], d)

    targetEl.appendChild(desk)
    return desk
  }

  return {
    render,
    hydrateFromServer,
    getConfig: () => cloneEntitlementConfig(config),
    setConfig: (patch) => {
      config = cloneEntitlementConfig({
        ...config,
        ...(patch || {}),
        usage: { ...config.usage, ...(patch?.usage || {}) },
        tiers: Array.isArray(patch?.tiers) ? patch.tiers : config.tiers,
      })
      if (hostEl) render(hostEl)
      notifyConfigUpdated()
      return config
    },
    setBillingCycle: (cycle) => {
      config.billingCycle = cycle === 'annual' ? 'annual' : 'monthly'
      if (hostEl) render(hostEl)
    },
    toggleAutoBalanceFallback: handleToggleAutoFallback,
  }
}

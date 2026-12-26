// Fixed-Geometry 880x640 Independent Centered Billing & Transparent Per-Project Usage Modal (`套餐与透明用量`).
// Strictly Δ0px outer frame (`width: min(880px, 92vw); height: min(640px, 84vh)`) with fixed header,
// internal scrollable body, and fixed footer. Never mixes into the left file tree or replaces center document canvas.
// Pure solid porcelain surfaces: zero blur filters, zero native dialogs, pure safe DOM builders only.

import {
  fetchBillingAndEntitlementsSnapshot,
  persistAutoBalanceFallback,
  readStoredAutoFallback,
  subscribeMonthlyTier,
} from './api-extras.js'
import { clearEl, dispatchWindowEvent, h, resolveDoc, resolveWin, svgEl } from './dom-utils.js'
import {
  buildDualPoolCardNode,
  buildProjectCsvWithLanes,
  buildProjectLaneSplitNode,
  cloneLaneQuota,
  normalizeLaneQuotaFromApi,
  normalizeUsageByLane,
} from './dual-pool-meter.js'

export const DEFAULT_ENTITLEMENT_CONFIG = Object.freeze({
  appName: '序章',
  billingHost: 'AgentRouter',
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
        { text: 'Swarm 专家团优先并发算力通道', ok: true },
        { text: '团队共享知识库与全链路审计', ok: true },
        { text: '独立容器隔离与自定义模型路由', ok: true },
        { text: '专属架构支持与企业级发票对公', ok: true },
      ],
    },
  ],
})

const STATUS_LABELS_ZH = Object.freeze({
  open: '进行中', in_progress: '协作中', awaiting_customer: '待确认',
  delivered: '已交付', completed: '已完成', archived: '已归档', cancelled: '已取消',
})

function normalizeProjectUsageRows(rows) {
  if (!Array.isArray(rows)) return []
  return rows
    .filter((r) => r && typeof r === 'object' && r.projectId)
    .map((r) => ({
      projectId: String(r.projectId),
      title: String(r.title || '未命名工程'),
      status: String(r.status || 'open'),
      turnCount: Math.max(0, Number(r.turnCount ?? 0) || 0),
      inputTokens: Math.max(0, Number(r.inputTokens ?? 0) || 0),
      cacheReadTokens: Math.max(0, Number(r.cacheReadTokens ?? 0) || 0),
      outputTokens: Math.max(0, Number(r.outputTokens ?? 0) || 0),
      billableTokens: Math.max(0, Number(r.billableTokens ?? 0) || 0),
      chargedCredits: Math.max(0, Number(r.chargedCredits ?? 0) || 0),
      frontdeskBillableTokens: Math.max(0, Number(r.frontdeskBillableTokens ?? 0) || 0),
      workerBillableTokens: Math.max(0, Number(r.workerBillableTokens ?? 0) || 0),
      frontdeskCreditsCharged: Math.max(0, Number(r.frontdeskCreditsCharged ?? 0) || 0),
      workerCreditsCharged: Math.max(0, Number(r.workerCreditsCharged ?? 0) || 0),
      workerArrearsCredits: Math.max(0, Number(r.workerArrearsCredits ?? 0) || 0),
      workerQuotaState: String(r.workerQuotaState || 'available'),
      usageByLane: normalizeUsageByLane(r.usageByLane),
      updatedAt: String(r.updatedAt || ''),
    }))
}

export function cloneEntitlementConfig(base = DEFAULT_ENTITLEMENT_CONFIG) {
  const tiers = Array.isArray(base?.tiers) && base.tiers.length > 0 ? base.tiers : DEFAULT_ENTITLEMENT_CONFIG.tiers
  return {
    appName: String(base?.appName || '序章'),
    billingHost: String(base?.billingHost || 'AgentRouter'),
    creditsPerYuan: Math.max(1, Number(base?.creditsPerYuan || 100) || 100),
    currentTierId: String(base?.currentTierId || 'basic'),
    billingCycle: base?.billingCycle === 'annual' ? 'annual' : 'monthly',
    autoBalanceFallback: Boolean(base?.autoBalanceFallback ?? true),
    usage: {
      used: Math.max(0, Number(base?.usage?.used || 0)),
      limit: Math.max(1, Number(base?.usage?.limit || 6000)),
      renewDate: String(base?.usage?.renewDate || ''),
      sharedBalanceCny: String(base?.usage?.sharedBalanceCny ?? '0.00'),
    },
    projectUsage: normalizeProjectUsageRows(base?.projectUsage),
    laneQuota: cloneLaneQuota(base?.laneQuota),
    tiers: tiers.map((t) => ({
      ...t, entitlements: Array.isArray(t.entitlements) ? t.entitlements.map((e) => ({ ...e })) : [],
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
  return swarmAllowed ? tiers.find((t) => t.swarmEnabled)?.id || tiers[0].id : tiers[0].id
}

function formatCnyFromCredits(credits, creditsPerYuan = 100) {
  const n = Number(credits)
  return Number.isFinite(n) ? Math.max(0, n / (Number(creditsPerYuan) > 0 ? Number(creditsPerYuan) : 100)).toFixed(2) : '0.00'
}
function formatTokensCompact(n) {
  const v = Math.max(0, Number(n || 0))
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`
  return v >= 1_000 ? `${(v / 1_000).toFixed(2)}K` : v.toLocaleString('en-US')
}
function formatUpdatedShort(iso) {
  if (!iso) return '—'
  const s = String(iso)
  return s.length >= 16 ? `${s.slice(5, 10)} ${s.slice(11, 16)}` : s.slice(0, 10)
}
function formatCycleTag(renewDate) {
  if (renewDate && renewDate.length >= 7) return `${renewDate.slice(0, 7)} 计费周期`
  const now = new Date()
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')} 计费周期`
}
function computeCacheHitPct(inputTokens, cacheReadTokens) {
  const denom = Math.max(0, inputTokens) + Math.max(0, cacheReadTokens)
  return denom <= 0 ? 0 : Math.round((Math.max(0, cacheReadTokens) / denom) * 100)
}
function sanitizeCsvCell(val) {
  const raw = String(val ?? '')
  return `"${(/^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw).replace(/"/g, '""')}"`
}

function createLedgerChevronSvg(docOverride) {
  return svgEl('svg', {
    width: '11', height: '11', viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [svgEl('path', { d: 'M4.2 2.5 7.8 6l-3.6 3.5' }, [], docOverride)], docOverride)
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

/**
 * Hydrates `EntitlementConfig` (including per-project transparent usage ledger rows)
 * cleanly from `/billing/me` (or `/billing/summary`) + `/entitlements` (or `/billing/plans`).
 */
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
  const serverTierId = billing?.currentTierId || billing?.planId || activeSub?.planId || resolvedEnt?.planId || null

  cfg.currentTierId = inferTierIdFromPlan(serverTierId, cfg.tiers, swarmAllowed)
  const activeTier = cfg.tiers.find((t) => t.id === cfg.currentTierId) || cfg.tiers[0]
  if (activeTier && swarmAllowed) activeTier.swarmEnabled = true

  if (billing?.usage && typeof billing.usage === 'object') {
    const u = billing.usage
    cfg.usage.used = Math.max(0, Number(u.used ?? 0))
    cfg.usage.limit = Math.max(1, Number(u.limit ?? activeTier?.monthlyQuota ?? 6000))
    cfg.usage.renewDate = String(u.renewDate || '')
    if (u.sharedBalanceCny !== undefined && u.sharedBalanceCny !== null) {
      cfg.usage.sharedBalanceCny = Number(u.sharedBalanceCny).toFixed(2)
    }
  } else if (activeSub && Number(activeSub.monthlyTokensTotal || 0) > 0) {
    const limit = Number(activeSub.monthlyTokensTotal)
    cfg.usage.limit = limit
    cfg.usage.used = Math.min(limit, Math.max(0, Number(activeSub.monthlyTokensUsed ?? 0)))
    const endIso = activeSub.periodEnd || activeSub.currentPeriodEnd
    cfg.usage.renewDate = endIso ? String(endIso).slice(0, 10) : ''
  } else if (activeSub && Number(activeSub.monthlyTokensIncluded || 0) > 0) {
    const limit = Number(activeSub.monthlyTokensIncluded)
    const remaining = Math.max(0, Number(activeSub.monthlyTokensRemaining ?? limit))
    cfg.usage.limit = limit
    cfg.usage.used = Math.max(0, limit - remaining)
    const endIso = activeSub.currentPeriodEnd || activeSub.periodEnd
    cfg.usage.renewDate = endIso ? String(endIso).slice(0, 10) : ''
  } else {
    cfg.usage.limit = Math.max(1, Number(activeTier?.monthlyQuota || 6000))
    cfg.usage.used = Math.max(0, Number(billing?.usedQuota || 0))
  }

  if (billing?.sharedBalanceCny !== undefined && billing?.sharedBalanceCny !== null) {
    cfg.usage.sharedBalanceCny = Number(billing.sharedBalanceCny).toFixed(2)
  } else if (activeAccount?.balanceCredits !== undefined) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(activeAccount.balanceCredits, cpy)
  } else if (billing?.balanceCredits !== undefined) {
    cfg.usage.sharedBalanceCny = formatCnyFromCredits(billing.balanceCredits, cpy)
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
  let scrimEl = null
  let busyTierId = null
  let statusNotice = ''
  let statusTone = 'info'
  let ledgerFilter = 'all'
  let showTokenSplit = true
  const expandedProjects = new Set()
  let keydownBoundTarget = null

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  function emitToast(msg, tone = 'info') {
    statusNotice = msg
    statusTone = tone
    onShowToast?.(msg, tone)
  }

  function detachKeydown() {
    if (keydownBoundTarget) {
      keydownBoundTarget.removeEventListener?.('keydown', handleKeydown)
      keydownBoundTarget = null
    }
  }

  function attachKeydown() {
    const target = getDoc() || getWin()
    if (!target || typeof target.addEventListener !== 'function' || keydownBoundTarget === target) return
    detachKeydown()
    target.addEventListener('keydown', handleKeydown)
    keydownBoundTarget = target
  }

  function closeModal() {
    detachKeydown()
    if (typeof onBack === 'function') {
      onBack()
      scrimEl = null
      return
    }
    if (scrimEl) {
      scrimEl.remove?.()
      scrimEl = null
    } else if (hostEl) {
      clearEl(hostEl)
    }
  }

  function handleKeydown(e) {
    if (!scrimEl || !scrimEl.parentNode) { detachKeydown(); return }
    if (e?.key === 'Escape') {
      e.preventDefault?.()
      e.stopPropagation?.()
      closeModal()
    }
  }

  function notifyConfigUpdated() {
    onConfigChange?.(config)
    const remaining = Math.max(0, config.usage.limit - config.usage.used)
    const remainingPct = config.usage.limit > 0 ? Math.round((remaining / config.usage.limit) * 1000) / 10 : 0
    const lqState = config.laneQuota?.enabled ? config.laneQuota.workerQuotaState : null
    dispatchWindowEvent('xuzhang:quota-status', {
      state: lqState === 'reserve_only' ? 'reserve_only' : remaining <= 0 ? 'exhausted' : remainingPct <= 10 ? 'low' : 'ok',
      used: config.usage.used, limit: config.usage.limit, remaining, remainingPct,
      sharedBalanceCny: config.usage.sharedBalanceCny,
      autoBalanceFallback: config.autoBalanceFallback,
      currentTierId: config.currentTierId,
      workerQuotaState: lqState,
      laneQuota: config.laneQuota,
    }, getWin())
  }

  async function hydrateFromServer(hydrateOpts = {}) {
    const snap = await fetchBillingAndEntitlementsSnapshot({
      fetchImpl,
      cachedBilling: hydrateOpts?.cachedBilling || null,
      skipPlansFetch: Boolean(hydrateOpts?.skipPlansFetch),
    })
    const effectiveEntitlements = snap.entitlements || hydrateOpts?.cachedEntitlements || null
    if (snap.billing || effectiveEntitlements) {
      config = hydrateEntitlementConfigFromApi({
        billing: snap.billing, entitlements: effectiveEntitlements, baseConfig: config, storage,
      })
      notifyConfigUpdated()
      if (hostEl && scrimEl && scrimEl.parentNode) render(hostEl)
    }
    return config
  }

  async function handleSelectTier(tier) {
    if (!tier || tier.id === config.currentTierId || busyTierId) return
    busyTierId = tier.id
    if (hostEl) render(hostEl)
    try {
      await subscribeMonthlyTier({ planId: tier.id, billingCycle: config.billingCycle }, { fetchImpl })
      config.currentTierId = tier.id
      if (Number(tier.monthlyQuota) > 0) config.usage.limit = Number(tier.monthlyQuota)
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
    await persistAutoBalanceFallback(config.autoBalanceFallback, { storage, fetchImpl })
    emitToast(
      config.autoBalanceFallback
        ? '已开启 AgentRouter 余额自动续接'
        : '已关闭余额自动续接，额度用尽后将静默暂停',
      'ok',
    )
    notifyConfigUpdated()
  }

  function exportProjectCsv(proj) {
    const cpy = config.creditsPerYuan || 100
    const csv = buildProjectCsvWithLanes(proj, cpy, STATUS_LABELS_ZH[proj.status] || proj.status, sanitizeCsvCell)
    const d = getDoc()
    if (typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && d?.body) {
      try {
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
        const a = h('a', { href: url, download: `usage-${proj.projectId}.csv` }, [], d)
        d.body.appendChild(a)
        a.click?.()
        a.remove?.()
        setTimeout(() => URL.revokeObjectURL(url), 1500)
      } catch { /* non-fatal */ }
    }
    emitToast(`已导出《${proj.title}》透明用量明细 CSV`, 'ok')
    if (hostEl) render(hostEl)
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

  function buildProjectLedgerRow(d, proj, cpy) {
    const isOpen = expandedProjects.has(proj.projectId)
    const rawTotal = proj.inputTokens + proj.cacheReadTokens + proj.outputTokens
    const displayTokens = proj.billableTokens > 0 ? proj.billableTokens : rawTotal
    const cachePct = computeCacheHitPct(proj.inputTokens, proj.cacheReadTokens)
    const statusLabel = STATUS_LABELS_ZH[proj.status] || proj.status
    const splitSummary = showTokenSplit
      ? ` · 输入 ${formatTokensCompact(proj.inputTokens)}（缓存命中 ${formatTokensCompact(proj.cacheReadTokens)} · ${cachePct}%）/ 输出 ${formatTokensCompact(proj.outputTokens)}`
      : ''

    const headBtn = h('button', {
      type: 'button', class: 'v5x-ledger-proj-head', 'aria-expanded': String(isOpen),
      dataset: { toggleProject: proj.projectId },
      on: {
        click: () => {
          if (expandedProjects.has(proj.projectId)) expandedProjects.delete(proj.projectId)
          else expandedProjects.add(proj.projectId)
          if (hostEl) render(hostEl)
        },
      },
    }, [
      h('span', { class: 'v5x-ledger-chev', 'aria-hidden': 'true' }, [createLedgerChevronSvg(d)], d),
      h('div', { class: 'v5x-ledger-pmeta' }, [
        h('div', { class: 'v5x-ledger-pname', text: proj.title }, [], d),
        h('div', { class: 'v5x-ledger-psub', text: `${statusLabel}${splitSummary}` }, [], d),
      ], d),
      h('div', { class: 'v5x-ledger-col-num', text: `${proj.turnCount} 轮` }, [], d),
      h('div', { class: 'v5x-ledger-col-num', text: `${formatTokensCompact(displayTokens)} tokens` }, [], d),
      h('div', { class: 'v5x-ledger-col-cost', text: `¥${formatCnyFromCredits(proj.chargedCredits, cpy)}` }, [], d),
    ], d)

    const children = [headBtn]
    if (isOpen) {
      const shareBase = Math.max(1, rawTotal)
      const breakdownRows = [
        { dot: 'is-in', label: '未命中输入 (Input)', desc: '新上下文与指令输入', tokens: proj.inputTokens, pct: Math.round((proj.inputTokens / shareBase) * 100), note: '100% 计权' },
        { dot: 'is-cache', label: '缓存命中 (Cache Read)', desc: '上下文前缀复用显著降本', tokens: proj.cacheReadTokens, pct: Math.round((proj.cacheReadTokens / shareBase) * 100), note: `命中率 ${cachePct}%` },
        { dot: 'is-out', label: '模型输出 (Output)', desc: '交付成稿、审校与工具输出', tokens: proj.outputTokens, pct: Math.round((proj.outputTokens / shareBase) * 100), note: `${proj.turnCount} 轮协作` },
      ]

      const detailTable = h('table', { class: 'v5x-detail-table' }, [
        h('thead', {}, [h('tr', {}, [
          h('th', { text: '用量组成' }, [], d),
          h('th', { class: 'is-r', text: 'Tokens' }, [], d),
          h('th', { text: '构成占比' }, [], d),
          h('th', { class: 'is-r', text: '计费与说明' }, [], d),
        ], d)], d),
        h('tbody', {}, breakdownRows.map((row) => h('tr', {}, [
          h('td', {}, [
            h('div', { class: 'v5x-detail-name' }, [
              h('span', { class: `v5x-detail-dot ${row.dot}`, 'aria-hidden': 'true' }, [], d),
              h('span', { text: row.label }, [], d),
            ], d),
            h('div', { class: 'v5x-detail-sub', text: row.desc }, [], d),
          ], d),
          h('td', { class: 'is-r v5x-mono', text: row.tokens.toLocaleString('en-US') }, [], d),
          h('td', {}, [h('div', { class: 'v5x-share-bar' }, [
            h('div', { class: 'v5x-share-track' }, [
              h('div', { class: `v5x-share-fill ${row.dot}`, style: { width: `${Math.min(100, row.pct)}%` } }, [], d),
            ], d),
            h('span', { class: 'v5x-share-pct v5x-mono', text: `${row.pct}%` }, [], d),
          ], d)], d),
          h('td', { class: 'is-r v5x-detail-note', text: row.note }, [], d),
        ], d)), d),
      ], d)

      const detailFoot = h('div', { class: 'v5x-ledger-foot' }, [
        h('span', {}, [
          '计费加权 ',
          h('strong', { class: 'v5x-mono', text: `${formatTokensCompact(proj.billableTokens)} tokens` }, [], d),
          ' · 已结算 ',
          h('strong', { class: 'v5x-mono', text: `¥${formatCnyFromCredits(proj.chargedCredits, cpy)}` }, [], d),
          `（${proj.chargedCredits.toLocaleString('en-US')} 积分）· 更新于 ${formatUpdatedShort(proj.updatedAt)}`,
        ], d),
        h('button', {
          type: 'button', class: 'v5x-micro-btn', dataset: { exportProjectCsv: proj.projectId },
          text: '导出明细 CSV', on: { click: () => exportProjectCsv(proj) },
        }, [], d),
      ], d)

      const laneSplitNode = buildProjectLaneSplitNode(d, proj, cpy)
      children.push(
        h('div', { class: 'v5x-ledger-details' }, laneSplitNode ? [laneSplitNode, detailTable, detailFoot] : [detailTable, detailFoot], d),
      )
    }

    return h('div', { class: `v5x-ledger-proj${isOpen ? ' is-open' : ''}`, dataset: { projectUsageId: proj.projectId } }, children, d)
  }

  function render(targetEl = hostEl) {
    const d = getDoc()
    if (!d || !targetEl) return null
    const prevBody = targetEl.querySelector?.('.v5x-bm-body')
    const prevScrollTop = typeof prevBody?.scrollTop === 'number' ? prevBody.scrollTop : 0
    hostEl = targetEl
    clearEl(targetEl)

    const cpy = config.creditsPerYuan || 100
    const isAnnual = config.billingCycle === 'annual'
    const activeTier = getActiveTier(config)
    const used = Math.max(0, Number(config.usage.used || 0))
    const limit = Math.max(1, Number(config.usage.limit || 1))
    const pct = Math.min(100, Math.round((used / limit) * 1000) / 10)
    const remain = Math.max(0, limit - used)
    const remainPct = Math.max(0, Math.min(100, Math.round((remain / limit) * 100)))
    const isZero = remain <= 0
    const isLow = !isZero && remainPct <= 10
    const quotaToneClass = isZero ? ' is-zero' : isLow ? ' is-low' : ''
    const renewText = config.usage.renewDate ? `本月已用 ${pct}% · ${config.usage.renewDate} 重置` : `本月已用 ${pct}% · 次月 1 日自动重置`

    const allProjects = Array.isArray(config.projectUsage) ? config.projectUsage : []
    const activeProjects = allProjects.filter(
      (p) => p.turnCount > 0 || p.billableTokens > 0 || p.inputTokens > 0 || p.outputTokens > 0 || p.chargedCredits > 0,
    )
    const visibleProjects = ledgerFilter === 'active' ? activeProjects : allProjects
    const totals = allProjects.reduce(
      (acc, p) => ({
        turns: acc.turns + p.turnCount, input: acc.input + p.inputTokens,
        cache: acc.cache + p.cacheReadTokens, output: acc.output + p.outputTokens,
      }),
      { turns: 0, input: 0, cache: 0, output: 0 },
    )
    const totalRawTokens = totals.input + totals.cache + totals.output
    const totalCacheHitPct = computeCacheHitPct(totals.input, totals.cache)

    const headRow = h('header', { class: 'v5x-bm-head' }, [
      h('div', { class: 'v5x-bm-head-l' }, [
        h('span', { class: 'v5x-bm-kicker', text: 'PLANS & TRANSPARENT USAGE LEDGER · AGENTROUTER' }, [], d),
        h('div', { class: 'v5x-bm-title-row' }, [
          h('h1', { id: 'v5x-bm-dialog-title', class: 'v5x-bm-h1', text: '套餐与透明用量' }, [], d),
          h('span', { class: 'v5x-bm-cycle-tag', text: formatCycleTag(config.usage.renewDate) }, [], d),
        ], d),
      ], d),
      h('div', { class: 'v5x-bm-head-r' }, [
        h('div', { class: 'v5x-cycle-seg', role: 'tablist', 'aria-label': '计费周期' }, [
          h('button', {
            id: 'v5x-cycle-monthly', type: 'button', role: 'tab', 'aria-selected': String(!isAnnual),
            class: `v5x-cycle-btn${!isAnnual ? ' is-active' : ''}`, dataset: { cycle: 'monthly' }, text: '按月订阅',
            on: { click: () => { config.billingCycle = 'monthly'; render(hostEl) } },
          }, [], d),
          h('button', {
            id: 'v5x-cycle-annual', type: 'button', role: 'tab', 'aria-selected': String(isAnnual),
            class: `v5x-cycle-btn${isAnnual ? ' is-active' : ''}`, dataset: { cycle: 'annual' },
            on: { click: () => { config.billingCycle = 'annual'; render(hostEl) } },
          }, [h('span', { text: '按年订阅' }, [], d), h('span', { class: 'v5x-cycle-save', text: '省 17%' }, [], d)], d),
        ], d),
        h('button', {
          id: 'v5x-plans-back', type: 'button', class: 'v5x-bm-close',
          'aria-label': '关闭套餐与用量弹窗', title: '关闭 (Esc)', text: '×', on: { click: closeModal },
        }, [], d),
      ], d),
    ], d)

    const bodyChildren = []
    const isReserveOnly = Boolean(config.laneQuota?.enabled && config.laneQuota.workerQuotaState === 'reserve_only')
    const showZeroBanner = isZero && !isReserveOnly
    if (showZeroBanner || isReserveOnly || isLow) {
      const reserveMsg = config.laneQuota?.policyMeta?.messages?.workerReserveProtected
      bodyChildren.push(h('div', { id: 'v5x-bm-quota-alert', class: `v5x-bm-alert${showZeroBanner ? ' is-zero' : ' is-low'}`, role: 'status' }, [
        h('span', {}, [
          h('strong', { text: showZeroBanner ? '本月套餐额度已用尽（0%）' : isReserveOnly ? '主顾问保底保护生效' : `剩余额度偏低（${remainPct}%）` }, [], d),
          showZeroBanner
            ? '：历史文件与导出不受影响，可开启余额续接或前往充值。'
            : isReserveOnly
              ? `：${reserveMsg}`
              : `：当前共享余额 ¥${config.usage.sharedBalanceCny}，建议对长对话使用 /compact 压缩上下文。`,
        ], d),
        h('button', {
          type: 'button', class: `v5x-alert-btn${showZeroBanner ? ' is-primary' : ' is-amber'}`,
          text: '账单与充值', on: { click: () => onOpenBillingPortal?.({ tab: 'wallet' }) },
        }, [], d),
      ], d))
    }

    bodyChildren.push(h('section', { class: 'v5x-bm-ribbon', 'aria-label': '当前套餐、统一余额与缓存效率' }, [
      h('div', { class: 'v5x-qr-col' }, [
        h('div', { class: 'v5x-qr-top' }, [
          h('span', { class: 'v5x-qr-label' }, [
            h('span', { text: activeTier.name }, [], d),
            h('span', { class: `v5x-qr-tier-tag${activeTier.swarmEnabled ? '' : ' is-basic'}`, text: activeTier.swarmEnabled ? '专家团已解锁' : '单 Agent 协作' }, [], d),
          ], d),
          h('span', { id: 'v5x-qr-usage-num', class: `v5x-qr-num${quotaToneClass}`, text: `${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}` }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-bar-bg' }, [
          h('div', { id: 'v5x-qr-bar-fill', class: `v5x-qr-bar-fill${quotaToneClass}`, style: { width: `${pct}%` } }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-foot' }, [
          h('span', { class: 'v5x-mono', text: renewText }, [], d),
          h('span', { class: `v5x-mono v5x-qr-rem${quotaToneClass}`, text: `剩余 ${remainPct}%` }, [], d),
        ], d),
      ], d),
      h('div', { class: 'v5x-qr-vsep', 'aria-hidden': 'true' }, [], d),
      h('div', { class: 'v5x-qr-col' }, [
        h('div', { class: 'v5x-qr-top' }, [
          h('span', { class: 'v5x-qr-label', text: `${config.billingHost} 统一余额` }, [], d),
          h('span', { id: 'v5x-qr-shared-balance', class: 'v5x-qr-bal-val', text: `¥ ${config.usage.sharedBalanceCny}` }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-foot' }, [
          h('span', { class: 'v5x-mono', text: `${allProjects.length} 项目 · ${totals.turns} 轮 · ${formatTokensCompact(totalRawTokens)} tokens` }, [], d),
          h('button', { type: 'button', class: 'v5x-qr-link', text: '账单与充值 ↗', on: { click: () => onOpenBillingPortal?.({ tab: 'wallet' }) } }, [], d),
        ], d),
      ], d),
      h('div', { class: 'v5x-qr-vsep', 'aria-hidden': 'true' }, [], d),
      h('div', { class: 'v5x-qr-col' }, [
        h('div', { class: 'v5x-qr-top' }, [
          h('span', { class: 'v5x-qr-label', text: '上下文缓存命中' }, [], d),
          h('span', { id: 'v5x-qr-cache-rate', class: 'v5x-qr-cache-pct v5x-mono', text: `${totalCacheHitPct}%` }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-cache-val' }, [
          h('span', { class: 'v5x-mono v5x-qr-cache-big', text: formatTokensCompact(totals.cache) }, [], d),
          h('span', { class: 'v5x-qr-cache-unit', text: '缓存复用 tokens' }, [], d),
        ], d),
        h('div', { class: 'v5x-qr-foot' }, [
          h('span', { class: 'v5x-mono', text: `输入 ${formatTokensCompact(totals.input)} · 输出 ${formatTokensCompact(totals.output)}` }, [], d),
        ], d),
      ], d),
    ], d))

    const dualPoolCardNode = buildDualPoolCardNode(d, config)
    if (dualPoolCardNode) bodyChildren.push(dualPoolCardNode)

    const ledgerToolbar = h('div', { class: 'v5x-ledger-toolbar' }, [
      h('div', { class: 'v5x-ledger-title-wrap' }, [
        h('h2', { class: 'v5x-ledger-h2', text: '按项目透明账单' }, [], d),
        h('span', { class: 'v5x-ledger-meta', text: '点击项目行展开 Token / 缓存 / 费用明细，外框 0px 跳动' }, [], d),
      ], d),
      h('div', { class: 'v5x-ledger-filters' }, [
        h('button', { type: 'button', class: `v5x-ledger-chip${ledgerFilter === 'all' ? ' is-active' : ''}`, dataset: { ledgerFilter: 'all' }, text: `全部项目 (${allProjects.length})`, on: { click: () => { ledgerFilter = 'all'; render(hostEl) } } }, [], d),
        h('button', { type: 'button', class: `v5x-ledger-chip${ledgerFilter === 'active' ? ' is-active' : ''}`, dataset: { ledgerFilter: 'active' }, text: `含消耗 (${activeProjects.length})`, on: { click: () => { ledgerFilter = 'active'; render(hostEl) } } }, [], d),
        h('button', { id: 'v5x-btn-token-split', type: 'button', class: `v5x-ledger-chip${showTokenSplit ? ' is-active' : ''}`, text: '输入/缓存拆分', on: { click: () => { showTokenSplit = !showTokenSplit; render(hostEl) } } }, [], d),
        h('button', { id: 'v5x-btn-expand-all', type: 'button', class: 'v5x-ledger-chip', text: '全部展开', on: { click: () => { for (const p of visibleProjects) expandedProjects.add(p.projectId); render(hostEl) } } }, [], d),
        h('button', { id: 'v5x-btn-collapse-all', type: 'button', class: 'v5x-ledger-chip', text: '全部收起', on: { click: () => { expandedProjects.clear(); render(hostEl) } } }, [], d),
      ], d),
    ], d)

    const ledgerListNode = visibleProjects.length > 0
      ? h('div', { id: 'v5x-ledger-list', class: 'v5x-ledger-list' }, visibleProjects.map((p) => buildProjectLedgerRow(d, p, cpy)), d)
      : h('div', { id: 'v5x-ledger-empty', class: 'v5x-ledger-empty' }, [
          h('span', { text: '当前计费周期暂无项目消耗记录。开始任意工程协作后，每轮输入、缓存命中与计费明细将在此透明展示。' }, [], d),
        ], d)

    bodyChildren.push(h('section', { class: 'v5x-ledger-section', 'aria-label': '按项目透明用量账单' }, [ledgerToolbar, ledgerListNode], d))

    const currentIdx = config.tiers.findIndex((t) => t.id === config.currentTierId)
    const tierCards = config.tiers.map((t, idx) => {
      const isCur = t.id === config.currentTierId
      const isBusy = busyTierId === t.id
      const price = isAnnual ? t.annualPrice : t.monthlyPrice
      const isUpgrade = idx > currentIdx
      const ctaClass = isCur ? 'is-current-btn' : isUpgrade && (idx === config.tiers.length - 1 || t.highlight) ? 'is-solid' : 'is-outline'
      const ctaLabel = isBusy ? '处理中…' : isCur ? '当前使用中' : isUpgrade ? `升级至${t.name.split(' · ')[0]}` : `切换至${t.name.split(' · ')[0]}`
      return h('div', { class: `v5x-tier-card${isCur ? ' is-current' : ''}`, dataset: { tierId: t.id } }, [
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
        h('button', {
          type: 'button', class: `v5x-tier-cta ${ctaClass}`, disabled: isCur || Boolean(busyTierId),
          dataset: { selectTier: t.id }, text: ctaLabel, on: { click: () => void handleSelectTier(t) },
        }, [], d),
      ], d)
    })

    bodyChildren.push(h('section', { class: 'v5x-tiers-section', 'aria-label': '三档方案对比' }, [
      h('div', { class: 'v5x-ledger-title-wrap' }, [
        h('h2', { class: 'v5x-ledger-h2', text: '套餐档位与协同权益' }, [], d),
        h('span', { class: 'v5x-ledger-meta', text: '应用权益与 AgentRouter 统一余额解耦，随时平滑升级' }, [], d),
      ], d),
      h('div', { class: 'v5x-tier-grid' }, tierCards, d),
    ], d))

    if (statusNotice) bodyChildren.push(h('div', { class: `v5x-plans-notice is-${statusTone}`, role: 'status', text: statusNotice }, [], d))

    const bodyEl = h('div', { class: 'v5x-bm-body' }, bodyChildren, d)
    const footEl = h('footer', { class: 'v5x-bm-foot' }, [
      h('div', { class: 'v5x-bm-foot-l' }, [
        h('button', {
          id: 'v5x-btn-toggle-fallback', type: 'button', role: 'switch',
          'aria-checked': String(config.autoBalanceFallback), 'aria-label': '开启余额自动续接',
          class: `v5x-calm-switch${config.autoBalanceFallback ? ' is-on' : ''}`,
          on: { click: () => void handleToggleAutoFallback() },
        }, [], d),
        h('span', { class: 'v5x-bm-foot-copy', text: `额度用尽时自动使用 ${config.billingHost} 余额续接` }, [], d),
      ], d),
      h('div', { class: 'v5x-bm-foot-r' }, [
        h('button', { type: 'button', class: 'v5x-qr-link', text: '消耗明细 ↗', on: { click: () => onOpenUsageDetails?.(config) } }, [], d),
        h('button', { id: 'v5x-plans-done', type: 'button', class: 'v5x-bm-done-btn', text: '完成并返回工作台', on: { click: closeModal } }, [], d),
      ], d),
    ], d)

    const modalEl = h('section', {
      id: 'v5x-plans-sheet', class: 'v5x-billing-modal v5x-plans-sheet',
      dataset: { fixedGeometry: '880x640' }, 'aria-label': '套餐与透明用量',
      on: { click: (e) => e?.stopPropagation?.() },
    }, [headRow, bodyEl, footEl], d)

    scrimEl = h('div', {
      id: 'v5x-billing-scrim', class: 'v5x-billing-scrim', role: 'dialog',
      'aria-modal': 'true', 'aria-labelledby': 'v5x-bm-dialog-title',
      on: { click: (e) => { if (e?.target === scrimEl) closeModal() } },
    }, [modalEl], d)

    targetEl.appendChild(scrimEl)
    if (prevScrollTop > 0) bodyEl.scrollTop = prevScrollTop
    attachKeydown()
    return scrimEl
  }

  return {
    render,
    close: closeModal,
    destroy: detachKeydown,
    hydrateFromServer,
    getConfig: () => cloneEntitlementConfig(config),
    setConfig: (patch) => {
      config = cloneEntitlementConfig({
        ...config, ...(patch || {}),
        usage: { ...config.usage, ...(patch?.usage || {}) },
        projectUsage: Array.isArray(patch?.projectUsage) ? patch.projectUsage : config.projectUsage,
        tiers: Array.isArray(patch?.tiers) ? patch.tiers : config.tiers,
      })
      if (hostEl && scrimEl && scrimEl.parentNode) render(hostEl)
      notifyConfigUpdated()
      return config
    },
    setBillingCycle: (cycle) => {
      config.billingCycle = cycle === 'annual' ? 'annual' : 'monthly'
      if (hostEl && scrimEl && scrimEl.parentNode) render(hostEl)
    },
    toggleAutoBalanceFallback: handleToggleAutoFallback,
  }
}

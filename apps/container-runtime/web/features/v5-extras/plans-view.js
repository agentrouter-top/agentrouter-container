// Fixed-Geometry 880x640 Independent Centered Billing & Transparent Per-Project Usage Modal (`套餐与透明用量`).
// Thin controller facade (<300L) coordinating modular tier cards, Store checkout CTAs, and transparent ledger.
// Pure solid porcelain surfaces: zero blur filters, zero native dialogs, pure DOM builders only.

import {
  fetchBillingAndEntitlementsSnapshot,
  persistAutoBalanceFallback,
  subscribeMonthlyTier,
} from './api-extras.js'
import { state } from '../../modules/state.js'
import { clearEl, dispatchWindowEvent, h, resolveDoc, resolveWin } from './dom-utils.js'
import { STATUS_LABELS_ZH, buildDualPoolCardNode, buildProjectCsvWithLanes } from './dual-pool-meter.js'
import {
  buildBillingSnapshotPoolsNode,
  buildEntitlementsMatrixNode,
  resolvePeriodUsageCopy,
} from './entitlements-matrix.js'
import {
  buildLedgerSectionNode,
  buildPlansFootNode,
  buildPlansHeadNode,
  buildQuotaAlertBannerNode,
  buildQuotaRibbonNode,
} from './plans-modal-sections.js'
import {
  buildStoreCheckoutStripNode,
  buildTierStoreCheckoutUrl,
  shouldUseStoreCheckout,
} from './plans-store-checkout.js'
import {
  DEFAULT_ENTITLEMENT_CONFIG,
  buildTiersSectionNode,
  cloneEntitlementConfig,
  getActiveTier,
  hydrateEntitlementConfigFromApi,
  sanitizeCsvCell,
} from './plans-tier-cards.js'

export {
  DEFAULT_ENTITLEMENT_CONFIG,
  cloneEntitlementConfig,
  getActiveTier,
  hydrateEntitlementConfigFromApi,
} from './plans-tier-cards.js'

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
  let focusedFeatureKey = null
  let highlightTierId = null
  let unlockContext = null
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
    if (typeof onBack === 'function') { onBack(); scrimEl = null; return }
    if (scrimEl) { scrimEl.remove?.(); scrimEl = null }
    else if (hostEl) clearEl(hostEl)
  }

  function handleKeydown(e) {
    if (!scrimEl || !scrimEl.parentNode) { detachKeydown(); return }
    if (e?.key === 'Escape') { e.preventDefault?.(); e.stopPropagation?.(); closeModal() }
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
      billingAuthorityMode: config.billingAuthorityMode,
      allowWalletDraw: config.allowWalletDraw !== false,
      monthlyPassOnly: Boolean(config.monthlyPassOnly),
      storeCheckout: config.storeCheckout,
    }, getWin())
  }

  async function hydrateFromServer(hydrateOpts = {}) {
    const snap = await fetchBillingAndEntitlementsSnapshot({
      fetchImpl,
      cachedBilling: hydrateOpts?.cachedBilling || null,
      skipSummaryFetch: Boolean(hydrateOpts?.skipSummaryFetch),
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
    const openAuth = () => getWin()?.__v5Shell?.openIdentityDialog?.('login')
    if (state.me && !state.me.authenticated && state.me.authMode === 'oidc') { openAuth(); return }
    if (shouldUseStoreCheckout(config) && !config.localPaymentAvailable) {
      const storeUrl = buildTierStoreCheckoutUrl(config, tier.offerId || tier.id)
      if (storeUrl) {
        emitToast(`请前往商店完成「${tier.name}」升级`, 'info')
        if (hostEl) render(hostEl)
        return
      }
    }
    busyTierId = tier.id
    if (hostEl) render(hostEl)
    try {
      await subscribeMonthlyTier({ planId: tier.id, billingCycle: config.billingCycle }, { fetchImpl })
      config.currentTierId = tier.id
      if (Number(tier.monthlyQuota) > 0) config.usage.limit = Number(tier.monthlyQuota)
      emitToast(`已切换至「${tier.name}」`, 'ok')
      notifyConfigUpdated()
    } catch (err) {
      const storeUrl = buildTierStoreCheckoutUrl(config, tier.offerId || tier.id)
      const openPortal = () => { if (!config.monthlyPassOnly && (config.localPaymentAvailable || !storeUrl)) onOpenBillingPortal?.({ tierId: tier.id, billingCycle: config.billingCycle, storeCheckoutUrl: storeUrl || undefined }) }
      if (err?.status === 402 || err?.code === 'insufficient_credits') { emitToast(`余额不足，请充值后再升级「${tier.name}」`, 'warn'); openPortal() }
      else if (err?.status === 401 && state.me && !state.me.authenticated && getWin()?.__v5Shell?.openIdentityDialog) openAuth()
      else if (err?.status === 401 || err?.status === 403 || err?.status === 404) { emitToast(`请前往 AgentRouter 商店完成「${tier.name}」升级`, 'info'); openPortal() }
      else emitToast(err?.message || `切换「${tier.name}」失败`, 'warn')
    } finally {
      busyTierId = null
      if (hostEl) render(hostEl)
    }
  }

  async function handleToggleAutoFallback() {
    const nextVal = !config.autoBalanceFallback
    try {
      await persistAutoBalanceFallback(nextVal, { storage, fetchImpl })
      config.autoBalanceFallback = nextVal
      emitToast(
        config.autoBalanceFallback ? '已开启余额自动续接' : '已关闭余额自动续接',
        'ok',
      )
      notifyConfigUpdated()
    } catch (err) {
      emitToast(err?.message || '更新设置失败', 'warn')
    } finally {
      if (hostEl) render(hostEl)
    }
  }

  function exportProjectCsv(proj) {
    const cpy = config.creditsPerYuan || 100
    const csv = buildProjectCsvWithLanes(proj, cpy, STATUS_LABELS_ZH[proj.status] || proj.status, sanitizeCsvCell)
    const d = getDoc()
    if (typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && d?.body) {
      try {
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
        const a = h('a', { href: url, download: `usage-${proj.projectId}.csv` }, [], d)
        d.body.appendChild(a); a.click?.(); a.remove?.()
        setTimeout(() => URL.revokeObjectURL(url), 1500)
      } catch { /* non-fatal */ }
    }
    emitToast(`已导出《${proj.title}》CSV`, 'ok')
    if (hostEl) render(hostEl)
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
    const periodCopy = resolvePeriodUsageCopy(config, pct)

    const allProjects = Array.isArray(config.projectUsage) ? config.projectUsage : []
    const activeProjects = allProjects.filter(
      (p) => p.turnCount > 0 || p.billableTokens > 0 || p.inputTokens > 0 || p.outputTokens > 0 || p.chargedCredits > 0,
    )
    const visibleProjects = ledgerFilter === 'active' ? activeProjects : allProjects
    const totals = allProjects.reduce(
      (acc, p) => ({ turns: acc.turns + p.turnCount, input: acc.input + p.inputTokens, cache: acc.cache + p.cacheReadTokens, output: acc.output + p.outputTokens }),
      { turns: 0, input: 0, cache: 0, output: 0 },
    )

    const headRow = buildPlansHeadNode(d, {
      isAnnual, cycleTag: periodCopy.cycleTag,
      onSetCycle: (c) => { config.billingCycle = c; render(hostEl) },
      onClose: closeModal,
    })

    const bodyChildren = [
      buildQuotaAlertBannerNode(d, config, { isZero, isLow, remainPct, periodCopy, onOpenBillingPortal }),
      buildStoreCheckoutStripNode(d, config),
      buildQuotaRibbonNode(d, config, { activeTier, used, limit, pct, remainPct, quotaToneClass, renewText: periodCopy.usageFootText, periodCopy, allProjects, totals, onOpenBillingPortal }),
      buildDualPoolCardNode(d, config),
      buildBillingSnapshotPoolsNode(d, config, { onOpenBillingPortal }),
      buildEntitlementsMatrixNode(d, config, {
        focusedFeatureKey, unlockContext,
        onFocusFeature: (key, target) => { focusedFeatureKey = key; highlightTierId = target?.planId || null; if (hostEl) render(hostEl) },
        onSelectUpgradePlan: (planId) => {
          const targetTier = config.tiers.find((t) => t.id === planId) || config.tiers.find((t) => t.swarmEnabled)
          if (targetTier && targetTier.id !== config.currentTierId) void handleSelectTier(targetTier)
          else onOpenBillingPortal?.({ tierId: planId, tab: 'wallet' })
        },
      }),
      buildLedgerSectionNode(d, {
        allProjects, activeProjects, visibleProjects, ledgerFilter, showTokenSplit, expandedProjects, cpy,
        onSetFilter: (f) => { ledgerFilter = f; render(hostEl) },
        onToggleTokenSplit: () => { showTokenSplit = !showTokenSplit; render(hostEl) },
        onExpandAll: () => { for (const p of visibleProjects) expandedProjects.add(p.projectId); render(hostEl) },
        onCollapseAll: () => { expandedProjects.clear(); render(hostEl) },
        onToggleProject: (pid) => { if (expandedProjects.has(pid)) expandedProjects.delete(pid); else expandedProjects.add(pid); if (hostEl) render(hostEl) },
        onExportCsv: exportProjectCsv,
      }),
      buildTiersSectionNode(d, config, { isAnnual, highlightTierId, busyTierId, onSelectTier: handleSelectTier }),
      statusNotice ? h('div', { class: `v5x-plans-notice is-${statusTone}`, role: 'status', text: statusNotice }, [], d) : null,
    ].filter(Boolean)

    const bodyEl = h('div', { class: 'v5x-bm-body' }, bodyChildren, d)
    const footEl = buildPlansFootNode(d, config, {
      onToggleFallback: handleToggleAutoFallback,
      onOpenUsageDetails,
      onClose: closeModal,
    })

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
    render, close: closeModal, destroy: detachKeydown, hydrateFromServer,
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
    setBillingCycle: (cycle) => { config.billingCycle = cycle === 'annual' ? 'annual' : 'monthly'; if (hostEl && scrimEl && scrimEl.parentNode) render(hostEl) },
    setUnlockContext: (opts = null) => {
      focusedFeatureKey = opts?.featureKey || opts?.unlockContext?.featureKey || null
      highlightTierId = opts?.highlightTierId || opts?.unlockContext?.requiredPlanId || null
      unlockContext = opts?.unlockContext || null
      if (hostEl && scrimEl && scrimEl.parentNode) render(hostEl)
    },
    toggleAutoBalanceFallback: handleToggleAutoFallback,
  }
}

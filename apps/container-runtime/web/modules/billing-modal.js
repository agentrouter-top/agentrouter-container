// Serene 3-Tab Unified Billing & Enterprise Quota Modal (「计费与额度」).
// Thin orchestrator facade delegating to focused submodules under `./billing-modal/`.
// Tabs:
//   1. `wallet`  — 余额与月卡 (Payer Switcher, Active Monthly Pass Hero, Monthly Plans, Wallet & Top-Up / Store Checkout, Ledger)
//   2. `team`    — 企业团队与限额 (Create Unified Org Payer, Unified Pool Bar, Member Caps & Per-Member Monthly Spend)
//   3. `pricing` — 透明计费说明 (Dynamic 3-Layer Waterfall from live billingMode, monthlyPlans & usageQuotaPolicy)

import {
  registerCommerceAdapters,
  resolveCommerceCapabilities,
  selectBillingTabs,
} from '../kit/commerce-kit.js'
import { makeEl } from './billing-modal/helpers.js'
import { renderTransparentPricingTab } from './billing-modal/pricing-tab.js'
import { renderTeamAndQuotaTab } from './billing-modal/team-tab.js'
import { renderWalletAndPassTab } from './billing-modal/wallet-tab.js'

export {
  buildPlanStoreCheckoutUrl,
  extractStoreCheckoutUrls,
  resolveBillingAuthorityMode,
  sanitizeExternalHttpUrl,
  shouldRenderStoreCheckoutCard,
  shouldRoutePlanToStoreCheckout,
} from './billing-modal/store-checkout-card.js'

export function renderUnifiedBillingModal({
  tabsEl,
  bodyEl,
  activeTab = 'wallet',
  billing,
  credits,
  definition,
  selectedOrgId,
  orgUsage,
  highlightPlanId = null,
  unlockContext = null,
  onSelectTab,
  onSwitchContext,
  onSubscribePlan,
  onQuickTopUp,
  onEpayTopUp,
  onCreateOrg,
  onSelectOrg,
  onAddMember,
  onUpdateMemberLimit,
  onTopUpOrg,
}) {
  if (!tabsEl || !bodyEl) return

  const caps = resolveCommerceCapabilities(definition, { billing })
  const tabDefs = selectBillingTabs(caps)

  // Cleanly hide all billing/compute chrome when billing_credits is disabled.
  if (!caps.billingEnabled || tabDefs.length === 0) {
    tabsEl.replaceChildren()
    bodyEl.replaceChildren()
    return
  }

  const effectiveTab = tabDefs.some((t) => t.id === activeTab) ? activeTab : tabDefs[0].id

  // Render capability-driven tabs
  tabsEl.replaceChildren()
  for (const t of tabDefs) {
    const btn = makeEl(
      'button',
      `segmented-tab${effectiveTab === t.id ? ' active' : ''}`,
      t.label,
    )
    btn.type = 'button'
    btn.dataset.billingTab = t.id
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', effectiveTab === t.id ? 'true' : 'false')
    btn.setAttribute('aria-controls', bodyEl.id || 'credits-modal-body')
    btn.addEventListener('click', () => onSelectTab?.(t.id))
    tabsEl.appendChild(btn)
  }

  bodyEl.replaceChildren()

  if (!billing && !credits) {
    bodyEl.appendChild(makeEl('p', 'muted small', '正在加载计费与额度信息…'))
    return
  }

  const cpy = caps.creditsPerYuan
  const topupCfg = billing?.topupConfig || credits?.topupConfig || {}
  const allowSimulated = Boolean(topupCfg.allowDevSimulatedPayment || topupCfg.allowDevSelfTopup)

  if (effectiveTab === 'wallet') {
    renderWalletAndPassTab(bodyEl, {
      billing,
      credits,
      definition,
      caps,
      cpy,
      topupCfg,
      allowSimulated,
      highlightPlanId: highlightPlanId || unlockContext?.requiredPlanId || null,
      unlockContext,
      onSwitchContext,
      onSubscribePlan,
      onQuickTopUp,
      onEpayTopUp,
    })
  } else if (effectiveTab === 'team') {
    renderTeamAndQuotaTab(bodyEl, {
      billing,
      caps,
      cpy,
      selectedOrgId,
      orgUsage,
      allowSimulated,
      onCreateOrg,
      onSelectOrg,
      onSwitchContext,
      onAddMember,
      onUpdateMemberLimit,
      onTopUpOrg,
      onSelectTab,
    })
  } else {
    renderTransparentPricingTab(bodyEl, {
      billing,
      definition,
      cpy,
    })
  }
}

registerCommerceAdapters({
  renderBillingModal: renderUnifiedBillingModal,
})

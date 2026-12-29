// Framework-free reactive Commerce Kit controller with mountable UI adapters.

import { registeredAdapters } from './adapters.js'
import { resolveCommerceCapabilities, selectBillingTabs } from './capabilities.js'
import { getEntitlementDecision, hasEntitlement, requireEntitlement } from './entitlements.js'
import { selectEntitlementGateState, selectQuotaSurfaceState } from './gates.js'
import { formatPlanCards, formatPlanEntitlementBadges } from './plans.js'
import {
  renderBuiltInQuotaBanner,
  renderCommercePlanGrid,
  renderCommerceTopbarPill,
} from './renderers.js'
import {
  selectAccountSummary,
  selectTeamSeatsSummary,
  selectTeamTelemetryPolicy,
} from './selectors.js'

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

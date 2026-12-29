// Optional Web Component Custom Element wrappers for embedding Commerce Kit across frameworks.

import { makeEl } from './adapters.js'
import { createCommerceKit } from './controller.js'

/**
 * Optional Custom Element wrappers (`<ar-quota-banner>`, `<ar-billing-modal>`,
 * `<ar-account-panel>`, `<ar-plan-grid>`) for embedding inside external Vue/React/Nuxt/HTML apps.
 * Safe no-op in SSR or Node environments without CustomElementRegistry.
 */
export function defineCommerceElements({
  registry = typeof globalThis !== 'undefined' ? globalThis.customElements : null,
  BaseElement = typeof globalThis !== 'undefined' ? globalThis.HTMLElement : null,
  prefix = 'ar',
} = {}) {
  const cleanPrefix = String(prefix || 'ar').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'ar'
  const tags = {
    quotaBanner: `${cleanPrefix}-quota-banner`,
    billingModal: `${cleanPrefix}-billing-modal`,
    accountPanel: `${cleanPrefix}-account-panel`,
    planGrid: `${cleanPrefix}-plan-grid`,
  }

  if (!registry || typeof registry.define !== 'function' || typeof BaseElement !== 'function') {
    return { supported: false, defined: [], tags }
  }

  const defined = []
  const defineIfMissing = (tagName, ctor) => {
    if (typeof registry.get === 'function' && registry.get(tagName)) {
      return
    }
    registry.define(tagName, ctor)
    defined.push(tagName)
  }

  const emitCustomEvent = (host, name, detail) => {
    if (typeof host.dispatchEvent !== 'function') return
    const EvtCtor = typeof globalThis.CustomEvent === 'function' ? globalThis.CustomEvent : null
    if (EvtCtor) {
      host.dispatchEvent(new EvtCtor(name, { detail, bubbles: true, composed: true }))
    } else {
      host.dispatchEvent({ type: name, detail })
    }
  }

  class ArQuotaBannerElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.quotaBanner(this, {
        onOpenUsageDetails: () => emitCustomEvent(this, 'ar-open-usage', {}),
        onOpenCredits: (tab) => emitCustomEvent(this, 'ar-open-credits', { tab }),
      })
    }
  }

  class ArBillingModalElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
      this._tabsEl = null
      this._bodyEl = null
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      if (!this._tabsEl && typeof document !== 'undefined') {
        this._tabsEl = makeEl('div', 'segmented-tabs segmented-tabs-3')
        this._bodyEl = makeEl('div', 'studio-modal-body stack')
        this.replaceChildren?.(this._tabsEl, this._bodyEl)
      }
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.billingModal({
        tabsEl: this._tabsEl,
        bodyEl: this._bodyEl,
        onSelectTab: (tab) => {
          this._props = { ...this._props, billingModalTab: tab }
          emitCustomEvent(this, 'ar-select-tab', { tab })
          this.render()
        },
        onSwitchContext: (billingAccountId) =>
          emitCustomEvent(this, 'ar-switch-payer', { billingAccountId }),
        onSubscribePlan: (payload) => emitCustomEvent(this, 'ar-subscribe-plan', payload),
        onQuickTopUp: (payload) => emitCustomEvent(this, 'ar-quick-topup', payload),
        onEpayTopUp: (payload) => emitCustomEvent(this, 'ar-epay-topup', payload),
        onCreateOrg: (payload) => emitCustomEvent(this, 'ar-create-org', payload),
        onSelectOrg: (orgId) => emitCustomEvent(this, 'ar-select-org', { orgId }),
        onAddMember: (orgId, payload) => emitCustomEvent(this, 'ar-add-member', { orgId, payload }),
        onUpdateMemberLimit: (orgId, subject, monthlyTokenLimit) =>
          emitCustomEvent(this, 'ar-update-member-limit', { orgId, subject, monthlyTokenLimit }),
        onTopUpOrg: (orgId, amountCredits) =>
          emitCustomEvent(this, 'ar-topup-org', { orgId, amountCredits }),
      })
    }
  }

  class ArAccountPanelElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.accountDrawer(this, {
        onBindRegister: (payload) => emitCustomEvent(this, 'ar-bind-register', payload),
        onLogin: (payload) => emitCustomEvent(this, 'ar-login', payload),
        onDevSession: (payload) => emitCustomEvent(this, 'ar-dev-session', payload),
        onLogout: () => emitCustomEvent(this, 'ar-logout', {}),
        onOpenCredits: (tab) => emitCustomEvent(this, 'ar-open-credits', { tab }),
      })
    }
  }

  class ArPlanGridElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.planGrid(this, {
        plans: this._props.plans,
        activeSubscription: this._props.activeSubscription,
        creditsPerYuan: this._props.creditsPerYuan,
        canManageActive: this._props.canManageActive,
        allowSimulated: this._props.allowSimulated,
        onSelectPlan: (plan) => emitCustomEvent(this, 'ar-select-plan', { plan }),
      })
    }
  }

  defineIfMissing(tags.quotaBanner, ArQuotaBannerElement)
  defineIfMissing(tags.billingModal, ArBillingModalElement)
  defineIfMissing(tags.accountPanel, ArAccountPanelElement)
  defineIfMissing(tags.planGrid, ArPlanGridElement)

  return { supported: true, defined, tags }
}

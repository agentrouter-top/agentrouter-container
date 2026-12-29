// Shared Commerce Kit adapter registry and safe DOM element helper.

export const registeredAdapters = {
  renderBillingModal: null,
  openBillingModal: null,
  renderQuotaBanner: null,
  renderQuotaDrawerSection: null,
  renderAccountSection: null,
  renderProjectSwitcher: null,
  renderCreditsModalContent: null,
  renderVaultContent: null,
  deriveTeamState: null,
  renderLiveTeamBar: null,
  renderLiveOpsFeed: null,
  renderCoordinatorReceiptCard: null,
}

export function registerCommerceAdapters(adapters = {}) {
  if (!adapters || typeof adapters !== 'object') return getRegisteredCommerceAdapters()
  for (const key of Object.keys(registeredAdapters)) {
    if (typeof adapters[key] === 'function') {
      registeredAdapters[key] = adapters[key]
    }
  }
  return getRegisteredCommerceAdapters()
}

export function getRegisteredCommerceAdapters() {
  return { ...registeredAdapters }
}

export function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

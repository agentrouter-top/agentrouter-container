// Thin facade for secondary drawers & modals (Project Switcher, Quick Upload, Account, Credits, Vault).
// Preserves 100% export parity and registers CommerceKit adapters cleanly.

import { registerCommerceAdapters } from '../kit/commerce-kit.js'
import { renderAccountSection } from './account-drawer/account-section.js'
import { renderCreditsModalContent, renderVaultContent } from './account-drawer/credits-and-vault.js'
import { renderProjectSwitcher } from './account-drawer/project-switcher.js'
import { describeSelectedFiles, renderQuickUploadView } from './account-drawer/quick-upload.js'

export {
  describeSelectedFiles,
  renderAccountSection,
  renderCreditsModalContent,
  renderProjectSwitcher,
  renderQuickUploadView,
  renderVaultContent,
}

registerCommerceAdapters({
  renderAccountSection,
  renderProjectSwitcher,
  renderCreditsModalContent,
  renderVaultContent,
})

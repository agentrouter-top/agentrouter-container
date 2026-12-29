// Shared Vault & Preferences View Renderer (`v6-shell/vault-view.js`).

import { clearEl, h } from '../v5-shell/dom-utils.js'
import { createV6Icon, v6Btn } from './icons.js'

export function renderV6VaultViewInto(vaultMountEl, d, { vaultTab = 'files', onBack = null, onTab = null, shell = null, extras = null }) {
  if (!d || !vaultMountEl) return { filesHostEl: null, prefsHostEl: null }
  clearEl(vaultMountEl)
  const filesHostEl = h('div', { id: 'v6-vault-files-host', class: vaultTab === 'files' ? '' : 'hidden' }, [], d)
  const prefsHostEl = h('div', { id: 'v6-vault-prefs-host', class: vaultTab === 'preferences' ? '' : 'hidden' }, [], d)
  vaultMountEl.appendChild(h('div', { class: 'v6-vault-scroll' }, [
    h('div', { class: 'v6-vault-head' }, [
      v6Btn({ id: 'v6-vault-back-btn', class: 'v6-vault-back-btn', on: { click: onBack } }, [
        createV6Icon('back', 16, '', d), h('span', { text: '返回对话' }, [], d),
      ], d),
      h('div', { class: `v6-segments${vaultTab === 'preferences' ? ' is-second' : ''}` }, [
        v6Btn({ id: 'v6-vault-tab-files', class: 'v6-seg-btn', 'aria-pressed': String(vaultTab === 'files'), text: '资产库', on: { click: () => onTab?.('files') } }, [], d),
        v6Btn({ id: 'v6-vault-tab-prefs', class: 'v6-seg-btn', 'aria-pressed': String(vaultTab === 'preferences'), text: '记忆偏好', on: { click: () => { void extras?.openPreferences?.(); onTab?.('preferences') } } }, [], d),
      ], d),
    ], d),
    h('div', { class: 'v6-vault-body' }, [filesHostEl, prefsHostEl], d),
  ], d))

  if (vaultTab === 'files') shell?.renderPersonalSpaceInto?.(filesHostEl)
  else {
    const em = d.getElementById?.('v5-extras-viewport-mount')
    if (em && em.parentNode !== prefsHostEl) { em.classList?.remove?.('hidden'); prefsHostEl.appendChild(em) }
  }
  return { filesHostEl, prefsHostEl }
}

// Independent Bottom-Left Sidebar Footer Module (`v6-shell/sidebar-footer.js`).
// Owns ONLY bottom-left `记忆与资产库` trigger & User Profile row (`account-popover` bridge).

import { state } from '../../modules/state.js'
import { clearEl, deriveUserMonogram, h, resolveDoc } from '../v5-shell/dom-utils.js'
import { createV6Icon, v6Btn } from './icons.js'

export function createV6SidebarFooterController({ mountEl = null, doc = null, onOpenVault = null, onOpenProfile = null } = {}) {
  const getDoc = () => resolveDoc(doc)
  let lastSig = ''

  function render({ activeView = 'chat', force = false } = {}) {
    const d = getDoc()
    if (!d || !mountEl) return false
    const me = state.me || {}
    const auth = Boolean(me.authenticated)
    const mono = deriveUserMonogram(me)
    const name = auth ? me.name || me.username || (me.isGuest ? '体验访客' : '工作台用户') : '登录账户'
    const vaultActive = activeView === 'vault'
    const sig = `${vaultActive ? 1 : 0}|${auth ? 1 : 0}|${mono}|${name}`
    if (!force && sig === lastSig && mountEl.childNodes?.length > 0) return false
    lastSig = sig
    clearEl(mountEl)

    const profileBtn = v6Btn({
      id: 'v6-btn-profile', class: 'v6-profile-btn', 'aria-label': `${name} · 账号与设置`, title: `${name} · 账号与设置`,
      on: { click: (e) => { e?.stopPropagation?.(); onOpenProfile?.(profileBtn) } },
    }, [
      h('span', { class: 'v6-avatar', text: mono }, [], d),
      h('span', { class: 'v6-profile-name', text: name }, [], d),
      createV6Icon('more', 18, 'v6-profile-more', d),
    ], d)

    mountEl.appendChild(h('div', { id: 'v6-sidebar-footer', class: 'v6-sidebar-footer' }, [
      v6Btn({ id: 'v6-btn-vault', class: `v6-nav-row v6-vault-link${vaultActive ? ' is-active' : ''}`, on: { click: onOpenVault } }, [
        createV6Icon('layers', 19, '', d),
        h('span', { class: 'v6-nav-label', text: '记忆与资产库' }, [], d),
      ], d),
      profileBtn,
    ], d))
    return true
  }

  return { render, destroy: () => { lastSig = ''; if (mountEl) clearEl(mountEl) } }
}

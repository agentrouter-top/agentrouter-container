// Independent Bottom-Left Sidebar Footer Module (`v6-shell/sidebar-footer.js`).

import { state } from '../../modules/state.js'
import { resolveAccountQuotaSnapshot } from '../v5-shell/account-quota-model.js'
import { clearEl, deriveUserMonogram, h, resolveDoc } from '../v5-shell/dom-utils.js'
import { createV6Icon, v6Btn } from './icons.js'

export function createV6SidebarFooterController({ mountEl = null, doc = null, onOpenProfile = null } = {}) {
  const getDoc = () => resolveDoc(doc)
  let lastSig = ''

  function render({ force = false } = {}) {
    const d = getDoc()
    if (!d || !mountEl) return false
    const me = state.me || {}
    const auth = Boolean(me.authenticated)
    const mono = deriveUserMonogram(me)
    const name = auth ? me.name || me.username || (me.isGuest ? '体验访客' : '工作台用户') : '登录账户'
    const snap = resolveAccountQuotaSnapshot()
    const planBadge = ['weekly', 'monthly', 'project_pack'].includes(snap.mode) ? 'Plus' : 'Free'
    const sig = `${mono}|${name}|${planBadge}`
    if (!force && sig === lastSig && mountEl.childNodes?.length > 0) return false
    lastSig = sig
    clearEl(mountEl)

    const profileBtn = v6Btn({
      id: 'v6-btn-profile', class: 'v6-profile-btn', 'aria-label': `${name} · 账号与设置`, title: `${name} · 账号与设置`,
      on: { click: (e) => { e?.stopPropagation?.(); onOpenProfile?.(profileBtn) } },
    }, [
      h('span', { class: 'v6-avatar', text: mono }, [], d),
      h('span', { class: 'v6-profile-meta' }, [
        h('span', { class: 'v6-profile-name', text: name }, [], d),
        h('span', { id: 'v6-profile-plan-badge', class: 'v6-profile-plan-badge', text: planBadge }, [], d),
      ], d),
      createV6Icon('down', 15, 'v6-profile-more', d),
    ], d)

    mountEl.appendChild(h('div', { id: 'v6-sidebar-footer', class: 'v6-sidebar-footer' }, [profileBtn], d))
    return true
  }

  return { render, destroy: () => { lastSig = ''; if (mountEl) clearEl(mountEl) } }
}

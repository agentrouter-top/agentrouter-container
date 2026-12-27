// Unified 4-Tab Solid-Porcelain Settings Center Modal (`740px x min(560px, 84vh)`).
// Plan A Architecture:
//   - Left Rail (192px, #FAF9FC misty alabaster): 4 tabs (`助手与称呼` / `微信连接` / `套餐与额度` / `账号与资料库`)
//     + quiet bottom utility links (`更新日志 →` / `平台联络 →`).
//   - Right Stage (#FFFFFF): embeds live `imContactsModal` (Tab 1) & `wechatBindModal` (Tab 2) directly
//     without code duplication, and renders Tab 3 (`套餐与额度`) & Tab 4 (`账号与资料库`) from live state.
//   - Immediately halts QR polling when leaving Tab 2 or closing; Esc cancels inner edits before closing.
// Pure solid porcelain surface, safe DOM builders only, zero blur filters, zero native dialogs.

import { clearEl, createCloseSvg, h, resolveDoc, resolveWin } from './dom-utils.js'
import {
  SETTINGS_TABS,
  createSettingsTabIconSvg,
  renderAccountSettingsPanel,
  renderBillingSettingsPanel,
} from './settings-center-panels.js'

const VALID_TABS = new Set(SETTINGS_TABS.map((t) => t.id))

export function normalizeSettingsTab(raw) {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_TABS.has(s) ? s : 'assistant'
}

export function createSettingsCenterModalController({
  doc = null,
  win = null,
  commerceKit = null,
  imContactsModal = null,
  wechatBindModal = null,
  getBadges = () => ({ pendingInboundCount: 0, wechatState: 'none', commsUnreadCount: 0 }),
  onOpenBillingModal = null,
  onOpenAccountDrawer = null,
  onOpenIdentityDialog = null,
  onOpenChangelogModal = null,
  onOpenCommsModal = null,
  onSignOut = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let openState = false
  let activeTab = 'assistant'
  let mountedEmbeddedTab = null
  let mousedownOnOverlay = false
  let overlayEl = null
  let navTabsHostEl = null
  let navFootHostEl = null
  let stageTitleEl = null
  let stageSubEl = null
  let stageBodyEl = null

  function unmountActiveEmbedded({ clearCard = false } = {}) {
    if (mountedEmbeddedTab === 'wechat') {
      wechatBindModal?.unmountEmbedded?.()
    } else if (mountedEmbeddedTab === 'assistant') {
      imContactsModal?.unmountEmbedded?.({ clearCard })
    }
    mountedEmbeddedTab = null
  }

  function handleKeydownCapture(e) {
    if (!openState || !e || e.key !== 'Escape' || e.defaultPrevented) return
    e.preventDefault?.()
    e.stopPropagation?.()
    e.stopImmediatePropagation?.()
    if (activeTab === 'assistant' && imContactsModal?.handleEscape?.()) return
    if (activeTab === 'wechat' && wechatBindModal?.handleEscape?.()) return
    close()
  }

  function renderNav() {
    const d = getDoc()
    if (!d || !navTabsHostEl || !navFootHostEl) return
    const badges = getBadges() || {}
    const pendingIm = Math.max(0, Number(badges.pendingInboundCount) || 0)
    const wxState = String(badges.wechatState || 'none') // 'active' | 'reauth' | 'none'
    const commsUnread = Math.max(0, Number(badges.commsUnreadCount) || 0)

    clearEl(navTabsHostEl)
    for (const tab of SETTINGS_TABS) {
      const isActive = tab.id === activeTab
      let indicator = null
      if (tab.id === 'assistant' && pendingIm > 0) {
        indicator = h('span', {
          id: 'v5-sc-tab-badge-assistant',
          class: 'v5-sc-count-whisper',
          text: pendingIm > 99 ? '99+' : String(pendingIm),
        }, [], d)
      } else if (tab.id === 'wechat' && (wxState === 'active' || wxState === 'reauth')) {
        indicator = h('span', {
          id: 'v5-sc-tab-dot-wechat',
          class: `v5-sc-dot${wxState === 'reauth' ? ' is-amber' : ' is-emerald'}`,
          'aria-label': wxState === 'reauth' ? '微信需重新扫码' : '微信已连接',
        }, [], d)
      }

      navTabsHostEl.appendChild(
        h('button', {
          id: `v5-sc-tab-${tab.id}`,
          type: 'button',
          role: 'tab',
          'aria-selected': String(isActive),
          class: `v5-sc-tab${isActive ? ' is-active' : ''}`,
          dataset: { scTab: tab.id },
          on: { click: () => void switchTab(tab.id) },
        }, [
          h('span', { class: 'v5-sc-tab-left' }, [
            createSettingsTabIconSvg(tab.id, d),
            h('span', { class: 'v5-sc-tab-lbl', text: tab.label }, [], d),
          ], d),
          indicator,
        ], d),
      )
    }

    clearEl(navFootHostEl)
    navFootHostEl.appendChild(
      h('button', {
        id: 'v5-sc-util-changelog',
        type: 'button',
        class: 'v5-sc-util-btn',
        on: {
          click: () => {
            close()
            onOpenChangelogModal?.({ source: 'settings_center' })
          },
        },
      }, [
        h('span', { class: 'v5-sc-util-left' }, [
          createSettingsTabIconSvg('changelog', d),
          h('span', { text: '更新日志' }, [], d),
        ], d),
        h('span', { class: 'v5-sc-util-arrow', text: '→' }, [], d),
      ], d),
    )

    navFootHostEl.appendChild(
      h('button', {
        id: 'v5-sc-util-comms',
        type: 'button',
        class: 'v5-sc-util-btn',
        on: {
          click: () => {
            close()
            onOpenCommsModal?.({ source: 'settings_center' })
          },
        },
      }, [
        h('span', { class: 'v5-sc-util-left' }, [
          createSettingsTabIconSvg('comms', d),
          h('span', { text: '平台联络' }, [], d),
          commsUnread > 0
            ? h('span', {
                id: 'v5-sc-util-comms-dot',
                class: 'v5-sc-dot is-indigo',
                'aria-label': `${commsUnread} 条未读平台回复`,
              }, [], d)
            : null,
        ], d),
        h('span', { class: 'v5-sc-util-arrow', text: '→' }, [], d),
      ], d),
    )
  }

  function ensureMounted() {
    const d = getDoc()
    if (!d?.body) return false
    if (overlayEl && overlayEl.parentNode === d.body) return true

    navTabsHostEl = h('div', { id: 'v5-sc-tab-list', class: 'v5-sc-tab-list', role: 'tablist', 'aria-label': '设置分组' }, [], d)
    navFootHostEl = h('div', { id: 'v5-sc-nav-foot', class: 'v5-sc-nav-foot' }, [], d)
    stageTitleEl = h('h2', { id: 'v5-sc-stage-title', class: 'v5-sc-stage-title' }, [], d)
    stageSubEl = h('p', { id: 'v5-sc-stage-sub', class: 'v5-sc-stage-sub' }, [], d)
    stageBodyEl = h('div', { id: 'v5-sc-stage-body', class: 'v5-sc-stage-body', role: 'tabpanel' }, [], d)

    const mobileCloseBtn = h('button', {
      id: 'v5-sc-mobile-close-btn',
      type: 'button',
      class: 'v5-sc-close v5-sc-mobile-close',
      'aria-label': '关闭助手与设置',
      title: '关闭 (Esc)',
      on: { click: () => close() },
    }, [createCloseSvg('v5-sc-close-ico', d)], d)

    const desktopCloseBtn = h('button', {
      id: 'v5-sc-close-btn',
      type: 'button',
      class: 'v5-sc-close v5-sc-desktop-close',
      'aria-label': '关闭助手与设置',
      title: '关闭 (Esc)',
      on: { click: () => close() },
    }, [createCloseSvg('v5-sc-close-ico', d)], d)

    const modalEl = h('section', {
      id: 'v5-sc-modal',
      class: 'v5-sc-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '助手与设置',
      dataset: { activeTab },
      on: { click: (e) => e?.stopPropagation?.() },
    }, [
      h('aside', { class: 'v5-sc-nav' }, [
        h('div', { class: 'v5-sc-nav-head' }, [
          h('div', { class: 'v5-sc-nav-title', text: '助手与设置' }, [], d),
          mobileCloseBtn,
        ], d),
        navTabsHostEl,
        navFootHostEl,
      ], d),
      h('div', { class: 'v5-sc-stage' }, [
        h('header', { class: 'v5-sc-stage-head' }, [
          h('div', { class: 'v5-sc-stage-head-copy' }, [stageTitleEl, stageSubEl], d),
          desktopCloseBtn,
        ], d),
        stageBodyEl,
      ], d),
    ], d)

    overlayEl = h('div', {
      id: 'v5-sc-overlay',
      class: 'v5-sc-overlay',
      on: {
        mousedown: (e) => { mousedownOnOverlay = e?.target === overlayEl },
        click: (e) => {
          const shouldClose = mousedownOnOverlay && e?.target === overlayEl
          mousedownOnOverlay = false
          if (shouldClose) close()
        },
      },
    }, [modalEl], d)

    d.body.appendChild(overlayEl)
    getWin()?.addEventListener?.('keydown', handleKeydownCapture, true)
    d.addEventListener?.('keydown', handleKeydownCapture, true)
    return true
  }

  async function renderActiveStage() {
    const d = getDoc()
    if (!d || !stageBodyEl || !openState) return
    const tabMeta = SETTINGS_TABS.find((t) => t.id === activeTab) || SETTINGS_TABS[0]
    if (stageTitleEl) stageTitleEl.textContent = tabMeta.heading
    if (stageSubEl) stageSubEl.textContent = tabMeta.subtitle
    const modalNode = overlayEl?.querySelector?.('#v5-sc-modal')
    if (modalNode) modalNode.dataset.activeTab = activeTab
    stageBodyEl.dataset.scTab = activeTab
    stageBodyEl.scrollTop = 0

    unmountActiveEmbedded({ clearCard: false })
    clearEl(stageBodyEl)

    if (activeTab === 'assistant') {
      const embedHost = h('div', { id: 'v5-sc-embed-assistant', class: 'v5-sc-embed-host is-assistant' }, [], d)
      stageBodyEl.appendChild(embedHost)
      mountedEmbeddedTab = 'assistant'
      if (imContactsModal?.mountEmbedded) {
        await imContactsModal.mountEmbedded(embedHost)
      }
      return
    }

    if (activeTab === 'wechat') {
      const embedHost = h('div', { id: 'v5-sc-embed-wechat', class: 'v5-sc-embed-host is-wechat' }, [], d)
      stageBodyEl.appendChild(embedHost)
      mountedEmbeddedTab = 'wechat'
      if (wechatBindModal?.mountEmbedded) {
        await wechatBindModal.mountEmbedded(embedHost)
      }
      return
    }

    if (activeTab === 'billing') {
      renderBillingSettingsPanel(stageBodyEl, {
        doc: d,
        commerceKit,
        onClose: close,
        onOpenBillingModal,
      })
      return
    }

    renderAccountSettingsPanel(stageBodyEl, {
      doc: d,
      onClose: close,
      onOpenAccountDrawer,
      onOpenIdentityDialog,
      onSignOut,
    })
  }

  async function switchTab(nextTab) {
    const target = normalizeSettingsTab(nextTab)
    if (!openState) {
      return open({ tab: target })
    }
    if (target === activeTab && mountedEmbeddedTab === (target === 'assistant' || target === 'wechat' ? target : null)) {
      renderNav()
      return overlayEl
    }
    activeTab = target
    renderNav()
    await renderActiveStage()
    return overlayEl
  }

  async function open(openOpts = {}) {
    const target = normalizeSettingsTab(openOpts?.tab || 'assistant')
    if (openState && overlayEl?.parentNode) {
      return switchTab(target)
    }
    openState = true
    activeTab = target
    ensureMounted()
    renderNav()
    await renderActiveStage()
    return overlayEl
  }

  function close() {
    if (!openState && !overlayEl) return
    openState = false
    unmountActiveEmbedded({ clearCard: true })
    imContactsModal?.clearCachedCard?.()
    getWin()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    getDoc()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    overlayEl?.remove?.()
    overlayEl = navTabsHostEl = navFootHostEl = stageTitleEl = stageSubEl = stageBodyEl = null
  }

  function syncBadges() {
    if (!openState) return
    renderNav()
    const d = getDoc()
    if (!d || !stageBodyEl) return
    if (activeTab === 'billing') {
      renderBillingSettingsPanel(stageBodyEl, {
        doc: d, commerceKit, onClose: close, onOpenBillingModal,
      })
    } else if (activeTab === 'account') {
      renderAccountSettingsPanel(stageBodyEl, {
        doc: d, onClose: close, onOpenAccountDrawer, onOpenIdentityDialog, onSignOut,
      })
    }
  }

  return {
    open,
    close,
    switchTab,
    syncBadges,
    isOpen: () => openState,
    getActiveTab: () => activeTab,
    getState: () => ({
      open: openState,
      activeTab,
      mountedEmbeddedTab,
    }),
    destroy: () => {
      close()
    },
  }
}

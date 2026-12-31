// Slimmed 288px Pure Solid-Porcelain Account Popover (Plan A).
// Displays real identity + concise 1-line subtitle, live weekly-rolling / pass-only quota strip,
// and a compact menu for settings, the V6 library, feedback, updates and sign-out.
// Pure solid porcelain surface, safe DOM builders only, zero hardcoded prices, zero jargon.

import { isBillingEnabled, state } from '../../modules/state.js'
import { formatWeeklyResetLabel, resolveAccountQuotaSnapshot, resolveSwarmEntitlement } from './account-quota-model.js'
import { clearEl, deriveUserMonogram, h, resolveDoc, svgEl } from './dom-utils.js'
import { isWechatBindEligible } from './wechat-bind-modal.js'

export { formatWeeklyResetLabel, resolveAccountQuotaSnapshot, resolveSwarmEntitlement }


function createMenuIconSvg(kind, d) {
  const base = {
    class: 'v5-acct-menu-ico',
    width: '14',
    height: '14',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.45',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }
  if (kind === 'settings') {
    return svgEl('svg', base, [
      svgEl('circle', { cx: '8', cy: '8', r: '2.3' }, [], d),
      svgEl('path', { d: 'M8 1.9v1.5M8 12.6v1.5M2.6 5l1.3.8M12.1 10.2l1.3.8M2.6 11l1.3-.8M12.1 5.8l1.3-.8' }, [], d),
    ], d)
  }
  if (kind === 'vault') {
    return svgEl('svg', base, [
      svgEl('path', { d: 'm1.5 5 6.5-3.5L14.5 5 8 8.5zM1.5 8 8 11.5 14.5 8M1.5 11 8 14.5l6.5-3.5' }, [], d),
    ], d)
  }
  if (kind === 'comms') {
    return svgEl('svg', base, [
      svgEl('rect', { x: '2.2', y: '2.6', width: '11.6', height: '10.8', rx: '2.2' }, [], d),
      svgEl('path', { d: 'M5.2 6.4h5.6M5.2 9.4h3.6' }, [], d),
    ], d)
  }
  if (kind === 'changelog') {
    return svgEl('svg', base, [
      svgEl('path', { d: 'M8 2.4l1.3 3.4 3.4 1.3-3.4 1.3L8 11.8l-1.3-3.4-3.4-1.3 3.4-1.3L8 2.4z' }, [], d),
    ], d)
  }
  return svgEl('svg', base, [
    svgEl('path', { d: 'M6 2.8H3.8a1.3 1.3 0 0 0-1.3 1.3v7.8a1.3 1.3 0 0 0 1.3 1.3H6M10.2 5.2L13.2 8l-3 2.8M13 8H6.2' }, [], d),
  ], d)
}

function summarizeWechatState(me, wechatEndpoint, wechatEndpoints) {
  const canBind = isWechatBindEligible(me) && me?.wechatVaultConfigured !== false
  const list = canBind
    ? (Array.isArray(wechatEndpoints) && wechatEndpoints.length > 0 ? wechatEndpoints : wechatEndpoint ? [wechatEndpoint] : [])
    : []
  const activeCount = list.filter((ep) => ep?.status === 'active').length
  const hasReauth = list.some((ep) => ep?.status === 'reauth_required')
  const hasPaused = list.some((ep) => ep?.status === 'paused')
  return { activeCount, hasReauth, hasPaused }
}

function buildCompactSubtitle({ authenticated, isGuest, me, ownerAlias, wx }) {
  if (!authenticated) return '登录 AgentRouter 同步空间与项目'
  if (isGuest) return '体验会话 · 绑定正式账号后永久同步'
  const parts = []
  const alias = String(ownerAlias?.alias || '').trim()
  if (alias) parts.push(`称呼：${alias}`)
  if (wx.activeCount > 0) parts.push(wx.activeCount > 1 ? `微信已连 ${wx.activeCount} 个` : '微信已连接')
  else if (wx.hasReauth) parts.push('微信需重新扫码')
  if (parts.length > 0) return parts.join(' · ')
  return me.email || me.username || '已绑定 AgentRouter 统一账号'
}

export function renderAccountPopoverInto(
  hostEl,
  {
    doc = null,
    commerceKit = null,
    wechatEndpoint = null,
    wechatEndpoints = null,
    imPendingInboundCount = 0,
    ownerAlias = null,
    commsUnreadCount = 0,
    onClose = null,
    onOpenIdentityDialog = null,
    onOpenBillingModal = null,
    onOpenSettingsCenter = null,
    onOpenVault = null,
    onOpenCommsModal = null,
    onOpenChangelogModal = null,
    onSignOut = null,
  } = {},
) {
  const d = resolveDoc(doc)
  if (!d || !hostEl) return null
  clearEl(hostEl)

  const me = state.me || {}
  const authenticated = Boolean(me.authenticated)
  const isGuest = Boolean(me.isGuest)
  const monogram = deriveUserMonogram(me)
  const nameText = authenticated
    ? me.name || me.username || (isGuest ? '体验访客' : '工作台用户')
    : '未登录'
  const wx = summarizeWechatState(me, wechatEndpoint, wechatEndpoints)
  const pendingIm = Math.max(0, Number(imPendingInboundCount) || 0)
  const commsUnread = Math.max(0, Number(commsUnreadCount) || 0)
  const subText = buildCompactSubtitle({ authenticated, isGuest, me, ownerAlias, wx })
  const quota = resolveAccountQuotaSnapshot()
  const swarmEnabled = resolveSwarmEntitlement(commerceKit)

  // 1. Compact Identity Head (Avatar + Name + Concise 1-line subtitle)
  const headEl = h('div', { class: 'v5-acct-head' }, [
    h('span', { class: 'v5-acct-avatar', text: monogram }, [], d),
    h('div', { class: 'v5-acct-id' }, [
      h('span', { class: 'v5-acct-name', text: nameText }, [], d),
      h('span', { id: 'v5-acct-subtitle', class: 'v5-acct-sub1', text: subText, title: subText }, [], d),
    ], d),
  ], d)

  // 2. Slim Weekly-Rolling Quota Strip + `额度详情 →` (opens Settings Center Tab 3 `'billing'`)
  const quotaFoot = [h('span', { class: 'v5-acct-foot-copy', text: quota.footText }, [], d)]
  if (isBillingEnabled(state.definition)) {
    quotaFoot.push(
      h('button', {
        id: 'v5-acct-billing-link',
        type: 'button',
        class: 'v5-acct-link',
        text: '额度详情 →',
        on: {
          click: () => {
            onClose?.()
            if (typeof onOpenSettingsCenter === 'function') {
              onOpenSettingsCenter({ tab: 'billing', source: 'account_popover' })
            } else {
              onOpenBillingModal?.('wallet')
            }
          },
        },
      }, [], d),
    )
  }

  const barTone = quota.barTone ? ` ${quota.barTone}` : ''
  const quotaSec = h('div', { class: 'v5-acct-sec v5-acct-quota-sec' }, [
    h('div', { class: 'v5-acct-plan-meta' }, [
      h('span', { class: 'v5-acct-plan-name', text: quota.planName }, [], d),
      h('span', {
        class: `v5-acct-swarm-tag${swarmEnabled ? '' : ' is-basic'}`,
      }, [
        swarmEnabled ? h('span', { class: 'v5-acct-swarm-dot', 'aria-hidden': 'true' }, [], d) : null,
        h('span', { text: swarmEnabled ? '专家团协同已开启' : '基础协同模式' }, [], d),
      ], d),
    ], d),
    h('div', { class: 'v5-acct-row' }, [
      h('span', { id: 'v5-acct-quota-headline', class: 'v5-acct-quota-headline', text: quota.headlineLeft }, [], d),
      h('span', { id: 'v5-acct-quota-reset', class: 'v5-acct-quota-reset', text: quota.headlineRight }, [], d),
    ], d),
    h('div', { class: 'v5-acct-bar-bg', 'aria-hidden': 'true' }, [
      h('div', { class: `v5-acct-bar-fill${barTone}`, style: { width: `${Math.max(0, Math.min(100, quota.pct))}%` } }, [], d),
    ], d),
    h('div', { class: 'v5-acct-quota-foot' }, quotaFoot, d),
  ], d)

  // 3. Account menu
  const menuItems = []

  // Primary Highlighted Row: `助手与设置`
  let settingsRightEl = h('span', { id: 'v5-acct-settings-status', class: 'v5-acct-arrow', text: '→' }, [], d)
  if (pendingIm > 0) {
    settingsRightEl = h('span', { id: 'v5-acct-settings-status', class: 'v5-acct-pill is-indigo' }, [
      h('span', { text: `${pendingIm} 条申请` }, [], d),
    ], d)
  } else if (wx.hasReauth) {
    settingsRightEl = h('span', { id: 'v5-acct-settings-status', class: 'v5-acct-pill is-amber' }, [
      h('span', { class: 'v5-acct-pill-dot is-amber', 'aria-hidden': 'true' }, [], d),
      h('span', { text: '微信需重扫' }, [], d),
    ], d)
  } else if (wx.activeCount > 0) {
    settingsRightEl = h('span', { id: 'v5-acct-settings-status', class: 'v5-acct-pill is-emerald' }, [
      h('span', { class: 'v5-acct-pill-dot is-emerald', 'aria-hidden': 'true' }, [], d),
      h('span', { text: wx.activeCount > 1 ? `微信已连 ${wx.activeCount}` : '微信已连' }, [], d),
    ], d)
  }

  menuItems.push(
    h('button', {
      id: 'v5-acct-btn-settings-center',
      type: 'button',
      class: 'v5-acct-menu-btn is-primary',
      on: {
        click: () => {
          onClose?.()
          onOpenSettingsCenter?.({ tab: 'assistant', source: 'account_popover' })
        },
      },
    }, [
      h('span', { class: 'v5-acct-menu-left' }, [
        createMenuIconSvg('settings', d),
        h('span', { text: '助手与设置' }, [], d),
      ], d),
      settingsRightEl,
    ], d),
  )

  const shell = typeof window !== 'undefined' ? window.__v6Shell : null
  if (typeof onOpenVault === 'function' || shell?.openVault) {
    menuItems.push(h('button', {
      id: 'v5-acct-btn-vault', type: 'button', class: 'v5-acct-menu-btn',
      on: { click: () => { onClose?.(); if (typeof onOpenVault === 'function') onOpenVault(); else shell?.openVault?.('files') } },
    }, [
      h('span', { class: 'v5-acct-menu-left' }, [
        createMenuIconSvg('vault', d),
        h('span', { text: '记忆与资产库' }, [], d),
      ], d),
      h('span', { class: 'v5-acct-arrow', text: '→' }, [], d),
    ], d))
  }

  // 平台联络与反馈
  const commsRightEl = commsUnread > 0
    ? h('span', { id: 'v5-acct-comms-status', class: 'v5-acct-pill is-indigo', text: `${commsUnread > 99 ? '99+' : commsUnread} 条新回复` }, [], d)
    : h('span', { id: 'v5-acct-comms-status', class: 'v5-acct-arrow', text: '→' }, [], d)

  menuItems.push(
    h('button', {
      id: 'v5-acct-btn-comms',
      type: 'button',
      class: 'v5-acct-menu-btn',
      on: {
        click: () => {
          onClose?.()
          onOpenCommsModal?.({ source: 'account_popover' })
        },
      },
    }, [
      h('span', { class: 'v5-acct-menu-left' }, [
        createMenuIconSvg('comms', d),
        h('span', { text: '平台联络与反馈' }, [], d),
      ], d),
      commsRightEl,
    ], d),
  )

  // 更新日志
  menuItems.push(
    typeof onOpenChangelogModal === 'function'
      ? h('button', {
          id: 'v5-acct-link-changelog',
          type: 'button',
          class: 'v5-acct-menu-btn',
          on: {
            click: () => {
              onClose?.()
              onOpenChangelogModal({ source: 'account_popover' })
            },
          },
        }, [
          h('span', { class: 'v5-acct-menu-left' }, [
            createMenuIconSvg('changelog', d),
            h('span', { text: '更新日志' }, [], d),
          ], d),
          h('span', { class: 'v5-acct-arrow', text: '→' }, [], d),
        ], d)
      : h('a', {
          id: 'v5-acct-link-changelog',
          class: 'v5-acct-menu-btn v5-acct-menu-link',
          href: '/changelog',
          target: '_blank',
          rel: 'noopener noreferrer',
          on: { click: () => onClose?.() },
        }, [
          h('span', { class: 'v5-acct-menu-left' }, [
            createMenuIconSvg('changelog', d),
            h('span', { text: '更新日志' }, [], d),
          ], d),
          h('span', { class: 'v5-acct-arrow', text: '↗' }, [], d),
        ], d),
  )

  menuItems.push(h('div', { class: 'v5-acct-menu-sep', 'aria-hidden': 'true' }, [], d))

  if (!authenticated || isGuest) {
    menuItems.push(
      h('button', {
        id: 'v5-acct-btn-login',
        type: 'button',
        class: 'v5-acct-menu-btn is-accent-link',
        on: {
          click: () => {
            onClose?.()
            onOpenIdentityDialog?.(isGuest ? 'register' : 'login')
          },
        },
      }, [
        h('span', { text: isGuest ? '绑定正式 AgentRouter 账号' : '登录 AgentRouter 账号' }, [], d),
        h('span', { class: 'v5-acct-arrow', text: '→' }, [], d),
      ], d),
    )
  }

  if (authenticated) {
    menuItems.push(
      h('button', {
        id: 'v5-acct-btn-signout',
        type: 'button',
        class: 'v5-acct-menu-btn is-signout',
        on: {
          click: async () => {
            onClose?.()
            await onSignOut?.()
          },
        },
      }, [
        h('span', { class: 'v5-acct-menu-left' }, [
          createMenuIconSvg('signout', d),
          h('span', { text: '退出登录' }, [], d),
        ], d),
      ], d),
    )
  }

  const isV6SidebarAnchored = Boolean(
    d.documentElement?.getAttribute?.('data-skin') === 'v6-white' && d.getElementById?.('v6-sidebar'),
  )
  const popover = h('aside', {
    id: 'v5-acct-popover',
    class: isV6SidebarAnchored ? 'v5-acct-popover is-v6-sidebar-anchored' : 'v5-acct-popover',
    role: 'dialog',
    'aria-label': '个人账号与额度概览',
    on: { click: (e) => e.stopPropagation?.() },
  }, [headEl, quotaSec, h('div', { class: 'v5-acct-menu' }, menuItems, d)], d)

  hostEl.appendChild(popover)
  return popover
}

// Pure DOM panel builders & custom 15px 1.45px-stroke SVG icons for Unified Settings Center.
// Owns Tab 3 (`套餐与额度`) & Tab 4 (`账号与资料库`) panels with live state data only.
// Strictly solid porcelain surfaces, safe `h()`/`svgEl()` builders, zero hardcoded prices, zero jargon.

import { isBillingEnabled, state } from '../../modules/state.js'
import { resolveAccountQuotaSnapshot, resolveSwarmEntitlement } from './account-popover.js'
import { clearEl, deriveUserMonogram, h, svgEl } from './dom-utils.js'

export const SETTINGS_TABS = Object.freeze([
  {
    id: 'assistant',
    label: '助手与称呼',
    heading: '助手形象、称呼与好友',
    subtitle: '管理聊天称呼、聊天气氛、待处理好友申请与跨助手协作名片',
  },
  {
    id: 'wechat',
    label: '微信连接',
    heading: '微信连接',
    subtitle: '微信发文字、截图、语音或文件给助手自动归档，成品直接发回微信',
  },
  {
    id: 'billing',
    label: '套餐与额度',
    heading: '套餐与周期额度',
    subtitle: '查看当前周期进度、高频窗口余量与协同权益',
  },
  {
    id: 'account',
    label: '账号与资料库',
    heading: '账号与资料库',
    subtitle: '管理 AgentRouter 统一账号、个人与企业资料库及登录状态',
  },
])

export function createSettingsTabIconSvg(kind, d) {
  const attrs = {
    class: 'v5-sc-tab-ico',
    width: '15',
    height: '15',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.45',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }
  if (kind === 'assistant') {
    return svgEl('svg', attrs, [
      svgEl('circle', { cx: '6.8', cy: '5.6', r: '2.5' }, [], d),
      svgEl('path', { d: 'M2.4 13.4c.7-2.2 2.4-3.5 4.4-3.5s3.7 1.3 4.4 3.5' }, [], d),
      svgEl('path', { d: 'M12.5 3.6v3.2M10.9 5.2h3.2' }, [], d),
    ], d)
  }
  if (kind === 'wechat') {
    return svgEl('svg', attrs, [
      svgEl('path', { d: 'M6.6 3.2c-2.6 0-4.6 1.7-4.6 3.9 0 1.2.6 2.2 1.5 2.9l-.4 1.5 1.6-.8c.6.2 1.2.3 1.9.3' }, [], d),
      svgEl('path', { d: 'M10.2 6.5c-2.2 0-3.9 1.4-3.9 3.2s1.7 3.2 3.9 3.2c.5 0 1-.1 1.4-.2l1.3.7-.3-1.2c.8-.6 1.4-1.5 1.4-2.5 0-1.8-1.7-3.2-3.8-3.2z' }, [], d),
    ], d)
  }
  if (kind === 'billing') {
    return svgEl('svg', attrs, [
      svgEl('rect', { x: '2', y: '3.2', width: '12', height: '9.6', rx: '2' }, [], d),
      svgEl('path', { d: 'M2 6.6h12M5 9.8h3' }, [], d),
    ], d)
  }
  if (kind === 'account') {
    return svgEl('svg', attrs, [
      svgEl('path', { d: 'M2.3 4.6a1.4 1.4 0 0 1 1.4-1.4h3l1.3 1.5h4.3a1.4 1.4 0 0 1 1.4 1.4v5.7a1.4 1.4 0 0 1-1.4 1.4H3.7a1.4 1.4 0 0 1-1.4-1.4V4.6z' }, [], d),
      svgEl('path', { d: 'M5.5 8.8h5' }, [], d),
    ], d)
  }
  if (kind === 'changelog') {
    return svgEl('svg', attrs, [
      svgEl('path', { d: 'M8 2.4l1.2 3.2 3.2 1.2-3.2 1.2L8 11.2l-1.2-3.2-3.2-1.2 3.2-1.2L8 2.4z' }, [], d),
    ], d)
  }
  return svgEl('svg', attrs, [
    svgEl('rect', { x: '2.2', y: '2.6', width: '11.6', height: '10.8', rx: '2' }, [], d),
    svgEl('path', { d: 'M5.2 6.4h5.6M5.2 9.4h3.6' }, [], d),
  ], d)
}

/**
 * Tab 3 (`套餐与额度`): Live plan & weekly-rolling quota card + calm action rows.
 * Zero hardcoded prices, zero box-inside-box clutter.
 */
export function renderBillingSettingsPanel(
  containerEl,
  { doc: d, commerceKit = null, onClose = null, onOpenBillingModal = null } = {},
) {
  if (!d || !containerEl) return
  clearEl(containerEl)

  const billingOn = isBillingEnabled(state.definition)
  const quota = resolveAccountQuotaSnapshot()
  const swarmEnabled = resolveSwarmEntitlement(commerceKit)
  const barTone = quota.barTone ? ` ${quota.barTone}` : ''

  const heroChildren = [
    h('div', { class: 'v5-sc-hero-top' }, [
      h('div', { class: 'v5-sc-hero-title-grp' }, [
        h('span', { id: 'v5-sc-billing-plan-name', class: 'v5-sc-hero-title', text: quota.planName }, [], d),
        h('span', {
          id: 'v5-sc-billing-cycle-pill',
          class: 'v5-sc-inline-cycle',
          text: `· ${quota.cycleLabel}`,
        }, [], d),
      ], d),
      h('span', {
        id: 'v5-sc-billing-swarm-badge',
        class: `v5-sc-inline-status${swarmEnabled ? ' is-emerald' : ' is-quiet'}`,
      }, [
        swarmEnabled ? h('span', { class: 'v5-sc-pill-dot', 'aria-hidden': 'true' }, [], d) : null,
        h('span', { text: swarmEnabled ? '专家团协同已开启' : '基础协同模式' }, [], d),
      ], d),
    ], d),
    h('div', { class: 'v5-sc-quota-metric-row' }, [
      h('span', { id: 'v5-sc-billing-headline', class: 'v5-sc-quota-metric-main', text: quota.headlineLeft }, [], d),
      h('span', { id: 'v5-sc-billing-reset', class: 'v5-sc-quota-metric-sub', text: quota.nextResetText }, [], d),
    ], d),
    h('div', { class: 'v5-sc-bar-track', 'aria-hidden': 'true' }, [
      h('div', { class: `v5-sc-bar-fill${barTone}`, style: { width: `${Math.max(0, Math.min(100, quota.pct))}%` } }, [], d),
    ], d),
    h('p', {
      id: 'v5-sc-billing-reassure',
      class: 'v5-sc-hero-sub',
      text: quota.windowInfo
        ? quota.windowInfo.detailText
        : swarmEnabled
          ? '支持多专家并行协同、跨项目个人空间与全链路版本留痕。'
          : '支持独立工程仓库与个人空间；按需升级即可解锁多专家并行协同。',
    }, [], d),
  ]

  const rows = []
  if (billingOn) {
    if (quota.monthlyPassOnly) {
      rows.push(
        h('div', { class: 'v5-sc-kv-row' }, [
          h('div', { class: 'v5-sc-kv-copy' }, [
            h('div', { class: 'v5-sc-kv-title', text: '月卡专享计费保护' }, [], d),
            h('div', { id: 'v5-sc-billing-balance-sub', class: 'v5-sc-kv-sub', text: '仅消耗免费体验额度与月卡池 · 绝不扣除按量钱包' }, [], d),
          ], d),
        ], d),
      )
    } else {
      const packDesc =
        quota.packCount > 0
          ? `当前可用余额 ${quota.balanceText} · 已启用 ${quota.packCount} 个项目加量包，额度平滑衔接。`
          : `当前可用余额 ${quota.balanceText} · 支持按需充值或增购项目加量包`
      rows.push(
        h('div', { class: 'v5-sc-kv-row' }, [
          h('div', { class: 'v5-sc-kv-copy' }, [
            h('div', { class: 'v5-sc-kv-title', text: '账户余额与透明账单' }, [], d),
            h('div', { id: 'v5-sc-billing-balance-sub', class: 'v5-sc-kv-sub', text: packDesc }, [], d),
          ], d),
          h('button', {
            id: 'v5-sc-btn-open-wallet',
            type: 'button',
            class: 'v5-sc-btn-soft',
            text: '查看完整账单与充值 ↗',
            on: {
              click: () => {
                onClose?.()
                onOpenBillingModal?.('wallet')
              },
            },
          }, [], d),
        ], d),
      )
    }
    rows.push(
      h('div', { class: 'v5-sc-kv-row' }, [
        h('div', { class: 'v5-sc-kv-copy' }, [
          h('div', { class: 'v5-sc-kv-title', text: '套餐档位与协同模式' }, [], d),
          h('div', {
            class: 'v5-sc-kv-sub',
            text: swarmEnabled
              ? '专家团协同已开启，可随时查看全部方案对比或调整计费方式。'
              : '当前为基础协同模式，升级方案即可解锁专家团多角色并行协作。',
          }, [], d),
        ], d),
        h('button', {
          id: 'v5-sc-btn-open-plans',
          type: 'button',
          class: 'v5-sc-btn-hairline',
          text: '切换套餐',
          on: {
            click: () => {
              onClose?.()
              onOpenBillingModal?.('plans')
            },
          },
        }, [], d),
      ], d),
    )
  } else {
    rows.push(
      h('div', { class: 'v5-sc-kv-row' }, [
        h('div', { class: 'v5-sc-kv-copy' }, [
          h('div', { class: 'v5-sc-kv-title', text: '协同权益状态' }, [], d),
          h('div', {
            class: 'v5-sc-kv-sub',
            text: swarmEnabled
              ? '专家团多角色并行协同与个人空间同步均已就绪。'
              : '当前为基础协同模式，独立工程仓库与个人空间运行正常。',
          }, [], d),
        ], d),
      ], d),
    )
  }

  containerEl.appendChild(
    h('div', { id: 'v5-sc-panel-billing', class: 'v5-sc-panel-stack' }, [
      h('section', { class: 'v5-sc-hero-card' }, heroChildren, d),
      h('section', { class: 'v5-sc-kv-list', 'aria-label': '账单与套餐操作' }, rows, d),
    ], d),
  )
}

/**
 * Tab 4 (`账号与资料库`): Real user identity card, AgentRouter binding badge,
 * vault drawer entry, guest login/bind CTA, and clean sign-out row.
 */
export function renderAccountSettingsPanel(
  containerEl,
  {
    doc: d,
    onClose = null,
    onOpenAccountDrawer = null,
    onOpenIdentityDialog = null,
    onSignOut = null,
  } = {},
) {
  if (!d || !containerEl) return
  clearEl(containerEl)

  const me = state.me || {}
  const authenticated = Boolean(me.authenticated)
  const isGuest = Boolean(me.isGuest)
  const monogram = deriveUserMonogram(me)
  const nameText = authenticated
    ? me.name || me.username || (isGuest ? '体验访客' : '工作台用户')
    : '未登录'
  const handleText = authenticated
    ? me.email || me.username || (isGuest ? '临时体验会话' : 'AgentRouter 统一账号')
    : '登录后可跨项目同步资料库与助手设置'

  const badgeCls = authenticated && !isGuest ? ' is-emerald' : authenticated ? ' is-amber' : ' is-quiet'
  const badgeText =
    authenticated && !isGuest
      ? '已安全绑定 AgentRouter'
      : authenticated
        ? '体验会话 · 待绑定'
        : '尚未登录'

  const identityHero = h('section', { id: 'v5-sc-account-hero', class: 'v5-sc-hero-card' }, [
    h('div', { class: 'v5-sc-id-row' }, [
      h('span', { class: 'v5-sc-id-avatar', text: monogram }, [], d),
      h('div', { class: 'v5-sc-id-copy' }, [
        h('div', { class: 'v5-sc-id-title-line' }, [
          h('span', { id: 'v5-sc-account-name', class: 'v5-sc-hero-title', text: nameText }, [], d),
          h('span', { id: 'v5-sc-account-badge', class: `v5-sc-status-pill${badgeCls}` }, [
            authenticated ? h('span', { class: 'v5-sc-pill-dot', 'aria-hidden': 'true' }, [], d) : null,
            h('span', { text: badgeText }, [], d),
          ], d),
        ], d),
        h('div', { class: 'v5-sc-id-handle', text: handleText }, [], d),
      ], d),
    ], d),
    h('p', {
      class: 'v5-sc-hero-sub',
      text: authenticated && !isGuest
        ? '个人空间资料库、企业资质模板与微信连接将在您的所有工程项目间自动同步。'
        : '绑定正式 AgentRouter 账号后，工程文件、资料库与微信助手配置将永久云端留存。',
    }, [], d),
  ], d)

  const rows = []
  if (!authenticated || isGuest) {
    rows.push(
      h('div', { class: 'v5-sc-kv-row' }, [
        h('div', { class: 'v5-sc-kv-copy' }, [
          h('div', { class: 'v5-sc-kv-title', text: isGuest ? '升级为正式 AgentRouter 账号' : '登录 AgentRouter 统一账号' }, [], d),
          h('div', { class: 'v5-sc-kv-sub', text: '绑定后永久保存当前工程草稿、个人资料库与助手称呼配置。' }, [], d),
        ], d),
        h('button', {
          id: 'v5-sc-btn-login',
          type: 'button',
          class: 'v5-sc-btn-primary',
          text: isGuest ? '绑定正式账号' : '立即登录',
          on: {
            click: () => {
              onClose?.()
              onOpenIdentityDialog?.(isGuest ? 'register' : 'login')
            },
          },
        }, [], d),
      ], d),
    )
  }

  if (authenticated && !isGuest && typeof onOpenAccountDrawer === 'function') {
    rows.push(
      h('div', { class: 'v5-sc-kv-row' }, [
        h('div', { class: 'v5-sc-kv-copy' }, [
          h('div', { class: 'v5-sc-kv-title', text: '个人与企业资料库' }, [], d),
          h('div', { class: 'v5-sc-kv-sub', text: '管理企业资质、历史标书片段与公司介绍，写作时自动复用。' }, [], d),
        ], d),
        h('button', {
          id: 'v5-sc-btn-open-vault',
          type: 'button',
          class: 'v5-sc-btn-soft',
          text: '打开资料库 →',
          on: {
            click: () => {
              onClose?.()
              onOpenAccountDrawer()
            },
          },
        }, [], d),
      ], d),
    )
  }

  if (authenticated) {
    rows.push(
      h('div', { class: 'v5-sc-kv-row' }, [
        h('div', { class: 'v5-sc-kv-copy' }, [
          h('div', { class: 'v5-sc-kv-title', text: '当前设备登录会话' }, [], d),
          h('div', { class: 'v5-sc-kv-sub', text: '安全退出不会丢失已保存的工程仓库与个人空间文件。' }, [], d),
        ], d),
        h('button', {
          id: 'v5-sc-btn-signout',
          type: 'button',
          class: 'v5-sc-btn-danger-ghost',
          text: '退出登录',
          on: {
            click: async () => {
              onClose?.()
              await onSignOut?.()
            },
          },
        }, [], d),
      ], d),
    )
  }

  containerEl.appendChild(
    h('div', { id: 'v5-sc-panel-account', class: 'v5-sc-panel-stack' }, [
      identityHero,
      rows.length > 0 ? h('section', { class: 'v5-sc-kv-list', 'aria-label': '账号与资料库操作' }, rows, d) : null,
    ], d),
  )
}

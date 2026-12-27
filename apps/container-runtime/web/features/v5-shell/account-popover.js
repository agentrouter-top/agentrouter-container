// Minimal 288px Pure Porcelain Account Popover (`supp-07-account-popover.png`).
// Displays real logged-in identity, plan/Swarm capability status, usage/quota bar, and real Sign Out.
// Pure solid porcelain surface, safe DOM builders only, zero hardcoded demo strings.

import {
  formatCompactTokens,
  formatYuanShort,
  isBillingEnabled,
  state,
} from '../../modules/state.js'
import { clearEl, deriveUserMonogram, h, resolveDoc } from './dom-utils.js'
import { isWechatBindEligible } from './wechat-bind-modal.js'

export function resolveAccountQuotaSnapshot() {
  const activeAcc = state.billing?.activeAccount || null
  const cpy = state.billing?.creditsPerYuan || state.credits?.account?.creditsPerYuan || 100
  const sub = activeAcc?.activeSubscription || null
  const usage = state.usageSummary || state.activeProject?.usageSummary || null

  if (sub && Number(sub.monthlyTokensIncluded || 0) > 0) {
    const total = Number(sub.monthlyTokensIncluded)
    const remaining = Math.max(0, Number(sub.monthlyTokensRemaining || 0))
    const used = Math.max(0, total - remaining)
    const pct = Math.min(100, Math.round((used / total) * 100))
    const renewText = sub.currentPeriodEnd
      ? `${String(sub.currentPeriodEnd).slice(5, 10)} 重置`
      : '月度算力池'
    return {
      planName: sub.planLabel || '专业协同月卡',
      quotaLabel: '本月协同额度',
      readout: `${formatCompactTokens(used)} / ${formatCompactTokens(total)}`,
      pct,
      footText: `余额 ${formatYuanShort(activeAcc?.balanceCredits || 0, cpy)} · ${renewText}`,
    }
  }

  if (usage && Number(usage.hardCapCredits || usage.includedCredits || 0) > 0) {
    const total = Number(usage.hardCapCredits || usage.includedCredits)
    const used = Math.max(0, Number(usage.spentCredits || 0))
    const pct = Math.min(100, Math.round((used / total) * 100))
    return {
      planName: activeAcc?.type === 'organization' ? `企业协同 · ${activeAcc.name}` : '按量协作账户',
      quotaLabel: '当前项目额度',
      readout: `${formatYuanShort(used, cpy)} / ${formatYuanShort(total, cpy)}`,
      pct,
      footText: `账户余额 ${formatYuanShort(activeAcc?.balanceCredits ?? state.credits?.account?.balanceCredits ?? 0, cpy)}`,
    }
  }

  const balance = activeAcc?.balanceCredits ?? state.credits?.account?.balanceCredits ?? 0
  return {
    planName: !isBillingEnabled(state.definition)
      ? '协作工作空间'
      : activeAcc?.type === 'organization'
        ? `企业账户 · ${activeAcc.name}`
        : state.me?.isGuest
          ? '体验账户'
          : '个人协同账户',
    quotaLabel: isBillingEnabled(state.definition) ? '账户可用余额' : '工作区状态',
    readout: isBillingEnabled(state.definition) ? formatYuanShort(balance, cpy) : '正常',
    pct: isBillingEnabled(state.definition) ? (balance > 0 ? 100 : 0) : 100,
    footText: isBillingEnabled(state.definition) ? '按成果与实际用量结算' : '已连接至容器运行时',
  }
}

export function resolveSwarmEntitlement(commerceKit) {
  if (commerceKit?.hasEntitlement) {
    return Boolean(commerceKit.hasEntitlement('collaborationModes', 'swarm'))
  }
  const ent = state.me?.entitlements
  if (Array.isArray(ent?.collaborationModes)) {
    return ent.collaborationModes.includes('swarm')
  }
  return Boolean(state.me?.authenticated && !state.me?.isGuest)
}

export function renderAccountPopoverInto(
  hostEl,
  {
    doc = null,
    commerceKit = null,
    wechatEndpoint = null,
    wechatEndpoints = null,
    imPendingInboundCount = 0,
    onClose = null,
    onOpenIdentityDialog = null,
    onOpenBillingModal = null,
    onOpenAccountDrawer = null,
    onOpenWechatBindModal = null,
    onOpenImContactsModal = null,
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
  const idSubText = authenticated
    ? me.email || me.username || (isGuest ? '临时会话 · 绑定账号后永久同步' : me.subject || '')
    : '登录 AgentRouter 同步个人空间与仓库'
  const quota = resolveAccountQuotaSnapshot()
  const swarmEnabled = resolveSwarmEntitlement(commerceKit)

  const headEl = h('div', { class: 'v5-acct-head' }, [
    h('span', { class: 'v5-acct-avatar', text: monogram }, [], d),
    h('div', { class: 'v5-acct-id' }, [
      h('span', { class: 'v5-acct-name', text: nameText }, [], d),
      idSubText ? h('span', { class: 'v5-acct-email', text: idSubText }, [], d) : null,
      h('span', { class: 'v5-acct-bound' }, [
        h('span', { class: `v5-acct-bound-dot${authenticated && !isGuest ? '' : ' is-guest'}`, 'aria-hidden': 'true' }, [], d),
        h('span', {
          text: authenticated && !isGuest
            ? '已绑定 AgentRouter 统一账号'
            : authenticated
              ? '体验会话 · 建议绑定正式账号'
              : '尚未登录账号',
        }, [], d),
      ], d),
    ], d),
  ], d)

  const planSec = h('div', { class: 'v5-acct-sec' }, [
    h('div', { class: 'v5-acct-row' }, [
      h('span', { class: 'v5-acct-plan-name', text: quota.planName }, [], d),
      h('span', {
        class: `v5-acct-swarm-tag${swarmEnabled ? '' : ' is-basic'}`,
        text: swarmEnabled ? '专家团协同已开启' : '基础协同模式',
      }, [], d),
    ], d),
    h('div', {
      class: 'v5-acct-sub-line',
      text: swarmEnabled
        ? '支持多 Agent 并行协同、跨项目个人空间与版本留痕。'
        : '支持独立工程仓库与个人空间；升级后可开启多专家并行协作。',
    }, [], d),
  ], d)

  const quotaFoot = [h('span', { text: quota.footText }, [], d)]
  if (isBillingEnabled(state.definition)) {
    quotaFoot.push(
      h('button', {
        id: 'v5-acct-billing-link',
        type: 'button',
        class: 'v5-acct-link',
        text: '账单明细 ↗',
        on: {
          click: () => {
            onClose?.()
            onOpenBillingModal?.('wallet')
          },
        },
      }, [], d),
    )
  }

  const quotaSec = h('div', { class: 'v5-acct-sec' }, [
    h('div', { class: 'v5-acct-row' }, [
      h('span', { class: 'v5-acct-quota-lbl', text: quota.quotaLabel }, [], d),
      h('span', { class: 'v5-acct-quota-num', text: quota.readout }, [], d),
    ], d),
    h('div', { class: 'v5-acct-bar-bg' }, [
      h('div', { class: 'v5-acct-bar-fill', style: { width: `${Math.max(0, Math.min(100, quota.pct))}%` } }, [], d),
    ], d),
    h('div', { class: 'v5-acct-quota-foot' }, quotaFoot, d),
  ], d)

  const menuItems = []
  if (!authenticated || isGuest) {
    menuItems.push(
      h('button', {
        id: 'v5-acct-btn-login',
        type: 'button',
        class: 'v5-acct-menu-btn',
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
  } else {
    menuItems.push(
      h('button', {
        id: 'v5-acct-btn-settings',
        type: 'button',
        class: 'v5-acct-menu-btn',
        on: {
          click: () => {
            onClose?.()
            onOpenAccountDrawer?.()
          },
        },
      }, [
        h('span', { text: '账号与企业资料库' }, [], d),
        h('span', { class: 'v5-acct-arrow', text: '↗' }, [], d),
      ], d),
    )
  }

  if (typeof onOpenWechatBindModal === 'function') {
    const canBindWechat = isWechatBindEligible(me) && me.wechatVaultConfigured !== false
    const wxList = canBindWechat
      ? (Array.isArray(wechatEndpoints) && wechatEndpoints.length > 0 ? wechatEndpoints : wechatEndpoint ? [wechatEndpoint] : [])
      : []
    const activeCount = wxList.filter((ep) => ep?.status === 'active').length
    const hasReauth = wxList.some((ep) => ep?.status === 'reauth_required')
    const hasPaused = wxList.some((ep) => ep?.status === 'paused')
    const wxRightEl =
      activeCount > 0
        ? h('span', { id: 'v5-acct-wx-status', class: 'v5-acct-wx-status is-connected' }, [
            h('span', { class: 'v5-acct-wx-dot', 'aria-hidden': 'true' }, [], d),
            h('span', { text: activeCount > 1 ? `已连接 ${activeCount} 个` : '已连接' }, [], d),
          ], d)
        : hasReauth
          ? h('span', { id: 'v5-acct-wx-status', class: 'v5-acct-wx-status is-reauth' }, [
              h('span', { class: 'v5-acct-wx-dot is-reauth', 'aria-hidden': 'true' }, [], d),
              h('span', { text: '需重新扫码' }, [], d),
            ], d)
          : hasPaused
            ? h('span', { id: 'v5-acct-wx-status', class: 'v5-acct-wx-status', text: '已暂停' }, [], d)
            : h('span', { id: 'v5-acct-wx-status', class: 'v5-acct-wx-status' }, [
                h('span', { text: '连接微信' }, [], d),
                h('span', { class: 'v5-acct-arrow', text: '→' }, [], d),
              ], d)

    menuItems.push(
      h('button', {
        id: 'v5-acct-btn-wechat',
        type: 'button',
        class: 'v5-acct-menu-btn',
        on: {
          click: () => {
            onClose?.()
            onOpenWechatBindModal({ source: 'account_popover' })
          },
        },
      }, [
        h('span', { text: '微信收件' }, [], d),
        wxRightEl,
      ], d),
    )
  }

  if (typeof onOpenImContactsModal === 'function') {
    const pendingCount = Math.max(0, Number(imPendingInboundCount) || 0)
    const imRightEl = pendingCount > 0
      ? h('span', { id: 'v5-acct-im-status', class: 'v5-acct-im-pending' }, [
          h('span', { class: 'v5-acct-im-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { text: `${pendingCount} 条申请` }, [], d),
        ], d)
      : h('span', { id: 'v5-acct-im-status', class: 'v5-acct-arrow', text: '→' }, [], d)
    menuItems.push(
      h('button', {
        id: 'v5-acct-btn-im-contacts',
        type: 'button',
        class: 'v5-acct-menu-btn',
        on: {
          click: () => {
            onClose?.()
            onOpenImContactsModal({ source: 'account_popover' })
          },
        },
      }, [
        h('span', { text: '通讯录与称呼备注' }, [], d),
        imRightEl,
      ], d),
    )
  }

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
          h('span', { text: '更新日志' }, [], d),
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
          h('span', { text: '更新日志' }, [], d),
          h('span', { class: 'v5-acct-arrow', text: '↗' }, [], d),
        ], d),
  )

  if (authenticated) {
    menuItems.push(
      h('div', { class: 'v5-acct-menu-sep', 'aria-hidden': 'true' }, [], d),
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
      }, [h('span', { text: '退出登录' }, [], d)], d),
    )
  }

  const popover = h('aside', {
    id: 'v5-acct-popover',
    class: 'v5-acct-popover',
    role: 'dialog',
    'aria-label': '个人账号与额度概览',
    on: { click: (e) => e.stopPropagation?.() },
  }, [headEl, planSec, quotaSec, h('div', { class: 'v5-acct-menu' }, menuItems, d)], d)

  hostEl.appendChild(popover)
  return popover
}

// Slimmed 288px Pure Solid-Porcelain Account Popover (Plan A).
// Displays real identity + concise 1-line subtitle, live weekly-rolling (or legacy) quota strip,
// and slim 3-item menu (`助手与设置` / `平台联络与反馈` / `更新日志`) + Sign Out.
// Pure solid porcelain surface, safe DOM builders only, zero hardcoded prices, zero jargon.

import {
  formatCompactTokens,
  formatYuanShort,
  isBillingEnabled,
  state,
} from '../../modules/state.js'
import { clearEl, deriveUserMonogram, h, resolveDoc, svgEl } from './dom-utils.js'
import { isWechatBindEligible } from './wechat-bind-modal.js'

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function nonNegNum(v) {
  const n = Number(v ?? 0)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function formatWeeklyResetLabel(iso, { withTime = false } = {}) {
  if (!iso || typeof iso !== 'string') return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) {
    return iso.length >= 10 ? iso.slice(5, 10) : ''
  }
  const wd = WEEKDAYS_ZH[d.getDay()] || ''
  if (!withTime) return wd ? `${wd}滚动刷新` : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} 刷新`
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return wd ? `${wd} ${hh}:${mm}` : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`
}

function resolveWindowReassurance(pools, sub, nowMs = Date.now()) {
  const winSrc =
    (Array.isArray(pools) && pools.find((p) => nonNegNum(p?.windowCapPoints) > 0)) ||
    (nonNegNum(sub?.windowCapPoints) > 0 ? sub : null)
  if (!winSrc) {
    return {
      state: 'ok',
      shortText: '5 小时窗口充足',
      detailText: '5 小时高频窗口余量充足 · 加量包与余额自动衔接，前台对话永不中断。',
      remainingPct: 100,
    }
  }
  const cap = nonNegNum(winSrc.windowCapPoints)
  const resetMs = winSrc.windowResetAt ? Date.parse(winSrc.windowResetAt) : NaN
  const active = Number.isFinite(resetMs) && resetMs > nowMs
  const used = active ? Math.min(cap, nonNegNum(winSrc.windowUsedPoints)) : 0
  const rem = Math.max(0, cap - used)
  const remPct = cap > 0 ? Math.max(0, Math.min(100, Math.round((rem / cap) * 100))) : 100
  const hhmm = active ? formatWeeklyResetLabel(winSrc.windowResetAt, { withTime: true }).slice(-5) : ''
  if (rem <= 0) {
    return {
      state: 'capped',
      shortText: hhmm ? `5 小时窗口 ${hhmm} 恢复` : '5 小时窗口恢复中',
      detailText: `5 小时高频窗口已暂歇${hhmm ? `（${hhmm} 自动恢复）` : ''}，主顾问日常对话不受影响。`,
      remainingPct: 0,
    }
  }
  if (remPct <= 20) {
    return {
      state: 'low',
      shortText: `5 小时窗口余 ${remPct}%`,
      detailText: `5 小时高频窗口剩余 ${remPct}%${hhmm ? `（${hhmm} 自动恢复）` : ''}，主顾问对话持续畅通。`,
      remainingPct: remPct,
    }
  }
  return {
    state: 'ok',
    shortText: '5 小时窗口充足',
    detailText: `5 小时高频窗口剩余 ${remPct}% · 余额按需自动衔接，前台对话持续畅通。`,
    remainingPct: remPct,
  }
}

function findActiveSubscription(billing, activeAcc) {
  if (activeAcc?.activeSubscription && typeof activeAcc.activeSubscription === 'object') {
    return activeAcc.activeSubscription
  }
  if (billing?.activeSubscription && typeof billing.activeSubscription === 'object') {
    return billing.activeSubscription
  }
  const list = Array.isArray(billing?.billing_subscriptions)
    ? billing.billing_subscriptions
    : Array.isArray(billing?.subscriptions)
      ? billing.subscriptions
      : []
  return list.find((s) => s && (!s.status || s.status === 'active')) || list[0] || null
}

export function resolveAccountQuotaSnapshot() {
  const billing = state.billing || null
  const activeAcc = billing?.activeAccount || null
  const snap = billing?.billingSnapshot || null
  const pools = Array.isArray(snap?.pools) ? snap.pools : []
  const primaryPool = pools.find((p) => nonNegNum(p?.totalAmount) > 0) || pools[0] || null
  const cpy = Number(snap?.pointsPerYuan || billing?.creditsPerYuan || state.credits?.account?.creditsPerYuan || 100) || 100
  const sub = findActiveSubscription(billing, activeAcc)
  const usage = state.usageSummary || state.activeProject?.usageSummary || null
  const billingOn = isBillingEnabled(state.definition)

  const balanceCredits =
    snap?.wallet?.effectiveTotalBalancePoints ??
    activeAcc?.balanceCredits ??
    billing?.balanceCredits ??
    state.credits?.account?.balanceCredits ??
    0
  const balanceText = formatYuanShort(balanceCredits, cpy)
  const packPools = pools.filter((p) => p && p.planKind === 'project_pack' && nonNegNum(p.remainingAmount) > 0)

  const planKind = String(
    primaryPool?.planKind ||
      snap?.activePlan?.planKind ||
      sub?.planKind ||
      billing?.usage?.planKind ||
      '',
  )
  const resetPolicy = String(
    primaryPool?.resetPolicy ||
      sub?.resetPolicy ||
      billing?.usage?.resetPolicy ||
      '',
  )
  const isWeekly =
    sub?.resetPeriod === 'weekly' ||
    Number(sub?.periodDays) === 7 ||
    resetPolicy === 'weekly_rolling' ||
    planKind === 'weekly_rolling' ||
    nonNegNum(sub?.weeklyPointsIncluded) > 0 ||
    nonNegNum(sub?.weeklyLimit) > 0

  if (isWeekly) {
    let total = 0
    let used = 0
    if (primaryPool && nonNegNum(primaryPool.totalAmount) > 0) {
      total = nonNegNum(primaryPool.totalAmount)
      used = Math.min(total, nonNegNum(primaryPool.usedAmount))
    } else if (nonNegNum(sub?.weeklyPointsIncluded) > 0) {
      total = nonNegNum(sub.weeklyPointsIncluded)
      const rem = sub.weeklyPointsRemaining !== undefined ? nonNegNum(sub.weeklyPointsRemaining) : Math.max(0, total - nonNegNum(sub.weeklyPointsUsed))
      used = Math.max(0, total - rem)
    } else if (nonNegNum(sub?.weeklyLimit) > 0) {
      total = nonNegNum(sub.weeklyLimit)
      used = Math.min(total, nonNegNum(sub.weeklyUsed))
    } else if (nonNegNum(sub?.monthlyTokensTotal) > 0) {
      total = nonNegNum(sub.monthlyTokensTotal)
      used = Math.min(total, nonNegNum(sub.monthlyTokensUsed))
    } else if (nonNegNum(sub?.monthlyTokensIncluded) > 0) {
      total = nonNegNum(sub.monthlyTokensIncluded)
      used = Math.max(0, total - nonNegNum(sub.monthlyTokensRemaining))
    } else if (nonNegNum(billing?.usage?.limit) > 0) {
      total = nonNegNum(billing.usage.limit)
      used = Math.min(total, nonNegNum(billing.usage.used))
    }
    const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0
    const nextResetAt = String(
      primaryPool?.nextResetAt ||
        sub?.nextResetAt ||
        billing?.usage?.nextResetAt ||
        sub?.currentPeriodEnd ||
        snap?.activePlan?.periodEnd ||
        '',
    )
    const shortReset = formatWeeklyResetLabel(nextResetAt, { withTime: false })
    const fullReset = formatWeeklyResetLabel(nextResetAt, { withTime: true })
    const winInfo = resolveWindowReassurance(pools, sub)
    const planName = String(
      snap?.activePlan?.planLabel ||
        sub?.planLabel ||
        primaryPool?.planLabel ||
        '专业协同周套餐',
    )
    return {
      mode: 'weekly',
      isWeekly: true,
      isUsagePct: true,
      barTone: pct >= 100 ? 'is-zero' : pct >= 90 ? 'is-low' : '',
      planName,
      quotaLabel: '本周已用',
      headlineLeft: `本周已用 ${pct}%`,
      headlineRight: shortReset || '每 7 天滚动刷新',
      cycleLabel: '每 7 天滚动刷新',
      nextResetText: fullReset ? `下次滚动刷新：${fullReset}` : '每 7 天滚动刷新',
      readout: `${pct}%`,
      pct,
      windowInfo: winInfo,
      balanceCredits,
      balanceText,
      packCount: packPools.length,
      footText: billingOn ? `${winInfo.shortText} · 余额 ${balanceText}` : `${winInfo.shortText} · 每 7 天滚动刷新`,
    }
  }

  if (
    (planKind === 'project_pack' || planKind === 'trial_welcome' || planKind === 'referral_trial') &&
    primaryPool &&
    nonNegNum(primaryPool.totalAmount) > 0
  ) {
    const total = nonNegNum(primaryPool.totalAmount)
    const used = Math.min(total, nonNegNum(primaryPool.usedAmount))
    const pct = Math.min(100, Math.round((used / total) * 100))
    const label = planKind === 'project_pack' ? '加量包已用' : '体验额度已用'
    const exp = primaryPool.expiresAt ? `至 ${String(primaryPool.expiresAt).slice(0, 10)}` : '有效期内不重置'
    const winInfo = resolveWindowReassurance(pools, sub)
    return {
      mode: planKind,
      isWeekly: false,
      isUsagePct: true,
      barTone: pct >= 100 ? 'is-zero' : pct >= 90 ? 'is-low' : '',
      planName: primaryPool.planLabel || (planKind === 'project_pack' ? '项目加量包' : '新人体验方案'),
      quotaLabel: label,
      headlineLeft: `${label} ${pct}%`,
      headlineRight: '有效期内不重置',
      cycleLabel: '有效期内不重置',
      nextResetText: exp,
      readout: `${pct}%`,
      pct,
      windowInfo: winInfo,
      balanceCredits,
      balanceText,
      packCount: packPools.length,
      footText: billingOn ? `${exp} · 余额 ${balanceText}` : exp,
    }
  }

  if (sub && (nonNegNum(sub.monthlyTokensIncluded) > 0 || nonNegNum(sub.monthlyTokensTotal) > 0)) {
    const total = nonNegNum(sub.monthlyTokensTotal) || nonNegNum(sub.monthlyTokensIncluded)
    const used =
      sub.monthlyTokensUsed !== undefined
        ? Math.min(total, nonNegNum(sub.monthlyTokensUsed))
        : Math.max(0, total - nonNegNum(sub.monthlyTokensRemaining))
    const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0
    const endIso = sub.nextResetAt || sub.currentPeriodEnd || sub.periodEnd || ''
    const renewText = endIso ? `${String(endIso).slice(5, 10)} 刷新` : '周期算力池'
    const winInfo = resolveWindowReassurance(pools, sub)
    return {
      mode: 'monthly',
      isWeekly: false,
      isUsagePct: true,
      barTone: pct >= 100 ? 'is-zero' : pct >= 90 ? 'is-low' : '',
      planName: sub.planLabel || '专业协同方案',
      quotaLabel: '本周期已用',
      headlineLeft: `本周期已用 ${formatCompactTokens(used)} / ${formatCompactTokens(total)}`,
      headlineRight: renewText,
      cycleLabel: '按周期刷新',
      nextResetText: endIso ? `下次刷新：${String(endIso).slice(0, 10)}` : '按周期刷新',
      readout: `${formatCompactTokens(used)} / ${formatCompactTokens(total)}`,
      pct,
      windowInfo: winInfo,
      balanceCredits,
      balanceText,
      packCount: packPools.length,
      footText: `余额 ${balanceText} · ${renewText}`,
    }
  }

  if (usage && nonNegNum(usage.hardCapCredits || usage.includedCredits) > 0) {
    const total = nonNegNum(usage.hardCapCredits || usage.includedCredits)
    const used = nonNegNum(usage.spentCredits)
    const pct = Math.min(100, Math.round((used / total) * 100))
    return {
      mode: 'project_cap',
      isWeekly: false,
      isUsagePct: true,
      barTone: pct >= 100 ? 'is-zero' : pct >= 90 ? 'is-low' : '',
      planName: activeAcc?.type === 'organization' ? `企业协同 · ${activeAcc.name}` : '按量协作账户',
      quotaLabel: '当前项目额度',
      headlineLeft: `当前项目额度 ${pct}%`,
      headlineRight: `${formatYuanShort(used, cpy)} / ${formatYuanShort(total, cpy)}`,
      cycleLabel: '按项目用量结算',
      nextResetText: '按实际用量透明结算',
      readout: `${formatYuanShort(used, cpy)} / ${formatYuanShort(total, cpy)}`,
      pct,
      windowInfo: null,
      balanceCredits,
      balanceText,
      packCount: packPools.length,
      footText: `账户余额 ${balanceText}`,
    }
  }

  return {
    mode: billingOn ? 'payg' : 'workspace',
    isWeekly: false,
    isUsagePct: false,
    barTone: billingOn ? (balanceCredits <= 0 ? 'is-zero' : 'is-healthy') : 'is-healthy',
    planName: !billingOn
      ? '协作工作空间'
      : activeAcc?.type === 'organization'
        ? `企业账户 · ${activeAcc.name}`
        : state.me?.isGuest
          ? '体验账户'
          : '个人协同账户',
    quotaLabel: billingOn ? '账户可用余额' : '工作区状态',
    headlineLeft: billingOn ? `可用余额 ${balanceText}` : '工作区运行正常',
    headlineRight: billingOn ? '按量结算' : '已连接',
    cycleLabel: billingOn ? '按需随用随结' : '运行正常',
    nextResetText: billingOn ? '按成果与实际用量透明结算' : '已连接至工作空间',
    readout: billingOn ? balanceText : '正常',
    pct: billingOn ? (balanceCredits > 0 ? 100 : 0) : 100,
    windowInfo: null,
    balanceCredits,
    balanceText,
    packCount: packPools.length,
    footText: billingOn ? '按成果与实际用量结算' : '已连接至专属工作空间',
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
  const snapModes = state.billing?.billingSnapshot?.entitlements?.values?.collaborationModes
  if (Array.isArray(snapModes)) {
    return snapModes.includes('swarm')
  }
  return Boolean(state.me?.authenticated && !state.me?.isGuest)
}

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

  // 3. Slim Menu (3 Core Items + Sign Out / Login)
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

  // Row 2: `平台联络与反馈`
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

  // Row 3: `更新日志`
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

  const popover = h('aside', {
    id: 'v5-acct-popover',
    class: 'v5-acct-popover',
    role: 'dialog',
    'aria-label': '个人账号与额度概览',
    on: { click: (e) => e.stopPropagation?.() },
  }, [headEl, quotaSec, h('div', { class: 'v5-acct-menu' }, menuItems, d)], d)

  hostEl.appendChild(popover)
  return popover
}

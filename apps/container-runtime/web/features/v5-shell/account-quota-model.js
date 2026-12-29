// Pure account quota & entitlement view-model derivation for Account Popover & Settings Center.
// Supports weekly rolling, trial_welcome free trial, monthly/daily pass pools & monthlyPassOnly protection.

import { formatCompactTokens, formatYuanShort, isBillingEnabled, state } from '../../modules/state.js'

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

function resolveWindowReassurance(pools, sub, nowMs = Date.now(), passOnly = false) {
  const winSrc =
    (Array.isArray(pools) && pools.find((p) => nonNegNum(p?.windowCapPoints) > 0)) ||
    (nonNegNum(sub?.windowCapPoints) > 0 ? sub : null)
  if (!winSrc) {
    return {
      state: 'ok',
      shortText: '5 小时窗口充足',
      detailText: passOnly
        ? '仅消耗免费体验额度与月卡池 · 绝不扣除按量钱包。'
        : '5 小时高频窗口余量充足 · 加量包与余额自动衔接，前台对话永不中断。',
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
    detailText: passOnly ? `5 小时高频窗口剩余 ${remPct}% · 绝不扣除按量钱包。` : `5 小时高频窗口剩余 ${remPct}% · 余额按需自动衔接，前台对话持续畅通。`,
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
  const passOnly = Boolean(
    billing?.monthlyPassOnly === true ||
    billing?.allowWalletDraw === false ||
    billing?.laneQuota?.monthlyPassOnly === true ||
    billing?.laneQuota?.allowWalletDraw === false ||
    snap?.wallet?.allowWalletDraw === false ||
    state.v5QuotaStatus?.monthlyPassOnly === true ||
    state.v5QuotaStatus?.allowWalletDraw === false,
  )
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
    const winInfo = resolveWindowReassurance(pools, sub, Date.now(), passOnly)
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
      monthlyPassOnly: passOnly,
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
      footText: passOnly ? `${winInfo.shortText} · 绝不扣除按量钱包` : (billingOn ? `${winInfo.shortText} · 余额 ${balanceText}` : `${winInfo.shortText} · 每 7 天滚动刷新`),
    }
  }

  if (
    (planKind === 'project_pack' || planKind === 'trial_welcome' || planKind === 'referral_trial') &&
    primaryPool &&
    nonNegNum(primaryPool.totalAmount) > 0
  ) {
    const total = nonNegNum(primaryPool.totalAmount)
    const used = Math.min(total, nonNegNum(primaryPool.usedAmount))
    const rem = Math.max(0, total - used)
    const pct = Math.min(100, Math.round((used / total) * 100))
    const isTrial = planKind === 'trial_welcome' || planKind === 'referral_trial'
    const label = planKind === 'project_pack' ? '加量包已用' : (passOnly ? '免费体验额度' : '体验额度已用')
    const exp = primaryPool.expiresAt ? `至 ${String(primaryPool.expiresAt).slice(0, 10)}` : '有效期内不重置'
    const winInfo = resolveWindowReassurance(pools, sub, Date.now(), passOnly)
    return {
      mode: planKind,
      isWeekly: false,
      isUsagePct: true,
      monthlyPassOnly: passOnly,
      barTone: pct >= 100 ? 'is-zero' : pct >= 90 ? 'is-low' : '',
      planName: primaryPool.planLabel || (planKind === 'project_pack' ? '项目加量包' : '免费体验额度'),
      quotaLabel: label,
      headlineLeft: passOnly && isTrial ? `免费体验剩余 ${rem.toLocaleString('en-US')} / ${total.toLocaleString('en-US')}` : `${label} ${pct}%`,
      headlineRight: passOnly && rem <= 0 ? '开通月卡' : '有效期内不重置',
      cycleLabel: '有效期内不重置',
      nextResetText: passOnly && rem <= 0 ? '体验额度已用完，开通月卡继续使用' : exp,
      readout: `${pct}%`,
      pct,
      windowInfo: winInfo,
      balanceCredits,
      balanceText,
      packCount: packPools.length,
      footText: passOnly ? '仅用体验与月卡 · 绝不扣除按量钱包' : (billingOn ? `${exp} · 余额 ${balanceText}` : exp),
    }
  }

  if (passOnly && primaryPool && nonNegNum(primaryPool.totalAmount) > 0) {
    const total = nonNegNum(primaryPool.totalAmount)
    const used = Math.min(total, nonNegNum(primaryPool.usedAmount))
    const rem = Math.max(0, total - used)
    const pct = Math.min(100, Math.round((used / total) * 100))
    const isDaily = primaryPool.resetPolicy === 'daily' || primaryPool.planKind === 'daily_pass_compat'
    const poolTitle = isDaily ? '月卡日池' : '月卡额度'
    const nextIso = primaryPool.nextResetAt || primaryPool.expiresAt || ''
    const renewText = nextIso ? `${String(nextIso).slice(5, 10)} 刷新` : (isDaily ? '每日刷新' : '月卡周期')
    const winInfo = resolveWindowReassurance(pools, sub, Date.now(), true)
    return {
      mode: 'monthly',
      isWeekly: false,
      isUsagePct: true,
      monthlyPassOnly: true,
      barTone: pct >= 100 ? 'is-zero' : pct >= 90 ? 'is-low' : '',
      planName: primaryPool.planLabel || snap?.activePlan?.planLabel || poolTitle,
      quotaLabel: poolTitle,
      headlineLeft: `${poolTitle}剩余 ${rem.toLocaleString('en-US')} / ${total.toLocaleString('en-US')}`,
      headlineRight: rem <= 0 ? '升级月卡' : renewText,
      cycleLabel: renewText,
      nextResetText: rem <= 0 ? '今日月卡额度已用完，可升级月卡' : renewText,
      readout: `${pct}%`,
      pct,
      windowInfo: winInfo,
      balanceCredits: 0,
      balanceText: '¥0.00',
      packCount: packPools.length,
      footText: '仅用体验与月卡 · 绝不扣除按量钱包',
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
    const winInfo = resolveWindowReassurance(pools, sub, Date.now(), passOnly)
    return {
      mode: 'monthly',
      monthlyPassOnly: passOnly,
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
      footText: passOnly ? `${renewText} · 绝不扣除按量钱包` : `余额 ${balanceText} · ${renewText}`,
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

  if (passOnly && billingOn) {
    return {
      mode: 'pass_only',
      isWeekly: false,
      isUsagePct: true,
      monthlyPassOnly: true,
      barTone: 'is-zero',
      planName: '月卡专享账户',
      quotaLabel: '体验与月卡额度',
      headlineLeft: '体验或月卡额度已用完',
      headlineRight: '开通月卡',
      cycleLabel: '仅用体验与月卡',
      nextResetText: '开通或升级月卡继续使用 · 绝不扣除按量钱包',
      readout: '0%',
      pct: 0,
      windowInfo: null,
      balanceCredits: 0,
      balanceText: '¥0.00',
      packCount: 0,
      footText: '绝不扣除按量钱包 · 开通月卡继续使用',
    }
  }

  return {
    mode: billingOn ? 'payg' : 'workspace',
    monthlyPassOnly: false,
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

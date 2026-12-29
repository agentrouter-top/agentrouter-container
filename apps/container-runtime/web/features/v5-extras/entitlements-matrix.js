// Normalized BillingSnapshot v2.0 Pool Breakdown & 7-Capability Entitlements Matrix UI (`v5-extras`).
// Strictly pure safe DOM `h(...)` builders only:
//   - Zero blur filters, zero raw HTML injection, zero native dialogs
//   - Zero banned jargon, cool porcelain & twilight indigo/pine palette only
//   - Fits cleanly inside fixed-geometry 880x640px (ΔW=0/ΔH=0) centered modal scroll body.

import { h } from './dom-utils.js'
import { formatCnyCredits } from './dual-pool-meter.js'
import { isMonthlyPassOnlyConfig } from './plans-store-checkout.js'

export const AUTHORITY_MODE_LABELS_ZH = Object.freeze({
  standalone: '独立账本',
  platform_shared: '平台统一账户',
  hybrid: '应用方案 + 平台余额协同',
})

export const POOL_KIND_LABELS_ZH = Object.freeze({
  trial_welcome: '新人体验额度',
  referral_trial: '邀请体验额度',
  project_pack: '项目加量包',
  weekly_rolling: '周度循环池',
  monthly_pool: '月度算力池',
  daily_pass_compat: '通用日卡（满额自动顺延）',
})

export const POOL_SCOPE_LABELS_ZH = Object.freeze({
  app_scoped: '应用专属',
  platform_universal: '平台通用',
  bundle: '组合方案',
})

export const RESET_POLICY_LABELS_ZH = Object.freeze({
  never: '有效期内不重置',
  daily_soft_spill: '单日满额自动顺延',
  weekly_rolling: '每 7 天滚动刷新',
  monthly_cycle: '按月刷新',
})

export const CANONICAL_ENTITLEMENT_META = Object.freeze([
  { key: 'collaborationModes', kind: 'enum_set', label: 'AI 协作模式', unit: '' },
  { key: 'liveTeamBoard', kind: 'boolean', label: '实时专家白板', unit: '' },
  { key: 'maxActiveProjects', kind: 'limit', label: '并行活跃工程', unit: '个' },
  { key: 'meetingCaptureEnabled', kind: 'boolean', label: '会议录音与转写', unit: '' },
  { key: 'meetingCaptureMaxMinutes', kind: 'limit', label: '单场会议转写时长', unit: '分钟' },
  { key: 'wechatChannelsLimit', kind: 'limit', label: '微信助手渠道', unit: '个' },
  { key: 'peerAgentContactsLimit', kind: 'limit', label: '跨端协同联系人', unit: '位' },
])

const MODE_LABELS_ZH = Object.freeze({
  single: '单主顾问对话',
  teamwork: '标准团队协作',
  swarm: '专家团多角色并行',
})

function nonNegInt(v) {
  const n = Number(v ?? 0)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function formatCompactAmount(n) {
  const v = nonNegInt(n)
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`
  return v.toLocaleString('en-US')
}

function formatExpiryShort(iso) {
  if (!iso || typeof iso !== 'string') return ''
  return iso.length >= 10 ? iso.slice(0, 10) : iso
}

export function formatResetDateTimeShort(iso) {
  if (!iso || typeof iso !== 'string') return ''
  if (!iso.includes('T') && iso.length >= 10) return iso.slice(0, 10)
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return iso.slice(0, 10)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatResetClockHm(iso) {
  if (!iso || typeof iso !== 'string') return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return iso.length >= 16 ? iso.slice(11, 16) : ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * Computes the calm compact 5-hour rolling window status copy for a quota pool.
 * Returns `null` when the plan has NO short rolling window (`windowCapPoints <= 0 || null`)
 * so the UI hides it completely.
 */
export function computePoolWindowPillInfo(pool, nowMs = Date.now()) {
  if (!pool || !pool.windowCapPoints || Number(pool.windowCapPoints) <= 0) return null
  const cap = nonNegInt(pool.windowCapPoints)
  if (cap <= 0) return null
  const secs = pool.windowSeconds && Number(pool.windowSeconds) > 0 ? nonNegInt(pool.windowSeconds) : 18000
  const hours = secs % 3600 === 0 ? Math.max(1, Math.round(secs / 3600)) : Math.max(1, Math.round(secs / 3600))
  const hoursLabel = `${hours} 小时`
  const resetMs = pool.windowResetAt ? Date.parse(pool.windowResetAt) : NaN
  const active = Number.isFinite(resetMs) && resetMs > nowMs
  const used = active ? Math.min(cap, nonNegInt(pool.windowUsedPoints)) : 0
  const remaining = Math.max(0, cap - used)
  const remainingPct = Math.max(0, Math.min(100, Math.round((remaining / cap) * 100)))
  const state = remaining <= 0 ? 'capped' : remainingPct <= 20 ? 'low' : 'ok'
  if (active) {
    const hhmm = formatResetClockHm(pool.windowResetAt)
    return {
      active: true,
      hoursLabel,
      remaining,
      cap,
      remainingPct,
      resetHm: hhmm,
      state,
      text: `${hoursLabel}高频窗剩余 ${remainingPct}% · ${hhmm} 自动恢复（主顾问问答不受影响）`,
    }
  }
  return {
    active: false,
    hoursLabel,
    remaining: cap,
    cap,
    remainingPct: 100,
    resetHm: null,
    state: 'ok',
    text: `${hoursLabel}高频窗剩余 100% · 首次消耗起计时（主顾问问答不受影响）`,
  }
}

/**
 * Resolves period-aware, zero-jargon Chinese quota copy for `plans-view.js` across
 * `weekly_rolling`, `project_pack`, `trial_welcome`, `daily_pass_compat`, and `monthly_pool`.
 */
export function resolvePeriodUsageCopy(config, pct) {
  const snap = config?.billingSnapshot || null
  const pools = Array.isArray(snap?.pools) ? snap.pools : []
  const primaryPool = pools.find((p) => p.totalAmount > 0) || pools[0] || null
  const planKind = String(
    primaryPool?.planKind || snap?.activePlan?.planKind || config?.usage?.planKind || 'monthly_pool',
  )
  const resetPolicy = String(
    primaryPool?.resetPolicy ||
      config?.usage?.resetPolicy ||
      (planKind === 'weekly_rolling'
        ? 'weekly_rolling'
        : planKind === 'project_pack' || planKind === 'trial_welcome' || planKind === 'referral_trial'
          ? 'never'
          : planKind === 'daily_pass_compat'
            ? 'daily_soft_spill'
            : 'monthly_cycle'),
  )
  const nextResetAt = String(primaryPool?.nextResetAt || config?.usage?.nextResetAt || '')
  const expiresAt = String(
    primaryPool?.expiresAt || snap?.activePlan?.periodEnd || config?.usage?.expiresAt || '',
  )
  const renewDate = String(config?.usage?.renewDate || '')
  const windowPool = pools.find((p) => p.windowCapPoints && Number(p.windowCapPoints) > 0) || null
  const windowInfo = computePoolWindowPillInfo(windowPool)

  if (planKind === 'weekly_rolling' || resetPolicy === 'weekly_rolling') {
    const resetSuffix = nextResetAt
      ? `每 7 天滚动刷新 · 下次 ${formatResetDateTimeShort(nextResetAt)}`
      : renewDate
        ? `每 7 天滚动刷新 · ${renewDate} 刷新`
        : '每 7 天滚动刷新'
    return {
      planKind,
      resetPolicy,
      cycleTag: '每 7 天滚动刷新',
      usageFootText: `本周已用 ${pct}% · ${resetSuffix}`,
      zeroBannerTitle: '本周套餐额度已用尽（0%）',
      windowInfo,
    }
  }
  if (planKind === 'project_pack') {
    const expStr = formatExpiryShort(expiresAt)
    return {
      planKind,
      resetPolicy,
      cycleTag: '项目加量包 · 有效期内不重置',
      usageFootText: `加量包已用 ${pct}% · 有效期内不重置${expStr ? ` · 至 ${expStr}` : ''}`,
      zeroBannerTitle: '加量包额度已用尽（0%）',
      windowInfo,
    }
  }
  if (planKind === 'trial_welcome' || planKind === 'referral_trial') {
    const expStr = formatExpiryShort(expiresAt)
    return {
      planKind,
      resetPolicy,
      cycleTag: '体验额度 · 有效期内不重置',
      usageFootText: `体验额度已用 ${pct}% · 有效期内不重置${expStr ? ` · 至 ${expStr}` : ''}`,
      zeroBannerTitle: '体验额度已用尽（0%）',
      windowInfo,
    }
  }
  if (planKind === 'daily_pass_compat' || resetPolicy === 'daily_soft_spill') {
    const resetSuffix = nextResetAt
      ? `单日满额自动顺延 · 下次 ${formatResetDateTimeShort(nextResetAt)}`
      : '单日满额自动顺延'
    return {
      planKind,
      resetPolicy,
      cycleTag: '每日刷新 · 满额自动顺延',
      usageFootText: `本周期已用 ${pct}% · ${resetSuffix}`,
      zeroBannerTitle: '本周期额度已用尽（0%）',
      windowInfo,
    }
  }
  const refDate = renewDate || formatExpiryShort(nextResetAt) || formatExpiryShort(expiresAt)
  const cycleTag =
    refDate && refDate.length >= 7
      ? `${refDate.slice(0, 7)} 计费周期`
      : (() => {
          const now = new Date()
          return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')} 计费周期`
        })()
  const resetSuffix = nextResetAt
    ? `按月刷新 · 下次 ${formatResetDateTimeShort(nextResetAt)}`
    : renewDate
      ? `按月刷新 · ${renewDate} 刷新`
      : '按月刷新'
  return {
    planKind,
    resetPolicy,
    cycleTag,
    usageFootText: `本周期已用 ${pct}% · ${resetSuffix}`,
    zeroBannerTitle: '本周期套餐额度已用尽（0%）',
    windowInfo,
  }
}

function normalizePool(raw) {
  if (!raw || typeof raw !== 'object') return null
  const poolId = String(raw.poolId || '').trim()
  if (!poolId) return null
  const rawWinCap =
    raw.windowCapPoints !== null && raw.windowCapPoints !== undefined && Number(raw.windowCapPoints) > 0
      ? nonNegInt(raw.windowCapPoints)
      : null
  const rawWinSecs =
    rawWinCap !== null
      ? raw.windowSeconds !== null && raw.windowSeconds !== undefined && Number(raw.windowSeconds) > 0
        ? nonNegInt(raw.windowSeconds)
        : 18000
      : null
  return {
    poolId,
    sourceAuthority: raw.sourceAuthority === 'platform_store' ? 'platform_store' : 'local',
    scope: String(raw.scope || 'app_scoped'),
    planKind: String(raw.planKind || 'monthly_pool'),
    planId: String(raw.planId || ''),
    planLabel: String(raw.planLabel || POOL_KIND_LABELS_ZH[raw.planKind] || '算力方案'),
    priority: nonNegInt(raw.priority || 200),
    unit: raw.unit === 'points' ? 'points' : 'billable_tokens',
    totalAmount: nonNegInt(raw.totalAmount),
    usedAmount: nonNegInt(raw.usedAmount),
    remainingAmount: nonNegInt(raw.remainingAmount),
    resetPolicy: String(raw.resetPolicy || 'monthly_cycle'),
    nextResetAt: raw.nextResetAt ? String(raw.nextResetAt) : null,
    expiresAt: raw.expiresAt ? String(raw.expiresAt) : null,
    windowSeconds: rawWinSecs,
    windowCapPoints: rawWinCap,
    windowUsedPoints: rawWinCap !== null ? nonNegInt(raw.windowUsedPoints) : 0,
    windowResetAt: rawWinCap !== null && raw.windowResetAt ? String(raw.windowResetAt) : null,
    softSpillOnLimit: raw.softSpillOnLimit !== false,
    workerPoolCapAmount:
      raw.workerPoolCapAmount !== null && raw.workerPoolCapAmount !== undefined
        ? nonNegInt(raw.workerPoolCapAmount)
        : null,
    workerPoolUsedAmount: nonNegInt(raw.workerPoolUsedAmount),
    workerFrozenReason: raw.workerFrozenReason ? String(raw.workerFrozenReason) : null,
  }
}

function cloneUpgradeTargets(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue
    out[k] = {
      planId: v.planId ? String(v.planId) : null,
      planName: v.planName ? String(v.planName) : null,
      priceCredits: v.priceCredits !== undefined ? nonNegInt(v.priceCredits) : undefined,
      value: v.value,
      byValue: v.byValue && typeof v.byValue === 'object' ? { ...v.byValue } : undefined,
    }
  }
  return out
}

/**
 * Normalizes `billing.billingSnapshot` (v2.0) + legacy billing/entitlements payloads into one
 * deterministic snapshot shape shared identically across `standalone`, `platform_shared`, and `hybrid`.
 */
export function normalizeBillingSnapshotFromApi({ billing = null, entitlements = null } = {}) {
  const rawSnap =
    (billing?.billingSnapshot && typeof billing.billingSnapshot === 'object' && billing.billingSnapshot) ||
    (entitlements?.billingSnapshot && typeof entitlements.billingSnapshot === 'object' && entitlements.billingSnapshot) ||
    null

  const resolvedEnt =
    rawSnap?.entitlements ||
    entitlements?.entitlements ||
    billing?.entitlements ||
    (entitlements && typeof entitlements === 'object' && entitlements.values ? entitlements : null)

  const definitions = Array.isArray(billing?.entitlementDefinitions)
    ? billing.entitlementDefinitions
    : Array.isArray(entitlements?.definitions)
      ? entitlements.definitions
      : []

  if (!rawSnap && !resolvedEnt) return null

  const cpy = Number(rawSnap?.pointsPerYuan || billing?.creditsPerYuan || 100) || 100
  const authorityMode = String(
    rawSnap?.authorityMode || billing?.billingAuthorityMode || 'standalone',
  )
  const fallbackBal = nonNegInt(billing?.activeAccount?.balanceCredits ?? billing?.balanceCredits ?? 0)
  const fallbackHeld = nonNegInt(billing?.activeAccount?.heldCredits ?? billing?.activeWallet?.heldCredits ?? 0)
  const rawWallet = rawSnap?.wallet && typeof rawSnap.wallet === 'object' ? rawSnap.wallet : null

  const wallet = {
    localBalancePoints: rawWallet ? nonNegInt(rawWallet.localBalancePoints) : fallbackBal,
    platformBalancePoints: rawWallet ? nonNegInt(rawWallet.platformBalancePoints) : 0,
    effectiveTotalBalancePoints: rawWallet
      ? nonNegInt(rawWallet.effectiveTotalBalancePoints)
      : fallbackBal,
    heldPoints: rawWallet ? nonNegInt(rawWallet.heldPoints) : fallbackHeld,
    autoPlatformOverflow: rawWallet ? rawWallet.autoPlatformOverflow !== false : true,
    allowWalletDraw: rawWallet && typeof rawWallet.allowWalletDraw === 'boolean'
      ? rawWallet.allowWalletDraw
      : !(billing?.allowWalletDraw === false || billing?.monthlyPassOnly === true),
  }

  const pools = Array.isArray(rawSnap?.pools)
    ? rawSnap.pools
        .map(normalizePool)
        .filter(Boolean)
        .sort((a, b) => a.priority - b.priority || a.poolId.localeCompare(b.poolId))
    : []

  const activePlan =
    rawSnap?.activePlan && typeof rawSnap.activePlan === 'object'
      ? {
          subscriptionId: String(rawSnap.activePlan.subscriptionId || ''),
          planId: String(rawSnap.activePlan.planId || ''),
          planLabel: String(rawSnap.activePlan.planLabel || ''),
          scope: String(rawSnap.activePlan.scope || 'app_scoped'),
          planKind: String(rawSnap.activePlan.planKind || 'monthly_pool'),
          periodStart: rawSnap.activePlan.periodStart ? String(rawSnap.activePlan.periodStart) : null,
          periodEnd: rawSnap.activePlan.periodEnd ? String(rawSnap.activePlan.periodEnd) : null,
          workerFrozenReason: rawSnap.activePlan.workerFrozenReason
            ? String(rawSnap.activePlan.workerFrozenReason)
            : null,
        }
      : null

  const entValues =
    resolvedEnt?.values && typeof resolvedEnt.values === 'object' ? { ...resolvedEnt.values } : {}
  const upgradeTargets = cloneUpgradeTargets(
    resolvedEnt?.upgradeTargets || resolvedEnt?.upgradePathByFeature,
  )

  return {
    schemaVersion: '2.0',
    authorityMode,
    pointsPerYuan: cpy,
    wallet,
    pools,
    activePlan,
    entitlements: {
      planId: resolvedEnt?.planId ? String(resolvedEnt.planId) : activePlan?.planId || null,
      planName: resolvedEnt?.planName ? String(resolvedEnt.planName) : activePlan?.planLabel || null,
      isOperator: Boolean(resolvedEnt?.isOperator),
      values: entValues,
      upgradeTargets,
    },
    entitlementDefinitions: definitions.map((d) => ({
      key: String(d.key),
      kind: String(d.kind || 'boolean'),
      label: String(d.label || d.key),
      unit: d.unit ? String(d.unit) : '',
    })),
    syncMeta: {
      degraded: Boolean(rawSnap?.syncMeta?.degraded),
      authoritativeSource: String(rawSnap?.syncMeta?.authoritativeSource || 'local_pg'),
    },
  }
}

export function cloneBillingSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return null
  return {
    ...snap,
    wallet: { ...snap.wallet },
    pools: Array.isArray(snap.pools) ? snap.pools.map((p) => ({ ...p })) : [],
    activePlan: snap.activePlan ? { ...snap.activePlan } : null,
    entitlements: {
      ...snap.entitlements,
      values: { ...(snap.entitlements?.values || {}) },
      upgradeTargets: cloneUpgradeTargets(snap.entitlements?.upgradeTargets),
    },
    entitlementDefinitions: Array.isArray(snap.entitlementDefinitions)
      ? snap.entitlementDefinitions.map((d) => ({ ...d }))
      : [],
    syncMeta: { ...(snap.syncMeta || { degraded: false, authoritativeSource: 'local_pg' }) },
  }
}

/**
 * Turns resolved entitlements into crisp zero-jargon capability rows for all 7 canonical features.
 */
export function deriveEntitlementMatrixRows(snapshot) {
  if (!snapshot?.entitlements) return []
  const values = snapshot.entitlements.values || {}
  const targets = snapshot.entitlements.upgradeTargets || {}
  const isOp = Boolean(snapshot.entitlements.isOperator)
  const defByKey = new Map((snapshot.entitlementDefinitions || []).map((d) => [d.key, d]))
  const meetingOn = values.meetingCaptureEnabled !== false

  const rows = []
  for (const meta of CANONICAL_ENTITLEMENT_META) {
    const def = defByKey.get(meta.key)
    const label = def?.label || meta.label
    const unit = def?.unit || meta.unit || ''
    const hasVal = Object.prototype.hasOwnProperty.call(values, meta.key)
    const val = hasVal ? values[meta.key] : undefined
    const rawTarget = targets[meta.key] || null

    if (meta.key === 'collaborationModes') {
      const modes = Array.isArray(val) ? val.map(String) : ['teamwork']
      const hasSwarm = isOp || modes.includes('swarm')
      const hasTeamwork = isOp || modes.includes('teamwork')
      const swarmTarget = rawTarget?.byValue?.swarm || rawTarget
      const targetPlan = !hasSwarm && swarmTarget?.planName ? swarmTarget : null
      rows.push({
        key: meta.key,
        label,
        status: hasSwarm ? 'active' : hasTeamwork ? 'limited' : 'locked',
        statusText: hasSwarm ? '已开通' : hasTeamwork ? '标准已开' : '升级解锁',
        valueText: hasSwarm
          ? `${MODE_LABELS_ZH.teamwork} · ${MODE_LABELS_ZH.swarm}`
          : hasTeamwork
            ? `${MODE_LABELS_ZH.teamwork}（专家团待升级）`
            : MODE_LABELS_ZH.single,
        upgradeTarget: targetPlan,
      })
      continue
    }

    if (meta.kind === 'boolean') {
      const enabled = isOp || Boolean(val)
      const targetPlan = !enabled && rawTarget?.planName ? rawTarget : null
      rows.push({
        key: meta.key,
        label,
        status: enabled ? 'active' : 'locked',
        statusText: enabled ? '已开通' : '升级解锁',
        valueText: enabled ? '当前方案可用' : targetPlan ? `升级至「${targetPlan.planName}」解锁` : '当前方案暂未包含',
        upgradeTarget: targetPlan,
      })
      continue
    }

    // limit kind: 0 means unlimited (per entitlements-service.ts)
    if (meta.key === 'meetingCaptureMaxMinutes' && !meetingOn && !isOp) {
      const mtgTarget = targets.meetingCaptureEnabled || rawTarget
      rows.push({
        key: meta.key,
        label,
        status: 'locked',
        statusText: '升级解锁',
        valueText: '开启会议录音后可用',
        upgradeTarget: mtgTarget?.planName ? mtgTarget : null,
      })
      continue
    }

    const num = typeof val === 'number' && Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0
    const unlimited = isOp || num === 0
    const targetPlan = !unlimited && rawTarget?.planName ? rawTarget : null
    rows.push({
      key: meta.key,
      label,
      status: unlimited ? 'active' : 'limited',
      statusText: unlimited ? '不限额度' : `上限 ${num}${unit}`,
      valueText: unlimited ? '当前方案不限' : `单账号最多 ${num} ${unit}`,
      upgradeTarget: targetPlan,
    })
  }
  return rows
}

function formatPoolAmount(pool, cpy) {
  if (pool.unit === 'points') {
    return `剩 ¥${formatCnyCredits(pool.remainingAmount, cpy)} / ¥${formatCnyCredits(pool.totalAmount, cpy)}`
  }
  return `剩 ${formatCompactAmount(pool.remainingAmount)} / ${formatCompactAmount(pool.totalAmount)} 算力`
}

/**
 * Renders normalized BillingSnapshot v2.0 4-tier pool waterfall & wallet breakdown inside `.v5x-bm-body`.
 */
export function buildBillingSnapshotPoolsNode(d, config, { onOpenBillingPortal = null } = {}) {
  const snap = config?.billingSnapshot
  if (!snap) return null
  const hasPools = Array.isArray(snap.pools) && snap.pools.length > 0
  const hasMultiWallet = snap.authorityMode !== 'standalone' || snap.wallet.platformBalancePoints > 0
  if (!hasPools && !hasMultiWallet && !snap.syncMeta?.degraded) return null

  const passOnly = snap.wallet?.allowWalletDraw === false || isMonthlyPassOnlyConfig(config)
  const cpy = snap.pointsPerYuan || config?.creditsPerYuan || 100
  const modeLabel = passOnly ? '仅用体验与月卡' : (AUTHORITY_MODE_LABELS_ZH[snap.authorityMode] || '独立账本')
  const totalYuan = formatCnyCredits(snap.wallet.effectiveTotalBalancePoints, cpy)

  const headerChildren = [
    h('div', { class: 'v5x-sp-pool-title-wrap' }, [
      h('h2', { class: 'v5x-ledger-h2', text: '额度池构成与优先抵扣顺序' }, [], d),
      h('span', { class: 'v5x-ent-mode-pill', dataset: { authorityMode: snap.authorityMode }, text: modeLabel }, [], d),
    ], d),
    h('div', { class: 'v5x-sp-pool-bal-wrap' }, passOnly ? [
      h('span', { class: 'v5x-mono v5x-sp-pool-bal', text: '绝不扣除按量钱包' }, [], d),
    ] : [
      h('span', { class: 'v5x-mono v5x-sp-pool-bal', text: `真实总余额 ¥${totalYuan}` }, [], d),
      onOpenBillingPortal
        ? h('button', {
            type: 'button', class: 'v5x-qr-link', text: '充值 / 管理 ↗',
            on: { click: () => onOpenBillingPortal({ tab: 'wallet' }) },
          }, [], d)
        : null,
    ], d),
  ]

  const cardChildren = [h('div', { class: 'v5x-sp-pool-head' }, headerChildren, d)]

  if (snap.syncMeta?.degraded) {
    cardChildren.push(
      h('div', { class: 'v5x-ent-degraded-note', role: 'status', text: '平台账本短暂同步中，当前由本地主顾问保护线平稳兜底，历史文件与对话不受影响。' }, [], d),
    )
  }

  if (!passOnly && (hasMultiWallet || snap.wallet.heldPoints > 0)) {
    const parts = [`应用余额 ¥${formatCnyCredits(snap.wallet.localBalancePoints, cpy)}`]
    if (snap.authorityMode !== 'standalone' || snap.wallet.platformBalancePoints > 0) {
      parts.push(`平台统一余额 ¥${formatCnyCredits(snap.wallet.platformBalancePoints, cpy)}`)
    }
    if (snap.wallet.heldPoints > 0) {
      parts.push(`托管中 ¥${formatCnyCredits(snap.wallet.heldPoints, cpy)}`)
    }
    if (snap.authorityMode === 'hybrid' && snap.wallet.autoPlatformOverflow) {
      parts.push('应用额度用尽自动顺延至平台余额')
    }
    cardChildren.push(h('div', { class: 'v5x-sp-wallet-strip v5x-mono', text: parts.join(' · ') }, [], d))
  }

  if (hasPools) {
    const poolList = h('div', { class: 'v5x-sp-pool-list' }, snap.pools.map((pool, idx) => {
      const pct = pool.totalAmount > 0 ? Math.min(100, Math.round((pool.remainingAmount / pool.totalAmount) * 100)) : 0
      const kindLabel = POOL_KIND_LABELS_ZH[pool.planKind] || pool.planLabel
      const scopeLabel = POOL_SCOPE_LABELS_ZH[pool.scope] || '应用专属'
      const resetLabel =
        pool.planKind === 'project_pack' && pool.resetPolicy === 'never'
          ? '有效期内不重置'
          : RESET_POLICY_LABELS_ZH[pool.resetPolicy] || '按周期刷新'
      const nextResetStr = pool.nextResetAt ? formatResetDateTimeShort(pool.nextResetAt) : ''
      const expStr = formatExpiryShort(pool.expiresAt)
      const metaParts = [scopeLabel, resetLabel]
      if (nextResetStr) metaParts.push(`下次刷新 ${nextResetStr}`)
      if (expStr) metaParts.push(`有效期至 ${expStr}`)

      const winInfo = computePoolWindowPillInfo(pool)
      const windowNode = winInfo
        ? h('div', {
            class: `v5x-sp-pool-window v5x-mono${winInfo.state === 'capped' ? ' is-capped' : winInfo.state === 'low' ? ' is-low' : ''}`,
            dataset: { poolWindowState: winInfo.state },
            text: winInfo.text,
          }, [], d)
        : null

      let tasteSplitNode = null
      if (pool.workerFrozenReason) {
        tasteSplitNode = h('div', {
          class: 'v5x-sp-pool-sub',
          text: passOnly ? '体验专才额度已保护暂停，主顾问对话与现有文件保持畅通；开通或升级月卡后立即恢复全量协作。' : '体验专才额度已保护暂停，主顾问对话与现有文件保持畅通；充值或开通套餐后立即恢复全量协作。',
        }, [], d)
      } else if (pool.workerPoolCapAmount !== null) {
        const fdReserve = Math.max(0, pool.totalAmount - pool.workerPoolCapAmount)
        const wkRem = Math.max(0, pool.workerPoolCapAmount - pool.workerPoolUsedAmount)
        const wkText = pool.unit === 'points'
          ? `专才体验剩 ¥${formatCnyCredits(wkRem, cpy)} · 主顾问常驻保护 ¥${formatCnyCredits(fdReserve, cpy)}`
          : `专才体验剩 ${formatCompactAmount(wkRem)} · 主顾问常驻保护 ${formatCompactAmount(fdReserve)}`
        tasteSplitNode = h('div', { class: 'v5x-sp-pool-sub v5x-mono', text: wkText }, [], d)
      }

      return h('div', { class: 'v5x-sp-pool-row', dataset: { poolId: pool.poolId, planKind: pool.planKind } }, [
        h('div', { class: 'v5x-sp-pool-row-top' }, [
          h('div', { class: 'v5x-sp-pool-name-wrap' }, [
            h('span', { class: 'v5x-sp-pool-rank v5x-mono', text: `${idx + 1}` }, [], d),
            h('strong', { class: 'v5x-sp-pool-name', text: pool.planLabel || kindLabel }, [], d),
            h('span', { class: 'v5x-sp-pool-tag', text: kindLabel }, [], d),
          ], d),
          h('span', { class: 'v5x-mono v5x-sp-pool-amt', text: formatPoolAmount(pool, cpy) }, [], d),
        ], d),
        h('div', { class: 'v5x-sp-pool-bar', 'aria-hidden': 'true' }, [
          h('div', { class: 'v5x-sp-pool-fill', style: { width: `${pct}%` } }, [], d),
        ], d),
        h('div', { class: 'v5x-sp-pool-meta', text: metaParts.join(' · ') }, [], d),
        windowNode,
        tasteSplitNode,
      ], d)
    }), d)
    cardChildren.push(poolList)
  }

  return h('section', {
    id: 'v5x-snapshot-pools-card',
    class: 'v5x-snapshot-pools-card',
    dataset: { authorityMode: snap.authorityMode },
    'aria-label': '额度池构成与优先抵扣顺序',
  }, cardChildren, d)
}

/**
 * Renders the 7-capability porcelain Entitlements Matrix + calm inline upgrade guidance inside `.v5x-bm-body`.
 */
export function buildEntitlementsMatrixNode(
  d,
  config,
  { focusedFeatureKey = null, unlockContext = null, onSelectUpgradePlan = null, onFocusFeature = null } = {},
) {
  const snap = config?.billingSnapshot
  const rows = deriveEntitlementMatrixRows(snap)
  if (rows.length === 0) return null

  const activeKey = focusedFeatureKey || unlockContext?.featureKey || null
  const focusedRow = activeKey ? rows.find((r) => r.key === activeKey) : null
  const guidancePlanId = focusedRow?.upgradeTarget?.planId || unlockContext?.requiredPlanId || null
  const guidancePlanName = focusedRow?.upgradeTarget?.planName || unlockContext?.requiredPlanName || null

  const sectionChildren = [
    h('div', { class: 'v5x-ledger-title-wrap' }, [
      h('h2', { class: 'v5x-ledger-h2', text: '功能权益一览' }, [], d),
      h('span', {
        class: 'v5x-ledger-meta',
        text: snap.entitlements.planName ? `当前方案：${snap.entitlements.planName}` : '实时同步当前账号权益',
      }, [], d),
    ], d),
  ]

  if ((focusedRow && guidancePlanName) || unlockContext?.message) {
    const guideText =
      unlockContext?.message ||
      `「${focusedRow.label}」在「${guidancePlanName}」中已完整开放，升级后即刻生效且现有项目与文件无损保留。`
    sectionChildren.push(
      h('div', { id: 'v5x-entitlement-guidance', class: 'v5x-ent-guidance', role: 'status' }, [
        h('span', { class: 'v5x-ent-guidance-copy', text: guideText }, [], d),
        guidancePlanId
          ? h('button', {
              id: 'v5x-ent-guidance-cta',
              type: 'button',
              class: 'v5x-ent-guidance-btn',
              dataset: { upgradePlanId: guidancePlanId },
              text: `升级至 ${guidancePlanName} →`,
              on: { click: () => onSelectUpgradePlan?.(guidancePlanId) },
            }, [], d)
          : null,
      ], d),
    )
  }

  const gridItems = rows.map((row) => {
    const isFocused = activeKey === row.key
    const pillClass =
      row.status === 'active'
        ? 'v5x-ent-pill is-active'
        : row.status === 'limited'
          ? 'v5x-ent-pill is-limited'
          : 'v5x-ent-pill is-locked'
    const upgradeBtn =
      row.upgradeTarget && row.upgradeTarget.planName
        ? h('button', {
            type: 'button',
            class: 'v5x-ent-upgrade-link',
            dataset: { entitlementUpgradeKey: row.key, upgradePlanId: row.upgradeTarget.planId || '' },
            text: `升级至「${row.upgradeTarget.planName}」`,
            on: { click: () => onFocusFeature?.(row.key, row.upgradeTarget) },
          }, [], d)
        : null

    return h('div', {
      class: `v5x-ent-item${isFocused ? ' is-focused' : ''}`,
      dataset: { entitlementKey: row.key, entitlementStatus: row.status },
    }, [
      h('div', { class: 'v5x-ent-item-top' }, [
        h('span', { class: 'v5x-ent-item-label', text: row.label }, [], d),
        h('span', { class: pillClass, text: row.statusText }, [], d),
      ], d),
      h('div', { class: 'v5x-ent-item-val', text: row.valueText }, [], d),
      upgradeBtn,
    ], d)
  })

  sectionChildren.push(h('div', { class: 'v5x-ent-grid' }, gridItems, d))

  return h('section', {
    id: 'v5x-entitlements-matrix',
    class: 'v5x-entitlements-section',
    'aria-label': '功能权益一览',
  }, sectionChildren, d)
}

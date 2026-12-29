// Upper wallet sections: Entitlement Unlock Banner, Active Payer Switcher,
// Active Monthly Pass Hero, Wallet Metrics, Dual-Pool Reserve & BillingSnapshot v2.0 summary.

import {
  formatCompactTokens,
  formatYuan,
  formatYuanShort,
} from '../state.js'
import {
  AUTHORITY_MODE_LABELS_ZH,
  POOL_KIND_LABELS_ZH,
  deriveEntitlementMatrixRows,
  normalizeBillingSnapshotFromApi,
} from '../../features/v5-extras/entitlements-matrix.js'
import { formatDualPoolInlineBreakdown } from '../../features/v5-extras/dual-pool-meter.js'
import { formatDateShort, makeEl, renderMetricTiles } from './helpers.js'

export function renderUnlockBanner(container, unlockContext) {
  if (!unlockContext || !(unlockContext.message || unlockContext.featureLabel || unlockContext.featureKey)) {
    return
  }
  const unlockBanner = makeEl('section', 'billing-unlock-banner')
  unlockBanner.setAttribute('role', 'status')
  if (unlockContext.featureKey) {
    unlockBanner.dataset.featureKey = String(unlockContext.featureKey)
  }
  if (unlockContext.requiredPlanId) {
    unlockBanner.dataset.requiredPlanId = String(unlockContext.requiredPlanId)
  }
  unlockBanner.style.padding = '12px 16px'
  unlockBanner.style.borderRadius = 'var(--radius-md, 12px)'
  unlockBanner.style.background = 'var(--color-indigo-tint, rgba(91, 77, 150, 0.09))'
  unlockBanner.style.border = '1px solid rgba(91, 77, 150, 0.28)'
  unlockBanner.style.display = 'flex'
  unlockBanner.style.flexDirection = 'column'
  unlockBanner.style.gap = '4px'

  const bannerHead = makeEl('div', 'billing-unlock-banner-head')
  bannerHead.style.display = 'flex'
  bannerHead.style.alignItems = 'center'
  bannerHead.style.gap = '8px'
  bannerHead.append(
    makeEl('span', 'billing-pass-pill', '升级解锁'),
    makeEl(
      'strong',
      'billing-unlock-banner-title',
      unlockContext.requestedValueLabel || unlockContext.featureLabel || unlockContext.featureKey,
    ),
  )
  const bannerMsg = makeEl(
    'p',
    'billing-unlock-banner-msg small',
    unlockContext.message ||
      (unlockContext.requiredPlanName
        ? `升级至「${unlockContext.requiredPlanName}」即可立即解锁该能力。`
        : '升级适用月卡方案即可解锁该能力。'),
  )
  bannerMsg.style.margin = '0'
  unlockBanner.append(bannerHead, bannerMsg)
  container.appendChild(unlockBanner)
}

export function renderActivePayerBar(container, { activeAccount, accounts, isOrg, cpy, onSwitchContext }) {
  const payerCard = makeEl('section', 'billing-payer-bar')
  const payerLeft = makeEl('div', 'billing-payer-info')
  const payerBadge = makeEl(
    'span',
    `billing-payer-badge${isOrg ? ' is-org' : ''}`,
    isOrg ? '企业统一账户' : '个人账户',
  )
  const payerName = makeEl(
    'strong',
    'billing-payer-name',
    isOrg ? activeAccount.name : '当前由个人钱包结算',
  )
  payerLeft.append(payerBadge, payerName)
  payerCard.appendChild(payerLeft)

  if (accounts.length > 1) {
    const switcher = document.createElement('select')
    switcher.className = 'billing-payer-select'
    switcher.setAttribute('aria-label', '切换当前付费账户')
    for (const acc of accounts) {
      const opt = document.createElement('option')
      opt.value = acc.id
      opt.textContent =
        acc.type === 'organization'
          ? `企业 · ${acc.name} (${formatYuanShort(acc.balanceCredits, cpy)})`
          : `个人账户 (${formatYuanShort(acc.balanceCredits, cpy)})`
      if (acc.id === activeAccount?.id) opt.selected = true
      switcher.appendChild(opt)
    }
    switcher.addEventListener('change', (e) => {
      const nextId = e.target.value
      if (nextId && nextId !== activeAccount?.id) {
        void onSwitchContext?.(nextId)
      }
    })
    payerCard.appendChild(switcher)
  }
  container.appendChild(payerCard)
}

export function renderActivePassHero(container, sub, passOnly = false) {
  if (!sub || Number(sub.monthlyTokensTotal || 0) <= 0) return
  const total = Number(sub.monthlyTokensTotal)
  const used = Number(sub.monthlyTokensUsed || 0)
  const rem = Math.max(0, total - used)
  const remPct = Math.max(0, Math.min(100, Math.round((rem / total) * 100)))
  const usedPct = 100 - remPct

  const passHero = makeEl('section', 'billing-pass-hero')
  const passHead = makeEl('div', 'billing-pass-head')
  const passTitleWrap = makeEl('div', 'billing-pass-title-wrap')
  passTitleWrap.append(
    makeEl('span', 'billing-pass-pill', '月卡生效中'),
    makeEl('strong', 'billing-pass-name', sub.planLabel),
  )
  const passRemain = makeEl('span', 'billing-pass-remain', `本月剩余 ${remPct}%`)
  passHead.append(passTitleWrap, passRemain)

  const track = makeEl('div', 'billing-pass-track')
  const fill = makeEl('span', 'billing-pass-fill')
  fill.style.width = `${Math.max(rem > 0 ? 3 : 0, remPct)}%`
  track.appendChild(fill)

  const passMeta = makeEl(
    'div',
    'billing-pass-meta',
    `剩余 ${formatCompactTokens(rem)} / ${formatCompactTokens(total)} 算力（已用 ${usedPct}%）· `,
  )
  passMeta.appendChild(
    makeEl('span', 'billing-pass-expiry', `有效期至 ${formatDateShort(sub.periodEnd)}`),
  )
  const passNote = makeEl(
    'p',
    'billing-pass-note',
    passOnly ? '仅消耗免费体验额度与月卡池 · 绝不扣除按量钱包。' : '优先消耗月卡算力（钱包 0 扣费），免单次基础费且支持材料直传；月卡用尽后自动无缝衔接统一钱包按量计费。',
  )
  passHero.append(passHead, track, passMeta, passNote)
  container.appendChild(passHero)
}

export function renderWalletMetricsAndPools(container, { billing, wallet, isOrg, zeroCost, cpy }) {
  const metricsGrid = makeEl('div', 'card-metrics-grid billing-metrics-grid')
  const unitCredits = billing?.usageQuotaPolicy?.overageCreditsPerUnit || 100
  const unitTokens = billing?.usageQuotaPolicy?.overageUnitTokens || 10_000
  const passOnly = Boolean(
    billing?.monthlyPassOnly === true ||
    billing?.allowWalletDraw === false ||
    billing?.billingSnapshot?.wallet?.allowWalletDraw === false,
  )
  const tiles = zeroCost
    ? [
        { label: '当前计费', value: '¥0', sub: '内测体验期免费' },
        { label: '可用余额', value: formatYuan(wallet.balanceCredits, cpy), sub: '无需充值' },
      ]
    : passOnly
      ? [
          { label: '当前计费模式', value: '月卡专享', sub: '仅用免费体验与月卡池' },
          { label: '钱包保护', value: '绝不扣按量钱包', sub: '开通或升级月卡继续使用' },
        ]
      : [
        {
          label: isOrg ? '企业统一余额' : '个人可用余额',
          value: formatYuan(wallet.balanceCredits, cpy),
          sub: `${Number(wallet.balanceCredits || 0).toLocaleString('zh-CN')} 积分`,
        },
        {
          label: '按量计费单价',
          value: `${formatYuanShort(unitCredits, cpy)} / ${formatCompactTokens(unitTokens)}`,
          sub: '按实际算力阶梯计费',
        },
        {
          label: Number(wallet.heldCredits || 0) > 0 ? '托管担保中' : '当前计费模式',
          value:
            Number(wallet.heldCredits || 0) > 0
              ? formatYuan(wallet.heldCredits, cpy)
              : billing?.billingMode === 'payg'
                ? '按量即用'
                : '成果+按量',
          sub: Number(wallet.heldCredits || 0) > 0 ? '交付验收后结算' : '月卡优先抵扣',
        },
      ]
  renderMetricTiles(metricsGrid, tiles)
  container.appendChild(metricsGrid)

  if (billing?.laneQuota?.enabled) {
    const dpBox = makeEl('section', 'drawer-studio-card billing-dual-pool-summary')
    dpBox.dataset.workerQuotaState = String(billing.laneQuota.workerQuotaState || 'available')
    dpBox.append(makeEl('div', 'small', formatDualPoolInlineBreakdown(billing.laneQuota, cpy)))
    container.appendChild(dpBox)
  }

  const normalizedSnap = normalizeBillingSnapshotFromApi({ billing })
  if (normalizedSnap && (normalizedSnap.pools.length > 0 || normalizedSnap.authorityMode !== 'standalone')) {
    const poolBox = makeEl('section', 'drawer-studio-card billing-snapshot-pools')
    poolBox.dataset.authorityMode = normalizedSnap.authorityMode
    const poolHead = makeEl('div', 'billing-section-head')
    poolHead.append(
      makeEl('h4', '', '额度池与优先抵扣'),
      makeEl(
        'span',
        'muted small',
        AUTHORITY_MODE_LABELS_ZH[normalizedSnap.authorityMode] || '独立账本',
      ),
    )
    poolBox.appendChild(poolHead)
    const poolList = makeEl('div', 'stack-sm mt-2')
    for (const pool of normalizedSnap.pools) {
      const row = makeEl('div', 'billing-pricing-row')
      row.dataset.poolId = pool.poolId
      const kindLabel = POOL_KIND_LABELS_ZH[pool.planKind] || pool.planLabel
      const remLabel =
        pool.unit === 'points'
          ? `剩 ${formatYuan(pool.remainingAmount, cpy)} / ${formatYuan(pool.totalAmount, cpy)}`
          : `剩 ${formatCompactTokens(pool.remainingAmount)} / ${formatCompactTokens(pool.totalAmount)} 算力`
      row.append(
        makeEl('strong', '', `${pool.planLabel || kindLabel} · ${kindLabel}`),
        makeEl('span', 'muted small', remLabel),
      )
      poolList.appendChild(row)
    }
    poolBox.appendChild(poolList)
    container.appendChild(poolBox)
  }

  const entRows = normalizedSnap ? deriveEntitlementMatrixRows(normalizedSnap) : []
  if (entRows.length > 0) {
    const entBox = makeEl('section', 'drawer-studio-card billing-entitlements-summary')
    const entHead = makeEl('div', 'billing-section-head')
    entHead.append(
      makeEl('h4', '', '当前方案功能权益'),
      makeEl('span', 'muted small', normalizedSnap.entitlements.planName || '当前方案'),
    )
    entBox.appendChild(entHead)
    const wrap = makeEl('div', 'billing-plan-entitlements')
    wrap.style.display = 'flex'
    wrap.style.flexWrap = 'wrap'
    wrap.style.gap = '6px'
    for (const r of entRows) {
      const pill = makeEl(
        'span',
        `billing-entitlement-badge is-${r.status === 'active' ? 'included' : r.status === 'limited' ? 'limited' : 'muted'}`,
        `${r.label}：${r.statusText}`,
      )
      pill.dataset.entitlementKey = r.key
      pill.dataset.entitlementStatus = r.status
      pill.style.display = 'inline-flex'
      pill.style.alignItems = 'center'
      pill.style.padding = '2px 8px'
      pill.style.borderRadius = '999px'
      pill.style.fontSize = '11.5px'
      pill.style.background = r.status === 'active' ? '#F2FAF6' : r.status === 'limited' ? '#F5F3FA' : '#F1EFF7'
      pill.style.border = '1px solid rgba(43, 37, 66, 0.12)'
      wrap.appendChild(pill)
    }
    entBox.appendChild(wrap)
    container.appendChild(entBox)
  }
}

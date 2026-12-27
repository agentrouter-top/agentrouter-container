// Serene 3-Tab Unified Billing & Enterprise Quota Modal (「计费与额度」).
// Tabs:
//   1. `wallet`  — 余额与月卡 (Payer Switcher, Active Monthly Pass Hero, Monthly Plans, Wallet & Top-Up, Ledger)
//   2. `team`    — 企业团队与限额 (Create Unified Org Payer, Unified Pool Bar, Member Caps & Per-Member Monthly Spend)
//   3. `pricing` — 透明计费说明 (Dynamic 3-Layer Waterfall from live billingMode, monthlyPlans & usageQuotaPolicy — zero hardcoded ¥299)

import {
  formatCompactTokens,
  formatFullTime,
  formatYuan,
  formatYuanShort,
  isPaygContainer,
  isZeroCostContainer,
} from './state.js'
import {
  formatDiscreetAccountHandle,
  formatFriendlyMemberName,
  formatPlanCards,
  formatPlanEntitlementBadges,
  isOpaqueAccountId,
  registerCommerceAdapters,
  resolveCommerceCapabilities,
  selectBillingTabs,
  selectTeamSeatsSummary,
} from '../kit/commerce-kit.js'
import {
  AUTHORITY_MODE_LABELS_ZH,
  POOL_KIND_LABELS_ZH,
  deriveEntitlementMatrixRows,
  normalizeBillingSnapshotFromApi,
} from '../features/v5-extras/entitlements-matrix.js'
import { formatDualPoolInlineBreakdown } from '../features/v5-extras/dual-pool-meter.js'

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = String(text)
  return el
}

function formatDateShort(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  } catch {
    return iso
  }
}

function friendlyMemberName(member) {
  return formatFriendlyMemberName(member)
}

function discreetAccountHandle(id) {
  return formatDiscreetAccountHandle(id)
}

function renderMetricTiles(gridEl, tiles) {
  gridEl.dataset.count = String(tiles.length)
  tiles.forEach((t, index) => {
    const cell = makeEl('div', `card-metric-tile${index === 0 ? ' is-primary' : ''}`)
    cell.append(
      makeEl('div', 'card-metric-label', t.label),
      makeEl('div', 'card-metric-value', t.value),
      makeEl('div', 'card-metric-sub muted small', t.sub),
    )
    gridEl.appendChild(cell)
  })
}

export function renderUnifiedBillingModal({
  tabsEl,
  bodyEl,
  activeTab = 'wallet',
  billing,
  credits,
  definition,
  selectedOrgId,
  orgUsage,
  highlightPlanId = null,
  unlockContext = null,
  onSelectTab,
  onSwitchContext,
  onSubscribePlan,
  onQuickTopUp,
  onEpayTopUp,
  onCreateOrg,
  onSelectOrg,
  onAddMember,
  onUpdateMemberLimit,
  onTopUpOrg,
}) {
  if (!tabsEl || !bodyEl) return

  const caps = resolveCommerceCapabilities(definition, { billing })
  const tabDefs = selectBillingTabs(caps)

  // Cleanly hide all billing/compute chrome when billing_credits is disabled.
  if (!caps.billingEnabled || tabDefs.length === 0) {
    tabsEl.replaceChildren()
    bodyEl.replaceChildren()
    return
  }

  const effectiveTab = tabDefs.some((t) => t.id === activeTab) ? activeTab : tabDefs[0].id

  // Render capability-driven tabs
  tabsEl.replaceChildren()
  for (const t of tabDefs) {
    const btn = makeEl(
      'button',
      `segmented-tab${effectiveTab === t.id ? ' active' : ''}`,
      t.label,
    )
    btn.type = 'button'
    btn.dataset.billingTab = t.id
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', effectiveTab === t.id ? 'true' : 'false')
    btn.setAttribute('aria-controls', bodyEl.id || 'credits-modal-body')
    btn.addEventListener('click', () => onSelectTab?.(t.id))
    tabsEl.appendChild(btn)
  }

  bodyEl.replaceChildren()

  if (!billing && !credits) {
    bodyEl.appendChild(makeEl('p', 'muted small', '正在加载计费与额度信息…'))
    return
  }

  const cpy = caps.creditsPerYuan
  const topupCfg = billing?.topupConfig || credits?.topupConfig || {}
  const allowSimulated = Boolean(topupCfg.allowDevSimulatedPayment || topupCfg.allowDevSelfTopup)

  if (effectiveTab === 'wallet') {
    renderWalletAndPassTab(bodyEl, {
      billing,
      credits,
      definition,
      caps,
      cpy,
      topupCfg,
      allowSimulated,
      highlightPlanId: highlightPlanId || unlockContext?.requiredPlanId || null,
      unlockContext,
      onSwitchContext,
      onSubscribePlan,
      onQuickTopUp,
      onEpayTopUp,
    })
  } else if (effectiveTab === 'team') {
    renderTeamAndQuotaTab(bodyEl, {
      billing,
      caps,
      cpy,
      selectedOrgId,
      orgUsage,
      allowSimulated,
      onCreateOrg,
      onSelectOrg,
      onSwitchContext,
      onAddMember,
      onUpdateMemberLimit,
      onTopUpOrg,
      onSelectTab,
    })
  } else {
    renderTransparentPricingTab(bodyEl, {
      billing,
      definition,
      cpy,
    })
  }
}

function renderWalletAndPassTab(
  container,
  {
    billing,
    credits,
    definition,
    caps,
    cpy,
    topupCfg,
    allowSimulated,
    highlightPlanId = null,
    unlockContext = null,
    onSwitchContext,
    onSubscribePlan,
    onQuickTopUp,
    onEpayTopUp,
  },
) {
  const activeAccount = billing?.activeAccount || null
  const accounts = Array.isArray(billing?.accounts) ? billing.accounts : []
  const wallet = billing?.activeWallet || credits?.account || { balanceCredits: 0, heldCredits: 0 }
  const ledger = billing?.activeLedger || credits?.ledger || []
  const plans = Array.isArray(billing?.monthlyPlans) ? billing.monthlyPlans : []
  const entitlementDefinitions = Array.isArray(billing?.entitlementDefinitions)
    ? billing.entitlementDefinitions
    : Array.isArray(definition?.entitlementDefinitions)
      ? definition.entitlementDefinitions
      : []
  const sub = activeAccount?.activeSubscription || null
  const isOrg = activeAccount?.type === 'organization'
  const canManageActive = !isOrg || activeAccount?.role === 'owner' || activeAccount?.role === 'admin'
  const zeroCost =
    isZeroCostContainer(definition) &&
    billing?.billingMode !== 'payg' &&
    !isPaygContainer(definition)

  // 0. Contextual Entitlement Unlock Banner (when triggered by requireEntitlement)
  if (unlockContext && (unlockContext.message || unlockContext.featureLabel || unlockContext.featureKey)) {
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

  // 1. Active Payer Card & Switcher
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

  // 2. Active Monthly Pass Hero (if active)
  if (sub && Number(sub.monthlyTokensTotal || 0) > 0) {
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
      '优先消耗月卡算力（钱包 0 扣费），免单次基础费且支持材料直传；月卡用尽后自动无缝衔接统一钱包按量计费。',
    )
    passHero.append(passHead, track, passMeta, passNote)
    container.appendChild(passHero)
  }

  // 3. Unified Wallet Metrics
  const metricsGrid = makeEl('div', 'card-metrics-grid billing-metrics-grid')
  const unitCredits = billing?.usageQuotaPolicy?.overageCreditsPerUnit || 100
  const unitTokens = billing?.usageQuotaPolicy?.overageUnitTokens || 10_000
  const tiles = zeroCost
    ? [
        { label: '当前计费', value: '¥0', sub: '内测体验期免费' },
        { label: '可用余额', value: formatYuan(wallet.balanceCredits, cpy), sub: '无需充值' },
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

  // 3b. PR #94 Calm Dual-Pool Reserve Inline Breakdown + Normalized BillingSnapshot v2.0 Pools & Capabilities
  if (billing?.laneQuota?.enabled) {
    const dpBox = makeEl('section', 'drawer-studio-card billing-dual-pool-summary')
    dpBox.dataset.workerQuotaState = String(billing.laneQuota.workerQuotaState || 'available')
    dpBox.append(
      makeEl(
        'div',
        'small',
        formatDualPoolInlineBreakdown(billing.laneQuota, cpy),
      ),
    )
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

  // 4. Available Monthly Plans (formatted via Commerce Kit)
  const planCards = formatPlanCards({
    plans,
    activeSubscription: sub,
    creditsPerYuan: cpy,
    canManageActive,
    allowSimulated,
    currency: caps?.currency || 'CNY',
    entitlementDefinitions,
    highlightPlanId,
  })
  if (planCards.length > 0) {
    const planSection = makeEl('section', 'billing-section')
    const sectionHead = makeEl('div', 'billing-section-head')
    sectionHead.append(
      makeEl('h4', '', '月卡算力套餐'),
      makeEl('span', 'muted small', '月卡算力优先抵扣 · 免单次基础费'),
    )
    planSection.appendChild(sectionHead)

    const planGrid = makeEl('div', 'billing-plan-grid')
    for (const plan of planCards) {
      const card = makeEl(
        'article',
        `billing-plan-card${plan.isCurrent ? ' is-current' : ''}${plan.isHighlighted ? ' is-highlighted' : ''}`,
      )
      card.dataset.planId = plan.id
      if (plan.isHighlighted) {
        card.dataset.highlighted = 'true'
        card.style.borderColor = 'var(--color-indigo, #5b4d96)'
        card.style.boxShadow = '0 0 0 2px rgba(91, 77, 150, 0.22)'
      }
      const top = makeEl('div', 'billing-plan-top')
      const titleEl = makeEl('div', 'billing-plan-title', plan.label)
      if (plan.isCurrent) {
        titleEl.appendChild(makeEl('span', 'billing-plan-current', '使用中'))
      } else if (plan.isHighlighted) {
        const recPill = makeEl('span', 'billing-pass-pill billing-plan-recommended', '推荐升级')
        recPill.style.marginLeft = '6px'
        titleEl.appendChild(recPill)
      }
      top.append(
        titleEl,
        makeEl('div', 'billing-plan-price', plan.priceFormatted),
      )
      const quota = makeEl('div', 'billing-plan-quota', plan.quotaLabel)
      const desc = makeEl('p', 'billing-plan-summary', plan.summary)

      let badgesWrap = null
      if (Array.isArray(plan.entitlementBadges) && plan.entitlementBadges.length > 0) {
        badgesWrap = makeEl('div', 'billing-plan-entitlements')
        badgesWrap.style.display = 'flex'
        badgesWrap.style.flexWrap = 'wrap'
        badgesWrap.style.gap = '6px'
        for (const badge of plan.entitlementBadges) {
          const pill = makeEl(
            'span',
            `billing-entitlement-badge is-${badge.tone || 'included'}`,
            badge.text,
          )
          pill.dataset.entitlementKey = badge.key
          pill.style.display = 'inline-flex'
          pill.style.alignItems = 'center'
          pill.style.padding = '2px 8px'
          pill.style.borderRadius = '999px'
          pill.style.fontSize = '11.5px'
          pill.style.background = 'var(--color-surface, #fff)'
          pill.style.border = '1px solid var(--line-soft, rgba(43, 37, 66, 0.12))'
          badgesWrap.appendChild(pill)
        }
      }

      const btn = makeEl(
        'button',
        `btn ${plan.ctaVariant === 'secondary' ? 'btn-secondary' : 'btn-primary'} btn-touch full-width`,
        plan.ctaLabel,
      )
      btn.type = 'button'
      btn.disabled = plan.disabled
      btn.dataset.planId = plan.id
      btn.addEventListener('click', async () => {
        btn.disabled = true
        try {
          await onSubscribePlan?.({
            planId: plan.id,
            billingAccountId: activeAccount?.id,
            simulated: allowSimulated,
          })
        } finally {
          btn.disabled = plan.disabled
        }
      })

      if (badgesWrap) {
        card.append(top, quota, badgesWrap, desc, btn)
      } else {
        card.append(top, quota, desc, btn)
      }
      planGrid.appendChild(card)
    }
    planSection.appendChild(planGrid)
    container.appendChild(planSection)
  }

  // 5. Quick Top-Up (Dev Simulated OR Epay)
  if (canManageActive && (allowSimulated || topupCfg.epayEnabled)) {
    const topupBox = makeEl('section', 'drawer-studio-card billing-topup-card')
    topupBox.appendChild(
      makeEl(
        'h4',
        '',
        isOrg ? `企业统一钱包充值（${activeAccount.name}）` : '钱包充值',
      ),
    )

    if (allowSimulated) {
      const presetRow = makeEl('div', 'billing-preset-row')
      const presets = [
        { yuan: 20, credits: 2000 },
        { yuan: 100, credits: 10_000 },
        { yuan: 500, credits: 50_000 },
      ]
      for (const p of presets) {
        const b = makeEl('button', 'btn btn-secondary btn-touch billing-preset-btn', `+ ¥${p.yuan}`)
        b.type = 'button'
        b.addEventListener('click', async () => {
          b.disabled = true
          try {
            await onQuickTopUp?.({
              amountCredits: p.credits,
              billingAccountId: activeAccount?.id,
              isOrg,
            })
          } finally {
            b.disabled = false
          }
        })
        presetRow.appendChild(b)
      }
      topupBox.appendChild(presetRow)
      topupBox.appendChild(
        makeEl('p', 'muted small', '开发测试环境已开启模拟充值，入账后若存在暂停项目将立即自动恢复。'),
      )
    }

    if (topupCfg.epayEnabled) {
      const epayForm = document.createElement('form')
      epayForm.className = 'stack-sm mt-3'
      const amtLabel = makeEl('label', 'field')
      amtLabel.appendChild(makeEl('span', '', '在线充值金额（元）'))
      const amtInput = document.createElement('input')
      amtInput.type = 'number'
      amtInput.min = '1'
      amtInput.max = '50000'
      amtInput.step = '1'
      amtInput.value = '100'
      amtInput.required = true
      amtLabel.appendChild(amtInput)

      const typeLabel = makeEl('label', 'field')
      typeLabel.appendChild(makeEl('span', '', '支付方式'))
      const typeSel = document.createElement('select')
      for (const [val, label] of [
        ['wxpay', '微信支付'],
        ['alipay', '支付宝'],
      ]) {
        const opt = document.createElement('option')
        opt.value = val
        opt.textContent = label
        typeSel.appendChild(opt)
      }
      typeLabel.appendChild(typeSel)

      const errEl = makeEl('p', 'error-text hidden')
      const submitBtn = makeEl('button', 'btn btn-primary btn-touch full-width', '前往在线支付')
      submitBtn.type = 'submit'

      epayForm.append(amtLabel, typeLabel, submitBtn, errEl)
      epayForm.addEventListener('submit', async (e) => {
        e.preventDefault()
        errEl.classList.add('hidden')
        submitBtn.disabled = true
        try {
          await onEpayTopUp?.({
            amountYuan: Number(amtInput.value),
            paymentType: typeSel.value,
          })
        } catch (err) {
          errEl.textContent = err.message
          errEl.classList.remove('hidden')
          submitBtn.disabled = false
        }
      })
      topupBox.appendChild(epayForm)
    }

    container.appendChild(topupBox)
  }

  // 6. Consumption Ledger
  const ledgerSection = makeEl('section', 'drawer-section')
  ledgerSection.appendChild(makeEl('h4', '', '资金与算力明细'))
  const ledgerList = makeEl('div', 'stack-sm')
  const entries = [...ledger].reverse().slice(0, 30)
  if (entries.length === 0) {
    ledgerList.appendChild(makeEl('p', 'muted small', '暂无资金与消费记录。'))
  } else {
    const labels = {
      grant: '体验赠金',
      topup: '充值入账',
      hold: '托管预冻结',
      settle: '交付结算',
      release: '托管退回',
      charge: '按量计费',
      subscription: '月卡开通',
    }
    for (const entry of entries) {
      const row = makeEl('div', 'ledger-entry-card')
      const top = makeEl('div', 'ledger-entry-top')
      const isCredit = entry.type === 'grant' || entry.type === 'topup' || entry.type === 'release'
      top.append(
        makeEl('span', 'ledger-entry-kind', labels[entry.type] || entry.type),
        makeEl(
          'span',
          `ledger-entry-amount ${isCredit ? 'is-plus' : 'is-minus'}`,
          `${isCredit ? '+' : '-'}${formatYuan(entry.amountCredits, cpy)}`,
        ),
      )
      const actorHint = entry.metadata?.actorSubject
        ? ` · 成员 ${discreetAccountHandle(entry.metadata.actorSubject)}`
        : ''
      const subRow = makeEl(
        'div',
        'ledger-entry-sub',
        `${entry.reason || ''}${actorHint} · ${formatFullTime(entry.createdAt)}`,
      )
      row.append(top, subRow)
      ledgerList.appendChild(row)
    }
  }
  ledgerSection.appendChild(ledgerList)
  container.appendChild(ledgerSection)
}

function renderTeamAndQuotaTab(
  container,
  {
    billing,
    caps,
    cpy,
    selectedOrgId,
    orgUsage,
    allowSimulated,
    onCreateOrg,
    onSelectOrg,
    onSwitchContext,
    onAddMember,
    onUpdateMemberLimit,
    onTopUpOrg,
    onSelectTab,
  },
) {
  const teamSummary = selectTeamSeatsSummary({
    billing,
    orgUsage,
    selectedOrgId,
    capabilities: caps,
  })
  const orgs = teamSummary.organizations

  if (orgs.length === 0) {
    const emptyCard = makeEl('section', 'drawer-studio-card billing-org-create-card')
    emptyCard.append(
      makeEl('h4', '', '创建企业统一付费账户'),
      makeEl(
        'p',
        'muted small',
        '一家公司只需维护一个统一钱包与一张团队月卡，所有员工共享公司额度；管理员可按需为个别成员设置独立月度限额（到达限额仅暂停本人，绝不影响其他同事）。',
      ),
    )
    const form = document.createElement('form')
    form.className = 'stack-sm mt-3'
    const nameField = makeEl('label', 'field')
    nameField.appendChild(makeEl('span', '', '企业或团队名称 *'))
    const nameInput = document.createElement('input')
    nameInput.type = 'text'
    nameInput.required = true
    nameInput.maxLength = 120
    nameInput.placeholder = '例如：星辰信息技术有限公司'
    nameInput.id = 'org-create-name-input'
    nameField.appendChild(nameInput)

    const errEl = makeEl('p', 'error-text hidden')
    const btn = makeEl('button', 'btn btn-primary btn-touch full-width', '一键创建企业统一付费账户')
    btn.type = 'submit'
    btn.id = 'btn-create-org-submit'

    form.append(nameField, errEl, btn)
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      errEl.classList.add('hidden')
      const name = nameInput.value.trim()
      if (!name) return
      btn.disabled = true
      try {
        await onCreateOrg?.({ name, switchContext: true })
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        btn.disabled = false
      }
    })
    emptyCard.appendChild(form)
    container.appendChild(emptyCard)
    return
  }

  const currentOrg = teamSummary.currentOrg
  const isAdmin = teamSummary.isAdmin
  const isCurrentActive = teamSummary.isCurrentActive

  // Org Header & Selector
  const orgHeader = makeEl('section', 'billing-payer-bar')
  const left = makeEl('div', 'billing-payer-info')
  left.append(
    makeEl('span', 'billing-payer-badge is-org', isCurrentActive ? '当前生效企业' : '企业账户'),
    makeEl('strong', 'billing-payer-name', currentOrg.name),
  )
  orgHeader.appendChild(left)

  const rightActions = makeEl('div', 'billing-org-head-actions')
  if (orgs.length > 1) {
    const sel = document.createElement('select')
    sel.className = 'billing-payer-select'
    for (const o of orgs) {
      const opt = document.createElement('option')
      opt.value = o.id
      opt.textContent = o.name
      if (o.id === currentOrg.id) opt.selected = true
      sel.appendChild(opt)
    }
    sel.addEventListener('change', (e) => onSelectOrg?.(e.target.value))
    rightActions.appendChild(sel)
  }
  if (!isCurrentActive) {
    const useBtn = makeEl('button', 'btn btn-secondary btn-touch', '设为当前付费账户')
    useBtn.type = 'button'
    useBtn.addEventListener('click', () => void onSwitchContext?.(currentOrg.id))
    rightActions.appendChild(useBtn)
  }
  orgHeader.appendChild(rightActions)
  container.appendChild(orgHeader)

  // Unified Company Pool Summary Tiles
  const metrics = makeEl('div', 'card-metrics-grid billing-metrics-grid')
  const orgSub = orgUsage?.activeSubscription || currentOrg.activeSubscription || null
  const orgSubText = orgSub
    ? `剩 ${formatCompactTokens(orgSub.monthlyTokensRemaining)} / ${formatCompactTokens(orgSub.monthlyTokensTotal)}`
    : '未开通月卡'
  const orgTiles = [
    {
      label: '企业统一余额',
      value: formatYuan(orgUsage?.balanceCredits ?? currentOrg.balanceCredits, cpy),
      sub: '全员共用同一钱包',
    },
    {
      label: '企业共享月卡',
      value: orgSub ? orgSub.planLabel : '按量计费',
      sub: orgSubText,
    },
    {
      label: `本月消耗 (${orgUsage?.periodKey || '当月'})`,
      value: `${formatCompactTokens(orgUsage?.totalBillableTokens || 0)} 算力`,
      sub:
        Number(orgUsage?.totalOverageCreditsCharged || 0) > 0
          ? `钱包计费 ${formatYuan(orgUsage.totalOverageCreditsCharged, cpy)}`
          : `${currentOrg.memberCount} 位成员`,
    },
  ]
  renderMetricTiles(metrics, orgTiles)
  container.appendChild(metrics)

  if (isAdmin) {
    const quickBar = makeEl('div', 'billing-org-quickbar')
    if (allowSimulated) {
      const topBtn = makeEl('button', 'btn btn-secondary btn-touch', '+ 为企业钱包模拟充入 ¥500')
      topBtn.type = 'button'
      topBtn.addEventListener('click', async () => {
        topBtn.disabled = true
        try {
          await onTopUpOrg?.(currentOrg.id, 50_000)
        } finally {
          topBtn.disabled = false
        }
      })
      quickBar.appendChild(topBtn)
    }
    const passBtn = makeEl('button', 'btn btn-ghost btn-touch', '开通 / 续费企业月卡 ›')
    passBtn.type = 'button'
    passBtn.addEventListener('click', async () => {
      if (!isCurrentActive) await onSwitchContext?.(currentOrg.id)
      onSelectTab?.('wallet')
    })
    quickBar.appendChild(passBtn)
    container.appendChild(quickBar)
  }

  // Member Quota & Real-time Monthly Spend List
  const membersSection = makeEl('section', 'billing-section')
  const memHead = makeEl('div', 'billing-section-head')
  memHead.append(
    makeEl('h4', '', '成员额度与本月消耗'),
    makeEl('span', 'muted small', '设限仅管控该成员本人，不影响同事'),
  )
  membersSection.appendChild(memHead)

  const members = Array.isArray(orgUsage?.members) ? orgUsage.members : []
  const listWrap = makeEl('div', 'billing-member-list')
  if (members.length === 0) {
    listWrap.appendChild(makeEl('p', 'muted small', '正在加载成员消耗明细…'))
  } else {
    const roleLabels = { owner: '所有者', admin: '管理员', member: '成员' }
    for (const m of members) {
      const row = makeEl('div', 'billing-member-row')
      const top = makeEl('div', 'billing-member-top')
      const identityWrap = makeEl('div', 'billing-member-id')
      const memberName = friendlyMemberName(m)
      identityWrap.append(
        makeEl('strong', 'billing-member-name', memberName),
        makeEl('span', 'billing-role-pill', roleLabels[m.role] || m.role),
      )
      const handle = discreetAccountHandle(m.subject)
      if (handle && handle !== memberName) {
        const handleEl = makeEl('span', 'billing-member-handle', handle)
        if (isOpaqueAccountId(m.subject)) handleEl.title = m.subject
        identityWrap.appendChild(handleEl)
      }

      const hasCap = m.monthlyTokenLimit !== null && m.monthlyTokenLimit !== undefined
      const used = Number(m.monthlyTokensUsed || 0)
      const capNum = hasCap ? Number(m.monthlyTokenLimit) : null
      const capReached = hasCap && used >= capNum

      const quotaBadge = makeEl(
        'span',
        `billing-quota-badge${capReached ? ' is-blocked' : hasCap ? ' is-capped' : ''}`,
        hasCap
          ? capReached
            ? `已达上限 (${formatCompactTokens(used)} / ${formatCompactTokens(capNum)})`
            : `月限额 ${formatCompactTokens(capNum)} · 已用 ${formatCompactTokens(used)}`
          : `全员共用 · 本月已用 ${formatCompactTokens(used)}`,
      )
      top.append(identityWrap, quotaBadge)
      row.appendChild(top)

      if (hasCap && capNum > 0) {
        const pct = Math.min(100, Math.round((used / capNum) * 100))
        const bar = makeEl('div', 'billing-member-bar')
        const fill = makeEl('span', `billing-member-bar-fill${capReached ? ' is-blocked' : ''}`)
        fill.style.width = `${Math.max(used > 0 ? 3 : 0, pct)}%`
        bar.appendChild(fill)
        row.appendChild(bar)
      }

      if (isAdmin) {
        const ctrlRow = makeEl('div', 'billing-member-controls')
        const modeWrap = makeEl('div', 'billing-mode-pills')
        const sharedBtn = makeEl(
          'button',
          `billing-mini-pill${!hasCap ? ' is-active' : ''}`,
          '全员共用',
        )
        sharedBtn.type = 'button'
        const capBtn = makeEl(
          'button',
          `billing-mini-pill${hasCap ? ' is-active' : ''}`,
          '设月度限额',
        )
        capBtn.type = 'button'

        const editorWrap = makeEl('div', `billing-limit-editor${hasCap ? '' : ' hidden'}`)
        const limitInput = document.createElement('input')
        limitInput.type = 'number'
        limitInput.min = '0'
        limitInput.step = '10000'
        limitInput.value = String(hasCap ? capNum : 200_000)
        limitInput.placeholder = '月算力上限'
        limitInput.setAttribute('aria-label', `${memberName} 月度算力上限`)

        const saveBtn = makeEl('button', 'btn btn-secondary billing-save-limit-btn', '保存限额')
        saveBtn.type = 'button'
        saveBtn.addEventListener('click', async () => {
          const val = Number(limitInput.value)
          if (!Number.isInteger(val) || val < 0) return
          saveBtn.disabled = true
          try {
            await onUpdateMemberLimit?.(currentOrg.id, m.subject, val)
          } finally {
            saveBtn.disabled = false
          }
        })
        editorWrap.append(limitInput, saveBtn)

        sharedBtn.addEventListener('click', async () => {
          if (!hasCap) return
          sharedBtn.disabled = true
          try {
            await onUpdateMemberLimit?.(currentOrg.id, m.subject, null)
          } finally {
            sharedBtn.disabled = false
          }
        })
        capBtn.addEventListener('click', () => {
          capBtn.classList.add('is-active')
          sharedBtn.classList.remove('is-active')
          editorWrap.classList.remove('hidden')
          limitInput.focus()
        })

        modeWrap.append(sharedBtn, capBtn)
        ctrlRow.append(modeWrap, editorWrap)
        row.appendChild(ctrlRow)
      }

      listWrap.appendChild(row)
    }
  }
  membersSection.appendChild(listWrap)
  container.appendChild(membersSection)

  // Add Member Form (owner/admin only)
  if (isAdmin) {
    const addBox = makeEl('section', 'drawer-studio-card')
    addBox.appendChild(makeEl('h4', '', '添加团队成员'))
    const form = document.createElement('form')
    form.className = 'stack-sm mt-3'

    const grid = makeEl('div', 'billing-form-grid')
    const subjField = makeEl('label', 'field')
    subjField.appendChild(makeEl('span', '', '成员账号 / 用户名 *'))
    const subjInput = document.createElement('input')
    subjInput.type = 'text'
    subjInput.required = true
    subjInput.placeholder = '输入成员的登录账号或用户名'
    subjInput.autocomplete = 'off'
    subjInput.id = 'org-add-member-subject'
    subjField.appendChild(subjInput)

    const nameField = makeEl('label', 'field')
    nameField.appendChild(makeEl('span', '', '成员称呼（可选）'))
    const nameInput = document.createElement('input')
    nameInput.type = 'text'
    nameInput.placeholder = '例如：张工'
    nameInput.id = 'org-add-member-name'
    nameField.appendChild(nameInput)
    grid.append(subjField, nameField)

    const capRow = makeEl('div', 'billing-form-grid')
    const modeField = makeEl('label', 'field')
    modeField.appendChild(makeEl('span', '', '额度模式'))
    const modeSel = document.createElement('select')
    modeSel.id = 'org-add-member-mode'
    for (const [val, label] of [
      ['shared', '全员共用（不设个人上限）'],
      ['capped', '设月度限额（超限仅暂停本人）'],
    ]) {
      const opt = document.createElement('option')
      opt.value = val
      opt.textContent = label
      modeSel.appendChild(opt)
    }
    modeField.appendChild(modeSel)

    const limitField = makeEl('label', 'field hidden')
    limitField.appendChild(makeEl('span', '', '月度算力上限'))
    const limitInput = document.createElement('input')
    limitInput.type = 'number'
    limitInput.min = '0'
    limitInput.step = '10000'
    limitInput.value = '100000'
    limitInput.id = 'org-add-member-limit'
    limitField.appendChild(limitInput)
    capRow.append(modeField, limitField)

    modeSel.addEventListener('change', () => {
      limitField.classList.toggle('hidden', modeSel.value !== 'capped')
    })

    const errEl = makeEl('p', 'error-text hidden')
    const submitBtn = makeEl('button', 'btn btn-primary btn-touch full-width', '添加成员到企业账户')
    submitBtn.type = 'submit'
    submitBtn.id = 'btn-add-member-submit'

    form.append(grid, capRow, errEl, submitBtn)
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      errEl.classList.add('hidden')
      const subj = subjInput.value.trim()
      if (!subj) return
      submitBtn.disabled = true
      try {
        await onAddMember?.(currentOrg.id, {
          subject: subj,
          displayName: nameInput.value.trim() || undefined,
          role: 'member',
          monthlyTokenLimit: modeSel.value === 'capped' ? Number(limitInput.value) : null,
        })
        subjInput.value = ''
        nameInput.value = ''
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
      } finally {
        submitBtn.disabled = false
      }
    })
    addBox.appendChild(form)
    container.appendChild(addBox)
  }

  // Secondary collapse to create another organization
  const createMore = document.createElement('details')
  createMore.className = 'quick-optional-details'
  const sum = document.createElement('summary')
  sum.textContent = '+ 新建另一个企业统一账户'
  createMore.appendChild(sum)
  const moreForm = document.createElement('form')
  moreForm.className = 'inline-form mt-3'
  const moreInput = document.createElement('input')
  moreInput.type = 'text'
  moreInput.required = true
  moreInput.placeholder = '输入新企业名称'
  const moreBtn = makeEl('button', 'btn btn-secondary btn-touch', '创建')
  moreBtn.type = 'submit'
  moreForm.append(moreInput, moreBtn)
  moreForm.addEventListener('submit', async (e) => {
    e.preventDefault()
    const name = moreInput.value.trim()
    if (!name) return
    moreBtn.disabled = true
    try {
      await onCreateOrg?.({ name, switchContext: true })
      moreInput.value = ''
    } finally {
      moreBtn.disabled = false
    }
  })
  createMore.appendChild(moreForm)
  container.appendChild(createMore)
}

function renderTransparentPricingTab(container, { billing, definition, cpy }) {
  const mode = billing?.billingMode || definition?.pricingPolicy?.billingMode || 'outcome_hybrid'
  const quota = billing?.usageQuotaPolicy || definition?.pricingPolicy?.usageQuota || null
  const plans = Array.isArray(billing?.monthlyPlans)
    ? billing.monthlyPlans
    : definition?.pricingPolicy?.monthlyPlans || []
  const fees = billing?.outcomeFees || definition?.pricingPolicy?.outcomeFees || null

  const modeCard = makeEl('section', 'drawer-studio-card')
  modeCard.append(
    makeEl('h4', '', mode === 'payg' ? '当前模式：纯粹按量计费 + 可选月卡' : '当前模式：成果交付 + 月卡 / 按量融合'),
    makeEl(
      'p',
      'muted small',
      mode === 'payg'
        ? '无预付大额套餐门槛，新建项目立即开放材料上传，按实际模型协作算力实时透明结算；高频使用可随时开通月卡享受更低单价。'
        : '非月卡项目按单次成果价包含大额免费算力，超出后自动切换按量续跑；开通月卡即可免单次基础费、直传材料并优先消耗月卡算力池。',
    ),
  )
  container.appendChild(modeCard)

  // 3-Layer Waterfall Card
  const wfCard = makeEl('section', 'drawer-studio-card')
  wfCard.appendChild(makeEl('h4', '', '三层自动扣费顺序（从省钱到兜底）'))
  const steps = makeEl('ol', 'billing-waterfall-list')

  const s1 = document.createElement('li')
  s1.append(
    makeEl('strong', '', '第一层 · 月卡算力池优先'),
    makeEl(
      'span',
      '',
      '若个人或企业账户已开通月卡，优先从当月算力池抵扣，钱包扣费 ¥0.00，且免单次基础费与修订费。',
    ),
  )
  steps.appendChild(s1)

  const included = Number(quota?.includedTokensPerProject || 0)
  const s2 = document.createElement('li')
  if (included > 0) {
    s2.append(
      makeEl('strong', '', `第二层 · 项目包含算力（${formatCompactTokens(included)}）`),
      makeEl(
        'span',
        '',
        `单项目内置 ${included.toLocaleString('zh-CN')} 计费算力${fees && Number(fees.initialDraftCredits || 0) > 0 ? `（基础参考价 ${formatYuanShort(fees.initialDraftCredits, cpy)}）` : ''}，未用完前不额外按量扣费。`,
      ),
    )
  } else {
    s2.append(
      makeEl('strong', '', '第二层 · 按量直计（0 预付门槛）'),
      makeEl(
        'span',
        '',
        '当前空间已设为纯按量起步，无单次基础费门槛，从第 1 算力单位起精准按需计费。',
      ),
    )
  }
  steps.appendChild(s2)

  const unitTok = Number(quota?.overageUnitTokens || 10_000)
  const unitCred = Number(quota?.overageCreditsPerUnit || 100)
  const cachePct = Math.round((Number(quota?.cacheReadWeightBps ?? 1000) / 10_000) * 100)
  const s3 = document.createElement('li')
  s3.append(
    makeEl(
      'strong',
      '',
      `第三层 · 统一钱包按量续跑（${formatYuan(unitCred, cpy)} / ${formatCompactTokens(unitTok)}算力）`,
    ),
    makeEl(
      'span',
      '',
      `月卡用尽或未开月卡时自动无缝衔接个人/企业统一钱包，缓存命中仅按 ${cachePct}% 折算；余额不足自动暂停不扣负，充值或开通月卡立即自动恢复。`,
    ),
  )
  steps.appendChild(s3)

  wfCard.appendChild(steps)
  container.appendChild(wfCard)

  if (plans.length > 0) {
    const entitlementDefs = Array.isArray(billing?.entitlementDefinitions)
      ? billing.entitlementDefinitions
      : Array.isArray(definition?.entitlementDefinitions)
        ? definition.entitlementDefinitions
        : []
    const planTable = makeEl('section', 'drawer-studio-card')
    planTable.appendChild(makeEl('h4', '', '可选月卡方案一览'))
    const ul = makeEl('div', 'stack-sm mt-3')
    for (const p of plans) {
      const item = makeEl('div', 'billing-pricing-row')
      const badges = formatPlanEntitlementBadges(p, entitlementDefs)
      const badgeSummary = badges.length > 0 ? ` · ${badges.map((b) => b.text).join(' · ')}` : ''
      item.append(
        makeEl('strong', '', `${p.label} · ${formatYuanShort(p.priceCredits, cpy)}/月`),
        makeEl(
          'span',
          'muted small',
          `每月含 ${formatCompactTokens(p.monthlyTokens)} 计费算力${badgeSummary} · ${p.summary}`,
        ),
      )
      ul.appendChild(item)
    }
    planTable.appendChild(ul)
    container.appendChild(planTable)
  }

  const safetyCard = makeEl('section', 'billing-safety-note')
  safetyCard.append(
    makeEl('strong', '', '资产始终可控，永不锁死'),
    makeEl(
      'p',
      'small',
      '无论余额是否充足或个人限额是否已满，您的项目空间成稿下载、成果画布在线预览、文件导出、共享空间资料查阅以及成果验收均 100% 保持畅通。',
    ),
  )
  container.appendChild(safetyCard)
}

registerCommerceAdapters({
  renderBillingModal: renderUnifiedBillingModal,
})

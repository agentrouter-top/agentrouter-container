// Wallet & Monthly Pass Tab: composes summary sections, plans, local/Store top-up cards, and ledger.

import {
  formatFullTime,
  formatYuan,
  isPaygContainer,
  isZeroCostContainer,
} from '../state.js'
import { discreetAccountHandle, makeEl } from './helpers.js'
import {
  renderStoreCheckoutCard,
  shouldRenderStoreCheckoutCard,
} from './store-checkout-card.js'
import { renderMonthlyPlansSection } from './wallet-plans-section.js'
import {
  renderActivePassHero,
  renderActivePayerBar,
  renderUnlockBanner,
  renderWalletMetricsAndPools,
} from './wallet-summary-sections.js'

const LEDGER_LABELS = {
  grant: '体验赠金',
  topup: '充值入账',
  hold: '托管预冻结',
  settle: '交付结算',
  release: '托管退回',
  charge: '按量计费',
  subscription: '月卡开通',
}

function renderLocalTopUpSection(
  container,
  { activeAccount, isOrg, allowSimulated, topupCfg, onQuickTopUp, onEpayTopUp },
) {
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

function renderConsumptionLedger(container, { ledger, cpy }) {
  const ledgerSection = makeEl('section', 'drawer-section')
  ledgerSection.appendChild(makeEl('h4', '', '资金与算力明细'))
  const ledgerList = makeEl('div', 'stack-sm')
  const entries = [...ledger].reverse().slice(0, 30)
  if (entries.length === 0) {
    ledgerList.appendChild(makeEl('p', 'muted small', '暂无资金与消费记录。'))
  } else {
    for (const entry of entries) {
      const row = makeEl('div', 'ledger-entry-card')
      const top = makeEl('div', 'ledger-entry-top')
      const isCredit = entry.type === 'grant' || entry.type === 'topup' || entry.type === 'release'
      top.append(
        makeEl('span', 'ledger-entry-kind', LEDGER_LABELS[entry.type] || entry.type),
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

export function renderWalletAndPassTab(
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

  renderUnlockBanner(container, unlockContext)
  renderActivePayerBar(container, { activeAccount, accounts, isOrg, cpy, onSwitchContext })
  renderActivePassHero(container, sub, Boolean(billing?.monthlyPassOnly === true || billing?.allowWalletDraw === false || billing?.billingSnapshot?.wallet?.allowWalletDraw === false))
  renderWalletMetricsAndPools(container, { billing, wallet, isOrg, zeroCost, cpy })
  renderMonthlyPlansSection(container, {
    billing,
    plans,
    sub,
    wallet,
    activeAccount,
    caps,
    cpy,
    canManageActive,
    allowSimulated,
    topupCfg,
    entitlementDefinitions,
    highlightPlanId,
    onSubscribePlan,
  })

  const passOnly = Boolean(
    billing?.monthlyPassOnly === true ||
    billing?.allowWalletDraw === false ||
    billing?.billingSnapshot?.wallet?.allowWalletDraw === false ||
    topupCfg?.allowWalletDraw === false,
  )
  if (!passOnly && canManageActive && (allowSimulated || topupCfg.epayEnabled)) {
    renderLocalTopUpSection(container, {
      activeAccount,
      isOrg,
      allowSimulated,
      topupCfg,
      onQuickTopUp,
      onEpayTopUp,
    })
  }

  if (shouldRenderStoreCheckoutCard({ billing, canManageActive, allowSimulated, topupCfg })) {
    renderStoreCheckoutCard(container, { billing, activeAccount, isOrg })
  }

  renderConsumptionLedger(container, { ledger, cpy })
}

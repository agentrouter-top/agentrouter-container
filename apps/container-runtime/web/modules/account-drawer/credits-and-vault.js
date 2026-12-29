// Secondary modals: Credits Ledger Summary & Enterprise Vault Browser.

import {
  formatCredits,
  formatFullTime,
  formatYuan,
  getOutcomeFees,
  isPaygContainer,
  isZeroCostContainer,
} from '../state.js'
import { resolveCommerceCapabilities } from '../../kit/commerce-kit.js'

export function renderCreditsModalContent({
  credits,
  definition,
  balanceCardsEl,
  feeScheduleEl,
  epaySectionEl,
  devTopupSectionEl,
  ledgerListEl,
}) {
  const caps = resolveCommerceCapabilities(definition)
  if (!caps.billingEnabled) {
    if (balanceCardsEl) balanceCardsEl.textContent = ''
    if (feeScheduleEl) {
      feeScheduleEl.textContent = ''
      feeScheduleEl.classList.remove('hidden')
      const p = document.createElement('p')
      p.className = 'small muted'
      p.textContent = '当前工作台未启用计费与充值功能。'
      feeScheduleEl.appendChild(p)
    }
    epaySectionEl?.classList.add('hidden')
    devTopupSectionEl?.classList.add('hidden')
    if (ledgerListEl) ledgerListEl.textContent = ''
    return
  }
  if (!credits) return
  const acc = credits.account
  const cpy = acc.creditsPerYuan || 100
  const zeroCost = isZeroCostContainer(definition) && !isPaygContainer(definition)

  if (balanceCardsEl) {
    balanceCardsEl.textContent = ''
    const metrics = zeroCost
      ? [
          { label: '当前计费', value: '¥0', sub: '内测体验期免费' },
          { label: '可用余额', value: formatYuan(acc.balanceCredits, cpy), sub: '无需充值' },
        ]
      : [
          { label: '可用余额', value: formatYuan(acc.balanceCredits, cpy), sub: `${acc.balanceCredits.toLocaleString('zh-CN')} 积分` },
          { label: '托管担保中', value: formatYuan(acc.heldCredits, cpy), sub: `${acc.heldCredits.toLocaleString('zh-CN')} 积分` },
          { label: '换算标准', value: '¥1.00 = 100 积分', sub: '交付验收后结算' },
        ]
    for (const m of metrics) {
      const cell = document.createElement('div')
      cell.className = 'card-metric-tile'
      const lbl = document.createElement('div')
      lbl.className = 'card-metric-label'
      lbl.textContent = m.label
      const val = document.createElement('div')
      val.className = 'card-metric-value'
      val.textContent = m.value
      const sub = document.createElement('div')
      sub.className = 'muted small'
      sub.textContent = m.sub
      cell.append(lbl, val, sub)
      balanceCardsEl.appendChild(cell)
    }
  }

  if (feeScheduleEl) {
    const fees = getOutcomeFees(definition)
    feeScheduleEl.textContent = ''
    if (zeroCost) {
      feeScheduleEl.classList.remove('hidden')
      const h = document.createElement('h4')
      h.textContent = '当前计费说明'
      const p = document.createElement('p')
      p.className = 'small muted'
      p.textContent = '当前处于内测体验期，初稿编制、修改完善与验收均为 ¥0，无需充值。'
      feeScheduleEl.append(h, p)
    } else if (fees) {
      feeScheduleEl.classList.remove('hidden')
      const h = document.createElement('h4')
      h.textContent = '透明收费说明'
      const p = document.createElement('p')
      p.className = 'small muted'
      p.textContent = `初稿交付参考价 ${formatCredits(fees.initialDraftCredits || 0, cpy)}，含 ${fees.includedFreeRevisions || 0} 次免费修改；超出后每次修订 ${formatCredits(fees.revisionRequestCredits || 0, cpy)}。`
      feeScheduleEl.append(h, p)
    } else {
      feeScheduleEl.classList.add('hidden')
    }
  }

  const topupCfg = credits.topupConfig || {}
  epaySectionEl?.classList.toggle('hidden', !topupCfg.epayEnabled)
  devTopupSectionEl?.classList.toggle('hidden', !topupCfg.allowDevSelfTopup)

  if (ledgerListEl) {
    ledgerListEl.textContent = ''
    const entries = [...(credits.ledger || [])].reverse()
    if (entries.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'muted small'
      empty.textContent = '暂无账户资金流水记录。'
      ledgerListEl.appendChild(empty)
      return
    }
    const labels = {
      grant: '体验赠金',
      topup: '充值入账',
      hold: '托管预冻结',
      settle: '交付结算',
      release: '托管退回',
      charge: '超额按量计费',
    }
    for (const entry of entries) {
      const row = document.createElement('div')
      row.className = 'ledger-entry-card'

      const top = document.createElement('div')
      top.className = 'ledger-entry-top'
      const kind = document.createElement('span')
      kind.className = 'ledger-entry-kind'
      kind.textContent = labels[entry.type] || entry.type
      const amount = document.createElement('span')
      const isCredit = entry.type === 'grant' || entry.type === 'topup' || entry.type === 'release'
      amount.className = `ledger-entry-amount ${isCredit ? 'is-plus' : 'is-minus'}`
      amount.textContent = `${isCredit ? '+' : '-'}${formatYuan(entry.amountCredits, cpy)}`
      top.append(kind, amount)

      const sub = document.createElement('div')
      sub.className = 'ledger-entry-sub'
      sub.textContent = `${entry.reason || ''} · ${formatFullTime(entry.createdAt)}`

      row.append(top, sub)
      ledgerListEl.appendChild(row)
    }
  }
}

export function renderVaultContent({
  definition,
  vaultProfiles,
  vaultItems,
  selectedVaultProfileId,
  profileSelectEl,
  itemsListEl,
  categorySelectEl,
  categoryTextEl,
}) {
  if (profileSelectEl) {
    profileSelectEl.textContent = ''
    if (!vaultProfiles || vaultProfiles.length === 0) {
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = '暂无企业资料档案'
      profileSelectEl.appendChild(opt)
    } else {
      for (const prof of vaultProfiles) {
        const opt = document.createElement('option')
        opt.value = prof.id
        opt.textContent = prof.name
        if (prof.id === selectedVaultProfileId) opt.selected = true
        profileSelectEl.appendChild(opt)
      }
    }
  }

  if (categorySelectEl && categoryTextEl) {
    const categories = definition?.vaultSchema?.categories || []
    categorySelectEl.textContent = ''
    if (categories.length > 0) {
      categorySelectEl.classList.remove('hidden')
      categoryTextEl.classList.add('hidden')
      for (const c of categories) {
        const opt = document.createElement('option')
        opt.value = c.id
        opt.textContent = c.label
        categorySelectEl.appendChild(opt)
      }
    } else {
      categorySelectEl.classList.add('hidden')
      categoryTextEl.classList.remove('hidden')
    }
  }

  if (itemsListEl) {
    itemsListEl.textContent = ''
    if (!selectedVaultProfileId) {
      const p = document.createElement('p')
      p.className = 'muted small'
      p.textContent = '新建或选择档案后，可保存企业资质与业绩资料供后续委托复用。'
      itemsListEl.appendChild(p)
      return
    }
    if (!vaultItems || vaultItems.length === 0) {
      const p = document.createElement('p')
      p.className = 'muted small'
      p.textContent = '当前档案暂无资料条目。'
      itemsListEl.appendChild(p)
      return
    }
    for (const item of vaultItems) {
      const card = document.createElement('div')
      card.className = 'vault-entry-card'
      const t = document.createElement('div')
      t.className = 'vault-entry-title'
      t.textContent = item.title
      card.appendChild(t)
      if (item.summary) {
        const s = document.createElement('div')
        s.className = 'muted small'
        s.textContent = item.summary
        card.appendChild(s)
      }
      const details = document.createElement('details')
      details.className = 'vault-entry-details'
      const sum = document.createElement('summary')
      sum.textContent = '查看结构化内容'
      const pre = document.createElement('pre')
      pre.textContent = JSON.stringify(item.content, null, 2)
      details.append(sum, pre)
      card.appendChild(details)
      itemsListEl.appendChild(card)
    }
  }
}

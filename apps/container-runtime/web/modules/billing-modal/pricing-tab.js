// Transparent Pricing Tab: Dynamic 3-layer waterfall, plan catalog overview, and asset safety note.

import {
  formatCompactTokens,
  formatYuan,
  formatYuanShort,
} from '../state.js'
import { formatPlanEntitlementBadges } from '../../kit/commerce-kit.js'
import { makeEl } from './helpers.js'

export function renderTransparentPricingTab(container, { billing, definition, cpy }) {
  const mode = billing?.billingMode || definition?.pricingPolicy?.billingMode || 'outcome_hybrid'
  const quota = billing?.usageQuotaPolicy || definition?.pricingPolicy?.usageQuota || null
  const plans = Array.isArray(billing?.monthlyPlans)
    ? billing.monthlyPlans
    : definition?.pricingPolicy?.monthlyPlans || []
  const fees = billing?.outcomeFees || definition?.pricingPolicy?.outcomeFees || null

  const modeCard = makeEl('section', 'drawer-studio-card')
  modeCard.append(
    makeEl(
      'h4',
      '',
      mode === 'payg' ? '当前模式：纯粹按量计费 + 可选月卡' : '当前模式：成果交付 + 月卡 / 按量融合',
    ),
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

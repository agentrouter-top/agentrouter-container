// Monthly plans grid section for the Wallet tab, with Store Checkout routing
// when local payment/balance is unavailable in non-standalone billing modes.

import { formatPlanCards } from '../../kit/commerce-kit.js'
import { makeEl } from './helpers.js'
import {
  buildPlanStoreCheckoutUrl,
  createSafeExternalCtaLink,
  extractStoreCheckoutUrls,
  shouldRoutePlanToStoreCheckout,
} from './store-checkout-card.js'

export function renderMonthlyPlansSection(
  container,
  {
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
  },
) {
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
  if (planCards.length === 0) return

  const rawPlanById = new Map()
  for (const p of plans) {
    if (p && p.id) rawPlanById.set(String(p.id), p)
  }
  const { checkoutUrl: baseStoreCheckoutUrl } = extractStoreCheckoutUrls(billing)

  const planSection = makeEl('section', 'billing-section')
  const sectionHead = makeEl('div', 'billing-section-head')
  sectionHead.append(
    makeEl('h4', '', '月卡算力套餐'),
    makeEl('span', 'muted small', '月卡算力优先抵扣 · 免单次基础费'),
  )
  planSection.appendChild(sectionHead)

  const planGrid = makeEl('div', 'billing-plan-grid')
  for (const plan of planCards) {
    const rawPlan = rawPlanById.get(plan.id) || plan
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
    top.append(titleEl, makeEl('div', 'billing-plan-price', plan.priceFormatted))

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

    const useStoreCheckout = shouldRoutePlanToStoreCheckout({
      billing,
      plan: rawPlan,
      wallet,
      activeAccount,
      canManageActive,
      allowSimulated,
      topupCfg,
    })
    const planCheckoutHref = useStoreCheckout
      ? buildPlanStoreCheckoutUrl(baseStoreCheckoutUrl, rawPlan)
      : null

    let ctaEl = null
    if (planCheckoutHref) {
      ctaEl = createSafeExternalCtaLink({
        href: planCheckoutHref,
        label: plan.isCurrent ? '前往官方账单中心续费' : '前往官方账单中心开通',
        className: `btn ${plan.ctaVariant === 'secondary' ? 'btn-secondary' : 'btn-primary'} btn-touch full-width billing-plan-store-cta`,
        dataset: { planId: plan.id, storeCta: 'plan' },
      })
    }

    if (!ctaEl) {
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
      ctaEl = btn
    }

    if (badgesWrap) {
      card.append(top, quota, badgesWrap, desc, ctaEl)
    } else {
      card.append(top, quota, desc, ctaEl)
    }
    planGrid.appendChild(card)
  }

  planSection.appendChild(planGrid)
  container.appendChild(planSection)
}

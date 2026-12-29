// Built-in safe DOM renderers for commerce plan grids, topbar account pill, and quota banner.

import { makeEl } from './adapters.js'

/**
 * Built-in safe DOM renderer for a standalone plan card grid (no raw HTML injection).
 */
export function renderCommercePlanGrid(
  containerEl,
  planCards = [],
  { onSelectPlan = null } = {},
) {
  if (!containerEl) return
  containerEl.replaceChildren()
  if (!Array.isArray(planCards) || planCards.length === 0) return

  const grid = makeEl('div', 'billing-plan-grid')
  for (const plan of planCards) {
    const card = makeEl(
      'article',
      `billing-plan-card${plan.isCurrent ? ' is-current' : ''}${plan.isHighlighted ? ' is-highlighted' : ''}`,
    )
    card.dataset.planId = plan.id
    if (plan.isHighlighted) {
      card.dataset.highlighted = 'true'
    }
    const top = makeEl('div', 'billing-plan-top')
    const titleEl = makeEl('div', 'billing-plan-title', plan.label)
    if (plan.isCurrent) {
      titleEl.appendChild(makeEl('span', 'billing-plan-current', '使用中'))
    } else if (plan.isHighlighted) {
      titleEl.appendChild(makeEl('span', 'billing-plan-recommended', '推荐升级'))
    }
    top.append(titleEl, makeEl('div', 'billing-plan-price', plan.priceFormatted))

    const quota = makeEl('div', 'billing-plan-quota', plan.quotaLabel)
    const desc = makeEl('p', 'billing-plan-summary', plan.summary)

    let badgesWrap = null
    if (Array.isArray(plan.entitlementBadges) && plan.entitlementBadges.length > 0) {
      badgesWrap = makeEl('div', 'billing-plan-entitlements')
      for (const badge of plan.entitlementBadges) {
        const pill = makeEl('span', `billing-entitlement-badge is-${badge.tone || 'included'}`, badge.text)
        pill.dataset.entitlementKey = badge.key
        badgesWrap.appendChild(pill)
      }
    }

    const btn = makeEl(
      'button',
      `btn ${plan.ctaVariant === 'secondary' ? 'btn-secondary' : 'btn-primary'} btn-touch full-width`,
      plan.ctaLabel,
    )
    btn.type = 'button'
    btn.disabled = Boolean(plan.disabled)
    btn.dataset.planId = plan.id
    btn.addEventListener('click', async () => {
      if (btn.disabled) return
      btn.disabled = true
      try {
        await onSelectPlan?.(plan)
      } finally {
        btn.disabled = Boolean(plan.disabled)
      }
    })

    if (badgesWrap) {
      card.append(top, quota, badgesWrap, desc, btn)
    } else {
      card.append(top, quota, desc, btn)
    }
    grid.appendChild(card)
  }
  containerEl.appendChild(grid)
}

/**
 * Built-in safe DOM renderer for the topbar account / wallet summary pill.
 */
export function renderCommerceTopbarPill(labelEl, summary) {
  if (!labelEl || !summary) return
  labelEl.textContent = ''
  if (summary.pillPrefix && summary.pillSuffix) {
    const preEl = makeEl('span', 'account-pill-prefix', `${summary.pillPrefix} · `)
    const balEl = makeEl('span', 'account-pill-balance', summary.pillSuffix)
    labelEl.append(preEl, balEl)
    return
  }
  labelEl.textContent = summary.pillText || '账户'
}

export function renderBuiltInQuotaBanner(bannerEl, surface, { onOpenUsageDetails, onOpenCredits } = {}) {
  if (!bannerEl) return
  bannerEl.classList.remove(
    'is-normal',
    'is-warning',
    'is-metered',
    'is-metered_overage',
    'is-blocked',
    'is-pass',
    'is-payg',
  )
  delete bannerEl.dataset.tone

  if (!surface?.banner?.visible) {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const { kind, title, message, ctaLabel, ctaAction, ctaTab } = surface.banner
  bannerEl.classList.remove('hidden')
  bannerEl.classList.add(`is-${kind}`)
  bannerEl.dataset.state = kind
  bannerEl.setAttribute('aria-hidden', 'false')

  const inner = makeEl('div', 'quota-banner-inner')
  const text = makeEl('p', 'quota-banner-text')
  text.append(makeEl('span', 'quota-banner-title', title), document.createTextNode(message))
  const action = makeEl('button', 'quota-banner-action', ctaLabel || '查看详情')
  action.type = 'button'
  action.addEventListener('click', () => {
    if (ctaAction === 'open_billing_team' || ctaAction === 'open_billing_wallet') {
      onOpenCredits?.(ctaTab || 'wallet')
    } else {
      onOpenUsageDetails?.()
    }
  })
  inner.append(text, action)
  bannerEl.replaceChildren(inner)
}

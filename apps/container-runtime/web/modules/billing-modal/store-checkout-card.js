// Official AgentRouter Store Checkout & Top-Up card and safe external URL helpers.
// Closes the production dead-end when local simulated payment & local Epay are off.

import { makeEl } from './helpers.js'

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

/**
 * Strictly validates an external navigation URL to absolute `http:` or `https:`.
 * Rejects `javascript:`, `data:`, `vbscript:`, relative paths, control chars, and embedded credentials.
 */
export function sanitizeExternalHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.username || parsed.password) return null
    return parsed.href
  } catch {
    return null
  }
}

export function resolveBillingAuthorityMode(billing) {
  const raw = billing?.billingAuthorityMode ?? billing?.billingSnapshot?.authorityMode ?? 'standalone'
  const norm = String(raw || 'standalone').trim().toLowerCase()
  if (norm === 'platform_shared' || norm === 'hybrid') return norm
  return 'standalone'
}

export function extractStoreCheckoutUrls(billing) {
  const sc = billing?.storeCheckout || null
  return {
    checkoutUrl: sanitizeExternalHttpUrl(sc?.checkoutUrl),
    topUpUrl: sanitizeExternalHttpUrl(sc?.topUpUrl),
  }
}

export function buildPlanStoreCheckoutUrl(baseCheckoutUrl, plan) {
  const safeBase = sanitizeExternalHttpUrl(baseCheckoutUrl)
  if (!safeBase) return null
  try {
    const parsed = new URL(safeBase)
    const offerId = String(plan?.storeOfferId || plan?.offerId || plan?.id || '').trim()
    if (offerId) {
      parsed.searchParams.set('offerId', offerId)
    }
    return parsed.href
  } catch {
    return null
  }
}

export function resolveLocalBalanceCredits(billing, wallet, activeAccount) {
  const snapLocal = billing?.billingSnapshot?.wallet?.localBalancePoints
  if (snapLocal !== null && snapLocal !== undefined && Number.isFinite(Number(snapLocal))) {
    return Number(snapLocal)
  }
  const walletBal = wallet?.balanceCredits
  if (walletBal !== null && walletBal !== undefined && Number.isFinite(Number(walletBal))) {
    return Number(walletBal)
  }
  const accBal = activeAccount?.balanceCredits
  if (accBal !== null && accBal !== undefined && Number.isFinite(Number(accBal))) {
    return Number(accBal)
  }
  return 0
}

export function shouldRoutePlanToStoreCheckout({
  billing,
  plan,
  wallet,
  activeAccount,
  canManageActive = true,
  allowSimulated = false,
  topupCfg = {},
}) {
  if (!canManageActive || allowSimulated) return false
  const authorityMode = resolveBillingAuthorityMode(billing)
  if (authorityMode === 'standalone') return false
  const { checkoutUrl } = extractStoreCheckoutUrls(billing)
  if (!checkoutUrl) return false
  if (authorityMode === 'platform_shared') return true
  const hasLocalPayment = Boolean(topupCfg?.epayEnabled)
  const localBalance = resolveLocalBalanceCredits(billing, wallet, activeAccount)
  const planPrice = Number(plan?.priceCredits || 0)
  return !hasLocalPayment || (planPrice > 0 && localBalance < planPrice)
}

export function shouldRenderStoreCheckoutCard({
  billing,
  canManageActive = true,
  allowSimulated = false,
  topupCfg = {},
}) {
  if (!canManageActive) return false
  const hasLocalTopUp = Boolean(allowSimulated || topupCfg?.epayEnabled)
  const authorityMode = resolveBillingAuthorityMode(billing)
  const isNonStandalone = authorityMode !== 'standalone'
  const { checkoutUrl, topUpUrl } = extractStoreCheckoutUrls(billing)
  const hasAnyStoreUrl = Boolean(checkoutUrl || topUpUrl)
  if (isNonStandalone && hasAnyStoreUrl) return true
  if (!hasLocalTopUp && (hasAnyStoreUrl || isNonStandalone)) return true
  return false
}

export function createSafeExternalCtaLink({ href, label, className, dataset = {} }) {
  const safeHref = sanitizeExternalHttpUrl(href)
  if (!safeHref) return null
  const link = makeEl('a', className, label)
  link.setAttribute('href', safeHref)
  link.href = safeHref
  link.setAttribute('target', '_blank')
  link.target = '_blank'
  link.setAttribute('rel', 'noopener noreferrer')
  link.rel = 'noopener noreferrer'
  link.style.textDecoration = 'none'
  link.style.boxSizing = 'border-box'
  for (const [k, v] of Object.entries(dataset)) {
    if (v !== undefined && v !== null) {
      link.dataset[k] = String(v)
    }
  }
  return link
}

export function renderStoreCheckoutCard(container, { billing, activeAccount, isOrg = false }) {
  const authorityMode = resolveBillingAuthorityMode(billing)
  const passOnly = Boolean(
    billing?.monthlyPassOnly === true ||
    billing?.allowWalletDraw === false ||
    billing?.billingSnapshot?.wallet?.allowWalletDraw === false ||
    billing?.topupConfig?.allowWalletDraw === false,
  )
  const { checkoutUrl, topUpUrl: rawTopUpUrl } = extractStoreCheckoutUrls(billing)
  const topUpUrl = passOnly ? null : rawTopUpUrl
  const card = makeEl('section', 'drawer-studio-card billing-topup-card billing-store-checkout-card')
  card.dataset.billingAuthorityMode = authorityMode

  const head = makeEl('div', 'billing-section-head')
  head.append(
    makeEl('h4', '', 'AgentRouter 官方账单中心'),
    makeEl(
      'span',
      'muted small',
      isOrg && activeAccount?.name ? `当前结算：${activeAccount.name}` : '统一安全结算 · 额度实时同步',
    ),
  )
  card.appendChild(head)

  card.appendChild(
    makeEl(
      'p',
      'muted small',
      passOnly ? '月卡开通与升级由 AgentRouter 官方账单中心统一受理；仅使用免费体验额度与月卡池，绝不扣除按量钱包。' : '套餐升级与余额充值由 AgentRouter 官方账单中心统一受理；支付完成后额度将自动同步至本工作台，暂停项目也会立即恢复。',
    ),
  )

  const ctaRow = makeEl('div', 'billing-preset-row billing-store-cta-row')
  ctaRow.style.display = 'flex'
  ctaRow.style.flexWrap = 'wrap'
  ctaRow.style.gap = '8px'

  const checkoutLink = createSafeExternalCtaLink({
    href: checkoutUrl,
    label: '前往升级 / 选购套餐',
    className: 'btn btn-primary btn-touch billing-store-checkout-link',
    dataset: { storeCta: 'checkout' },
  })
  if (checkoutLink) ctaRow.appendChild(checkoutLink)

  const topUpLink = createSafeExternalCtaLink({
    href: topUpUrl,
    label: '前往充值余额',
    className: `btn ${checkoutLink ? 'btn-secondary' : 'btn-primary'} btn-touch billing-store-topup-link`,
    dataset: { storeCta: 'topup' },
  })
  if (topUpLink) ctaRow.appendChild(topUpLink)

  if (ctaRow.childNodes.length > 0) {
    card.appendChild(ctaRow)
  } else {
    card.appendChild(
      makeEl(
        'p',
        'muted small billing-store-checkout-unavailable',
        '暂未获取到官方账单中心跳转地址，请稍后刷新重试或联系管理员确认账单配置。',
      ),
    )
  }

  container.appendChild(card)
  return card
}

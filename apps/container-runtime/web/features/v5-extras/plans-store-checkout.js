// Safe Store Checkout & Top-Up URL resolution and CTA builders for XuZhang V5 Billing UI.
// Prevents prod `platform_shared`/`hybrid` conversion dead-ends when local top-up is disabled.
// Pure DOM builders via `h()` — strictly validates `https:` / `http:` URLs, pure createElement/textContent only.

import { h } from './dom-utils.js'

export function sanitizeExternalCheckoutUrl(raw) {
  const s = String(raw || '').trim()
  if (!s || s.length > 2048) return ''
  try {
    const parsed = new URL(s)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
    return parsed.toString()
  } catch {
    return ''
  }
}

export function cloneStoreCheckout(raw) {
  if (!raw || typeof raw !== 'object') return null
  const checkoutUrl = sanitizeExternalCheckoutUrl(raw.checkoutUrl)
  const topUpUrl = sanitizeExternalCheckoutUrl(raw.topUpUrl)
  if (!checkoutUrl && !topUpUrl) return null
  return { checkoutUrl, topUpUrl }
}

export function normalizeStoreCheckoutFromApi(billing, fallback = null, entitlements = null) {
  const b = billing?.storeCheckout
  const e = entitlements?.storeCheckout
  const merged = (b || e)
    ? { checkoutUrl: b?.checkoutUrl || e?.checkoutUrl || '', topUpUrl: b?.topUpUrl || e?.topUpUrl || '' }
    : null
  return cloneStoreCheckout(merged) || cloneStoreCheckout(fallback)
}

export function resolveLocalPaymentAvailable(billing, fallback = true) {
  const tc = billing?.topupConfig
  if (tc && typeof tc === 'object') {
    return Boolean(tc.epayEnabled || tc.allowDevSelfTopup || tc.allowDevSimulatedPayment)
  }
  return Boolean(fallback)
}

export function shouldUseStoreCheckout(config) {
  const sc = config?.storeCheckout
  if (!sc || (!sc.checkoutUrl && !sc.topUpUrl)) return false
  const mode = String(config?.billingAuthorityMode || 'standalone')
  return mode !== 'standalone' || config?.localPaymentAvailable === false
}

export function buildTierStoreCheckoutUrl(config, tierId) {
  const base = sanitizeExternalCheckoutUrl(config?.storeCheckout?.checkoutUrl)
  if (!base) return ''
  try {
    const url = new URL(base)
    if (tierId && !url.searchParams.get('offerId')) {
      url.searchParams.set('offerId', String(tierId))
    }
    return url.toString()
  } catch {
    return base
  }
}

export function buildExternalCheckoutLink(doc, { href, text, className = 'v5x-alert-btn is-primary', id = null, testId = null, dataset = null }) {
  const safeHref = sanitizeExternalCheckoutUrl(href)
  if (!safeHref) return null
  return h('a', {
    ...(id ? { id } : {}),
    class: className,
    href: safeHref,
    target: '_blank',
    rel: 'noopener noreferrer',
    dataset: { ...(dataset || {}), ...(testId ? { testid: testId } : {}) },
    text,
  }, [], doc)
}

export function buildStoreCheckoutStripNode(doc, config) {
  if (!shouldUseStoreCheckout(config)) return null
  const checkoutUrl = sanitizeExternalCheckoutUrl(config?.storeCheckout?.checkoutUrl)
  const topUpUrl = sanitizeExternalCheckoutUrl(config?.storeCheckout?.topUpUrl)
  if (!checkoutUrl && !topUpUrl) return null

  const actions = []
  if (checkoutUrl) {
    actions.push(buildExternalCheckoutLink(doc, {
      id: 'v5x-store-checkout-cta',
      href: checkoutUrl,
      className: 'v5x-alert-btn is-primary',
      testId: 'v5x-store-checkout-cta',
      text: '前往商店选购套餐 ↗',
    }))
  }
  if (topUpUrl) {
    actions.push(buildExternalCheckoutLink(doc, {
      id: 'v5x-store-topup-cta',
      href: topUpUrl,
      className: 'v5x-alert-btn is-amber',
      testId: 'v5x-store-topup-cta',
      text: '补充算力额度 ↗',
    }))
  }

  return h('div', {
    id: 'v5x-bm-store-checkout-strip',
    class: 'v5x-bm-alert is-low',
    role: 'region',
    'aria-label': 'AgentRouter 商店结算入口',
    dataset: { testid: 'v5x-store-checkout-strip' },
  }, [
    h('span', {}, [
      h('strong', { text: `${config.billingHost || 'AgentRouter'} 统一账户结算` }, [], doc),
      '：订阅升级与算力充值由平台商店统一完成，支付后自动同步回当前工作台。',
    ], doc),
    h('span', { class: 'v5x-bm-foot-r' }, actions, doc),
  ], doc)
}

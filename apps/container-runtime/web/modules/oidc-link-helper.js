// Safe OIDC login returnTo builder & auth_error query recovery helper for XuZhang Studio.
// Blocks open redirects (`//`, external origins, backslashes, control chars) and `/auth/oidc/*` loops.

export const DEFAULT_OIDC_LOGIN_HREF = '/api/container/v1/auth/oidc/login'
const OIDC_LOOP_PREFIX = '/api/container/v1/auth/oidc'
const MAX_RETURN_TO_LENGTH = 1024

const ERR_CANCEL = '您已取消统一身份认证登录，请重新登录。'
const ERR_EXPIRED = '登录会话已超时失效，请重新登录。'
const ERR_CB = '认证回调校验未通过，请重新登录。'
export const OIDC_AUTH_ERROR_MESSAGES = Object.freeze({
  oidc_cancelled: ERR_CANCEL, access_denied: ERR_CANCEL,
  oidc_state_expired: ERR_EXPIRED, expired_state: ERR_EXPIRED,
  oidc_invalid_callback: ERR_CB, invalid_oidc_callback: ERR_CB,
  oidc_login_failed: '统一身份认证未能完成，请稍后重试。',
  oidc_error: '统一身份认证服务暂时异常，请稍后重试。',
})

const FALLBACK_OIDC_ERROR_MESSAGE = '统一身份认证登录未完成，请重新登录。'

const resolveWindow = (w) => w || (typeof window !== 'undefined' ? window : null)
const badChars = (v) => /[\u0000-\u001f\u007f\\]/.test(v)

export function sanitizeRelativeReturnTo(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || s.length > MAX_RETURN_TO_LENGTH || !s.startsWith('/') || s.startsWith('//') || badChars(s)) return null
  let p; try { p = new URL(s, 'http://localhost.invalid') } catch { return null }
  if (p.origin !== 'http://localhost.invalid' || p.pathname === OIDC_LOOP_PREFIX || p.pathname.startsWith(`${OIDC_LOOP_PREFIX}/`) ) return null
  p.searchParams.delete('auth_error')
  const n = `${p.pathname}${p.search}${p.hash}`
  return n.startsWith('/') && !n.startsWith('//') && n.length <= MAX_RETURN_TO_LENGTH ? n : null
}

export function sanitizeOidcLoginBaseHref(baseHref) {
  if (typeof baseHref !== 'string') return DEFAULT_OIDC_LOGIN_HREF
  const s = baseHref.trim()
  if (!s || badChars(s)) return DEFAULT_OIDC_LOGIN_HREF
  if (s.startsWith('/') && !s.startsWith('//')) return s
  try { const p = new URL(s); if (p.protocol === 'https:' || p.protocol === 'http:') return p.toString() } catch {}
  return DEFAULT_OIDC_LOGIN_HREF
}

export function buildOidcLoginHref(baseHref = DEFAULT_OIDC_LOGIN_HREF, win = null) {
  const safeBase = sanitizeOidcLoginBaseHref(baseHref)
  const w = resolveWindow(win)
  const loc = w?.location
  const rawCurrent = loc
    ? `${String(loc.pathname || '/')}${String(loc.search || '')}${String(loc.hash || '')}`
    : ''
  const returnTo = sanitizeRelativeReturnTo(rawCurrent)
  if (!returnTo) return safeBase

  const isRelativeBase = safeBase.startsWith('/')
  try {
    const parsed = new URL(safeBase, 'http://localhost.invalid')
    parsed.searchParams.set('returnTo', returnTo)
    if (isRelativeBase) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    }
    return parsed.toString()
  } catch {
    return safeBase
  }
}

export function formatOidcAuthError(code) {
  const normalized = String(code || '').trim().toLowerCase()
  if (!normalized) return null
  const message = OIDC_AUTH_ERROR_MESSAGES[normalized] || FALLBACK_OIDC_ERROR_MESSAGE
  return { code: normalized, message }
}

export function consumeOidcAuthError(win = null) {
  const w = resolveWindow(win)
  const loc = w?.location
  const rawSearch = typeof loc?.search === 'string' ? loc.search : ''
  if (!rawSearch) return null

  let params
  try {
    params = new URLSearchParams(rawSearch)
  } catch {
    return null
  }
  const rawCode = params.get('auth_error')
  const info = formatOidcAuthError(rawCode)
  if (!info) return null

  params.delete('auth_error')
  const nextSearch = params.toString()
  const pathname = String(loc.pathname || '/')
  const hash = String(loc.hash || '')
  const nextUrl = `${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`
  try {
    w?.history?.replaceState?.(w?.history?.state ?? null, '', nextUrl)
  } catch {
    // non-fatal in restricted/test history shims
  }
  return info
}

const LEGACY_GENERIC_BRAND_TITLES = new Set(['标书智能交付空间', '智能协作交付空间'])

export function resolveRecipeBranding(def) {
  const storefrontEnabled = def?.canvasPolicy?.storefrontEnabled !== false
  const defName = String(def?.name || '').trim()
  const rawFromDef = String(def?.branding?.title || defName || '智能协作交付空间').trim()
  const rawTitle = rawFromDef.replace(/标书智能交付空间/g, '智能协作交付空间')
  const isGenericTitle = !rawTitle || LEGACY_GENERIC_BRAND_TITLES.has(rawTitle)
  const hasCustomName = Boolean(defName && !LEGACY_GENERIC_BRAND_TITLES.has(defName))
  let fullTitle
  if (isGenericTitle) {
    const base = rawTitle || '智能协作交付空间'
    if (hasCustomName) fullTitle = base.startsWith(defName) ? base : `${defName} · ${base}`
    else fullTitle = storefrontEnabled ? `序章 · ${base}` : base
  } else {
    fullTitle = rawTitle
  }
  const leftSeg = fullTitle.split(/\s*[·|]\s*/)[0]?.trim() || ''
  const shortBrand = hasCustomName && defName.length <= 10
    ? defName
    : (leftSeg && leftSeg.length <= 10 && !LEGACY_GENERIC_BRAND_TITLES.has(leftSeg) ? leftSeg : '序章')
  const s = fullTitle.replace(/^序章\s*[·|]\s*/, '')
  const wordmark = (s.startsWith(shortBrand) ? s.slice(shortBrand.length).replace(/^\s*[·|]\s*/, '') : s) || '智能协作交付空间'
  return { storefrontEnabled, rawTitle, fullTitle, wordmark, shortBrand }
}

export function applyStorefrontBrandDom(doc, def) {
  if (!doc || !def) return
  const { shortBrand: b, wordmark: w } = resolveRecipeBranding(def)
  for (const [s, t] of [['.sf-brand-name', b], ['.sf-brand-wordmark', w], ['.sf-footer-brand', b], ['.sf-footer-legal', `© 2026 ${b} · 所有案例均已脱敏处理，仅用于展示交付标准`]]) {
    const n = doc.querySelector?.(s); if (n) n.textContent = t
  }
  doc.querySelector?.('a.sf-brand')?.setAttribute?.('aria-label', `${b} · ${w} 首页`)
  doc.querySelector?.('#hero-teamwork-stage')?.setAttribute?.('aria-label', `${b} · ${w}，四位专业 Agent 实时协同`)
  const metaDesc = doc.querySelector?.('meta[name="description"]')
  if (metaDesc) {
    const cur = String(metaDesc.getAttribute?.('content') || '')
    const next = cur ? cur.replace(/^[^·：:]+[·]s*[^：:]+/, `${b} · ${w}`) : `${b} · ${w}`
    metaDesc.setAttribute?.('content', next)
  }
}

// Safe OIDC login returnTo builder & auth_error query recovery helper for XuZhang Studio.
// Blocks open redirects (`//`, external origins, backslashes, control chars) and `/auth/oidc/*` loops.

export const DEFAULT_OIDC_LOGIN_HREF = '/api/container/v1/auth/oidc/login'
const OIDC_LOOP_PREFIX = '/api/container/v1/auth/oidc'
const MAX_RETURN_TO_LENGTH = 1024

export const OIDC_AUTH_ERROR_MESSAGES = Object.freeze({
  oidc_cancelled: '您已取消统一身份认证登录，可随时重新点击下方按钮登录。',
  access_denied: '您已取消统一身份认证登录，可随时重新点击下方按钮登录。',
  oidc_state_expired: '登录会话已超时失效，请重新发起统一身份认证登录。',
  expired_state: '登录会话已超时失效，请重新发起统一身份认证登录。',
  oidc_invalid_callback: '认证回调校验未通过，请重新登录；如持续出现请刷新页面后重试。',
  invalid_oidc_callback: '认证回调校验未通过，请重新登录；如持续出现请刷新页面后重试。',
  oidc_login_failed: '统一身份认证未能完成，请稍后重试或联系空间管理员。',
  oidc_error: '统一身份认证服务暂时异常，请稍后重新尝试登录。',
})

const FALLBACK_OIDC_ERROR_MESSAGE = '统一身份认证登录未完成，请重新点击下方按钮尝试登录。'

function resolveWindow(win) {
  if (win) return win
  return typeof window !== 'undefined' ? window : null
}

function hasControlOrBackslash(value) {
  return /[\u0000-\u001f\u007f\\]/.test(value)
}

function isOidcAuthLoopPath(pathname) {
  return pathname === OIDC_LOOP_PREFIX || pathname.startsWith(`${OIDC_LOOP_PREFIX}/`)
}

export function sanitizeRelativeReturnTo(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_RETURN_TO_LENGTH) return null
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null
  if (hasControlOrBackslash(trimmed)) return null

  let parsed
  try {
    parsed = new URL(trimmed, 'http://localhost.invalid')
  } catch {
    return null
  }
  if (parsed.origin !== 'http://localhost.invalid') return null
  if (isOidcAuthLoopPath(parsed.pathname)) return null

  parsed.searchParams.delete('auth_error')
  const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`
  if (!normalized.startsWith('/') || normalized.startsWith('//') || normalized.length > MAX_RETURN_TO_LENGTH) {
    return null
  }
  return normalized
}

export function sanitizeOidcLoginBaseHref(baseHref) {
  if (typeof baseHref !== 'string') return DEFAULT_OIDC_LOGIN_HREF
  const trimmed = baseHref.trim()
  if (!trimmed || hasControlOrBackslash(trimmed)) return DEFAULT_OIDC_LOGIN_HREF
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString()
  } catch {
    // fall through to safe default
  }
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
  const wordmark = fullTitle.replace(/^序章\s*[·|]\s*/, '') || '智能协作交付空间'
  const leftSeg = fullTitle.split(/\s*[·|]\s*/)[0]?.trim() || ''
  const shortBrand = hasCustomName && defName.length <= 10
    ? defName
    : (leftSeg && leftSeg.length <= 10 && !LEGACY_GENERIC_BRAND_TITLES.has(leftSeg) ? leftSeg : '序章')
  return { storefrontEnabled, rawTitle, fullTitle, wordmark, shortBrand }
}

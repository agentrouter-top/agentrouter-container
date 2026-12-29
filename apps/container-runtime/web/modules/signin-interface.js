// Unified AgentRouter `signin.agentrouter.top` browser client (one sign-in state, zero raw ZITADEL Login V2).

import { sanitizeRelativeReturnTo } from './oidc-link-helper.js'

const PROBE_KEY = 'ar_signin_continue_probed_v1'
const ERR_MSG = {
  INPUT_INVALID: '格式有误',
  AUTH_REQUEST_NOT_FOUND: '登录已过期，请重试',
  LOGIN_NAME_UNKNOWN: '账号不存在',
  LOCKED: '错误次数过多，账号已锁定',
  SIGN_IN_FAILED: '账号或密码错误',
  REGISTRATION_OFF: '暂未开放注册',
  ALREADY_REGISTERED: '该邮箱已注册，请登录',
  PASSWORD_RESET_NOT_OFFERED: '暂未开启重置密码',
  RESET_NO_MAILBOX: '未绑定真实邮箱',
  CODE_INVALID: '验证码无效或已过期',
  EMAIL_CODE_INVALID: '验证码无效或已过期',
  EMAIL_VERIFIED: '邮箱已验证，请登录',
  ORIGIN_REFUSED: '未授权站点',
  USER_SYSTEM_SUSPENDED: '服务已暂停',
  IDENTITY_UNAVAILABLE: '登录服务暂不可用',
}
const sig = () => (typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined)

export function normalizeSigninBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '')
  if (!s || /[\u0000-\u001F\u007F\s]/.test(s)) return ''
  try {
    const u = new URL(s)
    const ok = u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))
    return ok && !u.username && !u.password && !u.search && !u.hash ? u.origin + (u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '') : ''
  } catch { return '' }
}

export function resolveSigninConfig(me) {
  const mode = String(me?.auth?.mode || me?.authMode || 'local_account')
  const signinInterfaceUrl = normalizeSigninBaseUrl(me?.auth?.signinInterfaceUrl || me?.signinInterfaceUrl || '')
  return { mode, isOidc: mode === 'oidc', signinInterfaceUrl, enabled: mode === 'oidc' && Boolean(signinInterfaceUrl), signinHint: Boolean(me?.auth?.signinHint ?? me?.signinHint) }
}

export function validateSameOriginCallbackUrl(rawUrl, win = typeof window !== 'undefined' ? window : null) {
  const text = String(rawUrl || '').trim(), origin = String(win?.location?.origin || '').trim()
  if (!text || !origin || /[\u0000-\u001F\u007F]/.test(text)) return ''
  try {
    const p = new URL(text, origin)
    return p.origin === origin && !p.username && !p.password && p.pathname.startsWith('/api/container/v1/auth/oidc/callback') ? p.href : ''
  } catch { return '' }
}

export function mapSigninErrorMessage(code, extra = {}) {
  if (code === 'PASSWORD_WRONG') {
    const left = Number(extra?.maxPasswordAttempts || 0) - Number(extra?.failedAttempts || 0)
    return left > 0 ? `密码错误，还可试 ${left} 次` : '密码错误'
  }
  if (code === 'CODE_SENT_RECENTLY') return Number(extra?.retryAfter || 0) > 0 ? `请 ${extra.retryAfter} 秒后重发` : '发送过频，请稍后重试'
  if (code === 'PASSWORD_RULES') return '密码须至少 8 位，包含字母和数字'
  return ERR_MSG[code] || '操作未完成，请重试'
}

export async function startOidcAuthRequest({ win = typeof window !== 'undefined' ? window : null, fetchImpl = globalThis.fetch, returnTo = '' } = {}) {
  const l = win?.location
  const rt = sanitizeRelativeReturnTo(returnTo || `${l?.pathname || '/'}${l?.search || ''}${l?.hash || ''}`) || '/'
  const res = await fetchImpl('/api/container/v1/auth/oidc/start', {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnTo: rt }), signal: sig(),
  })
  const d = await res.json().catch(() => ({}))
  if (!res.ok || !d?.authRequest) throw Object.assign(new Error(d?.error?.message || '启动登录失败'), { code: d?.error?.code || 'OIDC_START_FAILED' })
  return { authRequest: String(d.authRequest), signinInterfaceUrl: normalizeSigninBaseUrl(d.signinInterfaceUrl || '') }
}

export async function callSigninInterface(baseUrl, path, body = {}, { fetchImpl = globalThis.fetch } = {}) {
  const base = normalizeSigninBaseUrl(baseUrl)
  if (!base) throw Object.assign(new Error('登录地址无效'), { code: 'SIGN_IN_UNAVAILABLE' })
  let res
  try {
    res = await fetchImpl(`${base}${path}`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}), signal: sig(),
    })
  } catch { throw Object.assign(new Error(ERR_MSG.IDENTITY_UNAVAILABLE), { code: 'IDENTITY_UNAVAILABLE' }) }
  if (res.status === 204) return { ok: true }
  let d = {}; try { const t = await res.text(); d = t ? JSON.parse(t) : {} } catch { d = {} }
  if (res.ok) return d
  const code = typeof d?.error === 'string' ? d.error : 'IDENTITY_UNAVAILABLE'
  throw Object.assign(new Error(mapSigninErrorMessage(code, d)), { status: res.status, code, extra: d })
}

export async function completeSameOriginCallback(rawCallbackUrl, { win = typeof window !== 'undefined' ? window : null, fetchImpl = globalThis.fetch, refreshMe = null } = {}) {
  const safeUrl = validateSameOriginCallbackUrl(rawCallbackUrl, win)
  if (!safeUrl) throw Object.assign(new Error('登录回调地址校验未通过'), { code: 'INVALID_CALLBACK_URL' })
  try {
    const cb = await fetchImpl(safeUrl, { method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json', 'X-Requested-With': 'fetch' }, signal: sig() })
    if (cb?.ok && typeof refreshMe === 'function') {
      const me = await refreshMe()
      if (me?.authenticated) return { completed: true, navigated: false, me }
    }
  } catch { /* fallback to navigation */ }
  if (typeof win?.location?.assign === 'function') win.location.assign(safeUrl)
  else if (win?.location) win.location.href = safeUrl
  return { completed: true, navigated: true, url: safeUrl }
}

async function runStep(path, payload, o) {
  const s = await startOidcAuthRequest(o)
  const a = await callSigninInterface(o.baseUrl || s.signinInterfaceUrl, path, { authRequest: s.authRequest, ...payload }, o)
  if (a?.next) return { next: String(a.next), email: String(a.email || ''), resendIn: Number(a.resendIn || 0) }
  const cb = a?.callbackUrl || a?.url || ''
  return cb ? completeSameOriginCallback(cb, o) : { ok: true, answer: a }
}

export const signinWithPassword = (o) => runStep('/sign-in', { loginName: String(o.loginName || '').trim(), password: String(o.password || '') }, o)
export const registerWithEmail = (o) => runStep('/register', { email: String(o.email || '').trim(), password: String(o.password || ''), ...(String(o.displayName || '').trim() ? { givenName: String(o.displayName).trim() } : {}) }, o)
export const verifyEmailCode = (o) => runStep('/verify-email', { code: String(o.code || '').trim().toUpperCase(), ...(String(o.userId || '').trim() ? { userId: String(o.userId).trim() } : {}) }, o)
export const resendEmailVerificationCode = ({ baseUrl, fetchImpl = globalThis.fetch }) => callSigninInterface(baseUrl, '/verify-email/send', {}, { fetchImpl })
export const requestPasswordReset = (o) => runStep('/password-reset', { loginName: String(o.loginName || '').trim() }, o)
export const submitPasswordReset = (o) => runStep('/password', { userId: String(o.userId || '').trim(), code: String(o.code || '').trim(), password: String(o.password || '') }, o)

export async function checkSigninSession(baseUrl, { fetchImpl = globalThis.fetch } = {}) {
  const base = normalizeSigninBaseUrl(baseUrl)
  if (!base) return false
  try {
    const r = await fetchImpl(`${base}/session`, { method: 'GET', credentials: 'include', signal: sig() })
    return Boolean(r?.ok && (await r.json().catch(() => null))?.signedIn)
  } catch { return false }
}

export async function attemptSilentSessionJoin({ me, win = typeof window !== 'undefined' ? window : null, fetchImpl = globalThis.fetch, refreshMe = null, force = false } = {}) {
  const cfg = resolveSigninConfig(me)
  if (!cfg.enabled || me?.authenticated) return { joined: false, reason: 'not_applicable' }
  const st = win?.sessionStorage
  if (!force && !cfg.signinHint) { try { if (st?.getItem?.(PROBE_KEY) === '1') return { joined: false, reason: 'already_probed' } } catch { /* ignore */ } }
  try { st?.setItem?.(PROBE_KEY, '1') } catch { /* ignore */ }
  if (!force && !(await checkSigninSession(cfg.signinInterfaceUrl, { fetchImpl }))) return { joined: false, reason: 'NO_SESSION' }
  try {
    const r = await runStep('/continue', {}, { baseUrl: cfg.signinInterfaceUrl, win, fetchImpl, refreshMe })
    return r?.completed ? { joined: true, ...r } : { joined: false, reason: 'no_callback' }
  } catch (e) { return { joined: false, reason: e?.code || 'NO_SESSION' } }
}

export async function signOutUnifiedSession({ me, win = typeof window !== 'undefined' ? window : null, fetchImpl = globalThis.fetch } = {}) {
  try { win?.sessionStorage?.removeItem?.(PROBE_KEY) } catch { /* ignore */ }
  const cfg = resolveSigninConfig(me)
  if (!cfg.enabled) return { called: false }
  try { await callSigninInterface(cfg.signinInterfaceUrl, '/sign-out', {}, { fetchImpl }); return { called: true, ok: true } }
  catch { return { called: true, ok: false } }
}

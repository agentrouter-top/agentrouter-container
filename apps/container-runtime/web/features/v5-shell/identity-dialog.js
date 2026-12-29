// AgentRouter IdentityDialog (420px porcelain) — local accounts, OIDC redirect fallback & unified signin.agentrouter.top.

import * as api from '../../modules/api.js'
import { buildOidcLoginHref, consumeOidcAuthError, DEFAULT_OIDC_LOGIN_HREF, resolveRecipeBranding } from '../../modules/oidc-link-helper.js'
import {
  registerWithEmail, requestPasswordReset, resendEmailVerificationCode,
  resolveSigninConfig, signinWithPassword, submitPasswordReset, verifyEmailCode,
} from '../../modules/signin-interface.js'
import { state } from '../../modules/state.js'
import { clearEl, createCloseSvg, h, resolveDoc, resolveWin } from './dom-utils.js'
import { buildIdentityLocalFormSection, buildIdentityOidcSection } from './identity-dialog-form.js'
import { buildForgotPasswordStep, buildResetPasswordStep, buildVerifyEmailStep } from './identity-dialog-signin.js'

const TITLES = { register: '创建 AgentRouter 账号', verify_email: '验证邮箱', forgot: '找回密码', reset_password: '设置新密码', login: '登录 AgentRouter' }
const DESCS = {
  register: '创建统一账号，跨工作台同步登录。',
  verify_email: '输入邮箱 6 位验证码完成登录。',
  forgot: '输入邮箱或账号接收重置邮件。',
  reset_password: '输入重置码设置新密码。',
  login: '使用邮箱或账号登录。',
}

export function createIdentityDialogController({
  mountEl = null, doc = null, win = null, onAuthSuccess = null, onClose = null, authApi = api, fetchImpl = globalThis.fetch,
} = {}) {
  let openState = false, mode = 'login', showPassword = false, submitting = false, resending = false
  let forgotNoticeVisible = false, resetMailSent = false, reasonText = '', errorText = '', infoText = '', pendingOidcError = null
  let usernameValue = '', displayNameValue = '', passwordValue = '', confirmPasswordValue = ''
  let verifyEmailAddr = '', verifyUserId = '', verifyCodeValue = '', scrimEl = null, renderedAuthKey = ''

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const getCfg = () => resolveSigninConfig(state.me)
  const hostEl = () => mountEl || getDoc()?.getElementById?.('v5-shell-identity-dialog-mount') || getDoc()?.body || null
  const allowSignup = () => state.definition?.primitives?.find?.((p) => p && p.id === 'frontdoor')?.config?.allowSelfSignup !== false
  const onKey = (e) => { if (e.key === 'Escape' && openState && !submitting) { e.preventDefault?.(); close() } }
  const authKey = () => { const c = getCfg(); return `${c.mode}|${c.signinInterfaceUrl}|${state.me?.oidcLoginUrl || ''}|${allowSignup() ? 1 : 0}` }
  const onSync = () => { if (!openState || submitting) return; if (state.me?.authenticated && !state.me?.isGuest) close({ silent: true }); else if (authKey() !== renderedAuthKey) render() }
  const setErr = (msg) => {
    errorText = msg
    const el = getDoc()?.getElementById?.('v5-ar-error')
    if (el) { el.textContent = msg; el.classList?.toggle?.('is-hidden', !msg) }
  }
  const clearErr = () => { if (errorText) setErr('') }

  function render() {
    const d = getDoc(), host = hostEl()
    if (!d || !host) return
    clearEl(host)
    if (!openState) { scrimEl = null; renderedAuthKey = ''; return }
    renderedAuthKey = authKey()

    const cfg = getCfg(), isLegacyOidc = cfg.isOidc && !cfg.enabled, isReg = mode === 'register' && allowSignup() && !isLegacyOidc
    const key = isLegacyOidc ? 'login' : (isReg ? 'register' : (TITLES[mode] ? mode : 'login'))
    const brand = resolveRecipeBranding(state.definition).shortBrand || '序章'
    const resetPass = () => { passwordValue = ''; confirmPasswordValue = ''; showPassword = false; errorText = ''; infoText = '' }
    const back = () => { mode = 'login'; resetPass(); resetMailSent = false; render() }

    const closeBtn = h('button', { id: 'v5-ar-close', type: 'button', class: 'v5-ar-close', 'aria-label': '关闭登录弹窗', on: { click: () => { if (!submitting) close() } } }, [createCloseSvg('v5-ar-close-ico', d)], d)
    const header = h('div', { class: 'v5-ar-header' }, [
      h('div', { class: 'v5-ar-brand-badge' }, [h('span', { class: 'v5-ar-brand-dot', 'aria-hidden': 'true' }, [], d), h('span', { text: 'AgentRouter 统一账号' }, [], d)], d),
      h('h2', { id: 'v5-ar-dialog-title', class: 'v5-ar-title', text: TITLES[key] }, [], d),
      h('p', { id: 'v5-ar-dialog-desc', class: 'v5-ar-desc', text: isLegacyOidc ? '使用 AgentRouter 统一身份认证进入工作台。' : DESCS[key] }, [], d),
    ], d)
    const reason = h('div', { id: 'v5-ar-reason', class: 'v5-ar-reason' }, reasonText ? [reasonText] : ['登录后进入', h('strong', { text: `「${brand}」个人工作台` }, [], d), '，同步个人资料与工程仓库。'], d)

    const body = [reason]
    if (isLegacyOidc) {
      const base = authApi.isSafeRedirectUrl?.(state.me?.oidcLoginUrl) ? state.me.oidcLoginUrl : DEFAULT_OIDC_LOGIN_HREF
      body.push(...buildIdentityOidcSection(d, { loginHref: buildOidcLoginHref(base, getWin()), errorText }))
    } else if (cfg.enabled && mode === 'verify_email') {
      body.push(...buildVerifyEmailStep(d, { email: verifyEmailAddr, codeValue: verifyCodeValue, infoText, errorText, submitting, resending, onCodeInput: (v) => { verifyCodeValue = v; clearErr() }, onSubmit: () => { void handleSubmit() }, onResend: () => { void handleResend() }, onBackToLogin: back }))
    } else if (cfg.enabled && mode === 'forgot') {
      body.push(...buildForgotPasswordStep(d, { usernameValue, infoText, errorText, submitting, resetMailSent, onUsernameInput: (v) => { usernameValue = v; clearErr() }, onSubmit: () => { void handleSubmit() }, onOpenResetForm: () => { mode = 'reset_password'; errorText = ''; infoText = ''; render() }, onBackToLogin: back }))
    } else if (cfg.enabled && mode === 'reset_password') {
      body.push(...buildResetPasswordStep(d, { userIdValue: verifyUserId, codeValue: verifyCodeValue, passwordValue, confirmPasswordValue, errorText, infoText, submitting, onUserIdInput: (v) => { verifyUserId = v }, onCodeInput: (v) => { verifyCodeValue = v; clearErr() }, onPasswordInput: (v) => { passwordValue = v; clearErr() }, onConfirmPasswordInput: (v) => { confirmPasswordValue = v; clearErr() }, onSubmit: () => { void handleSubmit() }, onBackToLogin: back }))
    } else {
      body.push(...buildIdentityLocalFormSection(d, {
        isRegister: isReg, allowSignup: allowSignup(), submitting, showPassword, forgotNoticeVisible,
        usernameValue, displayNameValue, passwordValue, confirmPasswordValue, errorText,
        onUsernameInput: (v) => { usernameValue = v; clearErr() }, onDisplayNameInput: (v) => { displayNameValue = v },
        onPasswordInput: (v) => { passwordValue = v; clearErr() }, onConfirmPasswordInput: (v) => { confirmPasswordValue = v; clearErr() },
        onTogglePassword: () => { showPassword = !showPassword; return showPassword },
        onToggleForgotNotice: () => { if (cfg.enabled) { mode = 'forgot'; errorText = ''; infoText = ''; resetMailSent = false; render() } else { forgotNoticeVisible = !forgotNoticeVisible; render() } },
        onSubmit: () => { void handleSubmit() },
        onSwitchMode: () => { mode = isReg ? 'login' : 'register'; resetPass(); forgotNoticeVisible = false; render() },
      }))
    }

    const dialog = h('div', { id: 'v5-ar-dialog', class: 'v5-ar-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'v5-ar-dialog-title', dataset: { dialog: key }, on: { click: (e) => e.stopPropagation?.() } }, [closeBtn, header, h('div', { class: 'v5-ar-body' }, body, d)], d)
    scrimEl = h('div', { id: 'v5-ar-scrim', class: 'v5-ar-scrim', role: 'presentation', on: { click: (e) => { if (e.target === scrimEl && !submitting) close() } } }, [dialog], d)
    host.appendChild(scrimEl)
  }

  async function handleResend() {
    const cfg = getCfg()
    if (!cfg.enabled || resending || submitting) return
    resending = true; errorText = ''; infoText = ''; render()
    try {
      const r = await resendEmailVerificationCode({ baseUrl: cfg.signinInterfaceUrl, fetchImpl })
      if (r?.email) verifyEmailAddr = r.email
      infoText = '验证码已重新发送，请查收邮箱。'
    } catch (e) { errorText = e?.message || '重发失败' } finally { resending = false; render() }
  }

  async function handleSubmit() {
    if (submitting) return
    const cfg = getCfg(), user = String(usernameValue || '').trim(), pass = String(passwordValue || ''), cpass = String(confirmPasswordValue || ''), name = String(displayNameValue || '').trim()

    if (cfg.enabled) {
      if (mode === 'verify_email' && !verifyCodeValue.trim()) { setErr('请输入验证码'); return }
      if (mode === 'forgot' && !user) { setErr('请输入邮箱或账号'); return }
      if (mode === 'reset_password' && (!verifyUserId.trim() || !verifyCodeValue.trim())) { setErr('请输入用户编号与重置码'); return }
      if ((mode === 'login' || mode === 'register') && (!user || !pass)) { setErr(!user ? '请输入邮箱或账号' : '请输入密码'); return }
      if ((mode === 'register' || mode === 'reset_password') && (pass.length < 8 || pass !== cpass)) { setErr(pass.length < 8 ? '密码至少 8 位' : '两次密码不一致'); return }

      submitting = true; errorText = ''; infoText = ''; render()
      const ctx = { baseUrl: cfg.signinInterfaceUrl, win: getWin(), fetchImpl, refreshMe: typeof authApi.getMe === 'function' ? () => authApi.getMe() : null }
      try {
        if (mode === 'forgot') {
          await requestPasswordReset({ ...ctx, loginName: user })
          submitting = false; resetMailSent = true; infoText = '重置邮件已发送，请查收邮箱。'; render(); return
        }
        const res = mode === 'verify_email' ? await verifyEmailCode({ ...ctx, code: verifyCodeValue, userId: verifyUserId })
          : mode === 'reset_password' ? await submitPasswordReset({ ...ctx, userId: verifyUserId, code: verifyCodeValue, password: pass })
          : mode === 'register' ? await registerWithEmail({ ...ctx, email: user, password: pass, displayName: name })
          : await signinWithPassword({ ...ctx, loginName: user, password: pass })
        if (res?.next === 'verify_email') { submitting = false; verifyEmailAddr = res.email || verifyEmailAddr; verifyCodeValue = ''; mode = 'verify_email'; infoText = '请查收邮箱中的验证码。'; render(); return }
        if (res?.next === 'sign_in') { submitting = false; if (res.email) usernameValue = res.email; mode = 'login'; infoText = '邮箱已验证，请登录。'; render(); return }
        submitting = false; passwordValue = ''; confirmPasswordValue = ''; verifyCodeValue = ''; close({ silent: true })
        if (!res?.navigated && typeof onAuthSuccess === 'function') await onAuthSuccess(res?.me || res, { mode })
      } catch (e) { submitting = false; errorText = e?.message || '登录未完成，请重试'; render() }
      return
    }

    const isReg = mode === 'register' && allowSignup()
    if (!user) { setErr('请输入邮箱或账号'); return }
    if (cfg.mode !== 'dev_header' && !pass) { setErr('请输入密码'); return }
    if (isReg && cfg.mode !== 'dev_header' && (pass.length < 6 || pass !== cpass)) { setErr(pass.length < 6 ? '密码至少 6 位' : '两次密码不一致'); return }
    submitting = true; errorText = ''; render()
    try {
      const res = cfg.mode === 'dev_header' ? await authApi.createDevSession(user, name || user)
        : isReg ? await authApi.registerLocalAccount({ username: user, password: pass, name: name || undefined, bindGuest: Boolean(state.me?.isGuest) })
        : await authApi.loginLocalAccount(user, pass)
      submitting = false; passwordValue = ''; confirmPasswordValue = ''; close({ silent: true })
      if (typeof onAuthSuccess === 'function') await onAuthSuccess(res, { mode: isReg ? 'register' : 'login' })
    } catch (e) { submitting = false; errorText = e?.message || (isReg ? '创建账号失败' : '登录失败'); render() }
  }

  const readUrlErr = () => { const f = consumeOidcAuthError(getWin()); if (f) pendingOidcError = f; return pendingOidcError }

  function open(nextMode = 'login', opts = {}) {
    mode = nextMode === 'register' && !allowSignup() ? 'login' : (TITLES[nextMode] ? nextMode : 'login')
    reasonText = typeof opts?.reason === 'string' ? opts.reason : ''
    infoText = typeof opts?.info === 'string' ? opts.info : ''
    if (typeof opts?.email === 'string') verifyEmailAddr = opts.email
    if (typeof opts?.userId === 'string') verifyUserId = opts.userId
    if (typeof opts?.code === 'string') verifyCodeValue = opts.code
    const rec = readUrlErr()
    errorText = typeof opts?.error === 'string' && opts.error ? opts.error : rec?.message || ''
    pendingOidcError = null; forgotNoticeVisible = false; resetMailSent = false; passwordValue = ''; confirmPasswordValue = ''; showPassword = false; openState = true
    getDoc()?.addEventListener?.('keydown', onKey, true)
    getWin()?.addEventListener?.('xuzhang:v5-state-sync', onSync)
    render()
    const input = getDoc()?.getElementById?.('v5-ar-in-code') || getDoc()?.getElementById?.('v5-ar-in-user')
    if (typeof input?.focus === 'function') input.focus()
  }

  function close({ silent = false } = {}) {
    if (!openState) return
    openState = false; submitting = false; resending = false; errorText = ''; infoText = ''
    getDoc()?.removeEventListener?.('keydown', onKey, true)
    getWin()?.removeEventListener?.('xuzhang:v5-state-sync', onSync)
    render()
    if (!silent && typeof onClose === 'function') onClose()
  }

  const bootErr = readUrlErr()
  if (bootErr && !state.me?.authenticated && hostEl()) open('login', { error: bootErr.message })

  return { open, close, isOpen: () => openState, getMode: () => mode, render, destroy: () => close({ silent: true }) }
}

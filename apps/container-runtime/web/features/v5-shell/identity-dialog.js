// Authentic AgentRouter IdentityDialog (420px Misty Alabaster / pure #FFFFFF porcelain).
// Solid translucent scrim rgba(21,19,32,0.22) — pure porcelain surface, safe DOM builders only.
// Wired directly to real container auth APIs: loginLocalAccount / registerLocalAccount / createDevSession / OIDC.

import * as api from '../../modules/api.js'
import { buildOidcLoginHref, consumeOidcAuthError, DEFAULT_OIDC_LOGIN_HREF } from '../../modules/oidc-link-helper.js'
import { state } from '../../modules/state.js'
import { clearEl, createCloseSvg, h, resolveDoc, resolveWin } from './dom-utils.js'
import { buildIdentityLocalFormSection, buildIdentityOidcSection } from './identity-dialog-form.js'

export function createIdentityDialogController({
  mountEl = null,
  doc = null,
  win = null,
  onAuthSuccess = null,
  onClose = null,
  authApi = api,
} = {}) {
  let openState = false
  let mode = 'login' // 'login' | 'register'
  let showPassword = false
  let submitting = false
  let forgotNoticeVisible = false
  let reasonText = ''
  let errorText = ''
  let pendingOidcError = null
  let usernameValue = ''
  let displayNameValue = ''
  let passwordValue = ''
  let confirmPasswordValue = ''
  let scrimEl = null
  let renderedAuthKey = ''

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  function resolveMountHost() {
    if (mountEl) return mountEl
    const d = getDoc()
    return d?.getElementById?.('v5-shell-identity-dialog-mount') || d?.body || null
  }

  function allowSelfSignup() {
    const frontdoor = state.definition?.primitives?.find?.((p) => p && p.id === 'frontdoor')
    return frontdoor?.config?.allowSelfSignup !== false
  }

  function handleKeydown(e) {
    if (e.key === 'Escape' && openState && !submitting) {
      e.preventDefault?.()
      close()
    }
  }

  function computeAuthRenderKey() {
    const authMode = state.me?.authMode || 'local_account'
    const oidcUrl = typeof state.me?.oidcLoginUrl === 'string' ? state.me.oidcLoginUrl : ''
    return `${authMode}|${oidcUrl}|${allowSelfSignup() ? '1' : '0'}`
  }

  function handleStateSync() {
    if (!openState || submitting) return
    if (state.me?.authenticated && !state.me?.isGuest) {
      close({ silent: true })
      return
    }
    if (computeAuthRenderKey() !== renderedAuthKey) render()
  }

  function updateErrorNode() {
    const errEl = getDoc()?.getElementById?.('v5-ar-error')
    if (!errEl) return
    errEl.textContent = errorText
    errEl.classList?.toggle?.('is-hidden', !errorText)
  }

  function render() {
    const d = getDoc()
    const host = resolveMountHost()
    if (!d || !host) return

    clearEl(host)
    if (!openState) {
      scrimEl = null
      renderedAuthKey = ''
      return
    }
    renderedAuthKey = computeAuthRenderKey()

    const authMode = state.me?.authMode || 'local_account'
    const isOidc = authMode === 'oidc'
    const isRegister = mode === 'register' && allowSelfSignup() && !isOidc
    const titleStr = isRegister ? '创建 AgentRouter 账号' : '登录 AgentRouter'
    const descStr = isOidc
      ? '使用 AgentRouter 统一身份认证进入工作台。'
      : isRegister
        ? '创建统一账号，跨项目同步个人资料空间与工程仓库。'
        : '使用邮箱或账号登录。'

    const closeBtn = h(
      'button',
      {
        id: 'v5-ar-close',
        type: 'button',
        class: 'v5-ar-close',
        'aria-label': '关闭登录弹窗',
        on: { click: () => { if (!submitting) close() } },
      },
      [createCloseSvg('v5-ar-close-ico', d)],
      d,
    )

    const header = h(
      'div',
      { class: 'v5-ar-header' },
      [
        h('div', { class: 'v5-ar-brand-badge' }, [
          h('span', { class: 'v5-ar-brand-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { text: 'AgentRouter 统一账号' }, [], d),
        ], d),
        h('h2', { id: 'v5-ar-dialog-title', class: 'v5-ar-title', text: titleStr }, [], d),
        h('p', { id: 'v5-ar-dialog-desc', class: 'v5-ar-desc', text: descStr }, [], d),
      ],
      d,
    )

    const reasonBanner = h(
      'div',
      { id: 'v5-ar-reason', class: 'v5-ar-reason' },
      reasonText
        ? [reasonText]
        : ['登录后进入', h('strong', { text: '「序章」个人工作台' }, [], d), '，同步个人资料与工程仓库。'],
      d,
    )

    const bodyChildren = [reasonBanner]
    if (isOidc) {
      const baseHref = authApi.isSafeRedirectUrl?.(state.me?.oidcLoginUrl)
        ? state.me.oidcLoginUrl
        : DEFAULT_OIDC_LOGIN_HREF
      const loginHref = buildOidcLoginHref(baseHref, getWin())
      bodyChildren.push(...buildIdentityOidcSection(d, { loginHref, errorText }))
    } else {
      bodyChildren.push(
        ...buildIdentityLocalFormSection(d, {
          isRegister,
          allowSignup: allowSelfSignup(),
          submitting,
          showPassword,
          forgotNoticeVisible,
          usernameValue,
          displayNameValue,
          passwordValue,
          confirmPasswordValue,
          errorText,
          onUsernameInput: (val) => {
            usernameValue = val
            if (errorText) { errorText = ''; updateErrorNode() }
          },
          onDisplayNameInput: (val) => { displayNameValue = val },
          onPasswordInput: (val) => {
            passwordValue = val
            if (errorText) { errorText = ''; updateErrorNode() }
          },
          onConfirmPasswordInput: (val) => {
            confirmPasswordValue = val
            if (errorText) { errorText = ''; updateErrorNode() }
          },
          onTogglePassword: () => { showPassword = !showPassword; return showPassword },
          onToggleForgotNotice: () => { forgotNoticeVisible = !forgotNoticeVisible; render() },
          onSubmit: () => { void handleSubmit() },
          onSwitchMode: () => {
            mode = isRegister ? 'login' : 'register'
            errorText = ''
            forgotNoticeVisible = false
            confirmPasswordValue = ''
            render()
          },
        }),
      )
    }

    const dialog = h(
      'div',
      {
        id: 'v5-ar-dialog',
        class: 'v5-ar-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'v5-ar-dialog-title',
        dataset: { dialog: isRegister ? 'register' : 'login' },
        on: { click: (e) => e.stopPropagation?.() },
      },
      [closeBtn, header, h('div', { class: 'v5-ar-body' }, bodyChildren, d)],
      d,
    )

    scrimEl = h(
      'div',
      {
        id: 'v5-ar-scrim',
        class: 'v5-ar-scrim',
        role: 'presentation',
        on: { click: (e) => { if (e.target === scrimEl && !submitting) close() } },
      },
      [dialog],
      d,
    )

    host.appendChild(scrimEl)
  }

  async function handleSubmit() {
    if (submitting) return
    const authMode = state.me?.authMode || 'local_account'
    const isRegister = mode === 'register' && allowSelfSignup()
    const user = String(usernameValue || '').trim()
    const pass = String(passwordValue || '')
    const confirmPass = String(confirmPasswordValue || '')
    const name = String(displayNameValue || '').trim()

    if (!user) { errorText = '请输入邮箱或账号'; updateErrorNode(); return }
    if (authMode !== 'dev_header' && !pass) { errorText = '请输入密码'; updateErrorNode(); return }
    if (isRegister && authMode !== 'dev_header') {
      if (pass.length < 6) { errorText = '密码长度至少 6 位'; updateErrorNode(); return }
      if (pass !== confirmPass) { errorText = '两次输入的密码不一致'; updateErrorNode(); return }
    }

    submitting = true
    errorText = ''
    render()

    try {
      let result
      if (authMode === 'dev_header') {
        result = await authApi.createDevSession(user, name || user)
      } else if (isRegister) {
        result = await authApi.registerLocalAccount({
          username: user,
          password: pass,
          name: name || undefined,
          bindGuest: Boolean(state.me?.isGuest),
        })
      } else {
        result = await authApi.loginLocalAccount(user, pass)
      }

      submitting = false
      passwordValue = ''
      confirmPasswordValue = ''
      close({ silent: true })
      if (typeof onAuthSuccess === 'function') {
        await onAuthSuccess(result, { mode: isRegister ? 'register' : 'login' })
      }
    } catch (err) {
      submitting = false
      errorText = err?.message || (isRegister ? '创建账号失败，请核对信息后重试' : '登录失败，请检查账号或密码')
      render()
    }
  }

  function consumeUrlAuthError() {
    const fresh = consumeOidcAuthError(getWin())
    if (fresh) pendingOidcError = fresh
    return pendingOidcError
  }

  function open(nextMode = 'login', opts = {}) {
    mode = nextMode === 'register' && allowSelfSignup() ? 'register' : 'login'
    reasonText = typeof opts?.reason === 'string' ? opts.reason : ''
    const recovered = consumeUrlAuthError()
    errorText = typeof opts?.error === 'string' && opts.error
      ? opts.error
      : recovered?.message || ''
    pendingOidcError = null
    forgotNoticeVisible = false
    showPassword = false
    openState = true
    const d = getDoc()
    d?.addEventListener?.('keydown', handleKeydown, true)
    getWin()?.addEventListener?.('xuzhang:v5-state-sync', handleStateSync)
    render()
    const input = d?.getElementById?.('v5-ar-in-user')
    if (input && typeof input.focus === 'function') input.focus()
  }

  function close({ silent = false } = {}) {
    if (!openState) return
    openState = false
    submitting = false
    errorText = ''
    getDoc()?.removeEventListener?.('keydown', handleKeydown, true)
    getWin()?.removeEventListener?.('xuzhang:v5-state-sync', handleStateSync)
    render()
    if (!silent && typeof onClose === 'function') onClose()
  }

  // On boot, consume any `/?auth_error=...` callback redirect cleanly (stripping only `auth_error`)
  // and calmly surface recovery guidance when the user is not authenticated.
  const bootAuthError = consumeUrlAuthError()
  if (bootAuthError && !state.me?.authenticated && resolveMountHost()) {
    open('login', { error: bootAuthError.message })
  }

  return {
    open,
    close,
    isOpen: () => openState,
    getMode: () => mode,
    render,
    destroy: () => close({ silent: true }),
  }
}

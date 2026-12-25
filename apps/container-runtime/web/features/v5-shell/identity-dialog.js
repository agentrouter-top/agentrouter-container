// Authentic AgentRouter IdentityDialog (420px Misty Alabaster / pure #FFFFFF porcelain).
// Solid translucent scrim rgba(21,19,32,0.22) — pure porcelain surface, safe DOM builders only.
// Wired directly to real container auth APIs: loginLocalAccount / registerLocalAccount / createDevSession / OIDC.

import * as api from '../../modules/api.js'
import { state } from '../../modules/state.js'
import { clearEl, createCloseSvg, createEyeSvg, h, resolveDoc } from './dom-utils.js'

export function createIdentityDialogController({
  mountEl = null,
  doc = null,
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
  let usernameValue = ''
  let displayNameValue = ''
  let passwordValue = ''
  let confirmPasswordValue = ''
  let scrimEl = null

  function getDoc() {
    return resolveDoc(doc)
  }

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

  function render() {
    const d = getDoc()
    const host = resolveMountHost()
    if (!d || !host) return

    clearEl(host)
    if (!openState) {
      scrimEl = null
      return
    }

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
        on: {
          click: () => {
            if (!submitting) close()
          },
        },
      },
      [createCloseSvg('v5-ar-close-ico', d)],
      d,
    )

    const brandBadge = h(
      'div',
      { class: 'v5-ar-brand-badge' },
      [
        h('span', { class: 'v5-ar-brand-dot', 'aria-hidden': 'true' }, [], d),
        h('span', { text: 'AgentRouter 统一账号' }, [], d),
      ],
      d,
    )

    const header = h(
      'div',
      { class: 'v5-ar-header' },
      [
        brandBadge,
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
        : [
            '登录后进入',
            h('strong', { text: '「序章」个人工作台' }, [], d),
            '，同步个人资料与工程仓库。',
          ],
      d,
    )

    const bodyChildren = [reasonBanner]

    if (isOidc) {
      const loginHref = authApi.isSafeRedirectUrl?.(state.me?.oidcLoginUrl)
        ? state.me.oidcLoginUrl
        : '/api/container/v1/auth/oidc/login'
      bodyChildren.push(
        h(
          'a',
          {
            id: 'v5-ar-oidc-submit',
            class: 'v5-ar-submit v5-ar-submit-link',
            href: loginHref,
            text: '前往 AgentRouter 统一认证登录',
          },
          [],
          d,
        ),
      )
    } else {
      const userInput = h(
        'input',
        {
          id: 'v5-ar-in-user',
          class: 'v5-ar-input',
          type: 'text',
          name: 'username',
          value: usernameValue,
          placeholder: 'name@company.com',
          autocomplete: 'username',
          disabled: submitting,
          on: {
            input: (e) => {
              usernameValue = e.target.value
              if (errorText) {
                errorText = ''
                updateErrorNode()
              }
            },
          },
        },
        [],
        d,
      )

      const formChildren = [
        h(
          'div',
          { class: 'v5-ar-field' },
          [
            h(
              'div',
              { class: 'v5-ar-field-head' },
              [h('label', { class: 'v5-ar-label', for: 'v5-ar-in-user', text: '邮箱或账号' }, [], d)],
              d,
            ),
            h('div', { class: 'v5-ar-input-wrap' }, [userInput], d),
          ],
          d,
        ),
      ]

      if (isRegister) {
        const nameInput = h(
          'input',
          {
            id: 'v5-ar-in-name',
            class: 'v5-ar-input',
            type: 'text',
            name: 'displayName',
            value: displayNameValue,
            placeholder: '用于工作台展示（可选）',
            autocomplete: 'nickname',
            disabled: submitting,
            on: {
              input: (e) => {
                displayNameValue = e.target.value
              },
            },
          },
          [],
          d,
        )
        formChildren.push(
          h(
            'div',
            { class: 'v5-ar-field', id: 'v5-ar-f-displayname' },
            [
              h(
                'div',
                { class: 'v5-ar-field-head' },
                [h('label', { class: 'v5-ar-label', for: 'v5-ar-in-name', text: '显示名称' }, [], d)],
                d,
              ),
              h('div', { class: 'v5-ar-input-wrap' }, [nameInput], d),
            ],
            d,
          ),
        )
      }

      const passInput = h(
        'input',
        {
          id: 'v5-ar-in-pass',
          class: 'v5-ar-input has-eye',
          type: showPassword ? 'text' : 'password',
          name: 'password',
          value: passwordValue,
          placeholder: isRegister ? '设置密码（不少于 6 位）' : '输入密码',
          autocomplete: isRegister ? 'new-password' : 'current-password',
          disabled: submitting,
          on: {
            input: (e) => {
              passwordValue = e.target.value
              if (errorText) {
                errorText = ''
                updateErrorNode()
              }
            },
          },
        },
        [],
        d,
      )

      const eyeBtn = h(
        'button',
        {
          id: 'v5-ar-toggle-pass',
          type: 'button',
          class: 'v5-ar-eye-btn',
          'aria-label': showPassword ? '隐藏密码' : '显示密码',
          'aria-pressed': String(showPassword),
          on: {
            click: () => {
              showPassword = !showPassword
              passInput.type = showPassword ? 'text' : 'password'
              passInput.setAttribute?.('type', passInput.type)
              eyeBtn.setAttribute?.('aria-label', showPassword ? '隐藏密码' : '显示密码')
              eyeBtn.setAttribute?.('aria-pressed', String(showPassword))
              clearEl(eyeBtn)
              eyeBtn.appendChild(createEyeSvg(showPassword, d))
            },
          },
        },
        [createEyeSvg(showPassword, d)],
        d,
      )

      const passHeadChildren = [
        h('label', { class: 'v5-ar-label', for: 'v5-ar-in-pass', text: '密码' }, [], d),
      ]
      if (!isRegister) {
        passHeadChildren.push(
          h(
            'button',
            {
              id: 'v5-ar-btn-forgot',
              type: 'button',
              class: 'v5-ar-forgot',
              text: '忘记密码',
              on: {
                click: () => {
                  forgotNoticeVisible = !forgotNoticeVisible
                  render()
                },
              },
            },
            [],
            d,
          ),
        )
      }

      const passFieldChildren = [
        h('div', { class: 'v5-ar-field-head' }, passHeadChildren, d),
        h('div', { class: 'v5-ar-input-wrap' }, [passInput, eyeBtn], d),
      ]
      if (isRegister) {
        passFieldChildren.push(
          h('p', { class: 'v5-ar-hint', text: '密码须不少于 6 位，提交时将进行安全校验。' }, [], d),
        )
      } else if (forgotNoticeVisible) {
        passFieldChildren.push(
          h(
            'p',
            {
              id: 'v5-ar-forgot-note',
              class: 'v5-ar-hint is-info',
              text: '请联系您的空间管理员重置密码，或通过 AgentRouter 账号中心找回凭证。',
            },
            [],
            d,
          ),
        )
      }

      formChildren.push(h('div', { class: 'v5-ar-field' }, passFieldChildren, d))

      if (isRegister) {
        const confirmInput = h(
          'input',
          {
            id: 'v5-ar-in-confirm',
            class: 'v5-ar-input',
            type: showPassword ? 'text' : 'password',
            name: 'confirmPassword',
            value: confirmPasswordValue,
            placeholder: '再次输入密码',
            autocomplete: 'new-password',
            disabled: submitting,
            on: {
              input: (e) => {
                confirmPasswordValue = e.target.value
                if (errorText) {
                  errorText = ''
                  updateErrorNode()
                }
              },
            },
          },
          [],
          d,
        )
        formChildren.push(
          h(
            'div',
            { class: 'v5-ar-field', id: 'v5-ar-f-confirm' },
            [
              h(
                'div',
                { class: 'v5-ar-field-head' },
                [h('label', { class: 'v5-ar-label', for: 'v5-ar-in-confirm', text: '确认密码' }, [], d)],
                d,
              ),
              h('div', { class: 'v5-ar-input-wrap' }, [confirmInput], d),
            ],
            d,
          ),
        )
      }

      const errEl = h(
        'p',
        {
          id: 'v5-ar-error',
          class: `v5-ar-error${errorText ? '' : ' is-hidden'}`,
          role: 'alert',
          text: errorText,
        },
        [],
        d,
      )
      formChildren.push(errEl)

      const submitBtn = h(
        'button',
        {
          id: 'v5-ar-btn-submit',
          type: 'submit',
          class: 'v5-ar-submit',
          disabled: submitting,
          text: submitting
            ? isRegister
              ? '正在创建账号…'
              : '正在登录…'
            : isRegister
              ? '创建账号并进入'
              : '登录并继续',
        },
        [],
        d,
      )
      formChildren.push(submitBtn)

      const form = h(
        'form',
        {
          id: 'v5-ar-auth-form',
          class: 'v5-ar-form',
          on: {
            submit: (e) => {
              e.preventDefault?.()
              void handleSubmit()
            },
          },
        },
        formChildren,
        d,
      )

      bodyChildren.push(form)

      if (allowSelfSignup()) {
        bodyChildren.push(
          h(
            'div',
            { class: 'v5-ar-mode-foot' },
            [
              h(
                'button',
                {
                  id: 'v5-ar-mode-switch',
                  type: 'button',
                  class: 'v5-ar-mode-switch',
                  disabled: submitting,
                  text: isRegister ? '已有账号？直接登录' : '首次使用？创建账号',
                  on: {
                    click: () => {
                      mode = isRegister ? 'login' : 'register'
                      errorText = ''
                      forgotNoticeVisible = false
                      confirmPasswordValue = ''
                      render()
                    },
                  },
                },
                [],
                d,
              ),
            ],
            d,
          ),
        )
      }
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
        on: {
          click: (e) => e.stopPropagation?.(),
        },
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
        on: {
          click: (e) => {
            if (e.target === scrimEl && !submitting) {
              close()
            }
          },
        },
      },
      [dialog],
      d,
    )

    host.appendChild(scrimEl)
  }

  function updateErrorNode() {
    const d = getDoc()
    const errEl = d?.getElementById?.('v5-ar-error')
    if (!errEl) return
    errEl.textContent = errorText
    errEl.classList?.toggle?.('is-hidden', !errorText)
  }

  async function handleSubmit() {
    if (submitting) return
    const authMode = state.me?.authMode || 'local_account'
    const isRegister = mode === 'register' && allowSelfSignup()
    const user = String(usernameValue || '').trim()
    const pass = String(passwordValue || '')
    const confirmPass = String(confirmPasswordValue || '')
    const name = String(displayNameValue || '').trim()

    if (!user) {
      errorText = '请输入邮箱或账号'
      updateErrorNode()
      return
    }
    if (authMode !== 'dev_header' && !pass) {
      errorText = '请输入密码'
      updateErrorNode()
      return
    }
    if (isRegister && authMode !== 'dev_header') {
      if (pass.length < 6) {
        errorText = '密码长度至少 6 位'
        updateErrorNode()
        return
      }
      if (pass !== confirmPass) {
        errorText = '两次输入的密码不一致'
        updateErrorNode()
        return
      }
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

  function open(nextMode = 'login', opts = {}) {
    mode = nextMode === 'register' && allowSelfSignup() ? 'register' : 'login'
    reasonText = typeof opts?.reason === 'string' ? opts.reason : ''
    errorText = ''
    forgotNoticeVisible = false
    showPassword = false
    openState = true
    const d = getDoc()
    d?.addEventListener?.('keydown', handleKeydown, true)
    render()
    const input = d?.getElementById?.('v5-ar-in-user')
    if (input && typeof input.focus === 'function') {
      input.focus()
    }
  }

  function close({ silent = false } = {}) {
    if (!openState) return
    openState = false
    submitting = false
    errorText = ''
    const d = getDoc()
    d?.removeEventListener?.('keydown', handleKeydown, true)
    render()
    if (!silent && typeof onClose === 'function') {
      onClose()
    }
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

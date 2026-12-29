// Pure-DOM form & OIDC section builders for AgentRouter IdentityDialog.
// Solid porcelain surface, pure DOM nodes only, zero unsafe HTML sinks.

import { clearEl, createEyeSvg, h } from './dom-utils.js'

export function buildIdentityOidcSection(d, { loginHref, errorText }) {
  const items = []
  if (errorText) {
    items.push(
      h('p', { id: 'v5-ar-error', class: 'v5-ar-error', role: 'alert', text: errorText }, [], d),
    )
  }
  items.push(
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
  return items
}

export function buildIdentityLocalFormSection(d, {
  isRegister,
  allowSignup,
  submitting,
  showPassword,
  forgotNoticeVisible,
  usernameValue,
  displayNameValue,
  passwordValue,
  confirmPasswordValue,
  errorText,
  onUsernameInput,
  onDisplayNameInput,
  onPasswordInput,
  onConfirmPasswordInput,
  onTogglePassword,
  onToggleForgotNotice,
  onSubmit,
  onSwitchMode,
}) {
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
      on: { input: (e) => onUsernameInput(e.target.value) },
    },
    [],
    d,
  )

  const formChildren = [
    h(
      'div',
      { class: 'v5-ar-field' },
      [
        h('div', { class: 'v5-ar-field-head' }, [
          h('label', { class: 'v5-ar-label', for: 'v5-ar-in-user', text: '邮箱或账号' }, [], d),
        ], d),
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
        on: { input: (e) => onDisplayNameInput(e.target.value) },
      },
      [],
      d,
    )
    formChildren.push(
      h(
        'div',
        { class: 'v5-ar-field', id: 'v5-ar-f-displayname' },
        [
          h('div', { class: 'v5-ar-field-head' }, [
            h('label', { class: 'v5-ar-label', for: 'v5-ar-in-name', text: '显示名称' }, [], d),
          ], d),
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
      on: { input: (e) => onPasswordInput(e.target.value) },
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
          const next = onTogglePassword()
          passInput.type = next ? 'text' : 'password'
          passInput.setAttribute?.('type', passInput.type)
          eyeBtn.setAttribute?.('aria-label', next ? '隐藏密码' : '显示密码')
          eyeBtn.setAttribute?.('aria-pressed', String(next))
          clearEl(eyeBtn)
          eyeBtn.appendChild(createEyeSvg(next, d))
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
          on: { click: onToggleForgotNotice },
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
        on: { input: (e) => onConfirmPasswordInput(e.target.value) },
      },
      [],
      d,
    )
    formChildren.push(
      h(
        'div',
        { class: 'v5-ar-field', id: 'v5-ar-f-confirm' },
        [
          h('div', { class: 'v5-ar-field-head' }, [
            h('label', { class: 'v5-ar-label', for: 'v5-ar-in-confirm', text: '确认密码' }, [], d),
          ], d),
          h('div', { class: 'v5-ar-input-wrap' }, [confirmInput], d),
        ],
        d,
      ),
    )
  }

  formChildren.push(
    h(
      'p',
      {
        id: 'v5-ar-error',
        class: `v5-ar-error${errorText ? '' : ' is-hidden'}`,
        role: 'alert',
        text: errorText,
      },
      [],
      d,
    ),
  )

  formChildren.push(
    h(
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
    ),
  )

  const form = h(
    'form',
    {
      id: 'v5-ar-auth-form',
      class: 'v5-ar-form',
      on: {
        submit: (e) => {
          e.preventDefault?.()
          onSubmit()
        },
      },
    },
    formChildren,
    d,
  )

  const nodes = [form]
  if (allowSignup) {
    nodes.push(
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
              on: { click: onSwitchMode },
            },
            [],
            d,
          ),
        ],
        d,
      ),
    )
  }
  return nodes
}

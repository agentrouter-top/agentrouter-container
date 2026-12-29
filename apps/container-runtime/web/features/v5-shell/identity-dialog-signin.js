// Extra porcelain steps (verify_email / forgot / reset_password) for AgentRouter unified sign-in dialog.

import { h } from './dom-utils.js'

const makeField = (d, id, label, inputAttrs, headExtra = null) => h('div', { class: 'v5-ar-field' }, [
  h('div', { class: 'v5-ar-field-head' }, [h('label', { class: 'v5-ar-label', for: id, text: label }, [], d), ...(headExtra ? [headExtra] : [])], d),
  h('div', { class: 'v5-ar-input-wrap' }, [h('input', { id, class: 'v5-ar-input', ...inputAttrs }, [], d)], d),
], d)

const makeStepWrap = (d, fields, { errorText, infoText, submitting, submitLabel, onSubmit, footBtns }) => [
  h('form', { id: 'v5-ar-auth-form', class: 'v5-ar-form', on: { submit: (e) => { e.preventDefault?.(); onSubmit() } } }, [
    ...fields,
    ...(infoText ? [h('p', { id: 'v5-ar-info', class: 'v5-ar-hint is-info', text: infoText }, [], d)] : []),
    h('p', { id: 'v5-ar-error', class: `v5-ar-error${errorText ? '' : ' is-hidden'}`, role: 'alert', text: errorText }, [], d),
    h('button', { id: 'v5-ar-btn-submit', type: 'submit', class: 'v5-ar-submit', disabled: submitting, text: submitting ? '正在提交…' : submitLabel }, [], d),
  ], d),
  h('div', { class: 'v5-ar-mode-foot' }, footBtns, d),
]

export function buildVerifyEmailStep(d, o) {
  const resendBtn = h('button', { id: 'v5-ar-btn-resend', type: 'button', class: 'v5-ar-forgot', disabled: o.submitting || o.resending, text: o.resending ? '重发中…' : '重新发送', on: { click: o.onResend } }, [], d)
  return makeStepWrap(d, [
    makeField(d, 'v5-ar-in-code', o.email ? `验证码（${o.email}）` : '邮箱验证码', {
      type: 'text', name: 'code', value: o.codeValue, placeholder: '输入 6 位验证码', autocomplete: 'one-time-code', disabled: o.submitting, on: { input: (e) => o.onCodeInput(e.target.value) },
    }, resendBtn),
  ], {
    errorText: o.errorText, infoText: o.infoText, submitting: o.submitting, submitLabel: '验证邮箱并登录', onSubmit: o.onSubmit,
    footBtns: [h('button', { id: 'v5-ar-mode-switch', type: 'button', class: 'v5-ar-mode-switch', disabled: o.submitting, text: '返回登录', on: { click: o.onBackToLogin } }, [], d)],
  })
}

export function buildForgotPasswordStep(d, o) {
  return makeStepWrap(d, [
    makeField(d, 'v5-ar-in-user', '注册邮箱或账号', {
      type: 'text', name: 'loginName', value: o.usernameValue, placeholder: '输入注册邮箱或账号', autocomplete: 'username', disabled: o.submitting, on: { input: (e) => o.onUsernameInput(e.target.value) },
    }),
  ], {
    errorText: o.errorText, infoText: o.infoText || (o.resetMailSent ? '重置邮件已发送，请查收邮箱。' : ''), submitting: o.submitting,
    submitLabel: o.resetMailSent ? '重发重置邮件' : '发送重置邮件', onSubmit: o.onSubmit,
    footBtns: [
      h('button', { id: 'v5-ar-open-reset', type: 'button', class: 'v5-ar-mode-switch', disabled: o.submitting, text: '已有重置码', on: { click: o.onOpenResetForm } }, [], d),
      h('button', { id: 'v5-ar-mode-switch', type: 'button', class: 'v5-ar-mode-switch', disabled: o.submitting, text: '返回登录', on: { click: o.onBackToLogin } }, [], d),
    ],
  })
}

export function buildResetPasswordStep(d, o) {
  const fields = [
    ...(!o.userIdValue ? [makeField(d, 'v5-ar-in-uid', '用户编号', { type: 'text', value: o.userIdValue, placeholder: '邮件链接中的 userId', disabled: o.submitting, on: { input: (e) => o.onUserIdInput(e.target.value) } })] : []),
    makeField(d, 'v5-ar-in-code', '重置验证码', { type: 'text', value: o.codeValue, placeholder: '输入邮件重置码', disabled: o.submitting, on: { input: (e) => o.onCodeInput(e.target.value) } }),
    makeField(d, 'v5-ar-in-pass', '新密码', { type: 'password', value: o.passwordValue, placeholder: '至少 8 位，含字母与数字', autocomplete: 'new-password', disabled: o.submitting, on: { input: (e) => o.onPasswordInput(e.target.value) } }),
    makeField(d, 'v5-ar-in-confirm', '确认新密码', { type: 'password', value: o.confirmPasswordValue, placeholder: '再次输入新密码', autocomplete: 'new-password', disabled: o.submitting, on: { input: (e) => o.onConfirmPasswordInput(e.target.value) } }),
  ]
  return makeStepWrap(d, fields, {
    errorText: o.errorText, infoText: o.infoText, submitting: o.submitting, submitLabel: '重置密码并登录', onSubmit: o.onSubmit,
    footBtns: [h('button', { id: 'v5-ar-mode-switch', type: 'button', class: 'v5-ar-mode-switch', disabled: o.submitting, text: '返回登录', on: { click: o.onBackToLogin } }, [], d)],
  })
}

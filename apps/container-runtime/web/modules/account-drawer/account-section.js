// Secondary drawer: Identity status card, Local Account Bind/Login, Dev Session, and OIDC Login.
// Uses `buildOidcLoginHref` to preserve sanitized relative `returnTo` and surfaces OIDC recovery errors.

import { formatYuan, state } from '../state.js'
import { resolveCommerceCapabilities, selectAccountSummary } from '../../kit/commerce-kit.js'
import { buildOidcLoginHref, consumeOidcAuthError, DEFAULT_OIDC_LOGIN_HREF } from '../oidc-link-helper.js'
import { resolveSigninConfig } from '../signin-interface.js'

function createLabeledInputField({
  label,
  name,
  type = 'text',
  required = false,
  minLength,
  maxLength,
  autocomplete,
  placeholder,
}) {
  const wrap = document.createElement('label')
  wrap.className = 'field'
  const span = document.createElement('span')
  span.textContent = label
  const input = document.createElement('input')
  input.name = name
  input.type = type
  if (required) input.required = true
  if (minLength !== undefined) input.minLength = minLength
  if (maxLength !== undefined) input.maxLength = maxLength
  if (autocomplete) input.autocomplete = autocomplete
  if (placeholder) input.placeholder = placeholder
  wrap.append(span, input)
  return wrap
}

export function renderAccountSection(containerEl, {
  me,
  definition = state.definition,
  projects,
  credits,
  billing,
  win = null,
  onBindRegister,
  onLogin,
  onDevSession,
  onLogout,
  onOpenCredits,
}) {
  if (!containerEl) return
  containerEl.textContent = ''

  const caps = resolveCommerceCapabilities(definition, { billing, me })
  const summary = selectAccountSummary({ me, definition, billing, credits, projects, capabilities: caps })
  const authMode = caps.authMode
  const authenticated = summary.authenticated
  const isGuest = summary.isGuest
  const billingEnabled = caps.billingEnabled
  const isOperatorShared = caps.isOperatorShared
  const allowSelfSignup = caps.allowSelfSignup
  const isUnauthorizedOperator = summary.isUnauthorizedOperator
  const hasGuestProjects = summary.hasGuestProjects

  // Identity status card
  const statusCard = document.createElement('div')
  statusCard.className = 'drawer-studio-card'
  const title = document.createElement('div')
  title.className = 'drawer-studio-head'
  if (!authenticated) {
    title.textContent = isOperatorShared ? '请先登录操作员账号' : '当前尚未开始咨询会话'
  } else if (isGuest) {
    title.textContent = isOperatorShared ? '受限访客会话（需操作员登录）' : '当前身份：体验账户'
  } else if (isUnauthorizedOperator) {
    title.textContent = `未授权账号：${me.name || me.subject}`
  } else {
    title.textContent = `已登录：${me.name || me.subject}`
  }
  statusCard.appendChild(title)

  const desc = document.createElement('p')
  desc.className = 'drawer-studio-desc'
  if (!authenticated) {
    desc.textContent = isOperatorShared
      ? '当前工作台启用共享操作员空间访问控制，请使用已授权的操作员账号登录。'
      : '发送首条消息或语音时会自动为您建立临时会话；您也可以直接登录已有账号。'
  } else if (isGuest) {
    desc.textContent = isOperatorShared
      ? '匿名体验会话无权访问运维工作台，请登录正式操作员账号。'
      : '您当前的对话与文件仅保存在本体验会话中，绑定账号后可跨设备永久保存。'
  } else if (isUnauthorizedOperator) {
    desc.textContent =
      '当前账号未列入操作员白名单，无权访问共享运维工单。请退出并切换管理员预置的操作员账号登录。'
  } else {
    desc.textContent = billingEnabled
      ? '您的全部委托记录、企业资料库与账本已关联到当前账号。'
      : '当前操作员身份已通过校验，可执行工单审查与审批门禁操作。'
  }
  statusCard.appendChild(desc)

  if (summary.showWalletRow) {
    const activeAcc = summary.activeAccount
    const cpy = summary.creditsPerYuan
    const balanceCredits = summary.balanceCredits
    const activeSub = activeAcc?.activeSubscription
    const walletRow = document.createElement('div')
    walletRow.className = 'drawer-wallet-row'
    const bal = document.createElement('span')
    const payerPrefix = activeAcc?.type === 'organization' ? `企业 · ${activeAcc.name} · ` : ''
    const passTag =
      activeSub && Number(activeSub.monthlyTokensRemaining || 0) > 0
        ? ` · ${activeSub.planLabel}生效中`
        : ''
    bal.textContent = `${payerPrefix}余额 ${formatYuan(balanceCredits, cpy)}${passTag}`
    const ledgerBtn = document.createElement('button')
    ledgerBtn.type = 'button'
    ledgerBtn.className = 'link-btn'
    ledgerBtn.textContent = '计费与额度 ›'
    ledgerBtn.addEventListener('click', () => onOpenCredits?.('wallet'))
    walletRow.append(bal, ledgerBtn)
    statusCard.appendChild(walletRow)
  }

  if (authenticated) {
    const logoutBtn = document.createElement('button')
    logoutBtn.type = 'button'
    logoutBtn.className = 'btn btn-ghost btn-touch full-width'
    logoutBtn.style.marginTop = '8px'
    logoutBtn.textContent = isGuest ? '清除当前体验会话' : '退出当前账号'
    logoutBtn.addEventListener('click', () => void onLogout?.())
    statusCard.appendChild(logoutBtn)
  }

  containerEl.appendChild(statusCard)

  // Local Account Bind / Login Panel
  if (authMode === 'local_account' && (!authenticated || isGuest || isUnauthorizedOperator)) {
    const authBox = document.createElement('section')
    authBox.className = 'drawer-section'

    const defaultToLogin = isOperatorShared || !allowSelfSignup
    const errEl = document.createElement('p')
    errEl.className = 'error-text hidden'

    const loginForm = document.createElement('form')
    loginForm.className = `stack-sm${defaultToLogin ? '' : ' hidden'}`

    if (hasGuestProjects) {
      const warn = document.createElement('div')
      warn.className = 'guest-switch-warning'
      warn.textContent =
        '提示：您当前有未绑定的体验咨询记录。直接登录已有账号会切换到该账号空间（原体验对话不会合并过去）。如需保留当前咨询记录，请使用「绑定账号保存记录」。'
      loginForm.appendChild(warn)
    }

    const loginFields = document.createElement('div')
    loginFields.className = 'stack-sm'
    const loginSubmitBtn = document.createElement('button')
    loginSubmitBtn.type = 'submit'
    loginSubmitBtn.className = 'btn btn-primary btn-touch full-width'
    loginSubmitBtn.textContent = hasGuestProjects ? '确认切换并登录已有账号' : '登录账号'
    loginFields.append(
      createLabeledInputField({
        label: '用户名 *',
        name: 'username',
        type: 'text',
        required: true,
        autocomplete: 'username',
        placeholder: '输入已有用户名',
      }),
      createLabeledInputField({
        label: '密码 *',
        name: 'password',
        type: 'password',
        required: true,
        autocomplete: 'current-password',
        placeholder: '输入密码',
      }),
      loginSubmitBtn,
    )
    loginForm.appendChild(loginFields)

    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      errEl.classList.add('hidden')
      const fd = new FormData(loginForm)
      try {
        await onLogin({
          username: String(fd.get('username') || '').trim(),
          password: String(fd.get('password') || ''),
        })
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
      }
    })

    if (allowSelfSignup) {
      const tabs = document.createElement('div')
      tabs.className = 'segmented-tabs'

      const tabBind = document.createElement('button')
      tabBind.type = 'button'
      tabBind.className = `segmented-tab${defaultToLogin ? '' : ' active'}`
      tabBind.textContent = !isOperatorShared && isGuest ? '绑定账号保存记录' : isOperatorShared ? '注册操作员账号' : '注册新账号'

      const tabLogin = document.createElement('button')
      tabLogin.type = 'button'
      tabLogin.className = `segmented-tab${defaultToLogin ? ' active' : ''}`
      tabLogin.textContent = '登录已有账号'

      if (defaultToLogin) tabs.append(tabLogin, tabBind)
      else tabs.append(tabBind, tabLogin)
      authBox.appendChild(tabs)

      const bindForm = document.createElement('form')
      bindForm.className = `stack-sm${defaultToLogin ? ' hidden' : ''}`
      const bindSubmitBtn = document.createElement('button')
      bindSubmitBtn.type = 'submit'
      bindSubmitBtn.className = 'btn btn-primary btn-touch full-width'
      bindSubmitBtn.textContent = !isOperatorShared && isGuest ? '绑定账号并保留当前记录' : '创建账号'
      bindForm.append(
        createLabeledInputField({
          label: '设置用户名 *',
          name: 'username',
          type: 'text',
          required: true,
          minLength: 2,
          maxLength: 64,
          autocomplete: 'username',
          placeholder: '例如：zhangsan_corp',
        }),
        createLabeledInputField({
          label: isOperatorShared ? '操作员显示名称（可选）' : '称呼或公司名称（可选）',
          name: 'name',
          type: 'text',
          maxLength: 128,
          autocomplete: 'name',
          placeholder: isOperatorShared ? '例如：值班操作员' : '例如：张先生 / 星辰科技',
        }),
        createLabeledInputField({
          label: '设置密码 *',
          name: 'password',
          type: 'password',
          required: true,
          minLength: 6,
          autocomplete: 'new-password',
          placeholder: '至少 6 位',
        }),
        bindSubmitBtn,
      )
      bindForm.addEventListener('submit', async (e) => {
        e.preventDefault()
        errEl.classList.add('hidden')
        const fd = new FormData(bindForm)
        try {
          await onBindRegister({
            username: String(fd.get('username') || '').trim(),
            name: String(fd.get('name') || '').trim() || undefined,
            password: String(fd.get('password') || ''),
            bindGuest: !isOperatorShared && isGuest,
          })
        } catch (err) {
          errEl.textContent = err.message
          errEl.classList.remove('hidden')
        }
      })

      tabBind.addEventListener('click', () => {
        tabBind.classList.add('active')
        tabLogin.classList.remove('active')
        bindForm.classList.remove('hidden')
        loginForm.classList.add('hidden')
        errEl.classList.add('hidden')
      })

      tabLogin.addEventListener('click', () => {
        tabLogin.classList.add('active')
        tabBind.classList.remove('active')
        loginForm.classList.remove('hidden')
        bindForm.classList.add('hidden')
        errEl.classList.add('hidden')
      })

      authBox.append(bindForm, loginForm, errEl)
    } else {
      const loginHeading = document.createElement('p')
      loginHeading.className = 'muted small'
      loginHeading.textContent = '仅支持已授权操作员登录（自助注册已关闭）。'
      authBox.append(loginHeading, loginForm, errEl)
    }

    containerEl.appendChild(authBox)
  } else if (authMode === 'dev_header') {
    const devBox = document.createElement('section')
    devBox.className = 'drawer-section'
    const form = document.createElement('form')
    form.className = 'stack-sm'

    const subjField = document.createElement('label')
    subjField.className = 'field'
    const subjSpan = document.createElement('span')
    subjSpan.textContent = '切换测试 Subject (Dev)'
    const subjInput = document.createElement('input')
    subjInput.name = 'subject'
    subjInput.type = 'text'
    subjInput.required = true
    subjInput.placeholder = '例如：pilot_01'
    subjInput.value = me?.subject || ''
    subjField.append(subjSpan, subjInput)

    const nameField = document.createElement('label')
    nameField.className = 'field'
    const nameSpan = document.createElement('span')
    nameSpan.textContent = '显示名称'
    const nameInput = document.createElement('input')
    nameInput.name = 'name'
    nameInput.type = 'text'
    nameInput.placeholder = '可选'
    nameInput.value = me?.name || ''
    nameField.append(nameSpan, nameInput)

    const submitBtn = document.createElement('button')
    submitBtn.type = 'submit'
    submitBtn.className = 'btn btn-secondary btn-touch full-width'
    submitBtn.textContent = '切换测试身份'

    form.append(subjField, nameField, submitBtn)
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      await onDevSession({
        subject: subjInput.value.trim(),
        name: nameInput.value.trim() || undefined,
      })
    })
    devBox.appendChild(form)
    containerEl.appendChild(devBox)
  } else if (authMode === 'oidc' && !authenticated) {
    const oidcBox = document.createElement('section')
    oidcBox.className = 'drawer-section'
    const authErr = consumeOidcAuthError(win)
    if (authErr) {
      const errP = document.createElement('p')
      errP.className = 'error-text'
      errP.setAttribute('role', 'alert')
      errP.textContent = authErr.message
      oidcBox.appendChild(errP)
    }
    if (resolveSigninConfig(me).enabled && typeof onOpenIdentityDialog === 'function') {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'btn btn-primary btn-touch full-width'
      btn.textContent = '登录 / 注册统一账号'
      btn.addEventListener('click', () => onOpenIdentityDialog('login'))
      oidcBox.appendChild(btn)
    } else {
      const a = document.createElement('a')
      a.className = 'btn btn-primary btn-touch full-width'
      a.href = buildOidcLoginHref(me?.oidcLoginUrl || DEFAULT_OIDC_LOGIN_HREF, win)
      a.textContent = '前往统一身份认证登录'
      oidcBox.appendChild(a)
    }
    containerEl.appendChild(oidcBox)
  }
}

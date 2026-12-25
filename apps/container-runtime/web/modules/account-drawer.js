// Secondary drawers & modals: Project Switcher, Returning-Customer Quick Upload,
// Guest-to-Account Binding (with explicit Login switch warning), Vault, and Credits Ledger.

import {
  deriveProjectStatusLabel,
  formatBytes,
  formatCredits,
  formatFullTime,
  formatYuan,
  getOutcomeFees,
  isBillingEnabled,
  isPaygContainer,
  isZeroCostContainer,
  state,
} from './state.js'
import {
  registerCommerceAdapters,
  resolveCommerceCapabilities,
  selectAccountSummary,
} from '../kit/commerce-kit.js'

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

function matchesProjectStatusFilter(proj, filterKey, isOpsNonBilling) {
  if (!filterKey || filterKey === 'all') return true
  if (isOpsNonBilling) {
    const sigStatus = proj.intakeData?.signalCase?.status
    if (filterKey === 'pending') return proj.status === 'open' || proj.status === 'awaiting_customer'
    if (filterKey === 'approved') return sigStatus === 'mitigated' || proj.status === 'in_progress'
    if (filterKey === 'completed') return proj.status === 'completed' || proj.status === 'cancelled'
    return true
  }
  if (filterKey === 'delivered') return proj.status === 'delivered'
  if (filterKey === 'completed') return proj.status === 'completed' || proj.status === 'cancelled'
  if (filterKey === 'active') {
    return proj.status !== 'delivered' && proj.status !== 'completed' && proj.status !== 'cancelled'
  }
  return true
}

export function renderProjectSwitcher(containerEl, {
  projects,
  operatorProjects = [],
  activeProjectId,
  me = state.me,
  activeTab = state.projectDrawerTab || 'mine',
  searchQuery = state.projectDrawerSearch || '',
  statusFilter = state.projectDrawerStatusFilter || 'all',
  definition = state.definition,
  sharedCount = 0,
  onSelectProject,
  onSelectDrawerTab,
  onSearchChange,
  onStatusFilterChange,
  onRefreshOperatorInbox,
  onNewConsult,
  onNewBlankProject,
  onOpenQuickUpload,
  onOpenSharedSpace,
  onRefreshProjects,
}) {
  if (!containerEl) return
  containerEl.textContent = ''

  const storefrontEnabled = definition?.canvasPolicy?.storefrontEnabled !== false
  const supportsBlankQuickCreate =
    storefrontEnabled &&
    definition?.canvasPluginId !== 'sheet' &&
    typeof onNewBlankProject === 'function'
  const intakeEnabled = Boolean(definition?.eventCatalog?.intakeEnabled)
  const isExplicitOperator = Boolean(me?.isExplicitOperator)
  const effectiveTab = isExplicitOperator && activeTab === 'inbox' ? 'inbox' : 'mine'
  const isOpsNonBilling = !isBillingEnabled(definition)

  // Operator-only segmented toggle: 我的项目 | 客户收件箱
  if (isExplicitOperator && typeof onSelectDrawerTab === 'function') {
    const modeTabs = document.createElement('div')
    modeTabs.id = 'operator-drawer-mode-tabs'
    modeTabs.className = 'segmented-tabs operator-drawer-tabs'
    modeTabs.setAttribute('role', 'tablist')
    modeTabs.setAttribute('aria-label', '切换我的项目与客户收件箱')

    const mineTab = document.createElement('button')
    mineTab.type = 'button'
    mineTab.id = 'btn-drawer-tab-mine'
    mineTab.className = `segmented-tab${effectiveTab === 'mine' ? ' active' : ''}`
    mineTab.setAttribute('role', 'tab')
    mineTab.setAttribute('aria-selected', String(effectiveTab === 'mine'))
    mineTab.textContent = projects?.length ? `我的项目 (${projects.length})` : '我的项目'
    mineTab.addEventListener('click', () => {
      if (effectiveTab !== 'mine') onSelectDrawerTab('mine')
    })

    const inboxTab = document.createElement('button')
    inboxTab.type = 'button'
    inboxTab.id = 'btn-drawer-tab-inbox'
    inboxTab.className = `segmented-tab${effectiveTab === 'inbox' ? ' active' : ''}`
    inboxTab.setAttribute('role', 'tab')
    inboxTab.setAttribute('aria-selected', String(effectiveTab === 'inbox'))
    inboxTab.textContent = operatorProjects?.length
      ? `客户收件箱 (${operatorProjects.length})`
      : '客户收件箱'
    inboxTab.addEventListener('click', () => {
      if (effectiveTab !== 'inbox') onSelectDrawerTab('inbox')
    })

    modeTabs.append(mineTab, inboxTab)
    containerEl.appendChild(modeTabs)
  }

  const actions = document.createElement('div')
  actions.className = 'drawer-actions-stack'

  if (effectiveTab === 'inbox') {
    const refreshInboxBtn = document.createElement('button')
    refreshInboxBtn.type = 'button'
    refreshInboxBtn.id = 'btn-refresh-operator-inbox'
    refreshInboxBtn.className = 'btn btn-secondary btn-touch full-width'
    refreshInboxBtn.textContent = '刷新客户收件箱'
    refreshInboxBtn.addEventListener('click', () => onRefreshOperatorInbox?.())
    actions.appendChild(refreshInboxBtn)
  } else if (storefrontEnabled) {
    if (supportsBlankQuickCreate) {
      const primaryRow = document.createElement('div')
      primaryRow.className = 'drawer-primary-actions-row'

      const newProjectBtn = document.createElement('button')
      newProjectBtn.type = 'button'
      newProjectBtn.id = 'btn-drawer-new-project'
      newProjectBtn.className = 'btn btn-primary btn-touch'
      newProjectBtn.textContent = '+ 新建项目'
      newProjectBtn.addEventListener('click', () => onNewConsult?.())

      const newBlankBtn = document.createElement('button')
      newBlankBtn.type = 'button'
      newBlankBtn.id = 'btn-drawer-new-blank'
      newBlankBtn.className = 'btn btn-secondary btn-touch drawer-new-blank-btn'
      newBlankBtn.textContent = '+ 空白项目'
      newBlankBtn.addEventListener('click', () => onNewBlankProject?.())

      primaryRow.append(newProjectBtn, newBlankBtn)

      const quickUploadBtn = document.createElement('button')
      quickUploadBtn.type = 'button'
      quickUploadBtn.className = 'btn btn-ghost btn-touch full-width'
      quickUploadBtn.textContent = '老客户快捷上传材料'
      quickUploadBtn.addEventListener('click', () => onOpenQuickUpload?.())

      actions.append(primaryRow, quickUploadBtn)
    } else {
      const newConsultBtn = document.createElement('button')
      newConsultBtn.type = 'button'
      newConsultBtn.className = 'btn btn-primary btn-touch full-width'
      newConsultBtn.textContent = '+ 开始新的顾问咨询'
      newConsultBtn.addEventListener('click', () => onNewConsult?.())

      const quickUploadBtn = document.createElement('button')
      quickUploadBtn.type = 'button'
      quickUploadBtn.className = 'btn btn-secondary btn-touch full-width'
      quickUploadBtn.textContent = '老客户快捷上传材料'
      quickUploadBtn.addEventListener('click', () => onOpenQuickUpload?.())

      actions.append(newConsultBtn, quickUploadBtn)
    }
  } else if (typeof onRefreshProjects === 'function') {
    const refreshBtn = document.createElement('button')
    refreshBtn.type = 'button'
    refreshBtn.className = 'btn btn-secondary btn-touch full-width'
    refreshBtn.textContent = '刷新工单队列'
    refreshBtn.addEventListener('click', () => onRefreshProjects?.())
    actions.appendChild(refreshBtn)
  }

  if (
    effectiveTab !== 'inbox' &&
    typeof onOpenSharedSpace === 'function' &&
    definition?.spacePolicy?.sharedSpaceEnabled !== false
  ) {
    const sharedSpaceBtn = document.createElement('button')
    sharedSpaceBtn.type = 'button'
    sharedSpaceBtn.className = 'btn btn-ghost btn-touch full-width drawer-shared-entry-btn'
    sharedSpaceBtn.textContent = sharedCount > 0 ? `共享空间资料 (${sharedCount})` : '共享空间资料'
    sharedSpaceBtn.addEventListener('click', () => onOpenSharedSpace?.())
    actions.appendChild(sharedSpaceBtn)
  }

  if (actions.childNodes.length > 0) {
    containerEl.appendChild(actions)
  }

  const sourceList = effectiveTab === 'inbox' ? operatorProjects || [] : projects || []
  let localQuery = String(searchQuery || '')
  let localFilter = String(statusFilter || 'all')

  const listWrap = document.createElement('div')
  listWrap.className = 'project-drawer-list'

  const renderFilteredRows = () => {
    listWrap.textContent = ''
    const q = localQuery.trim().toLowerCase()
    const filtered = sourceList.filter((proj) => {
      if (!matchesProjectStatusFilter(proj, localFilter, isOpsNonBilling)) return false
      if (!q) return true
      const hay = [
        proj.title,
        proj.customerDisplayName,
        proj.customerUsername,
        proj.subject,
        deriveProjectStatusLabel(proj),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })

    if (sourceList.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'muted small'
      empty.textContent =
        effectiveTab === 'inbox'
          ? '暂无客户提交的项目，客户登录上传材料后将实时出现在此收件箱。'
          : intakeEnabled && !storefrontEnabled
            ? '等待外部告警信号接入，收到信号后将自动生成处理工单。'
            : '您还没有历史委托，随时可以直接打字或发语音开始咨询。'
      listWrap.appendChild(empty)
      return
    }

    if (filtered.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'muted small drawer-filter-empty'
      empty.textContent = '没有符合筛选条件的项目'
      listWrap.appendChild(empty)
      return
    }

    for (const proj of filtered) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `project-drawer-item${proj.id === activeProjectId ? ' is-active' : ''}${
        effectiveTab === 'inbox' ? ' is-operator-inbox-item' : ''
      }`
      btn.dataset.projectId = proj.id
      btn.addEventListener('click', () => onSelectProject?.(proj.id))

      const titleRow = document.createElement('div')
      titleRow.className = 'project-drawer-title-row'
      const title = document.createElement('div')
      title.className = 'project-drawer-title'
      title.textContent = proj.title
      titleRow.appendChild(title)

      if (effectiveTab === 'inbox') {
        const modePill = document.createElement('span')
        const isManual = proj.deliveryReleaseMode === 'manual_release'
        modePill.className = `operator-mode-pill ${isManual ? 'is-manual' : 'is-auto'}`
        modePill.textContent = isManual ? '人工把关' : '自动交付'
        titleRow.appendChild(modePill)
      }

      btn.appendChild(titleRow)

      if (effectiveTab === 'inbox') {
        const custLine = document.createElement('div')
        custLine.className = 'operator-inbox-sub'
        const who = document.createElement('span')
        who.className = 'operator-inbox-customer'
        who.textContent = `客户：${proj.customerDisplayName || proj.subject}`
        const counts = document.createElement('span')
        counts.className = 'operator-inbox-counts'
        const inCnt = Number(proj.inputsCount ?? proj.fileCounts?.inputs ?? 0)
        const wkCnt = Number(proj.workingCount ?? proj.fileCounts?.working ?? 0)
        const dvCnt = Number(proj.deliverablesCount ?? proj.fileCounts?.deliverables ?? 0)
        counts.textContent = `资料 ${inCnt} · 草稿 ${wkCnt} · 成稿 ${dvCnt}`
        custLine.append(who, counts)
        btn.appendChild(custLine)
      }

      const meta = document.createElement('div')
      meta.className = 'project-drawer-meta'
      const st = document.createElement('span')
      st.textContent = deriveProjectStatusLabel(proj)
      const tm = document.createElement('span')
      tm.textContent = formatFullTime(proj.updatedAt || proj.createdAt)
      meta.append(st, tm)

      btn.appendChild(meta)
      listWrap.appendChild(btn)
    }
  }

  // Instant search + status filter pills when >= 5 projects (or >= 3 in Operator Inbox)
  const showFilterBar = sourceList.length >= 5 || (effectiveTab === 'inbox' && sourceList.length >= 3)
  if (showFilterBar) {
    const filterBox = document.createElement('div')
    filterBox.id = 'drawer-project-filter-bar'
    filterBox.className = 'drawer-project-filter-bar'

    const searchInput = document.createElement('input')
    searchInput.id = 'drawer-project-search'
    searchInput.type = 'search'
    searchInput.className = 'drawer-project-search-input'
    searchInput.placeholder =
      effectiveTab === 'inbox' ? '搜索项目名称或客户…' : '搜索项目名称或状态…'
    searchInput.value = localQuery
    searchInput.setAttribute('aria-label', '搜索项目')
    searchInput.addEventListener('input', (e) => {
      localQuery = e.target.value
      onSearchChange?.(localQuery)
      renderFilteredRows()
    })

    const filterPills = document.createElement('div')
    filterPills.className = 'drawer-status-filter-pills'
    filterPills.setAttribute('role', 'group')
    filterPills.setAttribute('aria-label', '按状态筛选项目')

    const pills = isOpsNonBilling
      ? [
          { key: 'all', label: '全部' },
          { key: 'pending', label: '待审批' },
          { key: 'approved', label: '已批准' },
          { key: 'completed', label: '已归档' },
        ]
      : [
          { key: 'all', label: '全部' },
          { key: 'active', label: '进行中' },
          { key: 'delivered', label: '待验收' },
          { key: 'completed', label: '已完成' },
        ]

    for (const pill of pills) {
      const pBtn = document.createElement('button')
      pBtn.type = 'button'
      pBtn.className = `drawer-filter-pill${localFilter === pill.key ? ' is-active' : ''}`
      pBtn.dataset.filterStatus = pill.key
      pBtn.textContent = pill.label
      pBtn.addEventListener('click', () => {
        localFilter = pill.key
        onStatusFilterChange?.(localFilter)
        for (const sib of filterPills.querySelectorAll('.drawer-filter-pill')) {
          sib.classList.toggle('is-active', sib.dataset.filterStatus === localFilter)
        }
        renderFilteredRows()
      })
      filterPills.appendChild(pBtn)
    }

    filterBox.append(searchInput, filterPills)
    containerEl.appendChild(filterBox)
  }

  renderFilteredRows()
  containerEl.appendChild(listWrap)
}

export function renderQuickUploadView({
  definition,
  vaultProfiles,
  fieldsContainer,
  vaultContainer,
}) {
  if (fieldsContainer) {
    fieldsContainer.textContent = ''
    const nonFileFields = (definition?.intake?.fields || []).filter(
      (f) => f.type !== 'file_upload' && f.type !== 'file',
    )
    if (nonFileFields.length > 0) {
      const details = document.createElement('details')
      details.className = 'quick-optional-details'
      const summary = document.createElement('summary')
      summary.textContent = '补充项目信息（可选，不填也可直接上传）'
      details.appendChild(summary)

      const stack = document.createElement('div')
      stack.className = 'stack-sm'
      stack.style.marginTop = '12px'

      for (const field of nonFileFields) {
        const wrapper = document.createElement('label')
        wrapper.className = 'field'
        const labelSpan = document.createElement('span')
        labelSpan.textContent = field.label
        wrapper.appendChild(labelSpan)

        let inputEl
        if (field.type === 'textarea') {
          inputEl = document.createElement('textarea')
          inputEl.rows = 2
        } else if (field.type === 'select' || field.type === 'multiselect') {
          inputEl = document.createElement('select')
          if (field.type === 'multiselect') inputEl.multiple = true
          if (field.type === 'select') {
            const blank = document.createElement('option')
            blank.value = ''
            blank.textContent = '可选'
            inputEl.appendChild(blank)
          }
          for (const opt of field.options || []) {
            const o = document.createElement('option')
            o.value = opt.value
            o.textContent = opt.label
            inputEl.appendChild(o)
          }
        } else if (field.type === 'boolean') {
          inputEl = document.createElement('input')
          inputEl.type = 'checkbox'
        } else {
          inputEl = document.createElement('input')
          inputEl.type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'
        }

        inputEl.dataset.quickFieldId = field.id
        inputEl.dataset.quickFieldType = field.type
        if (field.placeholder && 'placeholder' in inputEl) inputEl.placeholder = field.placeholder
        wrapper.appendChild(inputEl)
        stack.appendChild(wrapper)
      }
      details.appendChild(stack)
      fieldsContainer.appendChild(details)
    }
  }

  if (vaultContainer) {
    vaultContainer.textContent = ''
    const vaultMount = definition?.intake?.vaultMount
    if (vaultMount?.enabled) {
      vaultContainer.classList.remove('hidden')
      const lbl = document.createElement('span')
      lbl.textContent = vaultMount.label || '挂载企业资料库（可选）'
      const sel = document.createElement('select')
      sel.id = 'quick-vault-profile'

      const noneOpt = document.createElement('option')
      noneOpt.value = ''
      noneOpt.textContent = '暂不挂载'
      sel.appendChild(noneOpt)

      for (const prof of vaultProfiles || []) {
        const opt = document.createElement('option')
        opt.value = prof.id
        opt.textContent = prof.name
        sel.appendChild(opt)
      }
      vaultContainer.append(lbl, sel)
    } else {
      vaultContainer.classList.add('hidden')
    }
  }
}

export function renderAccountSection(containerEl, {
  me,
  definition = state.definition,
  projects,
  credits,
  billing,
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

    // Login Form (always available)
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

      if (defaultToLogin) {
        tabs.append(tabLogin, tabBind)
      } else {
        tabs.append(tabBind, tabLogin)
      }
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
  } else if (authMode === 'oidc' && !authenticated && me?.oidcLoginUrl) {
    const oidcBox = document.createElement('section')
    oidcBox.className = 'drawer-section'
    const a = document.createElement('a')
    a.className = 'btn btn-primary btn-touch full-width'
    a.href = me.oidcLoginUrl
    a.textContent = '前往统一身份认证登录'
    oidcBox.appendChild(a)
    containerEl.appendChild(oidcBox)
  }
}

export function renderCreditsModalContent({
  credits,
  definition,
  balanceCardsEl,
  feeScheduleEl,
  epaySectionEl,
  devTopupSectionEl,
  ledgerListEl,
}) {
  const caps = resolveCommerceCapabilities(definition)
  if (!caps.billingEnabled) {
    if (balanceCardsEl) balanceCardsEl.textContent = ''
    if (feeScheduleEl) {
      feeScheduleEl.textContent = ''
      feeScheduleEl.classList.remove('hidden')
      const p = document.createElement('p')
      p.className = 'small muted'
      p.textContent = '当前工作台未启用计费与充值功能。'
      feeScheduleEl.appendChild(p)
    }
    epaySectionEl?.classList.add('hidden')
    devTopupSectionEl?.classList.add('hidden')
    if (ledgerListEl) ledgerListEl.textContent = ''
    return
  }
  if (!credits) return
  const acc = credits.account
  const cpy = acc.creditsPerYuan || 100
  const zeroCost = isZeroCostContainer(definition) && !isPaygContainer(definition)

  if (balanceCardsEl) {
    balanceCardsEl.textContent = ''
    const metrics = zeroCost
      ? [
          { label: '当前计费', value: '¥0', sub: '内测体验期免费' },
          { label: '可用余额', value: formatYuan(acc.balanceCredits, cpy), sub: '无需充值' },
        ]
      : [
          { label: '可用余额', value: formatYuan(acc.balanceCredits, cpy), sub: `${acc.balanceCredits.toLocaleString('zh-CN')} 积分` },
          { label: '托管担保中', value: formatYuan(acc.heldCredits, cpy), sub: `${acc.heldCredits.toLocaleString('zh-CN')} 积分` },
          { label: '换算标准', value: '¥1.00 = 100 积分', sub: '交付验收后结算' },
        ]
    for (const m of metrics) {
      const cell = document.createElement('div')
      cell.className = 'card-metric-tile'
      const lbl = document.createElement('div')
      lbl.className = 'card-metric-label'
      lbl.textContent = m.label
      const val = document.createElement('div')
      val.className = 'card-metric-value'
      val.textContent = m.value
      const sub = document.createElement('div')
      sub.className = 'muted small'
      sub.textContent = m.sub
      cell.append(lbl, val, sub)
      balanceCardsEl.appendChild(cell)
    }
  }

  if (feeScheduleEl) {
    const fees = getOutcomeFees(definition)
    feeScheduleEl.textContent = ''
    if (zeroCost) {
      feeScheduleEl.classList.remove('hidden')
      const h = document.createElement('h4')
      h.textContent = '当前计费说明'
      const p = document.createElement('p')
      p.className = 'small muted'
      p.textContent = '当前处于内测体验期，初稿编制、修改完善与验收均为 ¥0，无需充值。'
      feeScheduleEl.append(h, p)
    } else if (fees) {
      feeScheduleEl.classList.remove('hidden')
      const h = document.createElement('h4')
      h.textContent = '透明收费说明'
      const p = document.createElement('p')
      p.className = 'small muted'
      p.textContent = `初稿交付参考价 ${formatCredits(fees.initialDraftCredits || 0, cpy)}，含 ${fees.includedFreeRevisions || 0} 次免费修改；超出后每次修订 ${formatCredits(fees.revisionRequestCredits || 0, cpy)}。`
      feeScheduleEl.append(h, p)
    } else {
      feeScheduleEl.classList.add('hidden')
    }
  }

  const topupCfg = credits.topupConfig || {}
  epaySectionEl?.classList.toggle('hidden', !topupCfg.epayEnabled)
  devTopupSectionEl?.classList.toggle('hidden', !topupCfg.allowDevSelfTopup)

  if (ledgerListEl) {
    ledgerListEl.textContent = ''
    const entries = [...(credits.ledger || [])].reverse()
    if (entries.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'muted small'
      empty.textContent = '暂无账户资金流水记录。'
      ledgerListEl.appendChild(empty)
      return
    }
    const labels = {
      grant: '体验赠金',
      topup: '充值入账',
      hold: '托管预冻结',
      settle: '交付结算',
      release: '托管退回',
      charge: '超额按量计费',
    }
    for (const entry of entries) {
      const row = document.createElement('div')
      row.className = 'ledger-entry-card'

      const top = document.createElement('div')
      top.className = 'ledger-entry-top'
      const kind = document.createElement('span')
      kind.className = 'ledger-entry-kind'
      kind.textContent = labels[entry.type] || entry.type
      const amount = document.createElement('span')
      const isCredit = entry.type === 'grant' || entry.type === 'topup' || entry.type === 'release'
      amount.className = `ledger-entry-amount ${isCredit ? 'is-plus' : 'is-minus'}`
      amount.textContent = `${isCredit ? '+' : '-'}${formatYuan(entry.amountCredits, cpy)}`
      top.append(kind, amount)

      const sub = document.createElement('div')
      sub.className = 'ledger-entry-sub'
      sub.textContent = `${entry.reason || ''} · ${formatFullTime(entry.createdAt)}`

      row.append(top, sub)
      ledgerListEl.appendChild(row)
    }
  }
}

export function renderVaultContent({
  definition,
  vaultProfiles,
  vaultItems,
  selectedVaultProfileId,
  profileSelectEl,
  itemsListEl,
  categorySelectEl,
  categoryTextEl,
}) {
  if (profileSelectEl) {
    profileSelectEl.textContent = ''
    if (!vaultProfiles || vaultProfiles.length === 0) {
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = '暂无企业资料档案'
      profileSelectEl.appendChild(opt)
    } else {
      for (const prof of vaultProfiles) {
        const opt = document.createElement('option')
        opt.value = prof.id
        opt.textContent = prof.name
        if (prof.id === selectedVaultProfileId) opt.selected = true
        profileSelectEl.appendChild(opt)
      }
    }
  }

  if (categorySelectEl && categoryTextEl) {
    const categories = definition?.vaultSchema?.categories || []
    categorySelectEl.textContent = ''
    if (categories.length > 0) {
      categorySelectEl.classList.remove('hidden')
      categoryTextEl.classList.add('hidden')
      for (const c of categories) {
        const opt = document.createElement('option')
        opt.value = c.id
        opt.textContent = c.label
        categorySelectEl.appendChild(opt)
      }
    } else {
      categorySelectEl.classList.add('hidden')
      categoryTextEl.classList.remove('hidden')
    }
  }

  if (itemsListEl) {
    itemsListEl.textContent = ''
    if (!selectedVaultProfileId) {
      const p = document.createElement('p')
      p.className = 'muted small'
      p.textContent = '新建或选择档案后，可保存企业资质与业绩资料供后续委托复用。'
      itemsListEl.appendChild(p)
      return
    }
    if (!vaultItems || vaultItems.length === 0) {
      const p = document.createElement('p')
      p.className = 'muted small'
      p.textContent = '当前档案暂无资料条目。'
      itemsListEl.appendChild(p)
      return
    }
    for (const item of vaultItems) {
      const card = document.createElement('div')
      card.className = 'vault-entry-card'
      const t = document.createElement('div')
      t.className = 'vault-entry-title'
      t.textContent = item.title
      card.appendChild(t)
      if (item.summary) {
        const s = document.createElement('div')
        s.className = 'muted small'
        s.textContent = item.summary
        card.appendChild(s)
      }
      const details = document.createElement('details')
      details.className = 'vault-entry-details'
      const sum = document.createElement('summary')
      sum.textContent = '查看结构化内容'
      const pre = document.createElement('pre')
      pre.textContent = JSON.stringify(item.content, null, 2)
      details.append(sum, pre)
      card.appendChild(details)
      itemsListEl.appendChild(card)
    }
  }
}

export function describeSelectedFiles(files) {
  return Array.from(files || [])
    .map((f) => `${f.name} (${formatBytes(f.size)})`)
    .join('、')
}

registerCommerceAdapters({
  renderAccountSection,
  renderProjectSwitcher,
  renderCreditsModalContent,
  renderVaultContent,
})

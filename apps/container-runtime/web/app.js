// Decoupled, declarative Business Container Web UI (Product 2 — Editorial Advisory Atelier & Ledger).
// Communicates strictly over HTTP/SSE with /api/container/v1/* and renders 100% declaratively from /api/container/v1/definition.

const state = {
  definition: null,
  me: null,
  credits: null,
  projects: [],
  vaultProfiles: [],
  vaultItems: [],
  selectedVaultProfileId: '',
  activeProjectId: null,
  activeProject: null,
  activeFiles: [],
  events: [],
  lastSeq: 0,
  eventSource: null,
  composerPendingFiles: [],
  inspectorPinnedOpen: null,
}

const el = (id) => document.getElementById(id)

function formatYuan(credits, creditsPerYuan = 100) {
  const yuan = (Number(credits || 0) / Number(creditsPerYuan || 100)).toFixed(2)
  return `¥${yuan}`
}

function formatCredits(credits, creditsPerYuan = 100) {
  const n = Number(credits || 0)
  return `${n.toLocaleString('zh-CN')} 积分 (${formatYuan(n, creditsPerYuan)})`
}

function formatBytes(bytes) {
  const n = Number(bytes || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

function isSafeRedirectUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false
  if (rawUrl.startsWith('/') && !rawUrl.startsWith('//')) return true
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function generateIdempotencyKey(prefix) {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
  })
  const contentType = res.headers.get('content-type') || ''
  const isJson = contentType.includes('application/json')
  const data = isJson ? await res.json() : await res.text()
  if (!res.ok) {
    const errObj = isJson && data && data.error ? data.error : null
    const err = new Error(errObj ? errObj.message : `HTTP ${res.status}`)
    err.status = res.status
    err.code = errObj ? errObj.code : 'http_error'
    err.details = errObj ? errObj.details : undefined
    throw err
  }
  return data
}

function closeEventStream() {
  if (state.eventSource) {
    state.eventSource.close()
    state.eventSource = null
  }
}

function showBanner(message, tone = 'warn') {
  const banner = el('workroom-banner')
  if (!message) {
    banner.classList.add('hidden')
    banner.classList.remove('error', 'ok')
    banner.textContent = ''
    return
  }
  banner.textContent = message
  banner.classList.remove('error', 'ok')
  if (tone === true || tone === 'error') banner.classList.add('error')
  else if (tone === 'ok') banner.classList.add('ok')
  banner.classList.remove('hidden')
}

function setMobileSidebarOpen(open) {
  const sidebar = el('sidebar')
  const backdrop = el('mobile-backdrop')
  const btn = el('btn-mobile-menu')
  sidebar.classList.toggle('mobile-open', open)
  btn.setAttribute('aria-expanded', open ? 'true' : 'false')
  updateBackdropVisibility()
}

function setInspectorOpen(open) {
  const pane = el('inspector-pane')
  pane.classList.toggle('hidden', !open)
  updateBackdropVisibility()
}

function updateBackdropVisibility() {
  const isNarrow = window.innerWidth <= 900
  const isCompactDesktop = window.innerWidth <= 1460
  const sidebarOpen = el('sidebar').classList.contains('mobile-open')
  const inspectorOpen = !el('inspector-pane').classList.contains('hidden')
  const showBackdrop = (isNarrow && sidebarOpen) || (isCompactDesktop && inspectorOpen)
  el('mobile-backdrop').classList.toggle('hidden', !showBackdrop)
}

function syncDefaultInspectorForViewport() {
  const inWorkroom = !el('view-workroom').classList.contains('hidden')
  if (!inWorkroom) {
    setInspectorOpen(false)
    return
  }
  if (state.inspectorPinnedOpen !== null) {
    setInspectorOpen(state.inspectorPinnedOpen)
    return
  }
  setInspectorOpen(window.innerWidth > 1460)
}

// ---- Initialization & Declarative Branding --------------------------------------------------------------

async function init() {
  bindStaticListeners()
  const defRes = await apiFetch('/api/container/v1/definition')
  state.definition = defRes.container
  applyBranding(state.definition)
  await refreshSession()
  await checkReturningTopupOrder()
}

function applyBranding(def) {
  const title = def.branding?.title || def.name || 'Business Container'
  document.title = title
  if (def.branding?.locale) {
    document.documentElement.lang = def.branding.locale
  }
  // Apply optional branding accent strictly to the brand mark so the atelier warm stone/cypress/copper palette remains cohesive.
  if (def.branding?.accentColor) {
    document.documentElement.style.setProperty('--brand-mark-accent', def.branding.accentColor)
  }

  el('brand-title').textContent = title
  el('brand-subtitle').textContent = def.branding?.subtitle || ''
  el('auth-welcome').textContent = def.branding?.welcomeCopy || def.description || ''
  el('intake-welcome').textContent = def.branding?.welcomeCopy || def.description || ''

  const vaultLabel = def.vaultSchema?.profileLabel || def.intake?.vaultMount?.label || '资料库'
  el('btn-vault-toggle').textContent = vaultLabel
  el('vault-drawer-title').textContent = vaultLabel
}

async function refreshSession() {
  state.me = await apiFetch('/api/container/v1/me')
  renderIdentityControls()

  if (!state.me.authenticated) {
    closeEventStream()
    setMobileSidebarOpen(false)
    setInspectorOpen(false)
    el('btn-mobile-menu')?.classList.add('hidden')
    el('workspace').classList.add('hidden')
    el('credit-summary').classList.add('hidden')
    el('btn-vault-toggle').classList.add('hidden')
    el('btn-inspector-toggle').classList.add('hidden')
    el('auth-gate').classList.remove('hidden')

    const mode = state.me.authMode || 'dev_header'
    el('auth-local-panel').classList.toggle('hidden', mode !== 'local_account')
    el('auth-dev-panel').classList.toggle('hidden', mode !== 'dev_header')
    el('auth-oidc-panel').classList.toggle('hidden', mode !== 'oidc')

    if (mode === 'oidc' && isSafeRedirectUrl(state.me.oidcLoginUrl)) {
      el('oidc-login-link').setAttribute('href', state.me.oidcLoginUrl)
    }
    return
  }

  el('auth-gate').classList.add('hidden')
  el('workspace').classList.remove('hidden')
  el('btn-mobile-menu')?.classList.remove('hidden')
  el('credit-summary').classList.remove('hidden')
  el('btn-vault-toggle').classList.remove('hidden')

  await Promise.all([refreshCredits(), refreshProjects(), refreshVaultProfiles()])
  renderIntakeForm()
  renderOutcomeFeeSummary(el('empty-fee-summary'))
  renderOutcomeFeeSummary(el('intake-fee-preview'))

  if (state.activeProjectId && state.projects.some((p) => p.id === state.activeProjectId)) {
    await openProject(state.activeProjectId)
  } else if (state.projects.length > 0) {
    await openProject(state.projects[0].id)
  } else {
    showView('empty')
  }
}

function renderIdentityControls() {
  const container = el('identity-controls')
  container.textContent = ''
  if (!state.me || !state.me.authenticated) return

  const label = document.createElement('span')
  label.className = 'subject-label'
  label.textContent =
    state.me.name && state.me.name !== state.me.subject
      ? `${state.me.name} (${state.me.subject})`
      : state.me.subject
  container.appendChild(label)

  if (state.me.authMode === 'dev_header') {
    const switchBtn = document.createElement('button')
    switchBtn.type = 'button'
    switchBtn.className = 'btn btn-secondary'
    switchBtn.textContent = '切换账号'
    switchBtn.addEventListener('click', () => {
      el('dev-switch-subject').value = state.me.subject || ''
      el('dev-switch-name').value = state.me.name || ''
      el('dev-switch-modal').classList.remove('hidden')
    })
    container.appendChild(switchBtn)
  }

  const logoutBtn = document.createElement('button')
  logoutBtn.type = 'button'
  logoutBtn.className = 'btn btn-secondary'
  logoutBtn.textContent = '退出登录'
  logoutBtn.addEventListener('click', async () => {
    await apiFetch('/api/container/v1/auth/logout', { method: 'POST' })
    state.activeProjectId = null
    state.activeProject = null
    state.events = []
    await refreshSession()
  })
  container.appendChild(logoutBtn)
}

// ---- Outcome Fees & Credits Wallet / Ledger Modal -------------------------------------------------------

function getOutcomeFees() {
  return state.definition?.pricingPolicy?.outcomeFees || null
}

function countPriorRevisionRequests() {
  let count = 0
  for (const evt of state.events) {
    if (
      evt.payload?.kind === 'card_response' &&
      evt.payload.cardType === 'deliverable_bundle' &&
      evt.payload.action === 'request_changes'
    ) {
      count += 1
    }
  }
  return count
}

function computeNextRevisionInfo(card) {
  const fees = getOutcomeFees()
  const cpy = fees?.creditsPerYuan || state.definition?.pricingPolicy?.creditsPerYuan || 100

  let remainingFree = 0
  if (typeof card?.includedRevisionsRemaining === 'number') {
    remainingFree = Math.max(0, card.includedRevisionsRemaining)
  } else if (fees) {
    const prior = countPriorRevisionRequests()
    remainingFree = Math.max(0, (fees.includedFreeRevisions || 0) - prior)
  }

  let nextFeeCredits = 0
  if (typeof card?.nextRevisionFeeCredits === 'number') {
    nextFeeCredits = Math.max(0, card.nextRevisionFeeCredits)
  } else if (fees) {
    nextFeeCredits = remainingFree > 0 ? 0 : Math.max(0, fees.revisionRequestCredits || 0)
  }

  return { remainingFree, nextFeeCredits, creditsPerYuan: cpy }
}

function renderOutcomeFeeSummary(container) {
  if (!container) return
  container.textContent = ''
  const fees = getOutcomeFees()
  const tiers = state.definition?.pricingPolicy?.tiers || []
  if (!fees && tiers.length === 0) {
    container.classList.add('hidden')
    return
  }

  container.classList.remove('hidden')
  const title = document.createElement('div')
  title.style.fontWeight = '700'
  title.textContent = '按结果里程碑计费规则（先预冻结，交付后结算）'
  container.appendChild(title)

  if (fees) {
    const cpy = fees.creditsPerYuan || 100
    const grid = document.createElement('div')
    grid.className = 'fee-banner-grid'
    const items = [
      { label: '初稿交付基准费', value: formatCredits(fees.initialDraftCredits || 0, cpy) },
      { label: '含免费修改次数', value: `${fees.includedFreeRevisions || 0} 次` },
      { label: '超出后单次修订费', value: formatCredits(fees.revisionRequestCredits || 0, cpy) },
    ]
    if (fees.analysisCredits > 0) {
      items.unshift({ label: '需求拆解分析费', value: formatCredits(fees.analysisCredits, cpy) })
    }
    for (const item of items) {
      const cell = document.createElement('div')
      cell.className = 'fee-banner-item'
      const lbl = document.createElement('span')
      lbl.className = 'muted small'
      lbl.textContent = item.label
      const strong = document.createElement('strong')
      strong.textContent = item.value
      cell.append(lbl, strong)
      grid.appendChild(cell)
    }
    container.appendChild(grid)
  }

  if (tiers.length > 0) {
    const ul = document.createElement('ul')
    ul.className = 'small'
    ul.style.margin = '8px 0 0'
    ul.style.paddingLeft = '18px'
    for (const tier of tiers) {
      const li = document.createElement('li')
      li.textContent = `${tier.label}：${formatCredits(tier.credits)} — ${tier.summary}`
      ul.appendChild(li)
    }
    container.appendChild(ul)
  }
}

async function refreshCredits() {
  state.credits = await apiFetch('/api/container/v1/credits')
  const acc = state.credits.account
  const cpy = acc.creditsPerYuan || 100
  const heldPart =
    acc.heldCredits > 0 ? ` · 预冻结 ${acc.heldCredits} (${formatYuan(acc.heldCredits, cpy)})` : ''
  el('credit-summary').textContent =
    `可用 ${acc.balanceCredits} 积分 (${formatYuan(acc.balanceCredits, cpy)})${heldPart}`

  el('rail-wallet-balance').textContent = `${acc.balanceCredits.toLocaleString('zh-CN')} 积分 (${formatYuan(acc.balanceCredits, cpy)})`
  el('rail-wallet-held').textContent = `预冻结托管: ${acc.heldCredits.toLocaleString('zh-CN')} 积分 (${formatYuan(acc.heldCredits, cpy)})`

  renderInspector()
}

function ledgerTypeLabel(type) {
  switch (type) {
    case 'grant':
      return '系统赠金'
    case 'topup':
      return '充值入账'
    case 'hold':
      return '里程碑预冻结'
    case 'settle':
      return '交付结算扣减'
    case 'release':
      return '预冻结退回'
    default:
      return type
  }
}

function openCreditsModal() {
  el('credits-modal').classList.remove('hidden')
  if (state.credits) {
    renderCreditsModalContent()
  }
  void refreshCredits().then(renderCreditsModalContent)
}

function renderCreditsModalContent() {
  if (!state.credits) return
  const acc = state.credits.account
  const cpy = acc.creditsPerYuan || 100

  const cardsEl = el('credits-balance-cards')
  cardsEl.textContent = ''
  const metrics = [
    { label: '可用余额', value: formatCredits(acc.balanceCredits, cpy) },
    { label: '托管预冻结中', value: formatCredits(acc.heldCredits, cpy) },
    { label: '积分换算汇率', value: `¥1.00 = ${cpy} 积分` },
  ]
  for (const m of metrics) {
    const cell = document.createElement('div')
    cell.className = 'metric-cell'
    const lbl = document.createElement('div')
    lbl.className = 'metric-label'
    lbl.textContent = m.label
    const val = document.createElement('div')
    val.className = 'metric-value'
    val.textContent = m.value
    cell.append(lbl, val)
    cardsEl.appendChild(cell)
  }

  renderOutcomeFeeSummary(el('credits-fee-schedule'))

  const topupCfg = state.credits.topupConfig || {}
  const epayEnabled = Boolean(topupCfg.epayEnabled)
  const devSelfTopup = Boolean(topupCfg.allowDevSelfTopup)
  el('credits-epay-section').classList.toggle('hidden', !epayEnabled)
  el('credits-dev-topup-section').classList.toggle('hidden', !devSelfTopup)

  const tbody = el('credits-ledger-body')
  tbody.textContent = ''
  const entries = [...(state.credits.ledger || [])].reverse()
  if (entries.length === 0) {
    const tr = document.createElement('tr')
    const td = document.createElement('td')
    td.colSpan = 6
    td.className = 'muted'
    td.textContent = '暂无积分账本流水记录。'
    tr.appendChild(td)
    tbody.appendChild(tr)
    return
  }

  for (const entry of entries) {
    const tr = document.createElement('tr')
    const tdTime = document.createElement('td')
    tdTime.className = 'mono small'
    tdTime.textContent = formatTime(entry.createdAt)

    const tdType = document.createElement('td')
    tdType.textContent = ledgerTypeLabel(entry.type)

    const tdAmount = document.createElement('td')
    tdAmount.className = 'mono'
    const sign = entry.type === 'grant' || entry.type === 'topup' || entry.type === 'release' ? '+' : '-'
    tdAmount.textContent = `${sign}${entry.amountCredits}`

    const tdBal = document.createElement('td')
    tdBal.className = 'mono'
    tdBal.textContent = String(entry.balanceAfter)

    const tdHeld = document.createElement('td')
    tdHeld.className = 'mono'
    tdHeld.textContent = String(entry.heldAfter)

    const tdReason = document.createElement('td')
    tdReason.textContent = entry.reason || ''

    tr.append(tdTime, tdType, tdAmount, tdBal, tdHeld, tdReason)
    tbody.appendChild(tr)
  }
}

async function checkReturningTopupOrder() {
  if (!state.me?.authenticated) return
  const params = new URLSearchParams(window.location.search)
  const orderId = params.get('topupOrder')?.trim()
  if (!orderId) return

  openCreditsModal()
  const banner = el('topup-order-banner')
  banner.classList.remove('hidden', 'error', 'ok')
  banner.textContent = `正在确认充值订单 ${orderId} 支付结果…`

  const maxAttempts = 12
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      const res = await apiFetch(`/api/container/v1/credits/topup-orders/${encodeURIComponent(orderId)}`)
      const order = res.order || res
      if (order.status === 'paid') {
        banner.classList.add('ok')
        banner.textContent = `充值订单 ${orderId} 已成功入账 ${order.amountCredits ?? ''} 积分！`
        await refreshCredits()
        renderCreditsModalContent()
        params.delete('topupOrder')
        const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`
        window.history.replaceState({}, '', nextUrl)
        return
      }
      if (order.status === 'failed' || order.status === 'cancelled' || order.status === 'expired') {
        banner.classList.add('error')
        banner.textContent = `充值订单 ${orderId} 状态为 ${order.status}，未入账。`
        return
      }
    } catch (err) {
      banner.classList.add('error')
      banner.textContent = `查询充值订单失败：${err.message}`
      return
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  banner.textContent = `充值订单 ${orderId} 仍在等待支付平台回调，请稍后刷新账本查看。`
}

// ---- Projects Directory & Views --------------------------------------------------------------------------

async function refreshProjects() {
  const res = await apiFetch('/api/container/v1/projects')
  state.projects = res.projects || []
  renderProjectList()
}

function renderProjectList() {
  const list = el('project-list')
  list.textContent = ''
  if (state.projects.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'project-empty-note'
    empty.textContent = '暂无委托项目，点击上方按钮发起首笔委托。'
    list.appendChild(empty)
    return
  }

  for (const proj of state.projects) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `project-item${proj.id === state.activeProjectId ? ' active' : ''}`
    btn.addEventListener('click', () => {
      setMobileSidebarOpen(false)
      void openProject(proj.id)
    })

    const title = document.createElement('div')
    title.className = 'project-item-title'
    title.textContent = proj.title

    const meta = document.createElement('div')
    meta.className = 'project-item-meta'
    const statusSpan = document.createElement('span')
    statusSpan.textContent = proj.status
    const idSpan = document.createElement('span')
    idSpan.textContent = proj.id
    meta.append(statusSpan, idSpan)

    btn.append(title, meta)
    list.appendChild(btn)
  }
}

function showView(name) {
  el('view-new-project').classList.toggle('hidden', name !== 'new')
  el('view-workroom').classList.toggle('hidden', name !== 'workroom')
  el('view-empty').classList.toggle('hidden', name !== 'empty')
  el('btn-inspector-toggle').classList.toggle('hidden', name !== 'workroom')
  if (name !== 'workroom') {
    closeEventStream()
    setInspectorOpen(false)
  } else {
    syncDefaultInspectorForViewport()
  }
}

// ---- Declarative New Project Intake Form -----------------------------------------------------------------

function renderIntakeForm() {
  const def = state.definition
  const container = el('intake-fields-container')
  container.textContent = ''

  let hasFileUploadField = false
  for (const field of def.intake?.fields || []) {
    const wrapper = document.createElement('label')
    wrapper.className = 'field'

    const labelSpan = document.createElement('span')
    labelSpan.textContent = field.label
    if (field.required) {
      const req = document.createElement('strong')
      req.className = 'req'
      req.textContent = ' *'
      labelSpan.appendChild(req)
    }
    wrapper.appendChild(labelSpan)

    let inputEl
    if (field.type === 'textarea') {
      inputEl = document.createElement('textarea')
      inputEl.rows = 3
    } else if (field.type === 'select') {
      inputEl = document.createElement('select')
      const blank = document.createElement('option')
      blank.value = ''
      blank.textContent = '-- 请选择 --'
      inputEl.appendChild(blank)
      for (const opt of field.options || []) {
        const o = document.createElement('option')
        o.value = opt.value
        o.textContent = opt.label
        inputEl.appendChild(o)
      }
    } else if (field.type === 'multiselect') {
      inputEl = document.createElement('select')
      inputEl.multiple = true
      for (const opt of field.options || []) {
        const o = document.createElement('option')
        o.value = opt.value
        o.textContent = opt.label
        inputEl.appendChild(o)
      }
    } else if (field.type === 'boolean') {
      inputEl = document.createElement('input')
      inputEl.type = 'checkbox'
    } else if (field.type === 'file_upload' || field.type === 'file') {
      hasFileUploadField = true
      inputEl = document.createElement('input')
      inputEl.type = 'file'
      inputEl.multiple = (field.maxFiles || 10) > 1
      if (field.acceptExtensions && field.acceptExtensions.length > 0) {
        inputEl.accept = field.acceptExtensions.join(',')
      }
      inputEl.dataset.fileUploadField = field.id
    } else {
      inputEl = document.createElement('input')
      inputEl.type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'
    }

    inputEl.dataset.intakeFieldId = field.id
    inputEl.dataset.intakeFieldType = field.type
    if (field.placeholder && 'placeholder' in inputEl) {
      inputEl.placeholder = field.placeholder
    }
    if (field.required && field.type !== 'boolean') {
      inputEl.required = true
    }

    wrapper.appendChild(inputEl)
    if (field.helpText) {
      const help = document.createElement('span')
      help.className = 'muted small'
      help.textContent = field.helpText
      wrapper.appendChild(help)
    }
    container.appendChild(wrapper)
  }

  el('intake-extra-files').classList.toggle('hidden', hasFileUploadField)

  const vaultMount = def.intake?.vaultMount
  const vaultContainer = el('vault-mount-container')
  vaultContainer.textContent = ''
  if (vaultMount?.enabled) {
    vaultContainer.classList.remove('hidden')
    const label = document.createElement('span')
    label.textContent = vaultMount.label || '挂载企业资料库'
    const select = document.createElement('select')
    select.id = 'intake-vault-profile'
    if (vaultMount.required) select.required = true

    const noneOpt = document.createElement('option')
    noneOpt.value = ''
    noneOpt.textContent = vaultMount.required ? '-- 请选择资料档案 --' : '-- 暂不挂载 --'
    select.appendChild(noneOpt)

    for (const prof of state.vaultProfiles) {
      const opt = document.createElement('option')
      opt.value = prof.id
      opt.textContent = `${prof.name} (${prof.profileType})`
      select.appendChild(opt)
    }
    vaultContainer.append(label, select)
  } else {
    vaultContainer.classList.add('hidden')
  }
}

async function handleCreateProject(evt) {
  evt.preventDefault()
  const errEl = el('intake-error')
  const statusEl = el('intake-status')
  const submitBtn = el('btn-submit-project')
  errEl.classList.add('hidden')
  statusEl.textContent = '正在创建项目…'
  submitBtn.disabled = true

  try {
    const title = el('project-title-input').value.trim()
    const intakeData = {}
    const filesToUpload = []

    const fieldEls = el('intake-fields-container').querySelectorAll('[data-intake-field-id]')
    for (const input of fieldEls) {
      const id = input.dataset.intakeFieldId
      const type = input.dataset.intakeFieldType
      if (type === 'file_upload' || type === 'file') {
        const picked = Array.from(input.files || [])
        for (const f of picked) filesToUpload.push({ fieldId: id, file: f })
        intakeData[id] = picked.map((f) => f.name)
      } else if (type === 'boolean') {
        intakeData[id] = input.checked
      } else if (type === 'multiselect') {
        intakeData[id] = Array.from(input.selectedOptions).map((o) => o.value)
      } else if (type === 'number') {
        if (input.value !== '') intakeData[id] = Number(input.value)
      } else {
        if (input.value !== '') intakeData[id] = input.value
      }
    }

    const genericFiles = Array.from(el('intake-generic-files').files || [])
    for (const f of genericFiles) filesToUpload.push({ fieldId: null, file: f })

    const vaultSel = el('intake-vault-profile')
    const mountedVaultProfileId = vaultSel && vaultSel.value ? vaultSel.value : undefined

    const created = await apiFetch('/api/container/v1/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, intakeData, mountedVaultProfileId }),
    })
    const project = created.project

    for (let i = 0; i < filesToUpload.length; i += 1) {
      const item = filesToUpload[i]
      statusEl.textContent = `正在上传文件 ${i + 1} / ${filesToUpload.length}…`
      await uploadProjectFile(project.id, item.file, item.fieldId)
    }

    el('new-project-form').reset()
    el('intake-file-preview').textContent = ''
    await refreshProjects()
    await openProject(project.id)
  } catch (err) {
    errEl.textContent = err.message
    errEl.classList.remove('hidden')
  } finally {
    submitBtn.disabled = false
    statusEl.textContent = ''
  }
}

async function uploadProjectFile(projectId, file, prefix) {
  const safeName = file.name.replace(/[\\/]+/g, '_') || 'upload.bin'
  const safePrefix = prefix ? String(prefix).replace(/^[/\\]+|[/\\]+$/g, '').replace(/\.\.+/g, '_') : ''
  const relPath = safePrefix ? `${safePrefix}/${safeName}` : safeName
  return apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/files`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Sandbox-Path': encodeURIComponent(relPath),
      'X-Sandbox-Filename': encodeURIComponent(safeName),
      'X-Sandbox-Mime-Type': file.type || 'application/octet-stream',
    },
    body: file,
  })
}

// ---- Live Workroom, Inspector & SSE ----------------------------------------------------------------------

async function openProject(projectId) {
  closeEventStream()
  state.activeProjectId = projectId
  state.composerPendingFiles = []
  renderComposerAttachments()
  showBanner('')
  renderProjectList()
  showView('workroom')

  const detail = await apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}`)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  state.events = detail.events || []
  state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), 0)

  renderWorkroomHeader()
  renderInspector()
  renderTimeline()
  connectEventStream(projectId, state.lastSeq)
}

async function refreshActiveProjectMeta() {
  if (!state.activeProjectId) return
  const detail = await apiFetch(`/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}`)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  renderWorkroomHeader()
  renderInspector()
  await refreshProjects()
  await refreshCredits()
}

function connectEventStream(projectId, afterSeq) {
  closeEventStream()
  const url = `/api/container/v1/projects/${encodeURIComponent(projectId)}/events/stream?cursor=${afterSeq}`
  const es = new EventSource(url)
  state.eventSource = es

  es.addEventListener('project_event', (msg) => {
    try {
      const evt = JSON.parse(msg.data)
      if (state.events.some((existing) => existing.seq === evt.seq)) return
      state.events.push(evt)
      state.events.sort((a, b) => a.seq - b.seq)
      state.lastSeq = Math.max(state.lastSeq, evt.seq)
      renderTimeline()
      void refreshActiveProjectMeta()
    } catch {
      // ignore malformed frames
    }
  })

  es.onerror = () => {
    // EventSource automatically reconnects with Last-Event-ID.
  }
}

function renderWorkroomHeader() {
  const proj = state.activeProject
  if (!proj) return

  el('workroom-title').textContent = proj.title
  const parts = [`编号 ${proj.id}`, `状态 ${proj.status}`]
  if (proj.claimedBy) parts.push(`承接 Agent: ${proj.claimedBy}`)
  if (proj.activeHoldId) parts.push(`托管单号 ${proj.activeHoldId}`)
  el('workroom-meta').textContent = parts.join(' · ')

  const isClosed = Boolean(proj.purgedAt) || proj.status === 'cancelled' || proj.status === 'completed'
  el('chat-input').disabled = Boolean(proj.purgedAt)
  el('chat-file-input').disabled = Boolean(proj.purgedAt)
  el('workroom-file-input').disabled = Boolean(proj.purgedAt)
  el('btn-chat-send').disabled = Boolean(proj.purgedAt)
  el('btn-purge-project').disabled = Boolean(proj.purgedAt)
  el('btn-inspector-purge').disabled = Boolean(proj.purgedAt)
  if (proj.purgedAt) {
    showBanner('此项目沙箱已销毁，文件已永久删除，未结算预冻结积分已退回账户。', 'warn')
  } else if (isClosed && proj.status === 'completed') {
    showBanner('此项目已完成验收归档。', 'ok')
  }

  // Architectural numbered index track from definition.stages
  const stagesEl = el('workroom-stages')
  stagesEl.textContent = ''
  const stages = state.definition?.stages || []
  if (stages.length > 0) {
    stagesEl.classList.remove('hidden')
    const currentIdx = stages.findIndex((s) => s.id === proj.currentStageId)
    stages.forEach((stage, idx) => {
      const item = document.createElement('div')
      item.className = 'stage-step'
      if (stage.id === proj.currentStageId) item.classList.add('current')
      else if (currentIdx > -1 && idx < currentIdx) item.classList.add('done')

      const num = document.createElement('span')
      num.className = 'stage-step-index'
      num.textContent = String(idx + 1).padStart(2, '0')
      const lbl = document.createElement('span')
      lbl.textContent = stage.label
      item.append(num, lbl)
      if (stage.description) item.title = stage.description
      stagesEl.appendChild(item)
    })
  } else {
    stagesEl.classList.add('hidden')
  }
}

function renderInspector() {
  const proj = state.activeProject
  const summaryEl = el('inspector-outcome-summary')
  const filesEl = el('inspector-files-grouped')
  const countEl = el('inspector-file-count')
  if (!summaryEl || !filesEl) return

  summaryEl.textContent = ''
  if (proj) {
    const fees = getOutcomeFees()
    const revInfo = computeNextRevisionInfo(null)
    const rows = [
      ['项目状态', proj.status],
      ['当前阶段', proj.currentStageId || '-'],
      ['当前预冻结单', proj.activeHoldId || '无'],
    ]
    if (fees) {
      rows.push(['初稿参考价', formatCredits(fees.initialDraftCredits || 0, revInfo.creditsPerYuan)])
      rows.push(['剩余免费修改', `${revInfo.remainingFree} 次`])
      rows.push(['下轮修改预估', revInfo.nextFeeCredits === 0 ? '0 积分 (免费)' : formatCredits(revInfo.nextFeeCredits, revInfo.creditsPerYuan)])
    }
    if (state.credits?.account) {
      rows.push(['可用余额', formatCredits(state.credits.account.balanceCredits, state.credits.account.creditsPerYuan)])
    }

    for (const [k, v] of rows) {
      const row = document.createElement('div')
      row.className = 'ledger-kv'
      const kSpan = document.createElement('span')
      kSpan.className = 'muted'
      kSpan.textContent = k
      const vSpan = document.createElement('span')
      vSpan.className = 'mono'
      vSpan.textContent = v
      row.append(kSpan, vSpan)
      summaryEl.appendChild(row)
    }
  } else {
    const empty = document.createElement('div')
    empty.className = 'muted small'
    empty.textContent = '选择项目以查看账本与沙箱状态。'
    summaryEl.appendChild(empty)
  }

  filesEl.textContent = ''
  const files = state.activeFiles || []
  countEl.textContent = `${files.length} 个文件`

  const areas = [
    { key: 'inputs', title: 'inputs/ · 客户输入资料' },
    { key: 'working', title: 'working/ · 过程工作稿' },
    { key: 'deliverables', title: 'deliverables/ · 正式交付成稿' },
  ]

  for (const area of areas) {
    const areaFiles = files.filter((f) => f.area === area.key)
    const group = document.createElement('div')
    group.className = 'file-group'

    const head = document.createElement('div')
    head.className = 'file-group-title'
    const tSpan = document.createElement('span')
    tSpan.textContent = area.title
    const cSpan = document.createElement('span')
    cSpan.textContent = String(areaFiles.length)
    head.append(tSpan, cSpan)
    group.appendChild(head)

    if (areaFiles.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'muted small'
      empty.textContent = '暂无文件'
      group.appendChild(empty)
    } else {
      for (const f of areaFiles) {
        const a = document.createElement('a')
        a.className = 'file-link'
        a.href = `/api/container/v1/projects/${encodeURIComponent(proj.id)}/files/${encodeURIComponent(f.id)}/download`
        a.textContent = `${f.filename} (${formatBytes(f.bytes)})`
        a.target = '_blank'
        a.rel = 'noopener'
        group.appendChild(a)
      }
    }
    filesEl.appendChild(group)
  }
}

function renderTimeline() {
  const timeline = el('timeline')
  timeline.textContent = ''

  const respondedCardIds = new Set()
  for (const evt of state.events) {
    if (evt.payload?.kind === 'card_response') {
      respondedCardIds.add(evt.payload.cardId)
    }
  }

  if (state.events.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'muted small'
    empty.textContent = '暂无动态记录，等待交付专员响应或在下方输入补充信息。'
    timeline.appendChild(empty)
    return
  }

  for (const evt of state.events) {
    const row = document.createElement('div')
    row.className = `event-row role-${evt.actor?.role || 'system'}`

    const meta = document.createElement('div')
    meta.className = 'event-meta'
    meta.textContent = `#${evt.seq} · ${evt.actor?.role || 'system'}:${evt.actor?.name || evt.actor?.id || ''} · ${formatTime(evt.createdAt)}`
    row.appendChild(meta)

    const payload = evt.payload
    if (payload.kind === 'text') {
      const bubble = document.createElement('div')
      bubble.className = 'msg-bubble'
      bubble.textContent = payload.body
      if (payload.attachments?.length && state.activeProjectId) {
        const attWrap = document.createElement('div')
        attWrap.className = 'msg-attachments'
        for (const att of payload.attachments) {
          const a = document.createElement('a')
          a.className = 'file-link'
          a.href = `/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}/files/${encodeURIComponent(att.fileId)}/download`
          a.textContent = `${att.filename} (${formatBytes(att.bytes)})`
          a.target = '_blank'
          a.rel = 'noopener'
          attWrap.appendChild(a)
        }
        bubble.appendChild(attWrap)
      }
      row.appendChild(bubble)
    } else if (payload.kind === 'milestone') {
      const line = document.createElement('div')
      line.className = 'milestone-line'
      const left = document.createElement('div')
      const badge = document.createElement('span')
      badge.className = 'milestone-status'
      badge.textContent = payload.status
      const pct = typeof payload.progress === 'number' ? ` (${payload.progress}%)` : ''
      const summary = payload.summary ? ` — ${payload.summary}` : ''
      const text = document.createTextNode(`${payload.label}${pct}${summary}`)
      left.append(badge, text)
      line.appendChild(left)
      row.appendChild(line)
    } else if (payload.kind === 'card_response') {
      const box = document.createElement('div')
      box.className = 'card-response-box'
      const details = [`已确认卡片 ${payload.cardId} (${payload.action})`]
      if (payload.comment) details.push(`说明：${payload.comment}`)
      if (typeof payload.chargedCredits === 'number' && payload.chargedCredits > 0) {
        details.push(`预冻结/计费：${formatCredits(payload.chargedCredits)}`)
      }
      if (payload.creditHoldId) details.push(`托管单：${payload.creditHoldId}`)
      if (payload.attachmentFileIds?.length) details.push(`附件：${payload.attachmentFileIds.length} 个`)
      if (payload.vaultCommitIds?.length) details.push(`已写入资料库：${payload.vaultCommitIds.length} 条`)
      if (payload.values && Object.keys(payload.values).length > 0) {
        details.push(`表单值：${JSON.stringify(payload.values)}`)
      }
      box.textContent = details.join(' ｜ ')
      row.appendChild(box)
    } else if (payload.kind === 'card') {
      const isResponded = payload.status !== 'open' || respondedCardIds.has(payload.cardId)
      row.appendChild(renderCard(payload.cardId, payload.card, isResponded))
    }

    timeline.appendChild(row)
  }

  const scrollBox = el('timeline-scroll')
  scrollBox.scrollTop = scrollBox.scrollHeight
}

// ---- Declarative Interactive Card Renderers (All 5 Protocol Card Types) --------------------------------

const CARD_LABEL_ZH = {
  'Accept Deliverables': '确认验收成稿',
  'Request Changes': '申请修改',
  'Save Selected to Vault': '存入选中资产到资料库',
  Skip: '跳过',
  'Approve & Continue': '批准并继续',
  'Request Revision': '申请调整',
  Cancel: '取消',
  Submit: '提交确认',
}

function localizeCardLabel(label) {
  if (typeof label !== 'string' || !label) return label
  const lang = document.documentElement.lang || ''
  if (lang.toLowerCase().startsWith('zh') && Object.prototype.hasOwnProperty.call(CARD_LABEL_ZH, label)) {
    return CARD_LABEL_ZH[label]
  }
  return label
}

function renderCard(cardId, card, isResponded) {
  const box = document.createElement('div')
  const sevClass = card.type === 'analysis_report' && card.severity ? ` severity-${card.severity}` : ''
  box.className = `card-box card-type-${card.type}${sevClass}`

  const header = document.createElement('div')
  header.className = 'card-header'
  const title = document.createElement('h3')
  title.className = 'card-title'
  title.textContent = card.title || card.type
  const typeLabel = document.createElement('span')
  typeLabel.className = 'card-type-label'
  typeLabel.textContent = `${card.type} · ${cardId}`
  header.append(title, typeLabel)
  box.appendChild(header)

  if (card.summary || card.description) {
    const p = document.createElement('p')
    p.className = 'card-summary'
    p.textContent = card.summary || card.description
    box.appendChild(p)
  }

  const projectClosed =
    Boolean(state.activeProject?.purgedAt) ||
    state.activeProject?.status === 'cancelled' ||
    state.activeProject?.status === 'completed'
  const locked = isResponded || projectClosed

  if (card.type === 'analysis_report') {
    renderAnalysisReport(box, card)
  } else if (card.type === 'clarification_form') {
    renderClarificationForm(box, cardId, card, locked)
  } else if (card.type === 'approval_gate') {
    renderApprovalGate(box, cardId, card, locked)
  } else if (card.type === 'deliverable_bundle') {
    renderDeliverableBundle(box, cardId, card, locked)
  } else if (card.type === 'vault_proposal') {
    renderVaultProposal(box, cardId, card, locked)
  }

  if (isResponded && card.type !== 'analysis_report') {
    const note = document.createElement('div')
    note.className = 'card-responded-note'
    note.textContent = '状态：已完成响应'
    box.appendChild(note)
  }

  return box
}

function renderAnalysisReport(box, card) {
  if (card.metrics?.length) {
    const grid = document.createElement('div')
    grid.className = 'metrics-grid'
    for (const m of card.metrics) {
      const cell = document.createElement('div')
      cell.className = 'metric-cell'
      const lbl = document.createElement('div')
      lbl.className = 'metric-label'
      lbl.textContent = m.label
      const val = document.createElement('div')
      val.className = 'metric-value'
      val.textContent = `${m.value}${m.unit ? ` ${m.unit}` : ''}`
      cell.append(lbl, val)
      grid.appendChild(cell)
    }
    box.appendChild(grid)
  }

  for (const sec of card.sections || []) {
    const div = document.createElement('div')
    div.className = 'card-section'
    const h = document.createElement('h4')
    h.textContent = sec.heading
    div.appendChild(h)

    if (sec.body) {
      const p = document.createElement('p')
      p.textContent = sec.body
      div.appendChild(p)
    }
    if (sec.bullets?.length) {
      const ul = document.createElement('ul')
      for (const b of sec.bullets) {
        const li = document.createElement('li')
        li.textContent = b
        ul.appendChild(li)
      }
      div.appendChild(ul)
    }
    if (sec.items?.length) {
      const wrap = document.createElement('div')
      wrap.className = 'table-scroll'
      const table = document.createElement('table')
      table.className = 'data-table'
      const tbody = document.createElement('tbody')
      for (const item of sec.items) {
        const tr = document.createElement('tr')
        const td1 = document.createElement('td')
        td1.textContent = item.key
        const td2 = document.createElement('td')
        td2.textContent = item.value
        const td3 = document.createElement('td')
        td3.textContent = item.note ? `[${item.status}] ${item.note}` : item.status
        tr.append(td1, td2, td3)
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      wrap.appendChild(table)
      div.appendChild(wrap)
    }
    box.appendChild(div)
  }

  if (card.risks?.length) {
    const div = document.createElement('div')
    div.className = 'card-section'
    const h = document.createElement('h4')
    h.textContent = '重点风险提示'
    div.appendChild(h)
    const ul = document.createElement('ul')
    ul.className = 'risk-list'
    for (const r of card.risks) {
      const li = document.createElement('li')
      li.className = `risk-item${r.level === 'high' ? ' risk-high' : ''}`
      li.textContent = `[${r.level.toUpperCase()}] ${r.title}：${r.detail}${r.mitigation ? `（应对建议：${r.mitigation}）` : ''}`
      ul.appendChild(li)
    }
    div.appendChild(ul)
    box.appendChild(div)
  }

  if (card.nextStepHint) {
    const hint = document.createElement('p')
    hint.className = 'muted small'
    hint.style.marginTop = '10px'
    hint.textContent = card.nextStepHint
    box.appendChild(hint)
  }
}

function renderClarificationForm(box, cardId, card, isResponded) {
  const form = document.createElement('form')
  form.className = 'stack-sm'

  for (const field of card.fields || []) {
    const wrap = document.createElement('label')
    wrap.className = 'field'
    const span = document.createElement('span')
    span.textContent = field.label + (field.required ? ' *' : '')
    wrap.appendChild(span)

    let input
    if (field.type === 'textarea') {
      input = document.createElement('textarea')
      input.rows = 3
    } else if (field.type === 'select' || field.type === 'multiselect') {
      input = document.createElement('select')
      if (field.type === 'multiselect') input.multiple = true
      if (field.type === 'select') {
        const opt = document.createElement('option')
        opt.value = ''
        opt.textContent = '-- 请选择 --'
        input.appendChild(opt)
      }
      for (const o of field.options || []) {
        const opt = document.createElement('option')
        opt.value = o.value
        opt.textContent = o.label
        input.appendChild(opt)
      }
    } else if (field.type === 'boolean') {
      input = document.createElement('input')
      input.type = 'checkbox'
    } else if (field.type === 'file') {
      input = document.createElement('input')
      input.type = 'file'
      input.multiple = true
    } else {
      input = document.createElement('input')
      input.type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'
    }

    input.dataset.cardFieldId = field.id
    input.dataset.cardFieldType = field.type
    if (field.placeholder && 'placeholder' in input) input.placeholder = field.placeholder
    if (field.required && field.type !== 'boolean') input.required = true
    if (isResponded) input.disabled = true

    wrap.appendChild(input)
    if (field.helpText) {
      const h = document.createElement('span')
      h.className = 'muted small'
      h.textContent = field.helpText
      wrap.appendChild(h)
    }
    form.appendChild(wrap)
  }

  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  if (!isResponded) {
    const btn = document.createElement('button')
    btn.type = 'submit'
    btn.className = 'btn btn-primary'
    btn.textContent = localizeCardLabel(card.submitLabel) || '提交澄清信息'
    form.append(btn, errEl)

    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      btn.disabled = true
      errEl.classList.add('hidden')
      try {
        const values = {}
        const attachmentFileIds = []
        for (const input of form.querySelectorAll('[data-card-field-id]')) {
          const id = input.dataset.cardFieldId
          const type = input.dataset.cardFieldType
          if (type === 'file') {
            const picked = Array.from(input.files || [])
            const uploadedIds = []
            for (const f of picked) {
              const up = await uploadProjectFile(state.activeProjectId, f, `clarification/${id}`)
              uploadedIds.push(up.file.id)
              attachmentFileIds.push(up.file.id)
            }
            values[id] = uploadedIds
          } else if (type === 'boolean') {
            values[id] = input.checked
          } else if (type === 'multiselect') {
            values[id] = Array.from(input.selectedOptions).map((o) => o.value)
          } else if (type === 'number') {
            values[id] = input.value === '' ? null : Number(input.value)
          } else {
            values[id] = input.value
          }
        }
        await respondCard(cardId, {
          action: 'submit',
          values,
          attachmentFileIds: attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
        })
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        btn.disabled = false
      }
    })
  }

  box.appendChild(form)
}

function renderApprovalGate(box, cardId, card, isResponded) {
  if (card.scopeItems?.length) {
    const ul = document.createElement('ul')
    for (const item of card.scopeItems) {
      const li = document.createElement('li')
      li.textContent = `${item.included === false ? '[不包含] ' : ''}${item.label}${item.detail ? ` — ${item.detail}` : ''}`
      ul.appendChild(li)
    }
    box.appendChild(ul)
  }

  if (card.quote) {
    const qBox = document.createElement('div')
    qBox.className = 'quote-box'
    const cpy = card.quote.creditsPerYuan || 100
    const total = document.createElement('div')
    total.className = 'quote-total'
    total.textContent = `报价合计：${formatCredits(card.quote.credits, cpy)}`
    qBox.appendChild(total)

    if (card.requireCreditHold) {
      const escrow = document.createElement('div')
      escrow.className = 'escrow-notice'
      escrow.textContent = '批准后预冻结积分，交付成稿后结算；若项目取消或销毁，未结算预冻结积分自动退回。'
      qBox.appendChild(escrow)
    }

    if (card.quote.breakdown?.length) {
      const ul = document.createElement('ul')
      ul.className = 'small'
      ul.style.marginTop = '8px'
      for (const b of card.quote.breakdown) {
        const li = document.createElement('li')
        li.textContent = `${b.label}：${formatCredits(b.credits, cpy)}${b.note ? ` — ${b.note}` : ''}`
        ul.appendChild(li)
      }
      qBox.appendChild(ul)
    }
    if (card.quote.note) {
      const note = document.createElement('div')
      note.className = 'muted small'
      note.style.marginTop = '6px'
      note.textContent = card.quote.note
      qBox.appendChild(note)
    }
    box.appendChild(qBox)
  }

  if (!isResponded) {
    const commentInput = document.createElement('input')
    commentInput.type = 'text'
    commentInput.placeholder = '可选审批备注或大纲调整意见…'
    commentInput.style.marginBottom = '10px'

    const actions = document.createElement('div')
    actions.className = 'form-actions'
    const errEl = document.createElement('p')
    errEl.className = 'error-text hidden'

    const makeBtn = (label, action, cls) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `btn ${cls}`
      btn.textContent = label
      btn.addEventListener('click', async () => {
        for (const b of actions.querySelectorAll('button')) b.disabled = true
        errEl.classList.add('hidden')
        try {
          await respondCard(cardId, {
            action,
            comment: commentInput.value.trim() || undefined,
          })
        } catch (err) {
          errEl.textContent = ''
          if (err.status === 402) {
            errEl.append(document.createTextNode(`积分余额不足：${err.message} `))
            const topupLink = document.createElement('button')
            topupLink.type = 'button'
            topupLink.className = 'link-btn'
            topupLink.textContent = '前往充值'
            topupLink.addEventListener('click', openCreditsModal)
            errEl.appendChild(topupLink)
          } else {
            errEl.textContent = err.message
          }
          errEl.classList.remove('hidden')
          for (const b of actions.querySelectorAll('button')) b.disabled = false
        }
      })
      return btn
    }

    actions.append(
      makeBtn(localizeCardLabel(card.approveLabel) || '批准并继续', 'approve', 'btn-primary'),
      makeBtn(localizeCardLabel(card.reviseLabel) || '要求调整大纲', 'request_revision', 'btn-secondary'),
      makeBtn(localizeCardLabel(card.rejectLabel) || '取消委托', 'reject', 'btn-danger'),
    )
    box.append(commentInput, actions, errEl)
  }
}

function renderDeliverableBundle(box, cardId, card, isResponded) {
  const revInfo = computeNextRevisionInfo(card)

  const metaBar = document.createElement('div')
  metaBar.className = 'deliverable-meta-bar'

  const verTag = document.createElement('span')
  verTag.className = 'version-tag'
  verTag.textContent = card.version
  metaBar.appendChild(verTag)

  if (typeof card.settledCredits === 'number') {
    const settled = document.createElement('span')
    settled.className = 'mono'
    settled.textContent = `已结算：${formatCredits(card.settledCredits, revInfo.creditsPerYuan)}`
    metaBar.appendChild(settled)
  }

  const freeBadge = document.createElement('span')
  freeBadge.className = 'mono muted'
  freeBadge.textContent = `剩余免费修改：${revInfo.remainingFree} 次`
  metaBar.appendChild(freeBadge)

  const nextFeeSpan = document.createElement('span')
  nextFeeSpan.className = 'mono muted'
  nextFeeSpan.textContent =
    revInfo.nextFeeCredits === 0
      ? '下轮修改：0 积分（免费修改额度内）'
      : `下轮修改费：${formatCredits(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}`
  metaBar.appendChild(nextFeeSpan)
  box.appendChild(metaBar)

  if (card.files?.length) {
    const tableWrap = document.createElement('div')
    tableWrap.className = 'table-scroll'
    const table = document.createElement('table')
    table.className = 'data-table'
    table.innerHTML = '<thead><tr><th>交付文件</th><th>角色/说明</th><th>大小</th><th>SHA-256</th></tr></thead>'
    const tbody = document.createElement('tbody')
    for (const f of card.files) {
      const tr = document.createElement('tr')
      const tdFile = document.createElement('td')
      const a = document.createElement('a')
      a.className = 'file-link'
      a.href = `/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}/files/${encodeURIComponent(f.fileId)}/download`
      a.textContent = f.filename
      a.target = '_blank'
      a.rel = 'noopener'
      tdFile.appendChild(a)

      const tdRole = document.createElement('td')
      tdRole.textContent = f.role || f.description || ''
      const tdSize = document.createElement('td')
      tdSize.className = 'mono'
      tdSize.textContent = formatBytes(f.bytes)
      const tdSha = document.createElement('td')
      tdSha.className = 'mono'
      tdSha.textContent = f.sha256 ? `${f.sha256.slice(0, 12)}…` : ''

      tr.append(tdFile, tdRole, tdSize, tdSha)
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    tableWrap.appendChild(table)
    box.appendChild(tableWrap)
  }

  if (card.matrix?.columns?.length) {
    const sec = document.createElement('div')
    sec.className = 'card-section'
    const h = document.createElement('h4')
    h.textContent = card.matrix.title
    sec.appendChild(h)

    const tableWrap = document.createElement('div')
    tableWrap.className = 'table-scroll'
    const table = document.createElement('table')
    table.className = 'data-table'
    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    for (const col of card.matrix.columns) {
      const th = document.createElement('th')
      th.textContent = col.label
      headRow.appendChild(th)
    }
    thead.appendChild(headRow)
    table.appendChild(thead)

    const tbody = document.createElement('tbody')
    for (const r of card.matrix.rows || []) {
      const tr = document.createElement('tr')
      for (const col of card.matrix.columns) {
        const td = document.createElement('td')
        const val = r[col.key]
        td.textContent = val === null || val === undefined ? '' : String(val)
        tr.appendChild(td)
      }
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    tableWrap.appendChild(table)
    sec.appendChild(tableWrap)
    box.appendChild(sec)
  }

  if (!isResponded) {
    const actions = document.createElement('div')
    actions.className = 'form-actions'
    actions.style.marginTop = '12px'
    const errEl = document.createElement('p')
    errEl.className = 'error-text hidden'

    const acceptBtn = document.createElement('button')
    acceptBtn.type = 'button'
    acceptBtn.className = 'btn btn-primary'
    acceptBtn.textContent = localizeCardLabel(card.acceptLabel) || '确认验收成稿'

    const toggleReviseBtn = document.createElement('button')
    toggleReviseBtn.type = 'button'
    toggleReviseBtn.className = 'btn btn-secondary'
    toggleReviseBtn.textContent = localizeCardLabel(card.requestChangesLabel) || '提交修改意见'

    // Inline Request Revision Panel
    const revPanel = document.createElement('form')
    revPanel.className = 'revision-panel stack-sm hidden'

    const feePreview = document.createElement('div')
    feePreview.className = 'revision-fee-preview'
    feePreview.textContent =
      revInfo.nextFeeCredits === 0
        ? `本次修改费用：0 积分（免费修改额度内，当前剩余 ${revInfo.remainingFree} 次免费修改）`
        : `本次修改费用：${revInfo.nextFeeCredits} 积分（${formatYuan(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}，提交时先预冻结，发布新版后结算）`
    revPanel.appendChild(feePreview)

    const commentField = document.createElement('label')
    commentField.className = 'field'
    const commentLbl = document.createElement('span')
    commentLbl.innerHTML = '修改意见与具体要求 <strong class="req">*</strong>'
    const commentArea = document.createElement('textarea')
    commentArea.rows = 3
    commentArea.required = true
    commentArea.placeholder = '请明确指出需要修改的章节、数据或增补内容…'
    commentField.append(commentLbl, commentArea)

    const fileField = document.createElement('label')
    fileField.className = 'field'
    const fileLbl = document.createElement('span')
    fileLbl.textContent = '附带参考附件（可选）'
    const fileInput = document.createElement('input')
    fileInput.type = 'file'
    fileInput.multiple = true
    fileField.append(fileLbl, fileInput)

    const revErr = document.createElement('p')
    revErr.className = 'error-text hidden'

    const revActions = document.createElement('div')
    revActions.className = 'form-actions'
    const submitRevBtn = document.createElement('button')
    submitRevBtn.type = 'submit'
    submitRevBtn.className = 'btn btn-primary'
    submitRevBtn.textContent =
      revInfo.nextFeeCredits === 0
        ? '提交免费修改请求'
        : `预冻结 ${revInfo.nextFeeCredits} 积分并提交修改`
    const cancelRevBtn = document.createElement('button')
    cancelRevBtn.type = 'button'
    cancelRevBtn.className = 'btn btn-secondary'
    cancelRevBtn.textContent = '取消'
    revActions.append(submitRevBtn, cancelRevBtn)

    revPanel.append(commentField, fileField, revActions, revErr)

    acceptBtn.addEventListener('click', async () => {
      acceptBtn.disabled = true
      toggleReviseBtn.disabled = true
      errEl.classList.add('hidden')
      try {
        await respondCard(cardId, { action: 'accept' })
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        acceptBtn.disabled = false
        toggleReviseBtn.disabled = false
      }
    })

    toggleReviseBtn.addEventListener('click', () => {
      revPanel.classList.toggle('hidden')
      if (!revPanel.classList.contains('hidden')) {
        commentArea.focus()
      }
    })

    cancelRevBtn.addEventListener('click', () => {
      revPanel.classList.add('hidden')
      revErr.classList.add('hidden')
    })

    revPanel.addEventListener('submit', async (e) => {
      e.preventDefault()
      const comment = commentArea.value.trim()
      if (!comment) {
        revErr.textContent = '请填写具体的修改要求后再提交。'
        revErr.classList.remove('hidden')
        return
      }
      submitRevBtn.disabled = true
      acceptBtn.disabled = true
      revErr.classList.add('hidden')
      try {
        const attachmentFileIds = []
        const picked = Array.from(fileInput.files || [])
        for (const f of picked) {
          const up = await uploadProjectFile(state.activeProjectId, f, `revision/${card.version}`)
          attachmentFileIds.push(up.file.id)
        }
        await respondCard(cardId, {
          action: 'request_changes',
          comment,
          attachmentFileIds: attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
          expectedCredits: revInfo.nextFeeCredits,
          idempotencyKey: generateIdempotencyKey(`rev_${cardId}`),
        })
      } catch (err) {
        revErr.textContent = ''
        if (err.status === 402) {
          revErr.append(document.createTextNode(`积分余额不足：${err.message} `))
          const topupLink = document.createElement('button')
          topupLink.type = 'button'
          topupLink.className = 'link-btn'
          topupLink.textContent = '前往充值'
          topupLink.addEventListener('click', openCreditsModal)
          revErr.appendChild(topupLink)
        } else {
          revErr.textContent = err.message
        }
        revErr.classList.remove('hidden')
        submitRevBtn.disabled = false
        acceptBtn.disabled = false
      }
    })

    actions.append(acceptBtn, toggleReviseBtn)
    box.append(actions, errEl, revPanel)
  }
}

function renderVaultProposal(box, cardId, card, isResponded) {
  const list = document.createElement('div')
  list.className = 'stack-sm'

  const checkboxes = []
  for (const item of card.items || []) {
    const row = document.createElement('label')
    row.className = 'checkbox-row'

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = true
    cb.value = item.proposalItemId
    if (isResponded) cb.disabled = true
    checkboxes.push(cb)

    const body = document.createElement('div')
    const title = document.createElement('div')
    title.style.fontWeight = '600'
    title.textContent = `[${item.category}] ${item.title}`
    body.appendChild(title)

    if (item.summary) {
      const s = document.createElement('div')
      s.className = 'muted small'
      s.textContent = item.summary
      body.appendChild(s)
    }

    const pre = document.createElement('pre')
    pre.className = 'mono small muted'
    pre.style.margin = '4px 0 0'
    pre.textContent = JSON.stringify(item.content)
    body.appendChild(pre)

    row.append(cb, body)
    list.appendChild(row)
  }
  box.appendChild(list)

  if (!isResponded) {
    const actions = document.createElement('div')
    actions.className = 'form-actions'
    actions.style.marginTop = '12px'
    const errEl = document.createElement('p')
    errEl.className = 'error-text hidden'

    const commitBtn = document.createElement('button')
    commitBtn.type = 'button'
    commitBtn.className = 'btn btn-primary'
    commitBtn.textContent = localizeCardLabel(card.approveAllLabel) || '一键写入资料库'
    commitBtn.addEventListener('click', async () => {
      const selected = checkboxes.filter((c) => c.checked).map((c) => c.value)
      if (selected.length === 0) {
        errEl.textContent = '请至少勾选一项，或点击“暂不保存”。'
        errEl.classList.remove('hidden')
        return
      }
      commitBtn.disabled = true
      dismissBtn.disabled = true
      errEl.classList.add('hidden')
      try {
        await respondCard(cardId, { action: 'commit_vault', approvedItemIds: selected })
        await refreshVaultProfiles()
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        commitBtn.disabled = false
        dismissBtn.disabled = false
      }
    })

    const dismissBtn = document.createElement('button')
    dismissBtn.type = 'button'
    dismissBtn.className = 'btn btn-secondary'
    dismissBtn.textContent = localizeCardLabel(card.dismissLabel) || '暂不保存'
    dismissBtn.addEventListener('click', async () => {
      commitBtn.disabled = true
      dismissBtn.disabled = true
      try {
        await respondCard(cardId, { action: 'dismiss' })
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        commitBtn.disabled = false
        dismissBtn.disabled = false
      }
    })

    actions.append(commitBtn, dismissBtn)
    box.append(actions, errEl)
  }
}

async function respondCard(cardId, body) {
  const res = await apiFetch(
    `/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}/cards/${encodeURIComponent(cardId)}/respond`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  if (res.event && !state.events.some((e) => e.seq === res.event.seq)) {
    state.events.push(res.event)
    state.events.sort((a, b) => a.seq - b.seq)
    state.lastSeq = Math.max(state.lastSeq, res.event.seq)
  }
  renderTimeline()
  await refreshActiveProjectMeta()
  return res
}

// ---- Vault Drawer ----------------------------------------------------------------------------------------

async function refreshVaultProfiles() {
  const res = await apiFetch('/api/container/v1/vault/profiles')
  state.vaultProfiles = res.profiles || []
  if (!state.selectedVaultProfileId && state.vaultProfiles.length > 0) {
    state.selectedVaultProfileId = state.vaultProfiles[0].id
  }
  renderVaultDrawer()
}

async function renderVaultDrawer() {
  const select = el('vault-profile-select')
  select.textContent = ''

  if (state.vaultProfiles.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = '（暂无档案）'
    select.appendChild(opt)
  } else {
    for (const prof of state.vaultProfiles) {
      const opt = document.createElement('option')
      opt.value = prof.id
      opt.textContent = `${prof.name} (${prof.profileType})`
      if (prof.id === state.selectedVaultProfileId) opt.selected = true
      select.appendChild(opt)
    }
  }

  const categories = state.definition?.vaultSchema?.categories || []
  const catSel = el('vault-item-category')
  const catInput = el('vault-item-category-text')
  catSel.textContent = ''
  if (categories.length > 0) {
    catSel.classList.remove('hidden')
    catInput.classList.add('hidden')
    for (const c of categories) {
      const opt = document.createElement('option')
      opt.value = c.id
      opt.textContent = c.label
      catSel.appendChild(opt)
    }
  } else {
    catSel.classList.add('hidden')
    catInput.classList.remove('hidden')
  }

  await refreshVaultItems()
}

async function refreshVaultItems() {
  const listEl = el('vault-items-list')
  listEl.textContent = ''
  if (!state.selectedVaultProfileId) {
    const p = document.createElement('div')
    p.className = 'muted small'
    p.textContent = '创建档案后即可沉淀和复用结构化资料条目。'
    listEl.appendChild(p)
    return
  }

  const res = await apiFetch(
    `/api/container/v1/vault/items?profileId=${encodeURIComponent(state.selectedVaultProfileId)}`,
  )
  state.vaultItems = res.items || []
  if (state.vaultItems.length === 0) {
    const p = document.createElement('div')
    p.className = 'muted small'
    p.textContent = '当前档案下暂无条目。'
    listEl.appendChild(p)
    return
  }

  for (const item of state.vaultItems) {
    const card = document.createElement('div')
    card.className = 'vault-item-card'
    const title = document.createElement('div')
    title.style.fontWeight = '600'
    title.textContent = `[${item.category}] ${item.title}`
    card.appendChild(title)
    if (item.summary) {
      const s = document.createElement('div')
      s.className = 'muted small'
      s.textContent = item.summary
      card.appendChild(s)
    }
    const pre = document.createElement('pre')
    pre.textContent = JSON.stringify(item.content, null, 2)
    card.appendChild(pre)
    listEl.appendChild(card)
  }
}

// ---- Composer Attachments & Purge Helper -----------------------------------------------------------------

function renderComposerAttachments() {
  const strip = el('composer-attachments-strip')
  strip.textContent = ''
  if (state.composerPendingFiles.length === 0) {
    strip.classList.add('hidden')
    return
  }
  strip.classList.remove('hidden')
  state.composerPendingFiles.forEach((file, idx) => {
    const chip = document.createElement('span')
    chip.className = 'attachment-chip'
    chip.textContent = `${file.name} (${formatBytes(file.size)})`
    const rm = document.createElement('button')
    rm.type = 'button'
    rm.textContent = '×'
    rm.title = '移除附件'
    rm.addEventListener('click', () => {
      state.composerPendingFiles.splice(idx, 1)
      renderComposerAttachments()
    })
    chip.appendChild(rm)
    strip.appendChild(chip)
  })
}

async function handlePurgeActiveProject() {
  if (!state.activeProjectId) return
  if (
    !window.confirm(
      '确认销毁当前项目沙箱？所有物理文件将被永久删除，时间线内容脱敏，未结算的预冻结积分将自动退回账户。',
    )
  ) {
    return
  }
  try {
    await apiFetch(`/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}/purge`, {
      method: 'DELETE',
    })
    showBanner('项目沙箱已销毁，未结算预冻结积分已退回。', 'ok')
    await openProject(state.activeProjectId)
    await refreshCredits()
    await refreshProjects()
  } catch (err) {
    showBanner(err.message, 'error')
  }
}

// ---- Static Event Listeners ------------------------------------------------------------------------------

function bindStaticListeners() {
  window.addEventListener('resize', () => {
    if (window.innerWidth > 900) {
      el('sidebar').classList.remove('mobile-open')
    }
    syncDefaultInspectorForViewport()
  })

  el('btn-mobile-menu').addEventListener('click', () => {
    const open = !el('sidebar').classList.contains('mobile-open')
    setMobileSidebarOpen(open)
  })

  el('mobile-backdrop').addEventListener('click', () => {
    setMobileSidebarOpen(false)
    if (window.innerWidth <= 1460) {
      state.inspectorPinnedOpen = false
      setInspectorOpen(false)
    }
  })

  el('btn-inspector-toggle').addEventListener('click', () => {
    const nextOpen = el('inspector-pane').classList.contains('hidden')
    state.inspectorPinnedOpen = nextOpen
    setInspectorOpen(nextOpen)
  })

  el('btn-inspector-close').addEventListener('click', () => {
    state.inspectorPinnedOpen = false
    setInspectorOpen(false)
  })

  el('btn-inspector-ledger').addEventListener('click', openCreditsModal)
  el('btn-inspector-purge').addEventListener('click', () => void handlePurgeActiveProject())

  // Local account auth tabs
  el('tab-local-login').addEventListener('click', () => {
    el('tab-local-login').classList.add('active')
    el('tab-local-register').classList.remove('active')
    el('local-login-form').classList.remove('hidden')
    el('local-register-form').classList.add('hidden')
    el('auth-error').classList.add('hidden')
  })

  el('tab-local-register').addEventListener('click', () => {
    el('tab-local-register').classList.add('active')
    el('tab-local-login').classList.remove('active')
    el('local-register-form').classList.remove('hidden')
    el('local-login-form').classList.add('hidden')
    el('auth-error').classList.add('hidden')
  })

  el('local-login-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('auth-error')
    errEl.classList.add('hidden')
    try {
      await apiFetch('/api/container/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: el('local-login-username').value.trim(),
          password: el('local-login-password').value,
        }),
      })
      el('local-login-password').value = ''
      await refreshSession()
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
    }
  })

  el('local-register-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('auth-error')
    errEl.classList.add('hidden')
    try {
      await apiFetch('/api/container/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: el('local-reg-username').value.trim(),
          name: el('local-reg-name').value.trim() || undefined,
          password: el('local-reg-password').value,
        }),
      })
      el('local-reg-password').value = ''
      await refreshSession()
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
    }
  })

  el('dev-signin-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('auth-error')
    errEl.classList.add('hidden')
    try {
      await apiFetch('/api/container/v1/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: el('dev-subject-input').value.trim(),
          name: el('dev-name-input').value.trim() || undefined,
        }),
      })
      await refreshSession()
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
    }
  })

  el('dev-switch-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    await apiFetch('/api/container/v1/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: el('dev-switch-subject').value.trim(),
        name: el('dev-switch-name').value.trim() || undefined,
      }),
    })
    el('dev-switch-modal').classList.add('hidden')
    state.activeProjectId = null
    state.selectedVaultProfileId = ''
    await refreshSession()
  })

  el('btn-switch-cancel').addEventListener('click', () => {
    el('dev-switch-modal').classList.add('hidden')
  })

  // Credits modal triggers
  el('credit-summary').addEventListener('click', openCreditsModal)
  el('btn-rail-credits').addEventListener('click', () => {
    setMobileSidebarOpen(false)
    openCreditsModal()
  })
  el('btn-empty-credits').addEventListener('click', openCreditsModal)
  el('btn-credits-close').addEventListener('click', () => {
    el('credits-modal').classList.add('hidden')
  })

  el('epay-topup-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('epay-error')
    const btn = el('btn-epay-submit')
    errEl.classList.add('hidden')
    btn.disabled = true
    try {
      const amountYuan = Number(el('epay-amount-yuan').value)
      const paymentType = el('epay-payment-type').value
      const res = await apiFetch('/api/container/v1/credits/topup-orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amountYuan,
          paymentType,
          idempotencyKey: generateIdempotencyKey('epay_order'),
        }),
      })
      if (!isSafeRedirectUrl(res.checkoutUrl)) {
        throw new Error('支付网关返回了无效的跳转地址')
      }
      window.location.assign(res.checkoutUrl)
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      btn.disabled = false
    }
  })

  el('dev-topup-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('dev-topup-error')
    const btn = el('btn-dev-topup')
    errEl.classList.add('hidden')
    btn.disabled = true
    try {
      const amountCredits = Number(el('dev-topup-amount').value)
      await apiFetch('/api/container/v1/credits/topup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amountCredits,
          reason: 'Dev instant self top-up',
          idempotencyKey: generateIdempotencyKey('dev_topup'),
        }),
      })
      await refreshCredits()
      renderCreditsModalContent()
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
    } finally {
      btn.disabled = false
    }
  })

  const openNewProject = () => {
    setMobileSidebarOpen(false)
    state.activeProjectId = null
    renderProjectList()
    renderIntakeForm()
    renderOutcomeFeeSummary(el('intake-fee-preview'))
    showView('new')
  }
  el('btn-new-project').addEventListener('click', openNewProject)
  el('btn-empty-new').addEventListener('click', openNewProject)

  el('new-project-form').addEventListener('submit', (e) => void handleCreateProject(e))

  el('intake-generic-files').addEventListener('change', (e) => {
    const names = Array.from(e.target.files || []).map((f) => `${f.name} (${formatBytes(f.size)})`)
    el('intake-file-preview').textContent = names.join('，')
  })

  el('chat-file-input').addEventListener('change', (e) => {
    const picked = Array.from(e.target.files || [])
    e.target.value = ''
    if (picked.length > 0) {
      state.composerPendingFiles.push(...picked)
      renderComposerAttachments()
    }
  })

  el('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const input = el('chat-input')
    const body = input.value.trim()
    if ((!body && state.composerPendingFiles.length === 0) || !state.activeProjectId) return

    const sendBtn = el('btn-chat-send')
    sendBtn.disabled = true
    try {
      const attachments = []
      const pending = [...state.composerPendingFiles]
      for (const f of pending) {
        const up = await uploadProjectFile(state.activeProjectId, f, null)
        attachments.push({
          fileId: up.file.id,
          filename: up.file.filename,
          mimeType: up.file.mimeType,
          bytes: up.file.bytes,
        })
      }

      const finalBody = body || `已上传 ${attachments.length} 个参考附件。`
      input.value = ''
      state.composerPendingFiles = []
      renderComposerAttachments()

      const res = await apiFetch(
        `/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: finalBody, format: 'plain', attachments }),
        },
      )
      if (res.event && !state.events.some((ev) => ev.seq === res.event.seq)) {
        state.events.push(res.event)
        state.events.sort((a, b) => a.seq - b.seq)
        state.lastSeq = Math.max(state.lastSeq, res.event.seq)
        renderTimeline()
      }
      await refreshActiveProjectMeta()
    } catch (err) {
      showBanner(err.message, 'error')
    } finally {
      sendBtn.disabled = false
    }
  })

  el('workroom-file-input').addEventListener('change', async (e) => {
    if (!state.activeProjectId) return
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    for (const f of files) {
      try {
        await uploadProjectFile(state.activeProjectId, f, null)
      } catch (err) {
        showBanner(err.message, 'error')
      }
    }
    await refreshActiveProjectMeta()
  })

  el('btn-purge-project').addEventListener('click', () => void handlePurgeActiveProject())

  el('btn-vault-toggle').addEventListener('click', () => {
    el('vault-drawer').classList.toggle('hidden')
    if (!el('vault-drawer').classList.contains('hidden')) {
      void refreshVaultProfiles()
    }
  })
  el('btn-vault-close').addEventListener('click', () => {
    el('vault-drawer').classList.add('hidden')
  })

  el('vault-profile-select').addEventListener('change', (e) => {
    state.selectedVaultProfileId = e.target.value
    void refreshVaultItems()
  })

  el('vault-create-profile-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const nameInput = el('vault-new-profile-name')
    const name = nameInput.value.trim()
    if (!name) return
    const profileType = state.definition?.vaultSchema?.profileType || 'default'
    const res = await apiFetch('/api/container/v1/vault/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, profileType }),
    })
    nameInput.value = ''
    state.selectedVaultProfileId = res.profile.id
    await refreshVaultProfiles()
    renderIntakeForm()
  })

  el('vault-create-item-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('vault-error')
    errEl.classList.add('hidden')
    try {
      const hasCats = (state.definition?.vaultSchema?.categories || []).length > 0
      const category = hasCats
        ? el('vault-item-category').value
        : el('vault-item-category-text').value.trim() || 'general'
      const title = el('vault-item-title').value.trim()
      const summary = el('vault-item-summary').value.trim() || undefined
      const content = JSON.parse(el('vault-item-content').value.trim() || '{}')
      await apiFetch('/api/container/v1/vault/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileId: state.selectedVaultProfileId || undefined,
          category,
          title,
          summary,
          content,
        }),
      })
      el('vault-item-title').value = ''
      el('vault-item-summary').value = ''
      el('vault-item-content').value = '{}'
      await refreshVaultProfiles()
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
    }
  })
}

init().catch((err) => {
  document.body.textContent = `Failed to initialize container UI: ${err.message}`
})

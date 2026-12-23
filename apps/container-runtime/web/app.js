// Decoupled, declarative Business Container Web UI.
// Communicates strictly over HTTP/SSE with /api/container/v1/* and renders 100% from /api/container/v1/definition.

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
}

const el = (id) => document.getElementById(id)

function formatYuan(credits, creditsPerYuan = 100) {
  const yuan = (Number(credits || 0) / Number(creditsPerYuan || 100)).toFixed(2)
  return `¥${yuan}`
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

function showBanner(message, isError = false) {
  const banner = el('workroom-banner')
  if (!message) {
    banner.classList.add('hidden')
    banner.textContent = ''
    return
  }
  banner.textContent = message
  banner.classList.toggle('error', isError)
  banner.classList.remove('hidden')
}

// ---- Initialization & Branding ---------------------------------------------------------------------------

async function init() {
  bindStaticListeners()
  const defRes = await apiFetch('/api/container/v1/definition')
  state.definition = defRes.container
  applyBranding(state.definition)
  await refreshSession()
}

function applyBranding(def) {
  const title = def.branding?.title || def.name || 'Business Container'
  document.title = title
  if (def.branding?.locale) {
    document.documentElement.lang = def.branding.locale
  }
  if (def.branding?.accentColor) {
    document.documentElement.style.setProperty('--accent', def.branding.accentColor)
  }
  el('brand-title').textContent = title
  el('brand-subtitle').textContent = def.branding?.subtitle || ''
  el('auth-welcome').textContent = def.branding?.welcomeCopy || def.description || ''
  el('intake-welcome').textContent = def.branding?.welcomeCopy || def.description || ''

  const vaultLabel = def.vaultSchema?.profileLabel || def.intake?.vaultMount?.label || 'Vault'
  el('btn-vault-toggle').textContent = vaultLabel
  el('vault-drawer-title').textContent = vaultLabel
}

async function refreshSession() {
  state.me = await apiFetch('/api/container/v1/me')
  renderIdentityControls()

  if (!state.me.authenticated) {
    closeEventStream()
    el('workspace').classList.add('hidden')
    el('credit-summary').classList.add('hidden')
    el('btn-vault-toggle').classList.add('hidden')
    el('auth-gate').classList.remove('hidden')

    if (state.me.authMode === 'dev_header') {
      el('auth-dev-panel').classList.remove('hidden')
      el('auth-oidc-panel').classList.add('hidden')
    } else {
      el('auth-dev-panel').classList.add('hidden')
      el('auth-oidc-panel').classList.remove('hidden')
      if (
        typeof state.me.oidcLoginUrl === 'string' &&
        ((state.me.oidcLoginUrl.startsWith('/') && !state.me.oidcLoginUrl.startsWith('//')) ||
          state.me.oidcLoginUrl.startsWith('https://'))
      ) {
        el('oidc-login-link').setAttribute('href', state.me.oidcLoginUrl)
      }
    }
    return
  }

  el('auth-gate').classList.add('hidden')
  el('workspace').classList.remove('hidden')
  el('credit-summary').classList.remove('hidden')
  el('btn-vault-toggle').classList.remove('hidden')

  await Promise.all([refreshCredits(), refreshProjects(), refreshVaultProfiles()])
  renderIntakeForm()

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
    switchBtn.textContent = 'Switch'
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
  logoutBtn.textContent = 'Sign Out'
  logoutBtn.addEventListener('click', async () => {
    await apiFetch('/api/container/v1/auth/logout', { method: 'POST' })
    state.activeProjectId = null
    await refreshSession()
  })
  container.appendChild(logoutBtn)
}

async function refreshCredits() {
  state.credits = await apiFetch('/api/container/v1/credits')
  const acc = state.credits.account
  const cpy = acc.creditsPerYuan || 100
  const heldPart =
    acc.heldCredits > 0 ? ` | Held: ${acc.heldCredits} (${formatYuan(acc.heldCredits, cpy)})` : ''
  el('credit-summary').textContent = `Balance: ${acc.balanceCredits} 积分 (${formatYuan(acc.balanceCredits, cpy)})${heldPart}`
}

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
    empty.className = 'muted small'
    empty.style.padding = '12px'
    empty.textContent = 'No projects yet.'
    list.appendChild(empty)
    return
  }

  for (const proj of state.projects) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `project-item${proj.id === state.activeProjectId ? ' active' : ''}`
    btn.addEventListener('click', () => void openProject(proj.id))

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
  if (name !== 'workroom') {
    closeEventStream()
  }
}

// ---- Declarative New Project Panel -----------------------------------------------------------------------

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
      blank.textContent = '-- Select --'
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
    } else if (field.type === 'file_upload') {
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
    label.textContent = vaultMount.label || 'Mount Vault Profile'
    const select = document.createElement('select')
    select.id = 'intake-vault-profile'
    if (vaultMount.required) select.required = true

    const noneOpt = document.createElement('option')
    noneOpt.value = ''
    noneOpt.textContent = vaultMount.required ? '-- Select profile --' : '-- None --'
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
  statusEl.textContent = 'Creating project...'
  submitBtn.disabled = true

  try {
    const title = el('project-title-input').value.trim()
    const intakeData = {}
    const filesToUpload = []

    const fieldEls = el('intake-fields-container').querySelectorAll('[data-intake-field-id]')
    for (const input of fieldEls) {
      const id = input.dataset.intakeFieldId
      const type = input.dataset.intakeFieldType
      if (type === 'file_upload') {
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
      statusEl.textContent = `Uploading file ${i + 1} / ${filesToUpload.length}...`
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
  const relPath = prefix ? `${prefix}/${safeName}` : safeName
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

// ---- Live Project Workroom & SSE -------------------------------------------------------------------------

async function openProject(projectId) {
  closeEventStream()
  state.activeProjectId = projectId
  showBanner('')
  renderProjectList()
  showView('workroom')

  const detail = await apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}`)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  state.events = detail.events || []
  state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), 0)

  renderWorkroomHeader()
  renderTimeline()
  connectEventStream(projectId, state.lastSeq)
}

async function refreshActiveProjectMeta() {
  if (!state.activeProjectId) return
  const detail = await apiFetch(`/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}`)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  renderWorkroomHeader()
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
  const parts = [`ID: ${proj.id}`, `Status: ${proj.status}`]
  if (proj.claimedBy) parts.push(`Agent: ${proj.claimedBy}`)
  if (proj.activeHoldId) parts.push(`Active Hold: ${proj.activeHoldId}`)
  el('workroom-meta').textContent = parts.join(' | ')

  // Stages bar from definition.stages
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
      item.textContent = stage.label
      if (stage.description) item.title = stage.description
      stagesEl.appendChild(item)
    })
  } else {
    stagesEl.classList.add('hidden')
  }

  // Files strip
  const filesEl = el('workroom-files')
  filesEl.textContent = ''
  if (state.activeFiles.length > 0) {
    filesEl.classList.remove('hidden')
    const label = document.createElement('span')
    label.className = 'muted'
    label.textContent = 'Files:'
    filesEl.appendChild(label)

    for (const f of state.activeFiles) {
      const a = document.createElement('a')
      a.className = 'file-link'
      a.href = `/api/container/v1/projects/${encodeURIComponent(proj.id)}/files/${encodeURIComponent(f.id)}/download`
      a.textContent = `${f.area}/${f.filename} (${formatBytes(f.bytes)})`
      a.target = '_blank'
      a.rel = 'noopener'
      filesEl.appendChild(a)
    }
  } else {
    filesEl.classList.add('hidden')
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
    empty.textContent = 'No events yet. Waiting for updates or send a message below.'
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
      row.appendChild(bubble)
    } else if (payload.kind === 'milestone') {
      const line = document.createElement('div')
      line.className = 'milestone-line'
      const pct = typeof payload.progress === 'number' ? ` (${payload.progress}%)` : ''
      const summary = payload.summary ? ` — ${payload.summary}` : ''
      line.textContent = `[${payload.status}] ${payload.label}${pct}${summary}`
      row.appendChild(line)
    } else if (payload.kind === 'card_response') {
      const box = document.createElement('div')
      box.className = 'card-response-box'
      const details = [`Card ${payload.cardId} (${payload.cardType}) -> ${payload.action}`]
      if (payload.comment) details.push(`Comment: ${payload.comment}`)
      if (payload.creditHoldId) details.push(`Credit Hold: ${payload.creditHoldId}`)
      if (payload.vaultCommitIds?.length) details.push(`Saved to Vault: ${payload.vaultCommitIds.length} item(s)`)
      if (payload.values && Object.keys(payload.values).length > 0) {
        details.push(`Values: ${JSON.stringify(payload.values)}`)
      }
      box.textContent = details.join(' | ')
      row.appendChild(box)
    } else if (payload.kind === 'card') {
      const isResponded = payload.status !== 'open' || respondedCardIds.has(payload.cardId)
      row.appendChild(renderCard(payload.cardId, payload.card, isResponded))
    }

    timeline.appendChild(row)
  }

  timeline.scrollTop = timeline.scrollHeight
}

// ---- Generic Interactive Card Renderers (All 5 Protocol Card Types) --------------------------------------

function renderCard(cardId, card, isResponded) {
  const box = document.createElement('div')
  box.className = 'card-box'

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

  if (card.type === 'analysis_report') {
    renderAnalysisReport(box, card)
  } else if (card.type === 'clarification_form') {
    renderClarificationForm(box, cardId, card, isResponded)
  } else if (card.type === 'approval_gate') {
    renderApprovalGate(box, cardId, card, isResponded)
  } else if (card.type === 'deliverable_bundle') {
    renderDeliverableBundle(box, cardId, card, isResponded)
  } else if (card.type === 'vault_proposal') {
    renderVaultProposal(box, cardId, card, isResponded)
  }

  if (isResponded && card.type !== 'analysis_report') {
    const note = document.createElement('div')
    note.className = 'card-responded-note'
    note.textContent = 'Status: responded'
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
      div.appendChild(table)
    }
    box.appendChild(div)
  }

  if (card.risks?.length) {
    const div = document.createElement('div')
    div.className = 'card-section'
    const h = document.createElement('h4')
    h.textContent = 'Risks'
    div.appendChild(h)
    const ul = document.createElement('ul')
    for (const r of card.risks) {
      const li = document.createElement('li')
      li.textContent = `[${r.level}] ${r.title}: ${r.detail}${r.mitigation ? ` (Mitigation: ${r.mitigation})` : ''}`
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
        opt.textContent = '-- Select --'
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
    btn.textContent = card.submitLabel || 'Submit'
    form.append(btn, errEl)

    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      btn.disabled = true
      errEl.classList.add('hidden')
      try {
        const values = {}
        for (const input of form.querySelectorAll('[data-card-field-id]')) {
          const id = input.dataset.cardFieldId
          const type = input.dataset.cardFieldType
          if (type === 'boolean') values[id] = input.checked
          else if (type === 'multiselect') values[id] = Array.from(input.selectedOptions).map((o) => o.value)
          else if (type === 'number') values[id] = input.value === '' ? null : Number(input.value)
          else values[id] = input.value
        }
        await respondCard(cardId, { action: 'submit', values })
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
      li.textContent = `${item.included === false ? '[Excluded] ' : ''}${item.label}${item.detail ? ` — ${item.detail}` : ''}`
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
    total.textContent = `Quote: ${card.quote.credits} 积分 (${formatYuan(card.quote.credits, cpy)})${card.requireCreditHold ? ' · Escrow Hold Required' : ''}`
    qBox.appendChild(total)

    if (card.quote.breakdown?.length) {
      const ul = document.createElement('ul')
      ul.className = 'small'
      for (const b of card.quote.breakdown) {
        const li = document.createElement('li')
        li.textContent = `${b.label}: ${b.credits} 积分 (${formatYuan(b.credits, cpy)})${b.note ? ` — ${b.note}` : ''}`
        ul.appendChild(li)
      }
      qBox.appendChild(ul)
    }
    if (card.quote.note) {
      const note = document.createElement('div')
      note.className = 'muted small'
      note.textContent = card.quote.note
      qBox.appendChild(note)
    }
    box.appendChild(qBox)
  }

  if (!isResponded) {
    const commentInput = document.createElement('input')
    commentInput.type = 'text'
    commentInput.placeholder = 'Optional comment...'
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
          errEl.textContent = err.status === 402 ? `Insufficient credits (402): ${err.message}` : err.message
          errEl.classList.remove('hidden')
          for (const b of actions.querySelectorAll('button')) b.disabled = false
        }
      })
      return btn
    }

    actions.append(
      makeBtn(card.approveLabel || 'Approve & Continue', 'approve', 'btn-primary'),
      makeBtn(card.reviseLabel || 'Request Revision', 'request_revision', 'btn-secondary'),
      makeBtn(card.rejectLabel || 'Cancel', 'reject', 'btn-danger'),
    )
    box.append(commentInput, actions, errEl)
  }
}

function renderDeliverableBundle(box, cardId, card, isResponded) {
  const versionMeta = document.createElement('div')
  versionMeta.className = 'muted small mono'
  versionMeta.style.marginBottom = '8px'
  const parts = [`Version: ${card.version}`]
  if (typeof card.settledCredits === 'number') {
    parts.push(`Settled: ${card.settledCredits} 积分 (${formatYuan(card.settledCredits)})`)
  }
  versionMeta.textContent = parts.join(' | ')
  box.appendChild(versionMeta)

  if (card.files?.length) {
    const table = document.createElement('table')
    table.className = 'data-table'
    table.innerHTML = '<thead><tr><th>File</th><th>Role</th><th>Size</th><th>SHA-256</th></tr></thead>'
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
      tdSha.textContent = f.sha256 ? `${f.sha256.slice(0, 12)}...` : ''

      tr.append(tdFile, tdRole, tdSize, tdSha)
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    box.appendChild(table)
  }

  if (card.matrix?.columns?.length) {
    const sec = document.createElement('div')
    sec.className = 'card-section'
    const h = document.createElement('h4')
    h.textContent = card.matrix.title
    sec.appendChild(h)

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
    sec.appendChild(table)
    box.appendChild(sec)
  }

  if (!isResponded) {
    const actions = document.createElement('div')
    actions.className = 'form-actions'
    actions.style.marginTop = '12px'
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
          await respondCard(cardId, { action })
        } catch (err) {
          errEl.textContent = err.message
          errEl.classList.remove('hidden')
          for (const b of actions.querySelectorAll('button')) b.disabled = false
        }
      })
      return btn
    }

    actions.append(
      makeBtn(card.acceptLabel || 'Accept Deliverables', 'accept', 'btn-primary'),
      makeBtn(card.requestChangesLabel || 'Request Changes', 'request_changes', 'btn-secondary'),
    )
    box.append(actions, errEl)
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
    commitBtn.textContent = card.approveAllLabel || 'Save Selected to Vault'
    commitBtn.addEventListener('click', async () => {
      const selected = checkboxes.filter((c) => c.checked).map((c) => c.value)
      if (selected.length === 0) {
        errEl.textContent = 'Select at least one item or click Skip.'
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
    dismissBtn.textContent = card.dismissLabel || 'Skip'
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
    opt.textContent = '(No profiles yet)'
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

  // Category select from definition.vaultSchema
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
    p.textContent = 'Create a profile to store reusable items.'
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
    p.textContent = 'No items in this profile yet.'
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

// ---- Event Listeners -------------------------------------------------------------------------------------

function bindStaticListeners() {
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

  const openNewProject = () => {
    state.activeProjectId = null
    renderProjectList()
    renderIntakeForm()
    showView('new')
  }
  el('btn-new-project').addEventListener('click', openNewProject)
  el('btn-empty-new').addEventListener('click', openNewProject)

  el('new-project-form').addEventListener('submit', (e) => void handleCreateProject(e))

  el('intake-generic-files').addEventListener('change', (e) => {
    const names = Array.from(e.target.files || []).map((f) => `${f.name} (${formatBytes(f.size)})`)
    el('intake-file-preview').textContent = names.join(', ')
  })

  el('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const input = el('chat-input')
    const body = input.value.trim()
    if (!body || !state.activeProjectId) return
    input.value = ''
    try {
      const res = await apiFetch(
        `/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body, format: 'plain' }),
        },
      )
      if (res.event && !state.events.some((ev) => ev.seq === res.event.seq)) {
        state.events.push(res.event)
        state.events.sort((a, b) => a.seq - b.seq)
        state.lastSeq = Math.max(state.lastSeq, res.event.seq)
        renderTimeline()
      }
    } catch (err) {
      showBanner(err.message, true)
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
        showBanner(err.message, true)
      }
    }
    await refreshActiveProjectMeta()
  })

  el('btn-purge-project').addEventListener('click', async () => {
    if (!state.activeProjectId) return
    if (!window.confirm('Purge this project? All files will be permanently deleted, payloads redacted, and active holds released.')) {
      return
    }
    try {
      await apiFetch(`/api/container/v1/projects/${encodeURIComponent(state.activeProjectId)}/purge`, {
        method: 'DELETE',
      })
      showBanner('Project purged.')
      await openProject(state.activeProjectId)
      await refreshCredits()
      await refreshProjects()
    } catch (err) {
      showBanner(err.message, true)
    }
  })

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

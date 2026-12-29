// Secondary drawer: Project Switcher (My Projects + Operator Customer Inbox + Search/Status Filters).

import {
  deriveProjectStatusLabel,
  formatFullTime,
  isBillingEnabled,
  state,
} from '../state.js'
import { isMiniprogramDevopsMode, openPlatformFeedbackModal } from '../viewers/ops-canvas/miniprogram-ops-panel.js'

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
  const isSelfServiceDevops = isMiniprogramDevopsMode(definition)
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
  } else {
    if (isSelfServiceDevops && typeof onNewBlankProject === 'function') {
      const newBtn = document.createElement('button')
      newBtn.type = 'button'
      newBtn.id = 'btn-drawer-new-project'
      newBtn.className = 'btn btn-primary btn-touch full-width'
      newBtn.textContent = '+ 新建项目'
      newBtn.addEventListener('click', () => onNewBlankProject?.())
      actions.appendChild(newBtn)
    }
    if (typeof onRefreshProjects === 'function') {
      const refreshBtn = document.createElement('button')
      refreshBtn.type = 'button'
      refreshBtn.className = 'btn btn-secondary btn-touch full-width'
      refreshBtn.textContent = isSelfServiceDevops ? '刷新项目列表' : '刷新工单队列'
      refreshBtn.addEventListener('click', () => onRefreshProjects?.())
      actions.appendChild(refreshBtn)
    }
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

  if (effectiveTab !== 'inbox' && isSelfServiceDevops) {
    const fbBtn = document.createElement('button')
    fbBtn.type = 'button'
    fbBtn.id = 'btn-drawer-platform-feedback'
    fbBtn.className = 'btn btn-ghost btn-touch full-width'
    fbBtn.dataset.testid = 'btn-platform-feedback'
    fbBtn.textContent = '平台联络与反馈'
    fbBtn.addEventListener('click', () => openPlatformFeedbackModal('projects_drawer'))
    actions.appendChild(fbBtn)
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
          : isSelfServiceDevops
            ? '还没有项目，点击上方「+ 新建项目」即可开始多端研发或服务器运维。'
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

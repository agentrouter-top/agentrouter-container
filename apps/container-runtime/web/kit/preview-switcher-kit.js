// Reusable, Recipe-Agnostic Multi-Project Preview Switcher Kit.
// Decouples persistent Chief Agent conversation (`chatProjectId`) from right-hand Canvas preview
// (`previewProjectId`), handles Active Project Quota / Archive UX, and automatic `(projectId, moduleId)`
// context tagging. Re-exports Master Document renderer helpers for single-import ergonomics.
// Strictly createElement + textContent ONLY (ZERO innerHTML).

import { deriveProjectQuotaSummary, deriveProjectStatusLabel } from '../modules/state.js'
export {
  appendSafeInlineMarkdown,
  buildMasterDocDisplayModel,
  mountLinkedMasterDocView,
  normalizeHeadingForMatch,
  renderSafeMarkdownBlocks,
  resolveMasterDocModuleForHeading,
} from './master-doc-renderer.js'

const MAX_TAB_TITLE_LEN = 16
export const MAX_VISIBLE_PROJECT_TABS = 4

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

export function truncateTabTitle(title, maxLen = MAX_TAB_TITLE_LEN) {
  const clean = String(title || '未命名工程').trim() || '未命名工程'
  const chars = Array.from(clean)
  if (chars.length <= maxLen) return clean
  return `${chars.slice(0, Math.max(4, maxLen - 1)).join('')}…`
}

export function isActiveProjectLimitError(err) {
  if (!err) return false
  const code = String(err.code || err.error || '').trim()
  if (code === 'active_project_limit_reached') return true
  if (Number(err.status) === 403 && String(err.message || '').includes('active_project_limit_reached')) {
    return true
  }
  return false
}

export function extractProjectLimitInfo(err, fallbackQuota = null) {
  const details = err?.details && typeof err.details === 'object' ? err.details : {}
  const activeCount = Number(
    err?.activeCount ?? details.activeCount ?? fallbackQuota?.activeCount ?? 0,
  )
  const archivedCount = Number(
    err?.archivedCount ?? details.archivedCount ?? fallbackQuota?.archivedCount ?? 0,
  )
  const maxActiveProjects = Number(
    err?.maxActiveProjects ?? details.maxActiveProjects ?? fallbackQuota?.maxActiveProjects ?? 0,
  )
  return {
    activeCount: Number.isFinite(activeCount) ? Math.max(0, activeCount) : 0,
    archivedCount: Number.isFinite(archivedCount) ? Math.max(0, archivedCount) : 0,
    maxActiveProjects: Number.isFinite(maxActiveProjects) ? Math.max(0, maxActiveProjects) : 0,
    message:
      typeof err?.message === 'string' && err.message && !err.message.startsWith('请求失败')
        ? err.message
        : '',
  }
}

/**
 * Pure selector deriving preview tabs, archived list, and quota pill state.
 */
export function selectPreviewProjects({
  projects = [],
  projectQuota = null,
  previewProjectId = null,
  chatProjectId = null,
  showArchived = false,
  updatedProjectIds = {},
  maxVisibleTabs = MAX_VISIBLE_PROJECT_TABS,
} = {}) {
  const nonPurged = (Array.isArray(projects) ? projects : []).filter((p) => p && p.id && !p.purgedAt)
  const activeRaw = nonPurged.filter((p) => !p.archivedAt)
  const archivedRaw = nonPurged.filter((p) => Boolean(p.archivedAt))

  const quota = deriveProjectQuotaSummary(nonPurged, projectQuota)
  const showQuotaPill = !quota.exempt && quota.maxActiveProjects > 0
  const isAtLimit = quota.isLimitReached
  const quotaText = showQuotaPill ? `活跃工程 ${quota.activeCount}/${quota.maxActiveProjects}` : ''

  const toTabItem = (p) => ({
    id: p.id,
    title: String(p.title || '未命名工程'),
    truncatedTitle: truncateTabTitle(p.title),
    isPreviewActive: p.id === previewProjectId,
    isChatAnchor: p.id === chatProjectId,
    isArchived: Boolean(p.archivedAt),
    hasFreshUpdate: Boolean(updatedProjectIds?.[p.id]) && p.id !== previewProjectId,
    status: p.status || 'open',
    statusLabel: deriveProjectStatusLabel(p),
    updatedAt: p.updatedAt || p.createdAt || '',
    project: p,
  })

  const activeTabs = activeRaw.map(toTabItem)
  const archivedTabs = archivedRaw.map(toTabItem)
  const currentPreviewItem =
    activeTabs.find((t) => t.id === previewProjectId) ||
    archivedTabs.find((t) => t.id === previewProjectId) ||
    null

  const cap = Math.max(1, Number(maxVisibleTabs) || MAX_VISIBLE_PROJECT_TABS)
  let visibleActiveTabs = activeTabs.slice(0, cap)
  if (
    activeTabs.length > cap &&
    currentPreviewItem &&
    !currentPreviewItem.isArchived &&
    !visibleActiveTabs.some((t) => t.id === currentPreviewItem.id)
  ) {
    visibleActiveTabs = [...activeTabs.slice(0, cap - 1), currentPreviewItem]
  }
  const visibleIdSet = new Set(visibleActiveTabs.map((t) => t.id))
  const overflowActiveTabs = activeTabs.filter((t) => !visibleIdSet.has(t.id))
  const hasOverflowTabs = overflowActiveTabs.length > 0

  const canArchiveCurrent = Boolean(currentPreviewItem && !currentPreviewItem.isArchived)

  const archiveCandidates = [...activeTabs].sort((a, b) => {
    const score = (item) => {
      if (item.status === 'completed') return 0
      if (item.status === 'delivered') return 1
      if (!item.isChatAnchor) return 2
      return 3
    }
    return score(a) - score(b)
  })

  return {
    activeTabs,
    visibleActiveTabs,
    overflowActiveTabs,
    hasOverflowTabs,
    archivedTabs,
    currentPreviewItem,
    canArchiveCurrent,
    archiveCandidates,
    showArchived: Boolean(showArchived),
    isDetachedPreview: Boolean(previewProjectId && chatProjectId && previewProjectId !== chatProjectId),
    quota: {
      ...quota,
      showQuotaPill,
      isAtLimit,
      quotaText,
    },
  }
}

/**
 * Pure helper building structured context metadata for outgoing chat messages and annotations.
 */
export function buildPreviewContextPayload({
  previewProjectId = null,
  previewProjectTitle = '',
  moduleId = null,
  modulePath = '',
  sectionTitle = '',
  fileId = null,
  filename = '',
  chatProjectId = null,
} = {}) {
  const cleanPreviewId = previewProjectId ? String(previewProjectId).trim() : ''
  const cleanModuleId = moduleId ? String(moduleId).trim() : ''
  const cleanModulePath = modulePath ? String(modulePath).trim() : ''
  const cleanSection = sectionTitle ? String(sectionTitle).trim() : ''
  const cleanTitle = previewProjectTitle ? String(previewProjectTitle).trim() : ''
  const payload = {}
  if (cleanPreviewId) payload.previewProjectId = cleanPreviewId
  if (cleanModuleId) payload.moduleId = cleanModuleId
  if (cleanModulePath) payload.modulePath = cleanModulePath
  if (cleanSection) payload.sectionTitle = cleanSection
  if (cleanTitle) payload.previewProjectTitle = cleanTitle
  if (fileId) payload.fileId = String(fileId)
  if (filename) payload.filename = String(filename)
  if (chatProjectId && cleanPreviewId && chatProjectId !== cleanPreviewId) {
    payload.chatProjectId = String(chatProjectId)
    payload.isCrossProject = true
  }
  return payload
}

/**
 * Browser-tab-style Multi-Project Preview Strip (`#canvas-project-tabs`).
 * Strictly createElement + textContent (ZERO innerHTML).
 */
export function renderProjectPreviewStrip(
  containerEl,
  {
    projects = [],
    projectQuota = null,
    previewProjectId = null,
    chatProjectId = null,
    showArchived = false,
    updatedProjectIds = {},
    limitError = null,
    canUpgradePlan = false,
    visible = true,
    maxVisibleTabs = MAX_VISIBLE_PROJECT_TABS,
    onSelectPreviewProject,
    onNewProject,
    onArchiveProject,
    onUnarchiveProject,
    onToggleShowArchived,
    onUpgradePlan,
    onDismissLimitError,
  } = {},
) {
  if (!containerEl) return null
  if (typeof containerEl.__previewPopoverCleanup === 'function') {
    containerEl.__previewPopoverCleanup()
    containerEl.__previewPopoverCleanup = null
  }
  const model = selectPreviewProjects({
    projects,
    projectQuota,
    previewProjectId,
    chatProjectId,
    showArchived,
    updatedProjectIds,
    maxVisibleTabs,
  })

  const hasNothingToSwitch =
    model.activeTabs.length <= 1 &&
    model.archivedTabs.length === 0 &&
    !limitError &&
    !model.quota.showQuotaPill

  if (!visible || hasNothingToSwitch) {
    containerEl.classList.add('hidden')
    containerEl.replaceChildren()
    return model
  }

  containerEl.classList.remove('hidden')
  containerEl.replaceChildren()

  const mainRow = makeEl('div', 'preview-tabs-bar')
  const rail = makeEl('div', 'preview-tabs-rail')
  rail.setAttribute('role', 'tablist')
  rail.setAttribute('aria-label', '工程预览标签栏')

  for (const item of model.visibleActiveTabs) {
    const tab = makeEl(
      'button',
      `preview-project-tab${item.isPreviewActive ? ' is-active' : ''}${
        item.isChatAnchor ? ' is-chat-anchor' : ''
      }${item.hasFreshUpdate ? ' has-update' : ''}`,
    )
    tab.type = 'button'
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-selected', String(item.isPreviewActive))
    tab.dataset.projectId = item.id
    tab.title = item.isChatAnchor
      ? `${item.title}（当前主对话工程）`
      : `切换预览：${item.title}（不中断左侧对话）`

    const dot = makeEl('span', `preview-tab-dot${item.hasFreshUpdate ? ' is-updated' : ''}`)
    dot.setAttribute('aria-hidden', 'true')
    tab.append(dot, makeEl('span', 'preview-tab-title', item.truncatedTitle))

    if (item.isChatAnchor && model.isDetachedPreview) {
      tab.appendChild(makeEl('span', 'preview-tab-chat-tag', '主对话'))
    }

    tab.addEventListener('click', () => {
      if (!item.isPreviewActive) {
        onSelectPreviewProject?.(item.id)
      }
    })
    rail.appendChild(tab)
  }

  // Compact `全部 (N) ▾` overflow popover when user has > maxVisibleTabs active projects
  let overflowWrap = null
  if (model.hasOverflowTabs) {
    overflowWrap = makeEl('div', 'preview-overflow-wrap')
    const allBtn = makeEl('button', 'preview-all-projects-btn', `全部 (${model.activeTabs.length}) ▾`)
    allBtn.type = 'button'
    allBtn.id = 'btn-preview-all-projects'
    allBtn.setAttribute('aria-haspopup', 'menu')
    allBtn.setAttribute('aria-expanded', 'false')
    allBtn.title = `查看并切换全部 ${model.activeTabs.length} 个活跃工程`

    const popover = makeEl('div', 'preview-projects-popover hidden')
    popover.id = 'preview-projects-popover'
    popover.setAttribute('role', 'menu')
    popover.setAttribute('aria-label', '全部活跃工程列表')

    let searchFilter = ''
    const listWrap = makeEl('div', 'preview-popover-list')

    const renderPopoverItems = () => {
      listWrap.replaceChildren()
      const q = searchFilter.trim().toLowerCase()
      const filtered = q
        ? model.activeTabs.filter(
            (item) =>
              item.title.toLowerCase().includes(q) ||
              item.statusLabel.toLowerCase().includes(q),
          )
        : model.activeTabs

      if (filtered.length === 0) {
        listWrap.appendChild(makeEl('div', 'preview-popover-empty', '未找到匹配工程'))
        return
      }

      for (const item of filtered) {
        const opt = makeEl(
          'button',
          `preview-popover-item${item.isPreviewActive ? ' is-active' : ''}${
            item.hasFreshUpdate ? ' has-update' : ''
          }`,
        )
        opt.type = 'button'
        opt.setAttribute('role', 'menuitem')
        opt.dataset.popoverProjectId = item.id
        opt.title = item.title

        const dot = makeEl('span', `preview-tab-dot${item.hasFreshUpdate ? ' is-updated' : ''}`)
        dot.setAttribute('aria-hidden', 'true')
        const nameSpan = makeEl('span', 'preview-popover-name', item.title)
        opt.append(dot, nameSpan)

        if (item.isChatAnchor) {
          opt.appendChild(makeEl('span', 'preview-tab-chat-tag', '主对话'))
        } else if (item.isPreviewActive) {
          opt.appendChild(makeEl('span', 'preview-popover-check', '当前'))
        }

        opt.addEventListener('click', () => {
          closePopover()
          if (!item.isPreviewActive) {
            onSelectPreviewProject?.(item.id)
          }
        })
        listWrap.appendChild(opt)
      }
    }

    if (model.activeTabs.length >= 8) {
      const searchInput = document.createElement('input')
      searchInput.type = 'search'
      searchInput.id = 'preview-popover-search'
      searchInput.className = 'preview-popover-search'
      searchInput.placeholder = `搜索 ${model.activeTabs.length} 个工程…`
      searchInput.setAttribute('aria-label', '搜索工程')
      searchInput.addEventListener('input', (e) => {
        searchFilter = e.target?.value || ''
        renderPopoverItems()
      })
      popover.appendChild(searchInput)
    }

    renderPopoverItems()
    popover.appendChild(listWrap)

    const closePopover = () => {
      popover.classList.add('hidden')
      allBtn.classList.remove('is-open')
      allBtn.setAttribute('aria-expanded', 'false')
    }

    const togglePopover = () => {
      const willOpen = popover.classList.contains('hidden')
      popover.classList.toggle('hidden', !willOpen)
      allBtn.classList.toggle('is-open', willOpen)
      allBtn.setAttribute('aria-expanded', String(willOpen))
      if (willOpen) {
        popover.querySelector?.('#preview-popover-search')?.focus?.()
      }
    }

    allBtn.addEventListener('click', (e) => {
      e.stopPropagation?.()
      togglePopover()
    })

    const onDocClick = (e) => {
      if (popover.classList.contains('hidden')) return
      if (!overflowWrap.contains?.(e.target)) {
        closePopover()
      }
    }
    const onDocKey = (e) => {
      if (e.key === 'Escape' && !popover.classList.contains('hidden')) {
        closePopover()
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('click', onDocClick)
      document.addEventListener('keydown', onDocKey)
      containerEl.__previewPopoverCleanup = () => {
        document.removeEventListener('click', onDocClick)
        document.removeEventListener('keydown', onDocKey)
      }
    }

    overflowWrap.append(allBtn, popover)
  }

  const newBtn = makeEl(
    'button',
    `preview-new-project-btn${model.quota.isAtLimit ? ' is-at-limit' : ''}`,
  )
  newBtn.type = 'button'
  newBtn.id = 'btn-preview-new-project'
  newBtn.title = model.quota.isAtLimit
    ? `已达活跃工程上限（${model.quota.activeCount}/${model.quota.maxActiveProjects}），点击归档释放名额或升级套餐`
    : '新建工程'
  // Single crisp `+ 新工程` label (no duplicate SVG `+` icon)
  newBtn.appendChild(makeEl('span', '', '+ 新工程'))
  newBtn.addEventListener('click', () => {
    onNewProject?.(model)
  })

  const controls = makeEl('div', 'preview-tabs-controls')

  if (model.quota.showQuotaPill) {
    const quotaPill = makeEl(
      'span',
      `preview-quota-pill${model.quota.isAtLimit ? ' is-at-limit' : ''}`,
      model.quota.quotaText,
    )
    quotaPill.id = 'preview-quota-pill'
    quotaPill.title = model.quota.isAtLimit
      ? '活跃工程名额已满，归档已完成的工程可立即释放名额'
      : `当前活跃工程 ${model.quota.activeCount} / ${model.quota.maxActiveProjects}`
    controls.appendChild(quotaPill)
  }

  if (model.canArchiveCurrent && typeof onArchiveProject === 'function') {
    const archiveBtn = makeEl(
      'button',
      'preview-ctrl-btn is-archive',
      model.quota.isAtLimit ? '归档释放名额' : '归档',
    )
    archiveBtn.type = 'button'
    archiveBtn.id = 'btn-preview-archive-current'
    archiveBtn.dataset.archiveProjectId = model.currentPreviewItem.id
    archiveBtn.title = `归档「${model.currentPreviewItem.title}」（文件仍可随时查阅下载，并立即释放活跃工程名额）`
    archiveBtn.addEventListener('click', () => {
      onArchiveProject?.(model.currentPreviewItem.id, model.currentPreviewItem.project)
    })
    controls.appendChild(archiveBtn)
  }

  if (
    (model.quota.archivedCount > 0 || model.archivedTabs.length > 0 || model.showArchived) &&
    typeof onToggleShowArchived === 'function'
  ) {
    const archCount = Math.max(model.quota.archivedCount, model.archivedTabs.length)
    const toggleBtn = makeEl(
      'button',
      `preview-ctrl-btn is-archived-toggle${model.showArchived ? ' is-active' : ''}`,
      model.showArchived ? '收起归档' : archCount > 0 ? `已归档 (${archCount})` : '已归档',
    )
    toggleBtn.type = 'button'
    toggleBtn.id = 'btn-preview-toggle-archived'
    toggleBtn.setAttribute('aria-expanded', String(model.showArchived))
    toggleBtn.addEventListener('click', () => {
      onToggleShowArchived?.(!model.showArchived)
    })
    controls.appendChild(toggleBtn)
  }

  mainRow.append(rail)
  if (overflowWrap) mainRow.appendChild(overflowWrap)
  mainRow.append(newBtn, controls)
  containerEl.appendChild(mainRow)

  if (model.isDetachedPreview && model.currentPreviewItem) {
    const detachedHint = makeEl('div', 'preview-detached-strip')
    detachedHint.id = 'preview-detached-strip'
    const dot = makeEl('span', 'preview-detached-dot')
    dot.setAttribute('aria-hidden', 'true')
    detachedHint.append(
      dot,
      makeEl(
        'span',
        'preview-detached-copy',
        `正在预览「${model.currentPreviewItem.title}」· 左侧对话与草稿保持不变，批注或讨论章节将自动附带当前工程定位`,
      ),
    )
    containerEl.appendChild(detachedHint)
  }

  if (limitError) {
    const limitBanner = makeEl('div', 'preview-quota-limit-banner')
    limitBanner.id = 'preview-quota-limit-banner'
    limitBanner.setAttribute('role', 'alert')

    const info = extractProjectLimitInfo(limitError, model.quota)
    const maxVal = info.maxActiveProjects || model.quota.maxActiveProjects
    const activeVal = info.activeCount || model.quota.activeCount

    const textWrap = makeEl('div', 'preview-limit-copy')
    textWrap.append(
      makeEl(
        'div',
        'preview-limit-title',
        maxVal > 0 ? `已达活跃工程上限（${activeVal}/${maxVal}）` : '已达当前套餐活跃工程上限',
      ),
      makeEl(
        'div',
        'preview-limit-desc',
        info.message ||
          '归档已完成的工程可立即释放名额（所有文件与成稿仍可随时查阅下载），或升级套餐获取更多并行名额。',
      ),
    )

    const actions = makeEl('div', 'preview-limit-actions')
    const candidate = model.archiveCandidates[0] || null
    if (candidate && typeof onArchiveProject === 'function') {
      const quickArchiveBtn = makeEl(
        'button',
        'preview-limit-btn is-secondary',
        `归档「${truncateTabTitle(candidate.title, 12)}」释放名额`,
      )
      quickArchiveBtn.type = 'button'
      quickArchiveBtn.id = 'btn-limit-quick-archive'
      quickArchiveBtn.dataset.archiveProjectId = candidate.id
      quickArchiveBtn.addEventListener('click', () => {
        onArchiveProject?.(candidate.id, candidate.project)
      })
      actions.appendChild(quickArchiveBtn)
    }

    if (canUpgradePlan && typeof onUpgradePlan === 'function') {
      const upgradeBtn = makeEl('button', 'preview-limit-btn is-primary', '升级套餐扩容')
      upgradeBtn.type = 'button'
      upgradeBtn.id = 'btn-limit-upgrade-plan'
      upgradeBtn.addEventListener('click', () => {
        onUpgradePlan?.()
      })
      actions.appendChild(upgradeBtn)
    }

    const dismissBtn = makeEl('button', 'preview-limit-dismiss', '×')
    dismissBtn.type = 'button'
    dismissBtn.setAttribute('aria-label', '关闭提示')
    dismissBtn.addEventListener('click', () => {
      onDismissLimitError?.()
    })

    limitBanner.append(textWrap, actions, dismissBtn)
    containerEl.appendChild(limitBanner)
  }

  if (model.showArchived) {
    const shelf = makeEl('div', 'preview-archived-shelf')
    shelf.id = 'preview-archived-shelf'
    shelf.setAttribute('aria-label', '已归档工程列表')

    if (model.archivedTabs.length === 0) {
      shelf.appendChild(makeEl('div', 'preview-archived-empty', '暂无已归档工程'))
    } else {
      for (const arch of model.archivedTabs) {
        const row = makeEl(
          'div',
          `preview-archived-item${arch.isPreviewActive ? ' is-active' : ''}`,
        )
        row.dataset.projectId = arch.id

        const previewBtn = makeEl('button', 'preview-archived-main')
        previewBtn.type = 'button'
        previewBtn.title = `只读预览已归档工程：${arch.title}`
        previewBtn.append(
          makeEl('span', 'preview-archived-badge', '已归档'),
          makeEl('span', 'preview-archived-name', arch.title),
        )
        previewBtn.addEventListener('click', () => {
          onSelectPreviewProject?.(arch.id)
        })

        const restoreBtn = makeEl('button', 'preview-archived-restore-btn', '恢复活跃')
        restoreBtn.type = 'button'
        restoreBtn.dataset.unarchiveProjectId = arch.id
        restoreBtn.title = `恢复「${arch.title}」为活跃工程`
        restoreBtn.addEventListener('click', () => {
          onUnarchiveProject?.(arch.id, arch.project)
        })

        row.append(previewBtn, restoreBtn)
        shelf.appendChild(row)
      }
    }
    containerEl.appendChild(shelf)
  }

  return model
}

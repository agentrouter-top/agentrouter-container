// Template-First Welcome Gallery, Blank Project & Starter Template Launch, Storefront CTA & Smart Entry.

import * as api from '../modules/api.js'
import { isActiveProjectLimitError } from '../kit/preview-switcher-kit.js'
import { setActiveLeftTab, setActiveSpace, state, syncChatAndPreviewProject } from '../modules/state.js'
import { selectReturningUserState } from '../modules/storefront.js'
import {
  STARTER_TEMPLATE_CATALOG,
  getStarterTemplateCatalogById,
  loadStarterTemplateSeed,
} from '../modules/templates-loader.js'
import { isMiniprogramDevopsMode, openPlatformFeedbackModal } from '../modules/viewers/ops-canvas/miniprogram-ops-panel.js'
import { resolveDefaultWorkModeId, resolveRecipeWorkModes } from '../modules/work-modes/model.js'
import { renderWorkModeSelectorCards } from '../modules/work-modes/ui.js'
import { stopActiveVoicePlayback } from '../modules/voice-bubble.js'
import { el, loadRememberedProjectId, rememberActiveProjectId } from './shell-ui.js'

export const WTG_CATEGORIES = [
  { key: 'all', label: '全部范本' },
  { key: 'gov', label: '政企技术标' },
  { key: 'medical', label: '医疗与信创' },
  { key: 'consult', label: '咨询与治理' },
  { key: 'industry', label: '工程与制造' },
]



export function isDocStudioBlankProjectSupported() {
  const explicitAllow = state.definition?.metadata?.storefront?.entryModes?.allowBlankProject
  if (typeof explicitAllow === 'boolean') return explicitAllow
  return (
    state.definition?.canvasPolicy?.storefrontEnabled !== false &&
    state.definition?.canvasPluginId !== 'sheet'
  )
}

export function createWelcomeView(ctx) {
  function resolveSelectedWorkModeId() {
    const modes = resolveRecipeWorkModes(state.definition, state.me)
    if (modes.length === 0) return undefined
    const picked = String(state.selectedWorkModeId || '').trim()
    if (picked && modes.some((m) => m.id === picked)) return picked
    return resolveDefaultWorkModeId(modes, state.me) || undefined
  }

  function syncWelcomeWorkModeHost(hostId, parentEl, beforeEl = null, { compact = false, hidden = false } = {}) {
    if (!parentEl) return
    let host = el(hostId)
    if (!host) {
      host = document.createElement('div')
      host.id = hostId
      host.className = 'wm-welcome-host hidden'
      if (beforeEl && beforeEl.parentNode === parentEl) {
        parentEl.insertBefore(host, beforeEl)
      } else {
        parentEl.appendChild(host)
      }
    }
    const modes = hidden ? [] : resolveRecipeWorkModes(state.definition, state.me)
    renderWorkModeSelectorCards(host, {
      doc: document,
      modes,
      selectedId: resolveSelectedWorkModeId(),
      disabled: Boolean(state.launchingTemplateId),
      compact,
      onSelect: (mode) => {
        state.selectedWorkModeId = mode.id
        renderWelcomeTemplateGallery()
      },
    })
  }

  function renderWelcomeTemplateGallery() {
    if (ctx.financeStorefront?.renderWelcomeView() || ctx.storefront?.renderWelcomeView?.()) {
      el('btn-wtg-new-blank')?.classList.add('hidden')
      return
    }
    const templateGalleryEl = document.querySelector('#view-welcome .welcome-template-gallery')
    const emptyQueueEl = el('welcome-empty-queue')
    const storefrontEnabled = state.definition?.canvasPolicy?.storefrontEnabled !== false
    const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'

    if (!storefrontEnabled) {
      templateGalleryEl?.classList.add('hidden')
      el('wtg-filters')?.classList.add('hidden')
      el('btn-wtg-new-blank')?.classList.add('hidden')
      el('wtg-grid')?.classList.add('hidden')
      emptyQueueEl?.classList.remove('hidden')
      const isDevops = !isOperatorShared && isMiniprogramDevopsMode(state.definition)
      const badgeEl = emptyQueueEl?.querySelector?.('.ops-empty-badge')
      const titleEl = el('ops-empty-title')
      const emptyCopy = el('ops-empty-copy')
      const actionsEl = el('ops-empty-actions')
      const refreshBtn = el('btn-ops-refresh-queue')
      if (isDevops) {
        if (badgeEl) badgeEl.textContent = '研发工作台就绪'
        if (titleEl) titleEl.textContent = '开始新的多端研发或运维项目'
        if (emptyCopy) {
          emptyCopy.textContent =
            state.definition?.branding?.welcomeCopy ||
            '直接新建项目，支持网页/H5、微信小程序、微信小游戏协同研发与审批放行服务器运维。'
        }
        if (refreshBtn) refreshBtn.textContent = '刷新项目列表'
        if (actionsEl) {
          let newBtn = el('btn-ops-new-project')
          if (!newBtn) {
            newBtn = document.createElement('button')
            newBtn.id = 'btn-ops-new-project'
            newBtn.type = 'button'
            newBtn.className = 'btn btn-primary btn-touch'
            newBtn.dataset.testid = 'btn-devops-new-project'
            newBtn.addEventListener('click', () => void startBlankProject())
            actionsEl.insertBefore(newBtn, actionsEl.firstChild || null)
          }
          const isCreating = state.launchingTemplateId === '__blank__'
          newBtn.disabled = Boolean(state.launchingTemplateId)
          newBtn.textContent = isCreating ? '正在创建项目…' : '+ 新建项目 · 开始多端研发'
          newBtn.classList.remove('hidden')

          let fbBtn = el('btn-ops-empty-feedback')
          if (!fbBtn) {
            fbBtn = document.createElement('button')
            fbBtn.id = 'btn-ops-empty-feedback'
            fbBtn.type = 'button'
            fbBtn.className = 'btn btn-ghost btn-touch'
            fbBtn.dataset.testid = 'btn-platform-feedback'
            fbBtn.textContent = '平台联络与反馈'
            fbBtn.addEventListener('click', () => openPlatformFeedbackModal('welcome_empty'))
            actionsEl.appendChild(fbBtn)
          }
          fbBtn.classList.remove('hidden')
        }
      } else {
        if (badgeEl) badgeEl.textContent = '信号接入就绪'
        if (titleEl) titleEl.textContent = '等待外部告警信号接入…'
        if (emptyCopy && state.definition?.branding?.welcomeCopy) {
          emptyCopy.textContent = state.definition.branding.welcomeCopy
        }
        if (refreshBtn) refreshBtn.textContent = '刷新工单队列'
        el('btn-ops-new-project')?.classList.add('hidden')
        el('btn-ops-empty-feedback')?.classList.add('hidden')
      }
      syncWelcomeWorkModeHost('ops-work-mode-host', emptyQueueEl, actionsEl, {
        compact: false,
        hidden: isOperatorShared,
      })
      const needsOperatorLogin =
        isOperatorShared && (!state.me?.authenticated || Boolean(state.me?.isGuest) || !state.me?.isOperator)
      el('btn-ops-open-login')?.classList.toggle('hidden', !needsOperatorLogin)
      refreshBtn?.classList.toggle('hidden', needsOperatorLogin)
      return
    }

    templateGalleryEl?.classList.remove('hidden')
    el('wtg-filters')?.classList.remove('hidden')
    el('wtg-grid')?.classList.remove('hidden')
    emptyQueueEl?.classList.add('hidden')

    const blankSupported = isDocStudioBlankProjectSupported()
    const isCreatingBlank = state.launchingTemplateId === '__blank__'
    const isBusy = Boolean(state.launchingTemplateId)

    // Keep header toolbar clean: `#btn-wtg-card-blank` is already featured in slot #1 of `#wtg-grid`
    const headerBlankBtn = el('btn-wtg-new-blank')
    if (headerBlankBtn) {
      headerBlankBtn.classList.add('hidden')
      headerBlankBtn.disabled = isBusy
      headerBlankBtn.classList.toggle('is-launching', isCreatingBlank)
      const labelSpan = headerBlankBtn.querySelector('span:last-child')
      if (labelSpan) {
        labelSpan.textContent = isCreatingBlank ? '正在创建空白项目…' : '新建空白项目'
      }
    }

    const filtersEl = el('wtg-filters')
    const gridEl = el('wtg-grid')
    if (!gridEl) return
    syncWelcomeWorkModeHost('wtg-work-mode-host', templateGalleryEl, filtersEl || gridEl, {
      compact: true,
      hidden: false,
    })

    const activeCategory = state.welcomeCategory || 'all'

    if (filtersEl) {
      filtersEl.replaceChildren()
      for (const cat of WTG_CATEGORIES) {
        const btn = document.createElement('button')
        btn.type = 'button'
        const isSelected = activeCategory === cat.key
        btn.className = `wtg-filter-pill${isSelected ? ' is-active' : ''}`
        btn.dataset.wtgCategory = cat.key
        btn.setAttribute('aria-pressed', String(isSelected))
        btn.textContent = cat.label
        btn.addEventListener('click', () => {
          state.welcomeCategory = cat.key
          renderWelcomeTemplateGallery()
        })
        filtersEl.appendChild(btn)
      }
    }

    const items =
      activeCategory === 'all'
        ? STARTER_TEMPLATE_CATALOG
        : STARTER_TEMPLATE_CATALOG.filter((t) => t.categoryKey === activeCategory)

    gridEl.replaceChildren()

    if (blankSupported) {
      const blankCard = document.createElement('button')
      blankCard.type = 'button'
      blankCard.id = 'btn-wtg-card-blank'
      blankCard.className = `wtg-card wtg-card-blank${isCreatingBlank ? ' is-launching' : ''}`
      blankCard.setAttribute('role', 'listitem')
      blankCard.dataset.entry = 'blank_project'
      blankCard.disabled = isBusy

      const topRow = document.createElement('div')
      topRow.className = 'wtg-card-top'

      const badge = document.createElement('span')
      badge.className = 'wtg-card-category is-blank'
      badge.textContent = '从零开始'

      const plusMark = document.createElement('span')
      plusMark.className = 'wtg-blank-plus-mark'
      plusMark.setAttribute('aria-hidden', 'true')
      plusMark.textContent = '+'

      topRow.append(badge, plusMark)

      const title = document.createElement('h3')
      title.className = 'wtg-card-title'
      title.textContent = '新建空白项目'

      const hint = document.createElement('p')
      hint.className = 'wtg-card-hint'
      hint.textContent = '不套范本，立即进入专属工作台，支持拖入资料、调用共享空间或直接语音文字起步。'

      const footRow = document.createElement('div')
      footRow.className = 'wtg-card-foot'

      const cta = document.createElement('span')
      cta.className = 'wtg-card-cta is-blank'
      cta.textContent = isCreatingBlank ? '正在创建空白项目…' : '立即创建空白项目 →'

      footRow.appendChild(cta)
      blankCard.append(topRow, title, hint, footRow)
      blankCard.addEventListener('click', () => {
        void startBlankProject()
      })
      gridEl.appendChild(blankCard)
    }

    for (const tpl of items) {
      const isLaunching = state.launchingTemplateId === tpl.id
      const placeholderCount = Number(tpl.placeholderCount) || 0

      const card = document.createElement('button')
      card.type = 'button'
      card.className = `wtg-card${isLaunching ? ' is-launching' : ''}`
      card.setAttribute('role', 'listitem')
      card.dataset.templateId = tpl.id
      card.disabled = isBusy

      const topRow = document.createElement('div')
      topRow.className = 'wtg-card-top'

      const catTag = document.createElement('span')
      catTag.className = 'wtg-card-category'
      catTag.textContent = tpl.category

      const slotMeta = document.createElement('span')
      slotMeta.className = 'wtg-card-slots'
      slotMeta.textContent = placeholderCount > 0 ? `${placeholderCount} 处待替换` : '完整范本'

      topRow.append(catTag, slotMeta)

      const title = document.createElement('h3')
      title.className = 'wtg-card-title'
      title.textContent = tpl.title

      const hint = document.createElement('p')
      hint.className = 'wtg-card-hint'
      hint.textContent = tpl.structureHint

      const footRow = document.createElement('div')
      footRow.className = 'wtg-card-foot'

      const cta = document.createElement('span')
      cta.className = 'wtg-card-cta'
      cta.textContent = isLaunching ? '正在展开范本…' : '以此范本开始 →'

      footRow.appendChild(cta)
      card.append(topRow, title, hint, footRow)
      card.addEventListener('click', () => {
        void startProjectFromTemplate(tpl)
      })
      gridEl.appendChild(card)
    }
  }

  async function startFreshConsultationView() {
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
    }
    syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
    state.events = []
    state.lastSeq = 0
    state.composerPendingFiles = []
    state.awaitingFrontdesk = false
    state.usageSummary = null
    state.launchingTemplateId = null
    rememberActiveProjectId(null)
    ctx.renderComposerAttachments()
    ctx.showBanner('')
    ctx.enterWorkroomLayer()
    ctx.setViewMode('welcome')
    ctx.syncBrowserUrl({ layer: 'workroom', viewMode: 'welcome', projectId: null })
    renderWelcomeTemplateGallery()
    ctx.refreshFrontdeskIndicator()
    ctx.refreshAccountAndProjectDrawers()
  }

  function mountCreatedWorkroomProject({ project, starterFile = null, openingEvent = null, resetBlank = false }) {
    if (resetBlank) {
      ctx.closeAllDrawers()
      ctx.workspaceCanvas?.close()
    }
    state.closeSse?.()
    state.closeSse = null
    stopActiveVoicePlayback()
    syncChatAndPreviewProject({
      project,
      files: starterFile ? [starterFile] : [],
      annotations: [],
      masterDoc: null,
    })
    if (resetBlank) {
      setActiveSpace('repo')
      setActiveLeftTab('brief')
      ctx.seenTimelineProjectId = null
      ctx.seenTimelineEventKeys.clear()
      state.coordinatorReceiptState = null
      state.liveOpsExpanded = false
    }
    rememberActiveProjectId(project.id)
    state.events = openingEvent ? [openingEvent] : []
    state.lastSeq = openingEvent?.seq || project.lastEventSeq || 0
    state.studioStatus = project.studioStatus || null
    state.usageSummary = project.usageSummary || null
    state.awaitingFrontdesk = false
    state.composerPendingFiles = []
    ctx.clearComposerQuote()
    ctx.renderComposerAttachments()
    ctx.showBanner('')
    ctx.workspaceCanvas?.setProjectContext({
      definition: state.definition,
      project: state.previewProject,
      chatProjectId: state.chatProjectId,
      isExplicitOperator: Boolean(state.me?.isExplicitOperator),
      files: state.previewFiles,
      events: state.events,
      sharedSpaces: state.sharedSpaces,
      annotations: state.previewAnnotations,
      annotationPresets: state.definition?.annotationPresets,
      masterDoc: { available: false },
    })
    ctx.enterWorkroomLayer()
    ctx.setViewMode('workroom')
    ctx.syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId: project.id })
    ctx.renderWorkroomChrome()
    if (resetBlank) ctx.renderComposerStagedBar()
    ctx.renderTimeline()
    ctx.connectWorkroomSse(project.id)
    if (resetBlank) {
      ctx.setComposerMode('text')
      const input = el('chat-input')
      if (input && !input.disabled) input.focus()
    } else if (starterFile && window.innerWidth >= 1024) {
      void ctx.openFileInWorkspaceCanvas(starterFile)
    }
    void Promise.all([ctx.refreshProjectsOnly(), ctx.refreshCreditsAndSync()]).catch(() => {})
  }

  async function startBlankProject(customTitle = '') {
    if (state.launchingTemplateId) return
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
    }

    state.launchingTemplateId = '__blank__'
    if (state.viewMode === 'welcome') {
      renderWelcomeTemplateGallery()
    }

    try {
      await ctx.ensureGuestAuthenticated()
      const isDevops = isMiniprogramDevopsMode(state.definition)
      const cleanTitle =
        String(customTitle || '').trim() || (isDevops ? '新研发项目' : '未命名空白项目')

      if (isDevops) {
        const created = await api.createProject({
          title: cleanTitle,
          workflowMode: 'direct',
          intakeData: { entry: 'devops_new_project' },
          workModeId: resolveSelectedWorkModeId(),
        })
        const project = created.project
        ctx.closeAllDrawers()
        if (typeof ctx.openProject === 'function') {
          await ctx.openProject(project.id)
        }
        ctx.setComposerMode('text')
        const input = el('chat-input')
        if (input && !input.disabled) input.focus()
        void Promise.all([ctx.refreshProjectsOnly(), ctx.refreshCreditsAndSync()]).catch(() => {})
        return
      }

      const created = await api.createZeroFileProject({
        title: cleanTitle,
        workflowMode: 'direct',
        intakeData: { entry: 'blank_project' },
        workModeId: resolveSelectedWorkModeId(),
      })

      mountCreatedWorkroomProject({ project: created.project, resetBlank: true })
    } catch (err) {
      if (isActiveProjectLimitError(err)) {
        ctx.handleActiveProjectLimitError?.(err)
        return
      }
      ctx.showToast(err?.message || '新建空白项目失败，请重试', 'warn')
    } finally {
      state.launchingTemplateId = null
      if (state.viewMode === 'welcome') {
        renderWelcomeTemplateGallery()
      }
    }
  }

  async function startProjectFromTemplate(templateOrId) {
    const tpl =
      typeof templateOrId === 'string' ? getStarterTemplateCatalogById(templateOrId) : templateOrId
    if (!tpl || state.launchingTemplateId) return
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
    }

    state.launchingTemplateId = tpl.id
    renderWelcomeTemplateGallery()

    try {
      const [, starterTemplate] = await Promise.all([
        ctx.ensureGuestAuthenticated(),
        loadStarterTemplateSeed(templateOrId),
      ])
      if (!starterTemplate) {
        throw new Error('未找到对应范本，请重试')
      }

      const created = await api.createProject({
        title: starterTemplate.templateTitle || tpl.title,
        workflowMode: 'direct',
        intakeData: { entry: 'template_first' },
        starterTemplate,
        workModeId: resolveSelectedWorkModeId(),
      })

      mountCreatedWorkroomProject({
        project: created.project,
        starterFile: created.starterFile || null,
        openingEvent: created.openingEvent || null,
      })
    } catch (err) {
      if (isActiveProjectLimitError(err)) {
        ctx.handleActiveProjectLimitError?.(err)
        return
      }
      ctx.showToast(err?.message || '展开范本失败，请重试', 'warn')
    } finally {
      state.launchingTemplateId = null
      if (state.viewMode === 'welcome') {
        renderWelcomeTemplateGallery()
      }
    }
  }

  async function startFinanceStarterProject() {
    try {
      await ctx.ensureGuestAuthenticated()
      const created = await api.createProject({
        title: '2026年12月华东运营中心月度资金与报销对账',
        workflowMode: 'direct',
        intakeData: { entry: 'finance_starter' },
      })
      await ctx.openProject(created.project.id)
      void Promise.all([ctx.refreshProjectsOnly(), ctx.refreshCreditsAndSync()]).catch(() => {})
    } catch (err) {
      if (isActiveProjectLimitError(err)) {
        ctx.handleActiveProjectLimitError?.(err)
        return
      }
      ctx.showToast(err?.message || '载入月度对账样例失败，请重试', 'warn')
    }
  }

  async function enterWorkroomSmart() {
    const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
    if (isOperatorShared && (!state.me?.authenticated || state.me?.isGuest || !state.me?.isOperator)) {
      if (state.me?.authMode === 'oidc') {
        if (api.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
          el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
        }
        ctx.enterWorkroomLayer()
        ctx.setViewMode('oidc-gate')
        return
      }
      await startFreshConsultationView()
      ctx.openOperatorAuthModal()
      return
    }
    if (!state.me?.authenticated && state.me?.authMode === 'oidc') {
      if (api.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
        el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
      }
      ctx.enterWorkroomLayer()
      ctx.setViewMode('oidc-gate')
      return
    }
    const returning = selectReturningUserState({
      me: state.me,
      projects: state.projects,
      rememberedProjectId: loadRememberedProjectId(),
    })
    if (returning.isReturningUser && returning.latestProject) {
      await ctx.openProject(returning.latestProject.id)
    } else if (state.me?.deliveryReleaseMode === 'manual_release' && isDocStudioBlankProjectSupported()) {
      await ctx.openDropIntakeView()
    } else {
      if (state.me?.authenticated && typeof ctx.refreshPersonalSpaceFiles === 'function') {
        await ctx.refreshPersonalSpaceFiles().catch(() => null)
      }
      await startFreshConsultationView()
    }
    ctx.syncV5Shell?.()
  }

  function renderV5EmptyWorkspace(targetEl = null) {
    const v5 = ctx.v5Shell || (typeof window !== 'undefined' ? window.__v5Shell : null)
    if (!v5) return false
    if (targetEl) {
      v5.renderEmptyWorkspaceInto(targetEl)
    } else {
      v5.sync()
    }
    return true
  }

  function bindWelcomeListeners() {
    el('btn-welcome-quick-upload')?.addEventListener('click', () => ctx.openQuickUploadView())
    el('btn-welcome-shared-space')?.addEventListener('click', () => {
      ctx.openStudioProgressDrawer('shared')
    })
    el('btn-wtg-new-blank')?.addEventListener('click', () => {
      void startBlankProject()
    })
    el('btn-welcome-blank')?.addEventListener('click', () => {
      if (ctx.financeStorefront?.isActive()) {
        ctx.setComposerMode('text')
        const input = el('chat-input')
        if (input && !input.disabled) {
          input.focus()
        }
        ctx.showToast('直接在下方输入对账说明或拖入表格，即可从零开始', 'info', 3400)
        return
      }
      void startBlankProject()
    })
  }

  return {
    renderWelcomeTemplateGallery,
    renderV5EmptyWorkspace,
    startFreshConsultationView,
    startBlankProject,
    startZeroFileProject: startBlankProject,
    startProjectFromTemplate,
    startFinanceStarterProject,
    enterWorkroomSmart,
    bindWelcomeListeners,
  }
}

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
      const emptyCopy = el('ops-empty-copy')
      if (emptyCopy && state.definition?.branding?.welcomeCopy) {
        emptyCopy.textContent = state.definition.branding.welcomeCopy
      }
      const needsOperatorLogin =
        isOperatorShared && (!state.me?.authenticated || Boolean(state.me?.isGuest) || !state.me?.isOperator)
      el('btn-ops-open-login')?.classList.toggle('hidden', !needsOperatorLogin)
      el('btn-ops-refresh-queue')?.classList.toggle('hidden', needsOperatorLogin)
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
      const cleanTitle = String(customTitle || '').trim() || '未命名空白项目'

      const created = await api.createZeroFileProject({
        title: cleanTitle,
        workflowMode: 'direct',
        intakeData: { entry: 'blank_project' },
      })

      const project = created.project

      ctx.closeAllDrawers()
      state.closeSse?.()
      state.closeSse = null
      stopActiveVoicePlayback()
      ctx.workspaceCanvas?.close()

      syncChatAndPreviewProject({ project, files: [], annotations: [], masterDoc: null })
      setActiveSpace('repo')
      setActiveLeftTab('brief')
      ctx.seenTimelineProjectId = null
      ctx.seenTimelineEventKeys.clear()
      rememberActiveProjectId(project.id)
      state.events = []
      state.lastSeq = project.lastEventSeq || 0
      state.studioStatus = project.studioStatus || null
      state.usageSummary = project.usageSummary || null
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
      state.liveOpsExpanded = false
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
      ctx.renderComposerStagedBar()
      ctx.renderTimeline()
      ctx.connectWorkroomSse(project.id)

      ctx.setComposerMode('text')
      const input = el('chat-input')
      if (input && !input.disabled) {
        input.focus()
      }

      // Sync project list & billing asynchronously without blocking instant opening
      void Promise.all([ctx.refreshProjectsOnly(), ctx.refreshCreditsAndSync()]).catch(() => {})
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
      })

      const project = created.project
      const starterFile = created.starterFile || null
      const openingEvent = created.openingEvent || null

      state.closeSse?.()
      state.closeSse = null
      stopActiveVoicePlayback()

      syncChatAndPreviewProject({
        project,
        files: starterFile ? [starterFile] : [],
        annotations: [],
        masterDoc: null,
      })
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
      ctx.renderTimeline()
      ctx.connectWorkroomSse(project.id)

      // Zero-cliff dual-pane: immediately open the real v0.1 starter template on desktop (>= 1024px)
      if (starterFile && window.innerWidth >= 1024) {
        void ctx.openFileInWorkspaceCanvas(starterFile)
      }

      // Sync project list & billing asynchronously without blocking instant opening
      void Promise.all([ctx.refreshProjectsOnly(), ctx.refreshCreditsAndSync()]).catch(() => {})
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

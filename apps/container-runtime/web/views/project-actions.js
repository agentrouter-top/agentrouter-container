// Project actions: inline project rename, dual-space drawer & file management, and project purge.

import * as api from '../modules/api.js'
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  createDropUploadController,
  formatFileBatchLabel,
  formatScanFeedback,
} from '../kit/drop-upload-kit.js'
import {
  getChatProjectId,
  getPreviewFiles,
  getPreviewProject,
  getPreviewProjectId,
  getUsageSummary,
  isBillingEnabled,
  isBlankProject,
  isManualReleaseProject,
  isPreviewDetachedFromChat,
  isProjectClosed,
  isUploadLocked,
  isZeroCostContainer,
  state,
  syncChatAndPreviewProject,
} from '../modules/state.js'
import { isActiveProjectLimitError } from '../kit/preview-switcher-kit.js'
import { renderStudioProgressDrawer } from '../modules/studio-status.js'
import { getFileExtension } from '../modules/workspace-canvas.js'
import {
  el,
  persistStagedFilesToSession,
  rememberActiveProjectId,
  stageUploadedFilesForProject,
} from './shell-ui.js'
import { isDocStudioBlankProjectSupported } from './welcome-view.js'

export function getMaxUploadFileBytes() {
  const fromMe = Number(state.me?.maxUploadBytes)
  if (Number.isFinite(fromMe) && fromMe > 0) return fromMe
  const fromDefLimits = Number(state.definition?.limits?.maxUploadBytes)
  if (Number.isFinite(fromDefLimits) && fromDefLimits > 0) return fromDefLimits
  const configured = Number(state.definition?.bridgePolicy?.maxFileBytes)
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_FILE_BYTES
}

export function getMaxProjectStorageBytes() {
  if (state.me?.maxProjectStorageBytes !== undefined && state.me?.maxProjectStorageBytes !== null) {
    const fromMe = Number(state.me.maxProjectStorageBytes)
    if (Number.isFinite(fromMe) && fromMe >= 0) return fromMe
  }
  if (
    state.definition?.limits?.maxProjectStorageBytes !== undefined &&
    state.definition?.limits?.maxProjectStorageBytes !== null
  ) {
    const fromDef = Number(state.definition.limits.maxProjectStorageBytes)
    if (Number.isFinite(fromDef) && fromDef >= 0) return fromDef
  }
  return DEFAULT_MAX_PROJECT_STORAGE_BYTES
}

export function createProjectActions(ctx) {
  const resolveDirectUploadMode = () =>
    state.me?.directUploadEnabled || state.definition?.limits?.directUploadEnabled ? 'auto' : 'stream'

  const projectUploadController = createDropUploadController({
    uploadFile: (projectId, file, prefix, opts) => api.uploadProjectFile(projectId, file, prefix, opts),
    instantCheck: (projectId, items) => api.instantCheckProjectFiles(projectId, items),
    presignFile: (projectId, file, prefix, opts) => api.presignProjectFile(projectId, file, prefix, opts),
    completePresignedFile: (projectId, payload, opts) =>
      api.completePresignedProjectFile(projectId, payload, opts),
    uploadMode: resolveDirectUploadMode,
    notifyIntake: (projectId, payload) => api.notifyProjectIntake(projectId, payload),
    intakeNotifyEntry: 'workspace',
    generateBatchId: () => api.generateIdempotencyKey('intake'),
    maxFileBytes: getMaxUploadFileBytes,
    maxProjectStorageBytes: getMaxProjectStorageBytes,
    fileStatusThrottleMs: 180,
  })

  const sharedUploadController = createDropUploadController({
    uploadFile: (_projectId, file, prefix) => api.uploadSharedFile(file, { prefix }),
    instantCheck: null,
    intakeNotifyEnabled: false,
    maxFileBytes: getMaxUploadFileBytes,
  })

  let cachedWorkspaceTree = null

  async function refreshWorkspaceTree() {
    if (!state.me?.authenticated) {
      cachedWorkspaceTree = null
      return null
    }
    try {
      cachedWorkspaceTree = await api.getWorkspaceTree()
    } catch {
      // Keep previous cached tree or local fallback cleanly
    }
    if (ctx.isStudioDrawerOpen?.()) {
      renderCurrentStudioDrawer()
    }
    return cachedWorkspaceTree
  }

  function cancelInlineProjectRename() {
    ctx.inlineRenaming = false
    el('workroom-title')?.classList.remove('hidden')
    el('workroom-title-input')?.classList.add('hidden')
    el('btn-rename-project')?.classList.remove('hidden')
  }

  function startInlineProjectRename() {
    const proj = state.activeProject
    if (!proj || proj.purgedAt || ctx.inlineRenaming) return
    const titleEl = el('workroom-title')
    const inputEl = el('workroom-title-input')
    const btnEl = el('btn-rename-project')
    if (!titleEl || !inputEl) return
    ctx.inlineRenaming = true
    inputEl.value = proj.title || ''
    titleEl.classList.add('hidden')
    btnEl?.classList.add('hidden')
    inputEl.classList.remove('hidden')
    inputEl.focus()
    inputEl.select()
  }

  async function commitInlineProjectRename() {
    if (!ctx.inlineRenaming) return
    const proj = state.activeProject
    const inputEl = el('workroom-title-input')
    const nextTitle = String(inputEl?.value || '').trim()
    cancelInlineProjectRename()
    if (!proj || !nextTitle || nextTitle === proj.title) return

    const prevTitle = proj.title
    proj.title = nextTitle
    if (el('workroom-title')) el('workroom-title').textContent = nextTitle
    try {
      const res = await api.renameProject(proj.id, nextTitle)
      const updatedProj = res?.project || { ...proj, title: nextTitle, updatedAt: new Date().toISOString() }
      if (res?.project) {
        state.activeProject = res.project
      }
      const sortByUpdatedDesc = (a, b) =>
        Date.parse(b?.updatedAt || b?.createdAt || 0) - Date.parse(a?.updatedAt || a?.createdAt || 0)
      if (Array.isArray(state.projects)) {
        let found = false
        state.projects = state.projects.map((item) => {
          if (item && item.id === proj.id) {
            found = true
            return { ...item, ...updatedProj, title: updatedProj.title || nextTitle }
          }
          return item
        })
        if (!found && updatedProj.subject === state.me?.subject) {
          state.projects.unshift(updatedProj)
        }
        state.projects.sort(sortByUpdatedDesc)
      }
      if (Array.isArray(state.operatorProjects) && state.operatorProjects.length > 0) {
        state.operatorProjects = state.operatorProjects
          .map((item) =>
            item && item.id === proj.id
              ? {
                  ...item,
                  title: updatedProj.title || nextTitle,
                  updatedAt: updatedProj.updatedAt || new Date().toISOString(),
                }
              : item,
          )
          .sort(sortByUpdatedDesc)
      }
      if (el('workroom-title')) el('workroom-title').textContent = updatedProj.title || nextTitle
      ctx.renderStorefrontNavCta()
      ctx.refreshAccountAndProjectDrawers()
      ctx.showToast('项目名称已更新')
    } catch (err) {
      proj.title = prevTitle
      if (el('workroom-title')) el('workroom-title').textContent = prevTitle
      ctx.showToast(err?.message || '重命名失败，请重试', 'warn')
    }
  }

  async function refreshSharedSpaces() {
    if (!state.me?.authenticated) {
      state.sharedSpaces = { studioFiles: [], customerFiles: [] }
      ctx.workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
      ctx.updateOpenCanvasButton()
      return state.sharedSpaces
    }
    try {
      const res = await api.getSharedSpaces()
      state.sharedSpaces = {
        studioFiles: Array.isArray(res?.studioFiles) ? res.studioFiles : [],
        customerFiles: Array.isArray(res?.customerFiles) ? res.customerFiles : [],
      }
    } catch {
      state.sharedSpaces = { studioFiles: [], customerFiles: [] }
    }
    ctx.workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
    ctx.updateOpenCanvasButton()
    renderCurrentStudioDrawer()
    ctx.refreshAccountAndProjectDrawers()
    return state.sharedSpaces
  }

  function renderCurrentStudioDrawer() {
    const drawerProject = getPreviewProject() || state.activeProject
    const drawerFiles = getPreviewFiles()
    renderStudioProgressDrawer(el('studio-drawer-body'), {
      tabsEl: el('studio-drawer-tabs'),
      quotaSectionEl: el('studio-quota-section'),
      activeFileId: state.activeCanvasFileId,
      project: drawerProject,
      projects: state.projects || [],
      workspaceTree: cachedWorkspaceTree,
      definition: state.definition,
      files: drawerFiles,
      uploadingFiles: state.uploadingFiles,
      sharedSpaces: state.sharedSpaces,
      studioStatus: state.studioStatus,
      maxProjectStorageBytes: getMaxProjectStorageBytes(),
      onPurge: handlePurgeActiveProject,
      onOpenFileInCanvas: async (file, root) => {
        const targetPid =
          file?.spaceScope === 'project'
            ? (file.projectId || root?.projectId || null)
            : null
        if (targetPid && targetPid !== getPreviewProjectId() && typeof ctx.switchPreviewProject === 'function') {
          await ctx.switchPreviewProject(targetPid)
        }
        await ctx.openFileInWorkspaceCanvas?.(file)
      },
      onAskAgentForDownload: (file) => {
        if (!file?.filename) return
        ctx.closeAllDrawers?.()
        const promptText = `请给我「${file.filename}」的直接下载链接`
        if (typeof ctx.handleSendTextMessage === 'function' && state.activeProjectId) {
          void ctx.handleSendTextMessage(promptText)
        } else {
          const input = el('chat-input')
          if (input) {
            input.value = promptText
            input.focus?.()
          }
        }
      },
    })
    ctx.financeStorefront?.adaptDrawerDom({
      project: drawerProject,
      studioStatus: state.studioStatus,
      usageSummary: drawerProject ? getUsageSummary(drawerProject) : null,
    })
  }

  async function refreshPreviewOrActiveProject(projectId, { syncEvents = false } = {}) {
    if (!projectId) return
    if (projectId === getChatProjectId()) {
      await ctx.refreshActiveProjectMeta({ syncEvents })
      return
    }
    const detail = await api.getProjectDetail(projectId)
    if (getPreviewProjectId() === projectId) {
      state.previewProject = detail.project
      state.previewFiles = detail.files || []
      if (Array.isArray(detail.annotations)) {
        state.previewAnnotations = detail.annotations
      }
      ctx.workspaceCanvas?.setProjectContext({
        project: state.previewProject,
        chatProjectId: getChatProjectId(),
        files: state.previewFiles,
        annotations: state.previewAnnotations,
        preserveOpenOnSwitch: true,
      })
      renderCurrentStudioDrawer()
      ctx.updateSpaceTriggerBadges()
    }
  }

  async function handleUploadProjectFiles(pickedFiles, dropMeta = null) {
    if (Array.isArray(dropMeta?.warnings) && dropMeta.warnings.length > 0) {
      ctx.showToast(dropMeta.warnings.join('；'), 'warn', 5500)
    }

    const list = Array.from(pickedFiles || []).filter(Boolean)
    if (list.length === 0) {
      const scanFb = formatScanFeedback(dropMeta, { emptyFolderLabel: '拖入的文件夹' })
      if (scanFb.text) {
        ctx.showSpaceUploadNotice(scanFb.text, {
          tone: scanFb.tone === 'warn' ? 'warn' : 'info',
          autoHideMs: dropMeta?.warnings?.length > 0 && !dropMeta?.skippedJunkCount && !dropMeta?.folderCount ? 4200 : 3800,
        })
      } else {
        ctx.showSpaceUploadNotice('')
      }
      return
    }

    const targetProjectObj = getPreviewProject() || state.activeProject
    if (targetProjectObj && isUploadLocked(targetProjectObj)) {
      ctx.showSpaceUploadNotice('当前处于咨询阶段，确认方案后即可上传文件', { tone: 'warn', autoHideMs: 3600 })
      return
    }

    if (targetProjectObj && isProjectClosed(targetProjectObj)) {
      ctx.showSpaceUploadNotice('当前项目已归档或清理，无法继续上传文件', { tone: 'warn', autoHideMs: 3600 })
      return
    }

    let targetProjectId = getPreviewProjectId()
    let createdQuietly = false
    const batchIds = new Set()
    const maxFileBytes = getMaxUploadFileBytes()
    const batchLabel = formatFileBatchLabel(list.map((f) => f.uploadName || f.name))
    ctx.showSpaceUploadNotice(
      list.length > 1 ? `正在上传 0 / ${list.length} 份资料 (0%)…` : `正在放入「项目空间」：${batchLabel}…`,
      { tone: 'uploading', autoHideMs: 0 },
    )

    try {
      if (!targetProjectId) {
        const seedName = (list[0]?.uploadName || list[0]?.name || '').replace(/\.[^.]+$/, '') || '新项目资料'
        const created = await ctx.createOrGetConsultProject(seedName, 'space_drop')
        targetProjectId = created.project.id
        createdQuietly = created.isNewlyCreated
        syncChatAndPreviewProject({ project: created.project, files: [], annotations: [], masterDoc: null })
        state.events = []
        state.lastSeq = 0
        rememberActiveProjectId(targetProjectId)
        ctx.enterWorkroomLayer()
        ctx.setViewMode('workroom')
        ctx.syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId: targetProjectId })
        ctx.renderWorkroomChrome()
        ctx.renderTimeline()
        ctx.connectWorkroomSse(targetProjectId)
      }

      const result = await projectUploadController.uploadFiles(list, {
        projectId: targetProjectId,
        prefix: null,
        maxFileBytes,
        resumed: true,
        notifyIntake: isManualReleaseProject(state.activeProject) && !state.me?.isExplicitOperator,
        intakeEntry: 'workspace',
        onFileStatus: ({ localId }) => {
          batchIds.add(localId)
        },
        onFileStatusesChange: (statuses) => {
          const others = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
            (u) => u && !batchIds.has(u.localId),
          )
          state.uploadingFiles = [
            ...others,
            ...statuses.map((item) => ({
              localId: item.localId,
              name: item.name,
              bytes: item.bytes,
              status: item.status,
              area: item.area || 'inputs',
              errorMessage: item.errorMessage,
            })),
          ]
          if (ctx.isStudioDrawerOpen()) {
            renderCurrentStudioDrawer()
          }
        },
        onProgress: (progress, feedback) => {
          if (progress.total > 1 || feedback.hasInstant) {
            ctx.showSpaceUploadNotice(feedback.text, {
              tone: 'uploading',
              autoHideMs: 0,
            })
          }
        },
      })

      await refreshPreviewOrActiveProject(targetProjectId, { syncEvents: createdQuietly })
      void refreshWorkspaceTree()

      // Immediately drop completed items from this batch once persisted in activeFiles
      state.uploadingFiles = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
        (u) => u && (!batchIds.has(u.localId) || u.status !== 'done'),
      )
      renderCurrentStudioDrawer()
      ctx.updateSpaceTriggerBadges()

      if (result.feedback.allFailed) {
        ctx.showSpaceUploadNotice(result.feedback.text || '文件上传失败，请重试', {
          tone: 'warn',
          autoHideMs: 5200,
        })
      } else if (result.feedback.hasErrors) {
        stageUploadedFilesForProject(targetProjectId, result.uploaded)
        ctx.renderComposerStagedBar()
        ctx.pulseSpaceTriggerBadges()
        ctx.showSpaceUploadNotice(result.feedback.text, { tone: 'warn', autoHideMs: 5600 })
      } else if (result.uploaded.length > 0) {
        stageUploadedFilesForProject(targetProjectId, result.uploaded)
        ctx.renderComposerStagedBar()
        if (state.events.length === 0 && isBlankProject(state.activeProject)) {
          ctx.renderTimeline()
        }
        ctx.pulseSpaceTriggerBadges()
        const uploadedLabel = formatFileBatchLabel(result.uploaded.map((f) => f.filename))
        const noticeText = result.feedback.hasInstant
          ? result.feedback.text
          : `已放入「项目空间」：${uploadedLabel}（已暂存，发消息或点「一并交给团队」后处理）`
        ctx.showSpaceUploadNotice(noticeText, { tone: 'ok', autoHideMs: 4200 })
        if (state.definition?.canvasPluginId === 'sheet') {
          const uploadedSheet = result.uploaded.find((f) =>
            ['.xlsx', '.xls', '.csv'].includes(getFileExtension(f?.filename)),
          )
          if (uploadedSheet && (window.innerWidth >= 1024 || ctx.workspaceCanvas?.isOpen())) {
            void ctx.openFileInWorkspaceCanvas(uploadedSheet)
          }
        }
      }

      if ((state.uploadingFiles || []).some((u) => batchIds.has(u.localId))) {
        setTimeout(() => {
          state.uploadingFiles = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
            (u) => u && !batchIds.has(u.localId),
          )
          renderCurrentStudioDrawer()
        }, 1600)
      }
    } catch (err) {
      state.uploadingFiles = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
        (u) => u && !batchIds.has(u.localId),
      )
      renderCurrentStudioDrawer()
      if (isActiveProjectLimitError(err)) {
        ctx.handleActiveProjectLimitError?.(err)
        ctx.showSpaceUploadNotice('')
        return
      }
      ctx.showSpaceUploadNotice(err?.message || '放入「项目空间」失败，请重试', { tone: 'warn', autoHideMs: 4000 })
    }
  }

  function openStudioProgressDrawer(tab = null) {
    if (tab === 'project' || tab === 'shared') {
      state.studioDrawerTab = tab
    }
    ctx.showSpaceUploadNotice('')
    ctx.renderQuotaSurfaces()
    renderCurrentStudioDrawer()
    ctx.openDrawer('drawer-studio')
    if (state.me?.authenticated) {
      void Promise.all([refreshWorkspaceTree(), refreshSharedSpaces()])
    }
  }

  function toggleStudioProgressDrawer(tab = 'project') {
    if (ctx.isStudioDrawerOpen() && (!tab || state.studioDrawerTab === tab)) {
      ctx.closeAllDrawers()
      return
    }
    openStudioProgressDrawer(tab)
  }

  async function handlePromoteProjectFile(file) {
    const targetPid = getPreviewProjectId()
    if (!targetPid || !file?.id) return
    try {
      const res = await api.promoteProjectFileToShared(targetPid, file.id)
      await refreshSharedSpaces()
      ctx.showSpaceUploadNotice(
        res.deduplicated
          ? `共享空间中已有「${file.filename}」`
          : `已存入「共享空间」：${file.filename}`,
        { tone: 'ok', autoHideMs: 3200 },
      )
    } catch (err) {
      ctx.showSpaceUploadNotice(err.message || '存入共享空间失败', { tone: 'warn', autoHideMs: 3800 })
    }
  }

  async function handleDeleteProjectFile(file) {
    const projectId = getPreviewProjectId()
    if (!projectId || !file?.id) return
    const wasCanvasFile = state.activeCanvasFileId === file.id
    try {
      await api.deleteProjectFile(projectId, file.id)
      if (Array.isArray(state.stagedFilesByProject[projectId])) {
        state.stagedFilesByProject[projectId] = state.stagedFilesByProject[projectId].filter(
          (item) => item && item.id !== file.id,
        )
        persistStagedFilesToSession()
      }
      ctx.workspaceCanvas?.invalidateBufferCache?.([file.id])
      await refreshPreviewOrActiveProject(projectId)
      ctx.renderComposerStagedBar()
      if (wasCanvasFile) {
        const nextTarget = ctx.workspaceCanvas?.getDefaultOpenFile()
        if (nextTarget) {
          void ctx.openFileInWorkspaceCanvas(nextTarget)
        } else {
          ctx.workspaceCanvas?.close({ skipFlush: true })
        }
      }
      ctx.showToast(`已从项目空间移除「${file.filename}」`)
    } catch (err) {
      ctx.showToast(err?.message || '移除项目文件失败', 'warn')
    }
  }

  async function handleImportSharedFileToProject(spaceFile) {
    if (!spaceFile?.id) return
    try {
      await ctx.ensureGuestAuthenticated()
      let targetProjectId = getPreviewProjectId()
      if (!targetProjectId) {
        const cleanName = String(spaceFile.filename || '').replace(/\.[^.]+$/, '').trim() || '共享资料项目'
        const created = await api.createProject({
          title: cleanName,
          workflowMode: 'direct',
          intakeData: { entry: 'blank_project' },
        })
        targetProjectId = created.project.id
        await ctx.openProject(targetProjectId)
        void ctx.refreshProjectsOnly().catch(() => {})
      }

      const res = await api.importSharedFileToProject(targetProjectId, spaceFile.id)
      if (res?.file) {
        stageUploadedFilesForProject(targetProjectId, [res.file])
      }
      await refreshPreviewOrActiveProject(targetProjectId)
      ctx.renderComposerStagedBar()
      if (!isPreviewDetachedFromChat() && state.events.length === 0 && (isBlankProject(state.activeProject) || isManualReleaseProject(state.activeProject))) {
        ctx.renderTimeline()
      }
      ctx.pulseSpaceTriggerBadges()
      ctx.showToast(
        res?.deduplicated
          ? `项目空间中已有「${spaceFile.filename}」`
          : `已将「${spaceFile.filename}」引入当前项目`,
        'ok',
        3400,
      )
      if (state.definition?.canvasPluginId === 'sheet' && res?.file) {
        const ext = getFileExtension(res.file.filename)
        if (['.xlsx', '.xls', '.csv'].includes(ext) && (window.innerWidth >= 1024 || ctx.workspaceCanvas?.isOpen())) {
          void ctx.openFileInWorkspaceCanvas(res.file)
        }
      }
    } catch (err) {
      if (isActiveProjectLimitError(err)) {
        ctx.handleActiveProjectLimitError?.(err)
        return
      }
      ctx.showToast(err?.message || '引入共享资料失败', 'warn')
    }
  }

  async function handleUploadSharedFiles(pickedFiles, dropMeta = null) {
    if (Array.isArray(dropMeta?.warnings) && dropMeta.warnings.length > 0) {
      ctx.showToast(dropMeta.warnings.join('；'), 'warn', 5500)
    }

    const list = Array.from(pickedFiles || []).filter(Boolean)
    if (list.length === 0) {
      const scanFb = formatScanFeedback(dropMeta, { emptyFolderLabel: '拖入的文件夹' })
      if (scanFb.text && scanFb.tone === 'warn') {
        ctx.showSpaceUploadNotice(scanFb.text, { tone: 'warn', autoHideMs: 3800 })
      } else {
        ctx.showSpaceUploadNotice('')
      }
      return
    }

    const maxFileBytes = getMaxUploadFileBytes()
    const batchLabel = formatFileBatchLabel(list.map((f) => f.uploadName || f.name))
    ctx.showSpaceUploadNotice(
      list.length > 1
        ? `正在上传 0 / ${list.length} 份资料 (0%) 到「共享空间」…`
        : `正在放入「共享空间」：${batchLabel}…`,
      { tone: 'uploading', autoHideMs: 0 },
    )
    try {
      await ctx.ensureGuestAuthenticated()
      const result = await sharedUploadController.uploadFiles(list, {
        maxFileBytes,
        targetLabel: '共享空间',
        batchLabel,
        onProgress: (progress, feedback) => {
          if (progress.total > 1) {
            ctx.showSpaceUploadNotice(feedback.text, {
              tone: 'uploading',
              autoHideMs: 0,
            })
          }
        },
      })
      await refreshSharedSpaces()
      if (result.feedback.hasErrors) {
        ctx.showSpaceUploadNotice(result.feedback.summary, { tone: 'warn', autoHideMs: 5200 })
      } else {
        ctx.showSpaceUploadNotice(`已放入「共享空间」：${batchLabel}`, { tone: 'ok', autoHideMs: 3400 })
      }
    } catch (err) {
      ctx.showSpaceUploadNotice(err.message || '上传共享空间失败', { tone: 'warn', autoHideMs: 4000 })
    }
  }

  async function handleDeleteSharedFile(file) {
    if (!file?.id) return
    if (!window.confirm(`确认从我的共享空间移除「${file.filename}」？`)) {
      return
    }
    try {
      await api.deleteSharedFile(file.id)
      await refreshSharedSpaces()
      ctx.showToast('已从共享空间移除')
    } catch (err) {
      ctx.showToast(err.message || '移除共享空间文件失败', 'warn')
    }
  }

  async function handlePurgeActiveProject() {
    if (!state.activeProjectId) return
    const billingEnabled = isBillingEnabled(state.definition)
    const zeroCost = isZeroCostContainer(state.definition)
    const confirmMsg = !billingEnabled
      ? '确认清理此工单及关联文件？'
      : zeroCost
        ? '确认删除此项目并清理云端文件？'
        : '确认销毁此项目并清理云端文件？未结算托管金额将自动退回账户。'
    if (!window.confirm(confirmMsg)) {
      return
    }
    const purgedId = state.activeProjectId
    try {
      await api.purgeProject(purgedId)
      ctx.closeAllDrawers()
      state.closeSse?.()
      state.closeSse = null
      ctx.workspaceCanvas?.close({ skipFlush: true })
      syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
      state.events = []
      rememberActiveProjectId(null)
      await ctx.refreshSessionData()
      const nextProject = (state.projects || []).find((p) => p && p.id !== purgedId && !p.purgedAt)
      if (nextProject) {
        await ctx.openProject(nextProject.id)
      } else if (state.me?.deliveryReleaseMode === 'manual_release' && isDocStudioBlankProjectSupported()) {
        await ctx.openDropIntakeView()
      } else {
        await ctx.startFreshConsultationView()
      }
      ctx.showToast('项目与云端文件已安全清理')
    } catch (err) {
      ctx.showToast(err.message, 'warn')
    }
  }

  function bindProjectRenameListeners() {
    el('btn-rename-project')?.addEventListener('click', () => startInlineProjectRename())
    el('workroom-title')?.addEventListener('dblclick', () => startInlineProjectRename())
    el('workroom-title-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void commitInlineProjectRename()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        cancelInlineProjectRename()
      }
    })
    el('workroom-title-input')?.addEventListener('blur', () => {
      void commitInlineProjectRename()
    })
  }

  return {
    cancelInlineProjectRename,
    startInlineProjectRename,
    commitInlineProjectRename,
    refreshSharedSpaces,
    refreshWorkspaceTree,
    renderCurrentStudioDrawer,
    handleUploadProjectFiles,
    openStudioProgressDrawer,
    toggleStudioProgressDrawer,
    handlePromoteProjectFile,
    handleDeleteProjectFile,
    handleImportSharedFileToProject,
    handleUploadSharedFiles,
    handleDeleteSharedFile,
    handlePurgeActiveProject,
    bindProjectRenameListeners,
  }
}

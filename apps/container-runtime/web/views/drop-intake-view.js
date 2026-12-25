// Zero-Friction Drop Intake view (`/?intake=drop` & default landing in manual_release mode).
// Consolidated onto ../kit/drop-upload-kit.js while preserving 100% of DOM IDs, CSS hooks,
// #drop-intake-resume-strip 48h resume toggle, and manual_release concierge drop semantics.

import * as api from '../modules/api.js'
import {
  DEFAULT_PREVIEW_LIMIT,
  bindDropUploadZone,
  createDropUploadController,
  findResumableDropProject,
  formatUploadBatchFeedback,
  renderUploadFileList,
  selectResumableDropProjectCandidates,
} from '../kit/drop-upload-kit.js'
import { deriveConsultTitleFromText, formatBytes, state, syncChatAndPreviewProject } from '../modules/state.js'
import { isActiveProjectLimitError } from '../kit/preview-switcher-kit.js'
import { getMaxProjectStorageBytes, getMaxUploadFileBytes } from './project-actions.js'
import { el } from './shell-ui.js'

function resolveDirectUploadMode() {
  return state.me?.directUploadEnabled || state.definition?.limits?.directUploadEnabled
    ? 'auto'
    : 'stream'
}

export function createDropIntakeView(ctx) {
  let dropIntakeListExpanded = false
  let dropIntakeSubmitting = false
  let dropIntakeScanNoticeTimer = null
  let dropZoneBinding = null
  let resumeCandidate = null
  let resumeModeEnabled = true
  let resumeProbeSeq = 0
  let lastProbedProjectsKey = ''

  const uploadController = createDropUploadController({
    uploadFile: (projectId, file, prefix, opts) => api.uploadProjectFile(projectId, file, prefix, opts),
    instantCheck: (projectId, items) => api.instantCheckProjectFiles(projectId, items),
    presignFile: (projectId, file, prefix, opts) => api.presignProjectFile(projectId, file, prefix, opts),
    completePresignedFile: (projectId, payload, opts) =>
      api.completePresignedProjectFile(projectId, payload, opts),
    uploadMode: resolveDirectUploadMode,
    notifyIntake: (projectId, payload) => api.notifyProjectIntake(projectId, payload),
    intakeNotifyEnabled: true,
    intakeNotifyEntry: 'concierge_drop',
    generateBatchId: () => api.generateIdempotencyKey('intake'),
    maxFileBytes: getMaxUploadFileBytes,
    maxProjectStorageBytes: getMaxProjectStorageBytes,
    onWarnings: (warnings) => {
      ctx.showToast(warnings.join('；'), 'warn', 5500)
    },
  })

  function renderDropIntakeResumeStrip() {
    const stripEl = el('drop-intake-resume-strip')
    const checkboxEl = el('drop-intake-resume-checkbox')
    const titleEl = el('drop-intake-resume-title')
    const metaEl = el('drop-intake-resume-meta')
    const switchBtn = el('btn-drop-intake-switch-new')
    const titleFieldEl = el('drop-intake-title-field')
    const submitBtn = el('btn-drop-intake-submit')

    if (!resumeCandidate?.project?.id) {
      stripEl?.classList.add('hidden')
      titleFieldEl?.classList.remove('hidden')
      if (submitBtn) submitBtn.textContent = '提交资料，交给专属团队'
      return
    }

    stripEl?.classList.remove('hidden')
    stripEl?.classList.toggle('is-new-project', !resumeModeEnabled)
    if (checkboxEl) checkboxEl.checked = resumeModeEnabled

    const projectTitle = resumeCandidate.project.title || '未命名项目'
    const count = resumeCandidate.existingFileCount
    const sizeLabel = formatBytes(resumeCandidate.existingTotalBytes)

    if (resumeModeEnabled) {
      if (titleEl) titleEl.textContent = `继续补传到《${projectTitle}》`
      if (metaEl) {
        metaEl.textContent = `已收 ${count} 份（${sizeLabel}），重拖原文件夹自动跳过已传文件`
      }
      if (switchBtn) switchBtn.textContent = '新建独立项目'
      titleFieldEl?.classList.add('hidden')
      if (submitBtn) submitBtn.textContent = '继续补传资料到该项目'
    } else {
      if (titleEl) titleEl.textContent = `本次将新建独立项目（不合并到《${projectTitle}》）`
      if (metaEl) {
        metaEl.textContent = `原项目已收 ${count} 份（${sizeLabel}），勾选左侧或点右侧可随时恢复补传`
      }
      if (switchBtn) switchBtn.textContent = '恢复补传'
      titleFieldEl?.classList.remove('hidden')
      if (submitBtn) submitBtn.textContent = '提交资料，交给专属团队'
    }
  }

  async function refreshDropIntakeResumeCandidate({ force = false } = {}) {
    if (!state.me?.authenticated || !Array.isArray(state.projects) || state.projects.length === 0) {
      resumeCandidate = null
      lastProbedProjectsKey = ''
      renderDropIntakeResumeStrip()
      return
    }
    const candidates = selectResumableDropProjectCandidates(state.projects)
    if (candidates.length === 0) {
      resumeCandidate = null
      lastProbedProjectsKey = ''
      renderDropIntakeResumeStrip()
      return
    }
    const key = candidates
      .slice(0, 3)
      .map((p) => `${p.id}:${p.updatedAt || p.createdAt || ''}`)
      .join('|')
    if (!force && key === lastProbedProjectsKey) {
      renderDropIntakeResumeStrip()
      return
    }
    lastProbedProjectsKey = key
    const seq = ++resumeProbeSeq
    const found = await findResumableDropProject({
      projects: state.projects,
      listFilesFn: (projectId) => api.listProjectFiles(projectId),
    })
    if (seq !== resumeProbeSeq) return
    if (found) {
      if (!resumeCandidate || resumeCandidate.project.id !== found.project.id) {
        resumeModeEnabled = true
      }
      resumeCandidate = found
    } else {
      resumeCandidate = null
    }
    renderDropIntakeResumeStrip()
  }

  function syncDropIntakeFooterLinks() {
    const myBtn = el('btn-drop-my-projects')
    if (myBtn) {
      const cnt = Array.isArray(state.projects) ? state.projects.length : 0
      myBtn.classList.toggle('hidden', cnt === 0)
      myBtn.textContent = cnt > 0 ? `我的项目 (${cnt})` : '我的项目'
    }
    const inboxBtn = el('btn-drop-operator-inbox')
    if (inboxBtn) {
      const isOp = Boolean(state.me?.isExplicitOperator)
      const cnt = Array.isArray(state.operatorProjects) ? state.operatorProjects.length : 0
      inboxBtn.classList.toggle('hidden', !isOp)
      inboxBtn.textContent = cnt > 0 ? `打开客户收件箱 (${cnt})` : '打开客户收件箱'
    }
    if (state.viewMode === 'drop-intake') {
      void refreshDropIntakeResumeCandidate()
    }
  }

  function setDropIntakeScanStatus(text, { autoClearMs = 0 } = {}) {
    const statusEl = el('drop-intake-scan-status')
    if (dropIntakeScanNoticeTimer) {
      clearTimeout(dropIntakeScanNoticeTimer)
      dropIntakeScanNoticeTimer = null
    }
    if (!statusEl) return
    if (!text) {
      statusEl.textContent = ''
      statusEl.classList.add('hidden')
      return
    }
    statusEl.textContent = text
    statusEl.classList.remove('hidden')
    if (autoClearMs > 0) {
      dropIntakeScanNoticeTimer = setTimeout(() => {
        dropIntakeScanNoticeTimer = null
        if (!uploadController.getState().scanning) {
          statusEl.textContent = ''
          statusEl.classList.add('hidden')
        }
      }, autoClearMs)
    }
  }

  function renderDropIntakeFileList() {
    const rendered = renderUploadFileList(el('drop-intake-file-list'), {
      files: uploadController.getFiles(),
      maxProjectStorageBytes: getMaxProjectStorageBytes(),
      previewLimit: DEFAULT_PREVIEW_LIMIT,
      expanded: dropIntakeListExpanded,
      formatBytes,
      toggleButtonId: 'btn-drop-intake-toggle-list',
      onClear: () => {
        uploadController.clearFiles()
        dropIntakeListExpanded = false
        renderDropIntakeFileList()
        syncDropIntakeSubmitState()
      },
      onRemove: (idx) => {
        uploadController.removeFileAt(idx)
        renderDropIntakeFileList()
        syncDropIntakeSubmitState()
      },
      onToggleExpand: (nextExpanded) => {
        dropIntakeListExpanded = nextExpanded
        renderDropIntakeFileList()
      },
    })
    dropIntakeListExpanded = rendered.expanded
  }

  function addDropIntakeFiles(fileList) {
    const { added } = uploadController.addFiles(fileList)
    renderDropIntakeFileList()
    syncDropIntakeSubmitState()
    return added
  }

  function applyDropIntakeExtraction(extracted) {
    if (!extracted) return
    renderDropIntakeFileList()
    syncDropIntakeSubmitState()

    const feedback = extracted.feedback
    if (!extracted.files?.length) {
      if (feedback?.text && feedback.tone === 'warn') {
        ctx.showToast(feedback.text, 'warn', 4200)
      }
      setDropIntakeScanStatus('')
      return
    }
    if (feedback?.text) {
      setDropIntakeScanStatus(feedback.text, { autoClearMs: 4200 })
    } else {
      setDropIntakeScanStatus('')
    }
  }

  function syncDropIntakeSubmitState() {
    const btn = el('btn-drop-intake-submit')
    if (!btn) return
    const notes = el('drop-intake-notes')?.value?.trim() || ''
    const snap = uploadController.getState()
    btn.disabled = dropIntakeSubmitting || snap.scanning || (snap.count === 0 && !notes)
  }

  async function openDropIntakeView() {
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
    ctx.renderComposerAttachments()
    ctx.showBanner('')
    ctx.enterWorkroomLayer()
    ctx.setViewMode('drop-intake')
    ctx.syncBrowserUrl({ layer: 'workroom', viewMode: 'drop-intake', projectId: null })
    el('drop-intake-invite-pill')?.classList.toggle('hidden', !ctx.pendingInviteCode)
    renderDropIntakeFileList()
    syncDropIntakeSubmitState()
    syncDropIntakeFooterLinks()
    void refreshDropIntakeResumeCandidate({ force: true })
    ctx.refreshFrontdeskIndicator()
    ctx.refreshAccountAndProjectDrawers()
  }

  async function handleDropIntakeSubmit(evt) {
    evt.preventDefault()
    if (dropIntakeSubmitting || uploadController.getState().scanning) return
    const notes = el('drop-intake-notes')?.value?.trim() || ''
    const customTitle = el('drop-intake-title')?.value?.trim() || ''
    const errEl = el('drop-intake-error')
    const statusEl = el('drop-intake-status')
    const submitBtn = el('btn-drop-intake-submit')

    errEl?.classList.add('hidden')
    const selectedFiles = uploadController.getFiles()
    if (selectedFiles.length === 0 && !notes) return

    const selectionSummary = uploadController.getSelectionSummary()
    if (selectionSummary.overProjectQuota) {
      if (errEl) {
        errEl.textContent = `所选资料总大小（${formatBytes(selectionSummary.totalBytes)}）超过单项目 ${formatBytes(selectionSummary.maxProjectStorageBytes)} 额度，请移除部分大文件后重试`
        errEl.classList.remove('hidden')
      }
      return
    }

    const accessOk = await ctx.ensureAiAccessBeforeAction()
    if (!accessOk) return

    const isResuming = Boolean(resumeModeEnabled && resumeCandidate?.project?.id)

    dropIntakeSubmitting = true
    syncDropIntakeSubmitState()
    if (statusEl) {
      statusEl.textContent = isResuming ? '正在核对项目已传文件…' : '正在准备专属交付空间…'
    }

    try {
      await ctx.ensureGuestAuthenticated()
      let project
      if (isResuming) {
        project = resumeCandidate.project
      } else {
        const firstFileName = selectedFiles[0]?.uploadName || selectedFiles[0]?.name || ''
        const firstFileStem = firstFileName.replace(/\.[^.]+$/, '').trim()
        const title =
          customTitle ||
          firstFileStem ||
          (notes ? deriveConsultTitleFromText(notes) : `项目资料交付 ${new Date().toISOString().slice(0, 10)}`)

        const created = await api.createProject({
          title,
          workflowMode: 'direct',
          intakeData: { entry: 'concierge_drop' },
        })
        project = created.project
      }

      const maxFileBytes = getMaxUploadFileBytes()
      let uploadRes = null

      if (selectedFiles.length > 0) {
        if (statusEl) {
          statusEl.textContent = isResuming
            ? `正在核对已传文件 (${selectedFiles.length} 份)…`
            : `正在上传 0 / ${selectedFiles.length} 份资料 (0%)…`
        }
        uploadRes = await uploadController.uploadQueue({
          projectId: project.id,
          prefix: null,
          maxFileBytes,
          resumed: isResuming,
          notifyIntake: true,
          intakeEntry: 'concierge_drop',
          onProgress: (_progress, feedback) => {
            if (statusEl) {
              statusEl.textContent = feedback.text
            }
          },
        })
      }

      if (uploadRes && uploadRes.feedback.allFailed && !notes) {
        if (!isResuming) {
          try {
            await api.purgeProject(project.id)
          } catch {
            // best-effort cleanup of empty newly-created project only
          }
        }
        if (errEl) {
          errEl.textContent = uploadRes.feedback.summary
          errEl.classList.remove('hidden')
        }
        return
      }

      if (notes) {
        if (statusEl) statusEl.textContent = '正在提交补充要求…'
        await api.postProjectMessage(project.id, {
          body: notes,
          format: 'plain',
          attachments: [],
        })
        if (!uploadRes?.intakeNotifyPromise) {
          void uploadController.triggerIntakeNotify({
            projectId: project.id,
            fileCount: 0,
            totalBytes: 0,
            entry: 'concierge_drop',
          })
        }
      }

      uploadController.clearFiles()
      dropIntakeListExpanded = false
      lastProbedProjectsKey = ''
      el('drop-intake-form')?.reset()
      renderDropIntakeFileList()
      setDropIntakeScanStatus('')

      await ctx.refreshSessionData()
      await ctx.openProject(project.id)

      const feedback =
        uploadRes?.feedback ||
        formatUploadBatchFeedback(
          { uploaded: [], errors: [], skippedExistingCount: 0, instantDedupedCount: 0, uploadedNewCount: 0 },
          { maxFileBytes, resumed: isResuming },
        )
      if (feedback.hasErrors) {
        ctx.showToast(feedback.text, 'warn', 6000)
      } else {
        ctx.showToast(feedback.text, 'ok', 4500)
      }
    } catch (err) {
      if (isActiveProjectLimitError(err)) {
        ctx.handleActiveProjectLimitError?.(err)
      }
      if (errEl) {
        errEl.textContent = err?.message || '提交资料失败，请重试'
        errEl.classList.remove('hidden')
      }
    } finally {
      dropIntakeSubmitting = false
      if (statusEl) statusEl.textContent = ''
      if (submitBtn) syncDropIntakeSubmitState()
    }
  }

  function bindDropIntakeListeners() {
    dropZoneBinding?.destroy?.()
    dropZoneBinding = bindDropUploadZone({
      controller: uploadController,
      dropZoneEl: el('drop-intake-zone'),
      pageDropEl: el('view-drop-intake'),
      fileInputEl: el('drop-intake-file-input'),
      folderInputEl: el('drop-intake-folder-input'),
      pickFileBtnEl: el('btn-drop-intake-pick'),
      pickFolderBtnEl: el('btn-drop-intake-pick-folder'),
      autoQueue: true,
      onScanStart: () => {
        syncDropIntakeSubmitState()
        setDropIntakeScanStatus('正在读取文件夹内容…')
      },
      onScanProgress: ({ foundCount }) => {
        if (foundCount > 0) {
          setDropIntakeScanStatus(`正在读取文件夹内容… 已发现 ${foundCount} 份资料`)
        } else {
          setDropIntakeScanStatus('正在读取文件夹内容…')
        }
      },
      onFilesExtracted: (extracted) => {
        applyDropIntakeExtraction(extracted)
      },
      onDropError: () => {
        setDropIntakeScanStatus('')
        ctx.showToast('读取文件夹内容失败，请重试或点击「选择文件夹」', 'warn', 4500)
      },
      onScanEnd: () => {
        syncDropIntakeSubmitState()
      },
    })

    el('drop-intake-resume-checkbox')?.addEventListener('change', (e) => {
      resumeModeEnabled = Boolean(e.target.checked)
      renderDropIntakeResumeStrip()
    })
    el('btn-drop-intake-switch-new')?.addEventListener('click', () => {
      resumeModeEnabled = !resumeModeEnabled
      renderDropIntakeResumeStrip()
    })
    el('drop-intake-notes')?.addEventListener('input', syncDropIntakeSubmitState)
    el('drop-intake-form')?.addEventListener('submit', (e) => void handleDropIntakeSubmit(e))
    el('btn-drop-my-projects')?.addEventListener('click', () => {
      state.projectDrawerTab = 'mine'
      ctx.refreshAccountAndProjectDrawers()
      ctx.openDrawer('drawer-projects')
    })
    el('btn-drop-operator-inbox')?.addEventListener('click', () => {
      state.projectDrawerTab = 'inbox'
      ctx.refreshAccountAndProjectDrawers()
      ctx.openDrawer('drawer-projects')
      void ctx.refreshOperatorInbox()
    })
    el('btn-drop-full-workroom')?.addEventListener('click', () => {
      void ctx.startFreshConsultationView()
    })
  }

  async function uploadFilesToPersonalSpace(rawFiles) {
    const v5 = ctx.v5Shell || (typeof window !== 'undefined' ? window.__v5Shell : null)
    if (v5 && typeof v5.uploadFilesToPersonalSpace === 'function') {
      return v5.uploadFilesToPersonalSpace(rawFiles)
    }
    return api.uploadPersonalSpaceFiles(rawFiles, { maxFileBytes: getMaxUploadFileBytes() })
  }

  return {
    syncDropIntakeFooterLinks,
    renderDropIntakeFileList,
    addDropIntakeFiles,
    syncDropIntakeSubmitState,
    openDropIntakeView,
    handleDropIntakeSubmit,
    bindDropIntakeListeners,
    uploadFilesToPersonalSpace,
  }
}

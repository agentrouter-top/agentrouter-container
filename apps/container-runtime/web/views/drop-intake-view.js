// Zero-Friction Drop Intake view (`/?intake=drop` & default landing in manual_release mode).
// Supports drag-and-drop of individual files and recursive folders, folder picker, and chunked batch upload.

import * as api from '../modules/api.js'
import {
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
} from '../modules/folder-drop.js'
import {
  findResumableDropProject,
  formatUploadCompletionSummary,
  formatUploadFailureSummary,
  formatUploadProgressText,
  selectResumableDropProjectCandidates,
} from '../modules/resumable-uploader.js'
import { deriveConsultTitleFromText, formatBytes, state } from '../modules/state.js'
import { getMaxProjectStorageBytes, getMaxUploadFileBytes } from './project-actions.js'
import { el } from './shell-ui.js'

const DROP_INTAKE_PREVIEW_LIMIT = 50

export function createDropIntakeView(ctx) {
  let dropIntakeFiles = []
  let dropIntakeListExpanded = false
  let dropIntakeSubmitting = false
  let dropIntakeScanning = false
  let dropIntakeScanNoticeTimer = null
  let resumeCandidate = null
  let resumeModeEnabled = true
  let resumeProbeSeq = 0
  let lastProbedProjectsKey = ''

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
        if (!dropIntakeScanning) {
          statusEl.textContent = ''
          statusEl.classList.add('hidden')
        }
      }, autoClearMs)
    }
  }

  function renderDropIntakeFileList() {
    const listEl = el('drop-intake-file-list')
    if (!listEl) return
    listEl.replaceChildren()
    if (dropIntakeFiles.length === 0) {
      dropIntakeListExpanded = false
      listEl.classList.add('hidden')
      return
    }
    listEl.classList.remove('hidden')
    if (dropIntakeFiles.length <= DROP_INTAKE_PREVIEW_LIMIT) {
      dropIntakeListExpanded = false
    }

    let totalBytes = 0
    const folderSet = new Set()
    for (const f of dropIntakeFiles) {
      totalBytes += Number(f?.size) || 0
      const p = f?.displayPath || f?.relativePath || ''
      const slashIdx = p.lastIndexOf('/')
      if (slashIdx > 0) {
        folderSet.add(p.slice(0, slashIdx))
      }
    }
    const maxProjectStorageBytes = getMaxProjectStorageBytes()
    const overProjectQuota = maxProjectStorageBytes > 0 && totalBytes > maxProjectStorageBytes

    const head = document.createElement('div')
    head.className = 'drop-intake-list-head'
    const summarySpan = document.createElement('span')
    const folderPart = folderSet.size > 0 ? `（${folderSet.size} 个文件夹）` : ''
    const quotaPart =
      maxProjectStorageBytes > 0 ? ` / ${formatBytes(maxProjectStorageBytes)} 额度` : ''
    summarySpan.textContent = `已选 ${dropIntakeFiles.length} 份资料${folderPart} · 共 ${formatBytes(totalBytes)}${quotaPart}`
    const clearBtn = document.createElement('button')
    clearBtn.type = 'button'
    clearBtn.className = 'link-btn'
    clearBtn.textContent = '清空'
    clearBtn.addEventListener('click', () => {
      dropIntakeFiles = []
      dropIntakeListExpanded = false
      renderDropIntakeFileList()
      syncDropIntakeSubmitState()
    })
    head.append(summarySpan, clearBtn)
    listEl.appendChild(head)

    if (overProjectQuota) {
      const warnEl = document.createElement('div')
      warnEl.className = 'drop-intake-quota-warn'
      warnEl.textContent = `当前已选资料总大小（${formatBytes(totalBytes)}）超过单项目 ${formatBytes(maxProjectStorageBytes)} 额度，请移除部分大文件后再提交`
      listEl.appendChild(warnEl)
    }

    const visibleCount = dropIntakeListExpanded
      ? dropIntakeFiles.length
      : Math.min(dropIntakeFiles.length, DROP_INTAKE_PREVIEW_LIMIT)
    const frag = document.createDocumentFragment()

    for (let idx = 0; idx < visibleCount; idx += 1) {
      const f = dropIntakeFiles[idx]
      const displayName = f.uploadName || f.name
      const displayPath = f.displayPath || f.relativePath || ''
      const folderPrefix = displayPath.includes('/')
        ? displayPath.slice(0, displayPath.lastIndexOf('/'))
        : ''

      const row = document.createElement('div')
      row.className = 'drop-intake-file-row'

      const info = document.createElement('div')
      info.className = 'drop-intake-file-info'
      const nameEl = document.createElement('span')
      nameEl.className = 'drop-intake-file-name'
      nameEl.textContent = displayName
      if (displayPath) nameEl.title = displayPath
      info.appendChild(nameEl)

      if (folderPrefix) {
        const pathEl = document.createElement('span')
        pathEl.className = 'drop-intake-file-path'
        pathEl.textContent = folderPrefix
        pathEl.title = displayPath
        info.appendChild(pathEl)
      }

      const sizeEl = document.createElement('span')
      sizeEl.className = 'drop-intake-file-size'
      sizeEl.textContent = formatBytes(f.size)
      info.appendChild(sizeEl)

      const rmBtn = document.createElement('button')
      rmBtn.type = 'button'
      rmBtn.className = 'drop-intake-file-remove'
      rmBtn.setAttribute('aria-label', `移除 ${displayName}`)
      rmBtn.title = `移除 ${displayName}`
      rmBtn.textContent = '×'
      rmBtn.addEventListener('click', () => {
        dropIntakeFiles.splice(idx, 1)
        renderDropIntakeFileList()
        syncDropIntakeSubmitState()
      })

      row.append(info, rmBtn)
      frag.appendChild(row)
    }

    listEl.appendChild(frag)

    if (dropIntakeFiles.length > DROP_INTAKE_PREVIEW_LIMIT) {
      const remaining = dropIntakeFiles.length - DROP_INTAKE_PREVIEW_LIMIT
      const toggleBtn = document.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.id = 'btn-drop-intake-toggle-list'
      toggleBtn.className = 'drop-intake-expand-btn'
      toggleBtn.textContent = dropIntakeListExpanded ? '收起列表' : `展开查看其余 ${remaining} 份`
      toggleBtn.addEventListener('click', () => {
        dropIntakeListExpanded = !dropIntakeListExpanded
        renderDropIntakeFileList()
      })
      listEl.appendChild(toggleBtn)
    }
  }

  function addDropIntakeFiles(fileList) {
    const incoming = Array.from(fileList || []).filter(Boolean)
    if (incoming.length === 0) return 0
    const existingKeys = new Set()
    for (const existing of dropIntakeFiles) {
      const existingIdentity =
        existing.displayPath || existing.relativePath || existing.originalName || existing.name
      existingKeys.add(`${existingIdentity}\0${existing.size}\0${existing.lastModified}`)
    }
    let added = 0
    for (const f of incoming) {
      const incomingIdentity = f.displayPath || f.relativePath || f.originalName || f.name
      const key = `${incomingIdentity}\0${f.size}\0${f.lastModified}`
      if (!existingKeys.has(key)) {
        existingKeys.add(key)
        dropIntakeFiles.push(f)
        added += 1
      }
    }
    renderDropIntakeFileList()
    syncDropIntakeSubmitState()
    return added
  }

  function applyDropIntakeExtraction(extracted) {
    if (!extracted) return
    if (Array.isArray(extracted.warnings) && extracted.warnings.length > 0) {
      ctx.showToast(extracted.warnings.join('；'), 'warn', 5500)
    }
    if (!Array.isArray(extracted.files) || extracted.files.length === 0) {
      if (extracted.skippedJunkCount > 0) {
        ctx.showToast('文件夹中仅包含系统临时文件，未发现可上传资料', 'warn', 4200)
      } else if (extracted.folderCount > 0) {
        ctx.showToast('所选文件夹为空，未发现可上传资料', 'warn', 4200)
      }
      setDropIntakeScanStatus('')
      return
    }
    const added = addDropIntakeFiles(extracted.files)
    if (extracted.folderCount > 0 || extracted.skippedJunkCount > 0) {
      const skippedNote =
        extracted.skippedJunkCount > 0 ? `（已自动忽略 ${extracted.skippedJunkCount} 个系统临时文件）` : ''
      setDropIntakeScanStatus(`已读取 ${added} 份资料${skippedNote}`, { autoClearMs: 4200 })
    } else {
      setDropIntakeScanStatus('')
    }
  }

  function syncDropIntakeSubmitState() {
    const btn = el('btn-drop-intake-submit')
    if (!btn) return
    const notes = el('drop-intake-notes')?.value?.trim() || ''
    btn.disabled = dropIntakeSubmitting || dropIntakeScanning || (dropIntakeFiles.length === 0 && !notes)
  }

  async function openDropIntakeView() {
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
    }
    state.activeProjectId = null
    state.activeProject = null
    state.activeFiles = []
    state.events = []
    state.annotations = []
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
    if (dropIntakeSubmitting || dropIntakeScanning) return
    const notes = el('drop-intake-notes')?.value?.trim() || ''
    const customTitle = el('drop-intake-title')?.value?.trim() || ''
    const errEl = el('drop-intake-error')
    const statusEl = el('drop-intake-status')
    const submitBtn = el('btn-drop-intake-submit')

    errEl?.classList.add('hidden')
    if (dropIntakeFiles.length === 0 && !notes) return

    const maxProjectStorageBytes = getMaxProjectStorageBytes()
    const selectedTotalBytes = dropIntakeFiles.reduce((sum, f) => sum + (Number(f?.size) || 0), 0)
    if (maxProjectStorageBytes > 0 && selectedTotalBytes > maxProjectStorageBytes) {
      if (errEl) {
        errEl.textContent = `所选资料总大小（${formatBytes(selectedTotalBytes)}）超过单项目 ${formatBytes(maxProjectStorageBytes)} 额度，请移除部分大文件后重试`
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
        const firstFileName = dropIntakeFiles[0]?.uploadName || dropIntakeFiles[0]?.name || ''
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

      let uploadRes = {
        uploaded: [],
        errors: [],
        skippedExistingCount: 0,
        instantDedupedCount: 0,
        uploadedNewCount: 0,
        summary: '',
        completionSummary: '',
      }
      if (dropIntakeFiles.length > 0) {
        if (statusEl) {
          statusEl.textContent = isResuming
            ? `正在核对已传文件 (${dropIntakeFiles.length} 份)…`
            : `正在上传 0 / ${dropIntakeFiles.length} 份资料 (0%)…`
        }
        uploadRes = await api.uploadProjectFiles(project.id, dropIntakeFiles, {
          prefix: null,
          maxFileBytes,
          onProgress: (progress) => {
            if (statusEl) {
              statusEl.textContent = formatUploadProgressText(progress)
            }
          },
        })
      }

      if (uploadRes.errors.length > 0 && uploadRes.uploaded.length === 0 && !notes) {
        if (!isResuming) {
          try {
            await api.purgeProject(project.id)
          } catch {
            // best-effort cleanup of empty newly-created project only
          }
        }
        if (errEl) {
          errEl.textContent =
            uploadRes.summary || formatUploadFailureSummary(uploadRes.uploaded, uploadRes.errors, maxFileBytes)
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
      }

      dropIntakeFiles = []
      dropIntakeListExpanded = false
      lastProbedProjectsKey = ''
      el('drop-intake-form')?.reset()
      renderDropIntakeFileList()
      setDropIntakeScanStatus('')

      await ctx.refreshSessionData()
      await ctx.openProject(project.id)
      const completionMsg = formatUploadCompletionSummary(uploadRes, {
        maxFileBytes,
        resumed: isResuming,
      })
      if (uploadRes.errors.length > 0) {
        ctx.showToast(completionMsg, 'warn', 6000)
      } else {
        ctx.showToast(completionMsg, 'ok', 4500)
      }
    } catch (err) {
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
    // Zero-Friction Drop Intake bindings (supports files + recursive folders)
    const dropSectionEl = el('view-drop-intake')
    const dropZoneEl = el('drop-intake-zone')
    const dropFileInput = el('drop-intake-file-input')
    const dropFolderInput = el('drop-intake-folder-input')

    const onScanProgress = ({ foundCount }) => {
      if (foundCount > 0) {
        setDropIntakeScanStatus(`正在读取文件夹内容… 已发现 ${foundCount} 份资料`)
      } else {
        setDropIntakeScanStatus('正在读取文件夹内容…')
      }
    }

    const handleDropIntakeDataTransfer = (dataTransfer) => {
      const existingNames = dropIntakeFiles.map((f) => f.uploadName || f.name)
      // Snapshot DataTransfer synchronously BEFORE awaiting folder traversal
      const extractionPromise = extractFilesFromDataTransfer(dataTransfer, {
        existingNames,
        onProgress: onScanProgress,
      })
      dropIntakeScanning = true
      syncDropIntakeSubmitState()
      setDropIntakeScanStatus('正在读取文件夹内容…')
      void extractionPromise
        .then((extracted) => {
          applyDropIntakeExtraction(extracted)
        })
        .catch(() => {
          setDropIntakeScanStatus('')
          ctx.showToast('读取文件夹内容失败，请重试或点击「选择文件夹」', 'warn', 4500)
        })
        .finally(() => {
          dropIntakeScanning = false
          syncDropIntakeSubmitState()
        })
    }

    el('btn-drop-intake-pick')?.addEventListener('click', (e) => {
      e.stopPropagation()
      dropFileInput?.click()
    })
    el('btn-drop-intake-pick-folder')?.addEventListener('click', (e) => {
      e.stopPropagation()
      dropFolderInput?.click()
    })
    dropZoneEl?.addEventListener('click', (e) => {
      if (e.target?.closest?.('button')) return
      dropFileInput?.click()
    })
    dropZoneEl?.addEventListener('keydown', (e) => {
      if (e.target?.closest?.('button')) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        dropFileInput?.click()
      }
    })
    dropZoneEl?.addEventListener('dragenter', (e) => {
      if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
      e.preventDefault()
      dropZoneEl.classList.add('is-drag-over')
    })
    dropZoneEl?.addEventListener('dragover', (e) => {
      if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      dropZoneEl.classList.add('is-drag-over')
    })
    dropZoneEl?.addEventListener('dragleave', (e) => {
      if (!dropZoneEl.contains(e.relatedTarget)) {
        dropZoneEl.classList.remove('is-drag-over')
      }
    })
    dropZoneEl?.addEventListener('drop', (e) => {
      dropZoneEl.classList.remove('is-drag-over')
      e.preventDefault()
      e.stopPropagation()
      handleDropIntakeDataTransfer(e.dataTransfer)
    })
    // Prevent accidental browser navigation when dropping near the dropzone on /?intake=drop
    dropSectionEl?.addEventListener('dragover', (e) => {
      if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      dropZoneEl?.classList.add('is-drag-over')
    })
    dropSectionEl?.addEventListener('dragleave', (e) => {
      if (!dropSectionEl.contains(e.relatedTarget)) {
        dropZoneEl?.classList.remove('is-drag-over')
      }
    })
    dropSectionEl?.addEventListener('drop', (e) => {
      if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
      dropZoneEl?.classList.remove('is-drag-over')
      e.preventDefault()
      e.stopPropagation()
      handleDropIntakeDataTransfer(e.dataTransfer)
    })
    dropFileInput?.addEventListener('change', (e) => {
      const existingNames = dropIntakeFiles.map((f) => f.uploadName || f.name)
      applyDropIntakeExtraction(
        extractFilesFromInputFileList(e.target.files, { existingNames, onProgress: onScanProgress }),
      )
      e.target.value = ''
    })
    dropFolderInput?.addEventListener('change', (e) => {
      const existingNames = dropIntakeFiles.map((f) => f.uploadName || f.name)
      applyDropIntakeExtraction(
        extractFilesFromInputFileList(e.target.files, { existingNames, onProgress: onScanProgress }),
      )
      e.target.value = ''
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

  return {
    syncDropIntakeFooterLinks,
    renderDropIntakeFileList,
    addDropIntakeFiles,
    syncDropIntakeSubmitState,
    openDropIntakeView,
    handleDropIntakeSubmit,
    bindDropIntakeListeners,
  }
}

// Returning-Customer Quick Upload View (`workflowMode: 'direct'`).

import * as api from '../modules/api.js'
import { describeSelectedFiles, renderQuickUploadView } from '../modules/account-drawer.js'
import {
  formatUploadCompletionSummary,
  formatUploadFailureSummary,
  formatUploadProgressText,
} from '../modules/resumable-uploader.js'
import { state } from '../modules/state.js'
import { getMaxUploadFileBytes } from './project-actions.js'
import { el } from './shell-ui.js'

export function createQuickUploadView(ctx) {
  function openQuickUploadViewImpl() {
    state.preQuickUploadView =
      state.viewMode === 'workroom' && state.activeProjectId && state.activeProject
        ? 'workroom'
        : 'welcome'
    ctx.enterWorkroomLayer()
    renderQuickUploadView({
      definition: state.definition,
      vaultProfiles: state.vaultProfiles,
      fieldsContainer: el('quick-optional-fields'),
      vaultContainer: el('quick-vault-container'),
    })
    el('quick-upload-error')?.classList.add('hidden')
    ctx.setViewMode('quick-upload')
    ctx.syncBrowserUrl({ layer: 'workroom', viewMode: 'quick-upload', projectId: null })
  }

  async function handleQuickUploadSubmit(evt) {
    evt.preventDefault()
    const filesInput = el('quick-files-input')
    const pickedFiles = Array.from(filesInput?.files || [])
    const errEl = el('quick-upload-error')
    const statusEl = el('quick-upload-status')
    const submitBtn = el('btn-quick-submit')

    errEl?.classList.add('hidden')
    if (pickedFiles.length === 0) {
      if (errEl) {
        errEl.textContent = '请至少选择一份要交付的材料文件。'
        errEl.classList.remove('hidden')
      }
      return
    }

    submitBtn.disabled = true
    if (statusEl) statusEl.textContent = '正在准备项目空间…'

    try {
      await ctx.ensureGuestAuthenticated()

      const rawTitle = el('quick-title-input')?.value.trim() || ''
      const baseFilename = pickedFiles[0].name.replace(/\.[^.]+$/, '')
      const title = rawTitle || `${baseFilename || '快捷交付项目'}`
      const notes = el('quick-notes-input')?.value.trim() || ''

      const intakeData = { entry: 'returning_quick_upload' }
      if (notes) intakeData.special_notes = notes

      const optionalFields = el('quick-optional-fields')?.querySelectorAll('[data-quick-field-id]') || []
      for (const input of optionalFields) {
        const id = input.dataset.quickFieldId
        const type = input.dataset.quickFieldType
        if (type === 'boolean') {
          intakeData[id] = input.checked
        } else if (type === 'multiselect') {
          const vals = Array.from(input.selectedOptions).map((o) => o.value)
          if (vals.length > 0) intakeData[id] = vals
        } else if (type === 'number') {
          if (input.value !== '') intakeData[id] = Number(input.value)
        } else if (input.value !== '') {
          intakeData[id] = input.value
        }
      }

      const vaultSel = el('quick-vault-profile')
      const mountedVaultProfileId = vaultSel?.value || undefined

      const created = await api.createProject({
        title,
        workflowMode: 'direct',
        intakeData,
        mountedVaultProfileId,
      })
      const project = created.project

      const maxFileBytes = getMaxUploadFileBytes()
      const uploadRes = await api.uploadProjectFiles(project.id, pickedFiles, {
        prefix: null,
        maxFileBytes,
        onProgress: (progress) => {
          if (statusEl) statusEl.textContent = formatUploadProgressText(progress)
        },
      })

      if (uploadRes.errors.length > 0 && uploadRes.uploaded.length === 0) {
        try {
          await api.purgeProject(project.id)
        } catch {
          // best-effort cleanup of empty project
        }
        if (errEl) {
          errEl.textContent =
            uploadRes.summary || formatUploadFailureSummary(uploadRes.uploaded, uploadRes.errors, maxFileBytes)
          errEl.classList.remove('hidden')
        }
        return
      }

      if (notes) {
        await api.postProjectMessage(project.id, {
          body: notes,
          format: 'plain',
          attachments: [],
        })
      }

      el('quick-upload-form')?.reset()
      if (el('quick-files-preview')) {
        el('quick-files-preview').textContent = '支持 PDF、Word、Excel、ZIP 等常见格式'
      }

      await ctx.refreshSessionData()
      await ctx.openProject(project.id)
      if (uploadRes.errors.length > 0) {
        ctx.showToast(formatUploadCompletionSummary(uploadRes, { maxFileBytes }), 'warn', 6000)
      } else {
        ctx.showToast(
          formatUploadCompletionSummary(uploadRes, {
            maxFileBytes,
            allSuccessDefault: '材料已上传，工作室已为您启动交付',
          }),
        )
      }
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
      }
    } finally {
      submitBtn.disabled = false
      if (statusEl) statusEl.textContent = ''
    }
  }

  function bindQuickUploadListeners() {
    el('btn-quick-upload')?.addEventListener('click', () => ctx.openQuickUploadView())
    el('btn-quick-back')?.addEventListener('click', () => {
      if (
        state.preQuickUploadView === 'workroom' &&
        state.activeProjectId &&
        state.activeProject
      ) {
        ctx.setViewMode('workroom')
        ctx.syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId: state.activeProjectId })
        ctx.renderWorkroomChrome()
        if (window.innerWidth >= 1024 && !ctx.workspaceCanvas?.isOpen()) {
          const defaultTarget = ctx.workspaceCanvas?.getDefaultOpenFile()
          if (defaultTarget) void ctx.openFileInWorkspaceCanvas(defaultTarget)
        }
      } else {
        void ctx.startFreshConsultationView()
      }
    })
    el('quick-files-input')?.addEventListener('change', (e) => {
      const preview = el('quick-files-preview')
      if (!preview) return
      const text = describeSelectedFiles(e.target.files)
      preview.textContent = text || '支持 PDF、Word、Excel、ZIP 等常见格式'
    })
    el('quick-upload-form')?.addEventListener('submit', (e) => void handleQuickUploadSubmit(e))
  }

  return {
    openQuickUploadViewImpl,
    handleQuickUploadSubmit,
    bindQuickUploadListeners,
  }
}

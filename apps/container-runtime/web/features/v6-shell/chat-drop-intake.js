// Whole-Chat-Area Drag & Drop Direct Intake Controller (`v6-shell/chat-drop-intake.js`).
// Drop files/folders anywhere across the chat workspace (margins, bubbles, gaps, cards, composer)
// -> immediately uploads into the active Space (or 「我的资料」 when on Main Assistant with no active task),
// NEVER clears the user's composer draft, and dispatches a structured `intake-landed` event waking the Agent.

import { notifyMaterialsLanded, uploadProjectFiles } from '../../modules/api/project-files-annotations.js'
import { ensureMainAssistant } from '../../modules/api/projects-chat.js'
import { uploadPersonalSpaceFiles } from '../../modules/api/spaces-files.js'
import { extractFilesFromDataTransfer } from '../../modules/folder-drop.js'
import { getChatProject, getChatProjectId, state } from '../../modules/state.js'
import { clearEl, h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { createV6Icon } from './icons.js'

const hasDraggedFiles = (dt) => {
  if (!dt) return false
  const types = Array.from(dt.types || [])
  return types.includes('Files') || types.includes('application/x-moz-file')
}

export function resolveChatDropTarget(s = state) {
  const cid = getChatProjectId(s)
  const proj = getChatProject(s) || (s.projects || []).find((p) => p?.id === cid) || s.activeProject || null
  if (proj && proj.kind !== 'main' && proj.id) {
    return {
      destination: 'project',
      projectId: proj.id,
      label: proj.title || '当前空间',
    }
  }
  return {
    destination: 'personal_space',
    projectId: proj?.id || null,
    label: '我的资料',
  }
}

function collectFolderNames(files) {
  const names = new Set()
  for (const f of files || []) {
    const raw = String(f?.uploadRelativePath || f?.uploadPath || f?.relativePath || f?.webkitRelativePath || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
    if (raw.includes('/')) {
      const top = raw.split('/')[0]?.trim()
      if (top) names.add(top)
    }
  }
  return [...names].slice(0, 16)
}

export function createChatDropIntakeController({
  hostEl = null,
  stageEl = null,
  doc = null,
  win = null,
  ctx = {},
  isEnabled = () => true,
  extractFilesFn = extractFilesFromDataTransfer,
  uploadProjectFilesFn = uploadProjectFiles,
  uploadPersonalFilesFn = uploadPersonalSpaceFiles,
  ensureMainFn = ensureMainAssistant,
  notifyLandedFn = notifyMaterialsLanded,
  onLanded = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  let dragDepth = 0
  let busy = false
  let veilEl = null
  let veilTitleEl = null
  let veilSubEl = null

  function ensureVeil() {
    const d = getDoc()
    if (!d || !stageEl) return null
    if (veilEl?.parentNode === stageEl) return veilEl
    veilTitleEl = h('strong', { class: 'v6-drop-veil-title' }, [], d)
    veilSubEl = h('p', { class: 'v6-drop-veil-sub' }, [], d)
    veilEl = h('div', {
      id: 'v6-chat-drop-veil',
      class: 'v6-drop-veil hidden',
      role: 'status',
      'aria-live': 'polite',
    }, [
      h('div', { class: 'v6-drop-veil-card' }, [
        createV6Icon('folder', 28, 'v6-drop-veil-ico', d),
        veilTitleEl,
        veilSubEl,
      ], d),
    ], d)
    stageEl.appendChild(veilEl)
    return veilEl
  }

  function showVeil(title, sub) {
    if (!ensureVeil()) return
    veilTitleEl.textContent = title
    veilSubEl.textContent = sub
    veilEl.classList.remove('hidden')
  }

  function hideVeil() {
    dragDepth = 0
    veilEl?.classList?.add?.('hidden')
  }

  function onDragEnter(e) {
    if (!isEnabled() || busy || !hasDraggedFiles(e?.dataTransfer)) return
    e.preventDefault?.()
    dragDepth += 1
    const target = resolveChatDropTarget(state)
    showVeil(
      `松手直接放入「${target.label}」`,
      '无需打字或发送，保留当前草稿，助理将直接读取资料并给出核对建议（按 Esc 取消）',
    )
  }

  function onDragOver(e) {
    if (!isEnabled() || busy || !hasDraggedFiles(e?.dataTransfer)) return
    e.preventDefault?.()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  }

  function onDragLeave(e) {
    if (dragDepth <= 0) return
    e?.preventDefault?.()
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0) hideVeil()
  }

  function onKeyDown(e) {
    if (e?.key === 'Escape' && veilEl && !veilEl.classList.contains('hidden')) {
      e.preventDefault?.()
      hideVeil()
    }
  }

  async function landFileList(files, meta = null) {
    const cleanFiles = Array.from(files || []).filter(Boolean)
    if (!cleanFiles.length || busy) return null
    busy = true
    const target = resolveChatDropTarget(state)
    const folderNames = collectFolderNames(cleanFiles)
    ctx.showToast?.(`正在收件至「${target.label}」（${cleanFiles.length} 份资料）…`, 'info', 2800)

    try {
      let targetProjectId = target.projectId
      let landedRecords = []

      if (target.destination === 'project' && targetProjectId) {
        const res = await uploadProjectFilesFn(targetProjectId, cleanFiles, {
          area: 'inputs',
        })
        const uploaded = Array.isArray(res?.uploaded) ? res.uploaded : Array.isArray(res) ? res : []
        landedRecords = uploaded.map((f) => ({
          fileId: f.id || f.fileId || undefined,
          filename: f.filename || f.name || '未命名资料',
          relativePath: f.path || f.relativePath || undefined,
          bytes: Number(f.bytes || f.size || 0) || 0,
          mimeType: f.mimeType || f.type || 'application/octet-stream',
          area: 'inputs',
        }))
        if (uploaded.length) {
          const existing = Array.isArray(state.activeFiles) ? state.activeFiles : []
          const seen = new Set(uploaded.map((u) => u.id).filter(Boolean))
          state.activeFiles = [...existing.filter((x) => !seen.has(x?.id)), ...uploaded]
          state.previewFiles = [...state.activeFiles]
        }
      } else {
        const psRes = await uploadPersonalFilesFn(cleanFiles, { source: 'chat_drop' })
        const uploaded = Array.isArray(psRes?.uploaded)
          ? psRes.uploaded
          : Array.isArray(psRes?.files)
            ? psRes.files
            : []
        landedRecords = uploaded.map((f) => ({
          fileId: f.id || f.fileId || undefined,
          filename: f.filename || f.name || '未命名资料',
          relativePath: f.path || f.relativePath || undefined,
          bytes: Number(f.bytes || f.sizeBytes || f.size || 0) || 0,
          mimeType: f.mimeType || f.type || 'application/octet-stream',
          area: 'personal',
        }))
        if (!targetProjectId) {
          const ensured = await ensureMainFn()
          if (ensured?.project?.id) {
            targetProjectId = ensured.project.id
            state.projects = [ensured.project, ...(state.projects || []).filter((p) => p?.id !== targetProjectId)]
            state.activeProjectId = targetProjectId
            state.activeProject = ensured.project
          }
        }
        void ctx.v5Shell?.refreshReposAndPersonalSpace?.({ skipRepos: true, skipPersonal: false })
      }

      if (!landedRecords.length) {
        ctx.showToast?.('资料未能入库，请检查文件后重试', 'warn', 3600)
        return null
      }

      const batchId = `drop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
      let landedRes = null
      if (targetProjectId) {
        landedRes = await notifyLandedFn(targetProjectId, {
          batchId,
          destination: target.destination,
          destinationLabel: target.label,
          files: landedRecords,
          folderNames,
        })
        if (landedRes?.event && !state.events.some((ev) => ev?.seq === landedRes.event.seq)) {
          state.events = [...(state.events || []), landedRes.event].sort((a, b) => (a.seq || 0) - (b.seq || 0))
          state.lastSeq = Math.max(Number(state.lastSeq || 0), Number(landedRes.event.seq || 0))
          state.awaitingFrontdesk = true
        }
      }

      ctx.showToast?.(
        `已收进「${target.label}」${landedRecords.length} 份资料，助理正在核对`,
        'ok',
        3600,
      )
      onLanded?.({ target, files: landedRecords, event: landedRes?.event || null, meta })
      getWin()?.dispatchEvent?.(
        typeof CustomEvent === 'function'
          ? new CustomEvent('xuzhang:v5-state-sync', { detail: { kind: 'materials_landed' } })
          : { type: 'xuzhang:v5-state-sync', detail: { kind: 'materials_landed' } },
      )
      return { target, files: landedRecords, event: landedRes?.event || null }
    } catch (err) {
      ctx.showToast?.(err?.message || '收件失败，请重试', 'warn', 4200)
      return null
    } finally {
      busy = false
    }
  }

  async function onDrop(e) {
    if (!isEnabled() || busy || !hasDraggedFiles(e?.dataTransfer)) return
    e.preventDefault?.()
    e.stopPropagation?.()
    const dt = e.dataTransfer
    hideVeil()
    const extracted = await extractFilesFn(dt).catch(() => null)
    const files = Array.isArray(extracted?.files)
      ? extracted.files
      : Array.from(dt?.files || [])
    if (!files.length) return
    await landFileList(files, extracted)
  }

  function mount() {
    if (!hostEl) return
    hostEl.addEventListener?.('dragenter', onDragEnter)
    hostEl.addEventListener?.('dragover', onDragOver)
    hostEl.addEventListener?.('dragleave', onDragLeave)
    hostEl.addEventListener?.('drop', onDrop)
    getDoc()?.addEventListener?.('keydown', onKeyDown)
  }

  function destroy() {
    hostEl?.removeEventListener?.('dragenter', onDragEnter)
    hostEl?.removeEventListener?.('dragover', onDragOver)
    hostEl?.removeEventListener?.('dragleave', onDragLeave)
    hostEl?.removeEventListener?.('drop', onDrop)
    getDoc()?.removeEventListener?.('keydown', onKeyDown)
    if (veilEl) { clearEl(veilEl); veilEl.remove?.(); veilEl = null }
  }

  return { mount, destroy, landFileList, hideVeil, isBusy: () => busy }
}

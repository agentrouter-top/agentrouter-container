// Pre-export placeholder guard dialog, global drag-and-drop space controller,
// fallback non-previewable file card, and blob download helper.

import { formatBytes } from '../state.js'
import { getFileExtension } from './canvas-registry-core.js'

export function showPreExportGuardDialog({ placeholderCount, filename, onConfirm } = {}) {
  const count = Math.max(1, Number(placeholderCount) || 0)
  const cleanName = String(filename || '当前文稿').replace(/\.(md|markdown)$/i, '').trim() || '当前文稿'
  if (typeof document === 'undefined') {
    if (typeof onConfirm === 'function') onConfirm()
    return null
  }

  document.getElementById('export-guard-dialog')?.remove()

  const backdrop = document.createElement('div')
  backdrop.id = 'export-guard-dialog'
  backdrop.className = 'modal-backdrop export-guard-backdrop'
  backdrop.setAttribute('role', 'dialog')
  backdrop.setAttribute('aria-modal', 'true')
  backdrop.setAttribute('aria-labelledby', 'export-guard-title')

  const card = document.createElement('div')
  card.className = 'export-guard-card'

  const badge = document.createElement('div')
  badge.className = 'export-guard-badge'
  badge.textContent = '导出前确认'

  const title = document.createElement('h3')
  title.id = 'export-guard-title'
  title.className = 'export-guard-title'
  title.textContent = `还有 ${count} 处待完善项`

  const body = document.createElement('p')
  body.className = 'export-guard-body'
  body.textContent = `当前文稿「${cleanName}」尚有 ${count} 处待补充内容，建议在画布中替换后再导出正式版。`

  const actions = document.createElement('div')
  actions.className = 'export-guard-actions'

  const stayBtn = document.createElement('button')
  stayBtn.type = 'button'
  stayBtn.className = 'export-guard-btn is-secondary'
  stayBtn.textContent = '留在画布完善'

  const proceedBtn = document.createElement('button')
  proceedBtn.type = 'button'
  proceedBtn.className = 'export-guard-btn is-primary'
  proceedBtn.textContent = '继续导出 Word'

  const closeDialog = () => {
    document.removeEventListener('keydown', onKeyDown)
    backdrop.remove()
  }

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      closeDialog()
    }
  }

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) closeDialog()
  })
  stayBtn.addEventListener('click', closeDialog)
  proceedBtn.addEventListener('click', () => {
    closeDialog()
    onConfirm?.()
  })

  document.addEventListener('keydown', onKeyDown)
  actions.append(stayBtn, proceedBtn)
  card.append(badge, title, body, actions)
  backdrop.appendChild(card)
  document.body.appendChild(backdrop)
  stayBtn.focus?.()
  return backdrop
}

export function attachGlobalSpaceDropController({
  target = typeof window !== 'undefined' ? window : null,
  overlayEl = null,
  titleEl = null,
  subEl = null,
  isEnabled = () => true,
  resolveDropScope = () => 'project',
  extractFiles = null,
  onScanStart = null,
  onDropProjectFiles,
  onDropSharedFiles,
} = {}) {
  if (!target) return { destroy() {}, hide() {} }

  let dragDepth = 0

  const hasFiles = (e) => {
    const dt = e?.dataTransfer
    if (!dt) return false
    const types = Array.from(dt.types || [])
    if (types.includes('Files')) return true
    return Boolean(dt.files && dt.files.length > 0)
  }

  const syncOverlayCopy = (scope) => {
    if (!overlayEl) return
    const isShared = scope === 'shared_customer'
    overlayEl.dataset.dropScope = isShared ? 'shared_customer' : 'project'
    if (titleEl) {
      titleEl.textContent = isShared
        ? '松开即可放入「共享空间」· 后续项目自动复用'
        : '松开即可放入「项目空间」· 协作团队将自动查阅'
    }
    if (subEl) {
      subEl.textContent = isShared
        ? '支持拖拽文件或整个文件夹（自动读取子目录，后台分批同步）'
        : '支持拖拽任意资料文件或整个文件夹，后台自动同步且不打断当前工作'
    }
  }

  const hide = () => {
    dragDepth = 0
    if (overlayEl) {
      overlayEl.classList.add('hidden')
      delete overlayEl.dataset.dropScope
    }
  }

  const isV5RailTarget = (e) =>
    Boolean(e?.target?.closest?.('#v5-space-rail, #v5-shell-rail-host'))

  const onDragEnter = (e) => {
    if (!isEnabled() || isV5RailTarget(e)) {
      hide()
      return
    }
    if (!hasFiles(e)) return
    e.preventDefault()
    dragDepth += 1
    const scope = resolveDropScope(e) === 'shared_customer' ? 'shared_customer' : 'project'
    syncOverlayCopy(scope)
    overlayEl?.classList.remove('hidden')
  }

  const onDragOver = (e) => {
    if (!isEnabled() || isV5RailTarget(e)) {
      hide()
      return
    }
    if (!hasFiles(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    const scope = resolveDropScope(e) === 'shared_customer' ? 'shared_customer' : 'project'
    syncOverlayCopy(scope)
    overlayEl?.classList.remove('hidden')
  }

  const onDragLeave = (e) => {
    if (!hasFiles(e)) return
    dragDepth = Math.max(0, dragDepth - 1)
    const leftViewport =
      Boolean(e.isTrusted) &&
      e.relatedTarget === null &&
      typeof window !== 'undefined' &&
      (e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight)
    if (dragDepth === 0 || leftViewport) {
      hide()
    }
  }

  const deliverExtracted = (scope, extracted) => {
    const isRich = extracted && !Array.isArray(extracted) && Array.isArray(extracted.files)
    const files = isRich ? extracted.files : Array.from(extracted || [])
    const meta = isRich ? extracted : null
    if (files.length === 0 && !meta) return
    if (scope === 'shared_customer') {
      void onDropSharedFiles?.(files, meta)
    } else {
      void onDropProjectFiles?.(files, meta)
    }
  }

  const onDrop = (e) => {
    if (!isEnabled() || !hasFiles(e)) return
    e.preventDefault()
    e.stopPropagation()
    const scope = resolveDropScope(e) === 'shared_customer' ? 'shared_customer' : 'project'
    if (typeof extractFiles === 'function') {
      // Must call extractFiles synchronously inside drop event before DataTransfer clears.
      const maybePromise = extractFiles(e.dataTransfer, { scope })
      hide()
      if (maybePromise && typeof maybePromise.then === 'function') {
        onScanStart?.({ scope })
        void maybePromise.then(
          (result) => deliverExtracted(scope, result),
          () => deliverExtracted(scope, { files: [], skippedJunkCount: 0, skippedErrorCount: 1, warnings: ['读取文件夹内容失败，请重试'] }),
        )
      } else {
        deliverExtracted(scope, maybePromise)
      }
      return
    }
    const dropped = Array.from(e.dataTransfer?.files || [])
    hide()
    if (dropped.length === 0) return
    if (scope === 'shared_customer') {
      void onDropSharedFiles?.(dropped)
    } else {
      void onDropProjectFiles?.(dropped)
    }
  }

  const onReset = () => {
    if (dragDepth > 0 || (overlayEl && !overlayEl.classList.contains('hidden'))) {
      hide()
    }
  }

  target.addEventListener('dragenter', onDragEnter)
  target.addEventListener('dragover', onDragOver)
  target.addEventListener('dragleave', onDragLeave)
  target.addEventListener('drop', onDrop)
  target.addEventListener('dragend', onReset)
  target.addEventListener('blur', onReset)

  return {
    hide,
    getDragDepth: () => dragDepth,
    destroy() {
      hide()
      target.removeEventListener('dragenter', onDragEnter)
      target.removeEventListener('dragover', onDragOver)
      target.removeEventListener('dragleave', onDragLeave)
      target.removeEventListener('drop', onDrop)
      target.removeEventListener('dragend', onReset)
      target.removeEventListener('blur', onReset)
    },
  }
}

export function mountFallbackViewer(container, ctx) {
  const wrap = document.createElement('div')
  wrap.className = 'canvas-fallback-card'

  const badge = document.createElement('div')
  badge.className = 'canvas-fallback-badge'
  badge.textContent = (getFileExtension(ctx.file.filename) || 'FILE').replace('.', '').toUpperCase()

  const title = document.createElement('h3')
  title.className = 'canvas-fallback-title'
  title.textContent = ctx.file.filename

  const meta = document.createElement('p')
  meta.className = 'canvas-fallback-meta'
  meta.textContent = `${formatBytes(ctx.file.bytes)} · ${ctx.file.mimeType || '未知格式'} · 暂不支持在线预览，请直接下载查看原文件。`

  const dl = document.createElement('a')
  dl.className = 'btn btn-primary btn-touch'
  dl.href = ctx.getDownloadUrl(ctx.file.id)
  dl.target = '_blank'
  dl.rel = 'noopener'
  dl.textContent = '下载原文件'

  wrap.append(badge, title, meta, dl)
  container.replaceChildren(wrap)
  return { destroy() {} }
}

export function triggerBlobDownload(blob, filename) {
  if (typeof document === 'undefined' || !blob) return false
  const createUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
    ? URL.createObjectURL
    : null
  if (!createUrl) return false
  const url = createUrl(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename || 'master-doc.docx'
  a.style.display = 'none'
  document.body?.appendChild?.(a)
  a.click()
  a.remove()
  if (typeof URL.revokeObjectURL === 'function') {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // ignore
      }
    }, 1500)
  }
  return true
}

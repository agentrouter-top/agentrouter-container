// Lightweight Read-Only Inline Image Preview Viewer (.png / .jpg / .jpeg / .webp / .gif)
// Explicitly excludes .svg (blocked by server upload policy and XSS risk).
// Always revokes Object URLs in destroy().

import { formatBytes } from '../state.js'
import { getFileExtension } from '../workspace-canvas.js'

const SUPPORTED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function isSupportedImageFile(file) {
  if (!file) return false
  const ext = getFileExtension(file.filename)
  const mime = String(file.mimeType || '').toLowerCase()
  if (ext === '.svg' || mime === 'image/svg+xml') return false
  return SUPPORTED_IMAGE_EXTS.has(ext) || SUPPORTED_IMAGE_MIMES.has(mime)
}

export const imagePreviewViewer = {
  id: 'image-preview',
  label: '图片预览',
  priority: 85,
  match(file) {
    return isSupportedImageFile(file)
  },
  async mount(container, ctx) {
    const arrayBuffer = await ctx.fetchFileBuffer(ctx.file.id)
    const mime =
      SUPPORTED_IMAGE_MIMES.has(String(ctx.file.mimeType || '').toLowerCase())
        ? ctx.file.mimeType
        : `image/${getFileExtension(ctx.file.filename).replace('.', '').replace('jpg', 'jpeg') || 'png'}`
    const blob = new Blob([arrayBuffer], { type: mime })
    const objectUrl = URL.createObjectURL(blob)

    let destroyed = false
    let fitMode = 'contain' // 'contain' | 'actual'

    const viewport = document.createElement('div')
    viewport.className = 'doc-paper-viewport is-image-viewport'

    const stage = document.createElement('div')
    stage.className = 'image-preview-stage'

    const imgWrap = document.createElement('div')
    imgWrap.className = 'image-preview-frame is-contain'

    const img = document.createElement('img')
    img.className = 'image-preview-img'
    img.src = objectUrl
    img.alt = ctx.file.filename || '图片预览'

    const caption = document.createElement('div')
    caption.className = 'image-preview-caption'
    caption.textContent = `${ctx.file.filename} · ${formatBytes(ctx.file.bytes)}`

    img.addEventListener('load', () => {
      if (destroyed) return
      if (img.naturalWidth && img.naturalHeight) {
        caption.textContent = `${ctx.file.filename} · ${img.naturalWidth} × ${img.naturalHeight} px · ${formatBytes(ctx.file.bytes)}`
      }
    })

    imgWrap.appendChild(img)
    stage.append(imgWrap, caption)
    viewport.appendChild(stage)
    container.replaceChildren(viewport)

    const actionsEl = ctx.toolbarActionsEl
    if (actionsEl) {
      actionsEl.replaceChildren()

      const fitBtn = document.createElement('button')
      fitBtn.type = 'button'
      fitBtn.className = 'canvas-tool-btn is-active'
      fitBtn.textContent = '适应窗口'
      fitBtn.addEventListener('click', () => {
        fitMode = fitMode === 'contain' ? 'actual' : 'contain'
        const isContain = fitMode === 'contain'
        imgWrap.classList.toggle('is-contain', isContain)
        imgWrap.classList.toggle('is-actual', !isContain)
        fitBtn.classList.toggle('is-active', isContain)
        fitBtn.textContent = isContain ? '适应窗口' : '原始尺寸'
      })

      const dlLink = document.createElement('a')
      dlLink.id = 'btn-canvas-download'
      dlLink.className = 'canvas-tool-btn is-primary-tool'
      dlLink.href = ctx.getDownloadUrl(ctx.file.id)
      dlLink.target = '_blank'
      dlLink.rel = 'noopener'
      dlLink.setAttribute('download', '')
      dlLink.textContent = '下载原文件'

      actionsEl.append(fitBtn, dlLink)
    }

    return {
      destroy() {
        destroyed = true
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {
          // ignore
        }
      },
    }
  },
}

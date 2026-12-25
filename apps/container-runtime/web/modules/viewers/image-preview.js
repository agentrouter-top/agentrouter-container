// Lightweight Read-Only Inline Image / Scan Preview Viewer (.png / .jpg / .jpeg / .webp / .gif)
// XuZhang V5: Elevated #FFFFFF porcelain mat on #F6F5F9 desk + quiet `- / % / + | 适配 | ↻ 旋转` bar.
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
    let zoomScale = 1.0
    let rotationDeg = 0

    const shell = document.createElement('div')
    shell.className = 'v5-viewer-shell'

    // Quiet 36px V5 viewer toolbar: `- / % / + | 适配 | ↻ 旋转`
    const viewerBar = document.createElement('div')
    viewerBar.className = 'v5-viewer-bar'

    const vbLeft = document.createElement('div')
    vbLeft.className = 'v5-vb-left'
    const fileLabel = document.createElement('span')
    fileLabel.className = 'v5-vb-file'
    fileLabel.textContent = ctx.file.filename || '图片预览'
    const metaLabel = document.createElement('span')
    metaLabel.className = 'v5-vb-meta'
    metaLabel.textContent = `· ${formatBytes(ctx.file.bytes)}`
    vbLeft.append(fileLabel, metaLabel)

    const vbRight = document.createElement('div')
    vbRight.className = 'v5-vb-right'
    const zoomCtrl = document.createElement('div')
    zoomCtrl.className = 'v5-zoom-ctrl'
    zoomCtrl.setAttribute('role', 'group')
    zoomCtrl.setAttribute('aria-label', '图片缩放与旋转控制')

    const minusBtn = document.createElement('button')
    minusBtn.type = 'button'
    minusBtn.className = 'v5-z-btn'
    minusBtn.title = '缩小'
    minusBtn.textContent = '−'

    const pctSpan = document.createElement('span')
    pctSpan.className = 'v5-z-pct'
    pctSpan.textContent = '100%'

    const plusBtn = document.createElement('button')
    plusBtn.type = 'button'
    plusBtn.className = 'v5-z-btn'
    plusBtn.title = '放大'
    plusBtn.textContent = '+'

    const sep = document.createElement('span')
    sep.className = 'v5-z-sep'
    sep.setAttribute('aria-hidden', 'true')

    const fitResetBtn = document.createElement('button')
    fitResetBtn.type = 'button'
    fitResetBtn.className = 'v5-z-btn is-active'
    fitResetBtn.textContent = '适配'

    const rotateBtn = document.createElement('button')
    rotateBtn.type = 'button'
    rotateBtn.className = 'v5-z-btn'
    rotateBtn.title = '顺时针旋转 90°'
    rotateBtn.textContent = '↻ 旋转'

    zoomCtrl.append(minusBtn, pctSpan, plusBtn, sep, fitResetBtn, rotateBtn)
    vbRight.appendChild(zoomCtrl)
    viewerBar.append(vbLeft, vbRight)

    const viewport = document.createElement('div')
    viewport.className = 'doc-paper-viewport is-image-viewport v5-img-desk'

    const stage = document.createElement('div')
    stage.className = 'image-preview-stage v5-img-stage'

    const imgWrap = document.createElement('div')
    imgWrap.className = 'image-preview-frame is-contain v5-img-porcelain-frame'

    const img = document.createElement('img')
    img.className = 'image-preview-img v5-img-element'
    img.src = objectUrl
    img.alt = ctx.file.filename || '图片预览'

    const caption = document.createElement('div')
    caption.className = 'image-preview-caption v5-img-whisper-caption'
    caption.textContent = `${ctx.file.filename} · ${formatBytes(ctx.file.bytes)}`

    const applyTransform = () => {
      imgWrap.style.transform = `scale(${zoomScale}) rotate(${rotationDeg}deg)`
      pctSpan.textContent = `${Math.round(zoomScale * 100)}%`
      fitResetBtn.classList.toggle('is-active', Math.abs(zoomScale - 1.0) < 0.005 && rotationDeg === 0)
    }

    minusBtn.addEventListener('click', () => {
      zoomScale = Math.max(0.45, Math.round((zoomScale - 0.15) * 100) / 100)
      applyTransform()
    })
    plusBtn.addEventListener('click', () => {
      zoomScale = Math.min(2.0, Math.round((zoomScale + 0.15) * 100) / 100)
      applyTransform()
    })
    fitResetBtn.addEventListener('click', () => {
      zoomScale = 1.0
      rotationDeg = 0
      fitMode = 'contain'
      imgWrap.classList.add('is-contain')
      imgWrap.classList.remove('is-actual')
      applyTransform()
    })
    rotateBtn.addEventListener('click', () => {
      rotationDeg = (rotationDeg + 90) % 360
      applyTransform()
    })

    img.addEventListener('load', () => {
      if (destroyed) return
      if (img.naturalWidth && img.naturalHeight) {
        const dimStr = `${img.naturalWidth} × ${img.naturalHeight} px`
        caption.textContent = `${ctx.file.filename} · ${dimStr} · ${formatBytes(ctx.file.bytes)}`
        metaLabel.textContent = `· ${dimStr} · ${formatBytes(ctx.file.bytes)}`
      }
    })

    imgWrap.appendChild(img)
    stage.append(imgWrap, caption)
    viewport.appendChild(stage)
    shell.append(viewerBar, viewport)
    container.replaceChildren(shell)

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

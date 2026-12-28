// Image / Scan Porcelain Mat Viewer for XuZhang V5 (`art-supplemental-file-previews.html`).
// Elevated #FFFFFF porcelain mat + `- / % / + | 适配 | ↻ 旋转` + optional OCR drawer.
// Strictly safe DOM node construction — ZERO unsafe HTML strings, ZERO translucent blur.

import { el, flashFocusPulse, formatFileSize, getExt } from './dom-utils.js'

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff',
])

export async function mountV5ImageViewer(
  container,
  { file, fetchBuffer, srcUrl = null, ocrText = null, spaceLabel = '' } = {},
) {
  const ext = getExt(file?.filename || file?.path)
  const rawMime = String(file?.mimeType || '').toLowerCase()
  if (ext === '.svg' || rawMime === 'image/svg+xml') {
    const errCard = el(
      'div',
      { className: 'v5-img-desk' },
      el('div', { className: 'v5-fallback-porcelain' }, el('p', { className: 'v5-fallback-title', text: '不支持内联预览 SVG 图像' })),
    )
    container.replaceChildren(errCard)
    return { el: errCard, destroy() {} }
  }

  let objectUrl = null
  let resolvedSrc = srcUrl || ''
  if (!resolvedSrc && typeof fetchBuffer === 'function') {
    const buf = await fetchBuffer()
    const mime = SUPPORTED_IMAGE_MIMES.has(rawMime)
      ? rawMime
      : `image/${ext.replace('.', '').replace('jpg', 'jpeg') || 'png'}`
    objectUrl = URL.createObjectURL(new Blob([buf], { type: mime }))
    resolvedSrc = objectUrl
  }

  let destroyed = false
  let scale = 1.0
  let rotationDeg = 0
  let showOcr = false

  const shell = el('div', { className: 'v5-viewer-shell', dataset: { v5Viewer: 'image' } })
  const metaParts = [spaceLabel, file?.bytes ? formatFileSize(file.bytes) : ''].filter(Boolean)
  const metaEl = el('span', { className: 'v5-vb-meta', text: metaParts.length > 0 ? `· ${metaParts.join(' · ')}` : '' })
  const pctEl = el('span', { className: 'v5-z-pct', text: '100%' })
  const btnMinus = el('button', { type: 'button', className: 'v5-z-btn', text: '−', title: '缩小', dataset: { imgAction: 'minus' } })
  const btnPlus = el('button', { type: 'button', className: 'v5-z-btn', text: '+', title: '放大', dataset: { imgAction: 'plus' } })
  const btnFit = el('button', { type: 'button', className: 'v5-z-btn is-active', text: '适配', dataset: { imgAction: 'fit' } })
  const btnRot = el('button', { type: 'button', className: 'v5-z-btn', text: '↻ 旋转', title: '顺时针旋转 90°', dataset: { imgAction: 'rotate' } })

  const bar = el(
    'div',
    { className: 'v5-viewer-bar' },
    el('div', { className: 'v5-vb-left' }, el('span', { className: 'v5-vb-file', text: file?.filename || '图像原件' }), metaEl),
    el(
      'div',
      { className: 'v5-vb-right' },
      el('div', { className: 'v5-zoom-ctrl', role: 'group', 'aria-label': '图片查看控制' }, btnMinus, pctEl, btnPlus, el('span', { className: 'v5-z-sep', 'aria-hidden': 'true' }), btnFit, btnRot),
    ),
  )

  const imgEl = el('img', { className: 'v5-img-element', src: resolvedSrc, alt: file?.filename || '图片预览' })
  imgEl.addEventListener('load', () => {
    if (destroyed || !imgEl.naturalWidth || !imgEl.naturalHeight) return
    const parts = [spaceLabel, `${imgEl.naturalWidth} × ${imgEl.naturalHeight}`, file?.bytes ? formatFileSize(file.bytes) : ''].filter(Boolean)
    metaEl.textContent = parts.length > 0 ? `· ${parts.join(' · ')}` : ''
  })

  const frameEl = el('div', { className: 'v5-img-porcelain-frame' }, imgEl)
  const deskEl = el('div', { className: 'v5-img-desk', tabindex: '-1' }, el('div', { className: 'v5-img-stage' }, frameEl))

  const resolvedOcr = String(ocrText || file?.ocrText || '').trim()
  if (resolvedOcr) {
    const ocrDrawer = el(
      'div',
      { className: 'v5-img-ocr-drawer is-hidden' },
      el('div', { className: 'v5-img-ocr-k', text: 'OCR 文本摘录' }),
      el('div', { className: 'v5-img-ocr-body', text: resolvedOcr }),
    )
    const ocrToggle = el('button', {
      type: 'button', className: 'v5-img-ocr-toggle', text: '查看识图文本',
      on: { click: () => { showOcr = !showOcr; ocrDrawer.classList.toggle('is-hidden', !showOcr); ocrToggle.textContent = showOcr ? '收起识图文本' : '查看识图文本' } },
    })
    deskEl.append(
      el('div', { className: 'v5-img-whisper-caption' }, el('span', { className: 'v5-img-cap-l' }, el('span', { className: 'v5-img-cap-dot' }), el('span', { text: '已完成 OCR 文本索引' })), ocrToggle),
      ocrDrawer,
    )
  }

  function applyTransform() {
    frameEl.style.transform = `scale(${scale}) rotate(${rotationDeg}deg)`
    pctEl.textContent = `${Math.round(scale * 100)}%`
    btnFit.classList.toggle('is-active', Math.abs(scale - 1.0) < 0.005 && rotationDeg === 0)
  }

  function onImgWheel(e) {
    if (destroyed || !e || !(e.ctrlKey || e.metaKey)) return
    e.preventDefault?.()
    const delta = Number(e.deltaY) < 0 ? 0.15 : -0.15
    scale = Math.min(2.0, Math.max(0.45, Math.round((scale + delta) * 100) / 100))
    applyTransform()
  }

  btnMinus.addEventListener('click', () => { scale = Math.max(0.45, Math.round((scale - 0.15) * 100) / 100); applyTransform() })
  btnPlus.addEventListener('click', () => { scale = Math.min(2.0, Math.round((scale + 0.15) * 100) / 100); applyTransform() })
  btnFit.addEventListener('click', () => { scale = 1.0; rotationDeg = 0; applyTransform() })
  btnRot.addEventListener('click', () => { rotationDeg = (rotationDeg + 90) % 360; applyTransform() })
  deskEl.addEventListener('wheel', onImgWheel, { passive: false })

  shell.append(bar, deskEl)
  container.replaceChildren(shell)
  applyTransform()

  return {
    el: shell,
    getState: () => ({ scale, rotationDeg }),
    focusTarget() { flashFocusPulse(frameEl, 1500); return true },
    destroy() {
      destroyed = true
      deskEl.removeEventListener?.('wheel', onImgWheel)
      if (objectUrl) { try { URL.revokeObjectURL(objectUrl) } catch { /* ignore */ } }
    },
  }
}

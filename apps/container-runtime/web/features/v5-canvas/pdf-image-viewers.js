// PDF & Image/Scan Non-Word Viewers for XuZhang V5 (`art-supplemental-file-previews.html`).
//   1. PDF: Rigid fixed-ratio stacked virtualized pages + 34px mono gutter + sticky 36px zoom bar
//   2. Image / Scan: Elevated #FFFFFF porcelain mat + `- / % / + | 适配 | ↻ 旋转`
// Strictly safe DOM node construction — ZERO unsafe HTML strings, ZERO translucent blur.

import {
  A4_HEIGHT_PX,
  A4_MAX_SCALE,
  A4_MIN_SCALE,
  A4_WIDTH_PX,
  A4_ZOOM_STEP,
} from '../../modules/state.js'
import { el, flashFocusPulse, formatFileSize, getExt } from './dom-utils.js'

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
])

let pdfJsPromise = null
function defaultLoadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = import('../../vendor/pdfjs/pdf.min.mjs').then((mod) => {
      if (mod?.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs?v=legacy-6.5.438'
      }
      return mod
    })
  }
  return pdfJsPromise
}

function multiplyTransformMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

async function buildSelectablePdfTextLayer(page, logicalVp, pdfjsLib) {
  if (!page || typeof page.getTextContent !== 'function') return null
  try {
    const textContent = await page.getTextContent()
    const items = Array.isArray(textContent?.items) ? textContent.items : []
    const layer = el('div', {
      className: 'v5-pdf-text-layer',
      style: {
        width: `${Math.round(logicalVp.width || A4_WIDTH_PX)}px`,
        height: `${Math.round(logicalVp.height || A4_HEIGHT_PX)}px`,
      },
    })
    const vpTransform = Array.isArray(logicalVp.transform) && logicalVp.transform.length === 6
      ? logicalVp.transform
      : [logicalVp.scale || 1, 0, 0, -(logicalVp.scale || 1), 0, logicalVp.height || A4_HEIGHT_PX]
    const combine = typeof pdfjsLib?.Util?.transform === 'function'
      ? pdfjsLib.Util.transform
      : multiplyTransformMatrix

    for (const item of items) {
      const str = typeof item?.str === 'string' ? item.str : ''
      if (!str) continue
      const itemTx = Array.isArray(item.transform) && item.transform.length === 6
        ? item.transform
        : [12, 0, 0, 12, 0, 0]
      const tx = combine(vpTransform, itemTx)
      const fontHeight = Math.max(8, Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12)
      const angle = Math.atan2(tx[1], tx[0])
      const left = Number.isFinite(tx[4]) ? tx[4] : 0
      const top = Number.isFinite(tx[5]) ? tx[5] - fontHeight : 0
      const spanStyle = {
        left: `${left.toFixed(2)}px`,
        top: `${top.toFixed(2)}px`,
        fontSize: `${fontHeight.toFixed(2)}px`,
        lineHeight: '1',
      }
      if (Math.abs(angle) > 0.005) {
        spanStyle.transform = `rotate(${angle.toFixed(4)}rad)`
        spanStyle.transformOrigin = 'left bottom'
      }
      const span = el('span', { className: 'v5-pdf-text-span', text: str, style: spanStyle })
      layer.appendChild(span)
      if (item.hasEOL) {
        layer.appendChild(document.createTextNode('\n'))
      }
    }
    return layer
  } catch {
    return null
  }
}

export async function mountV5PdfViewer(
  container,
  {
    file,
    fetchBuffer,
    downloadUrl = '#',
    loadPdfJs = defaultLoadPdfJs,
    initialPage = 1,
    metaLabel = 'PDF 固定版式',
    loadingLabel = '正在加载 PDF…',
    fallbackHint = '',
  } = {},
) {
  let destroyed = false
  let zoomMode = 'fit'
  let zoomScale = 0.65
  let loadingTask = null
  let pdfDoc = null
  let pdfJsRef = null
  let focusTimer = null
  let resizeRafId = null
  let lastScaleSignature = ''
  let lastRoWidth = 0
  let prevRoWidth = 0
  const renderedPages = new Set()
  const renderingPages = new Set()

  const shell = el('div', { className: 'v5-viewer-shell', dataset: { v5Viewer: 'pdf' } })
  const indEl = el('span', { className: 'v5-vb-ind', text: loadingLabel })
  const btnMinus = el('button', { type: 'button', className: 'v5-z-btn', text: '−', title: '缩小', dataset: { zoomAction: 'minus' } })
  const pctEl = el('span', { className: 'v5-z-pct', text: '65%' })
  const btnPlus = el('button', { type: 'button', className: 'v5-z-btn', text: '+', title: '放大', dataset: { zoomAction: 'plus' } })
  const btnFit = el('button', { type: 'button', className: 'v5-z-btn is-active', text: '适配宽度', dataset: { zoomAction: 'fit' } })
  const btn100 = el('button', { type: 'button', className: 'v5-z-btn', text: '100%', dataset: { zoomAction: '100' } })

  const hasDownloadUrl = Boolean(downloadUrl && downloadUrl !== '#')
  const downloadActionEl = hasDownloadUrl
    ? el('a', {
        className: 'v5-z-btn',
        href: downloadUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        download: '',
        text: '下载原件',
      })
    : null

  const bar = el(
    'div',
    { className: 'v5-viewer-bar' },
    el(
      'div',
      { className: 'v5-vb-left' },
      el('span', { className: 'v5-vb-file', text: file?.filename || 'PDF 文档' }),
      el('span', { className: 'v5-vb-meta', text: `· ${metaLabel}${file?.bytes ? ` · ${formatFileSize(file.bytes)}` : ''}` }),
    ),
    el(
      'div',
      { className: 'v5-vb-right' },
      indEl,
      el(
        'div',
        { className: 'v5-zoom-ctrl', role: 'group', 'aria-label': 'PDF 缩放控制' },
        btnMinus,
        pctEl,
        btnPlus,
        el('span', { className: 'v5-z-sep', 'aria-hidden': 'true' }),
        btnFit,
        btn100,
      ),
      downloadActionEl,
    ),
  )

  const desk = el('div', { className: 'v5-pdf-desk' })
  const stack = el('div', { className: 'v5-pdf-stack' })
  desk.appendChild(stack)
  shell.append(bar, desk)
  container.replaceChildren(shell)

  const pageEntries = []

  function computePdfFitScale() {
    const deskW = desk.clientWidth || 640
    const avail = Math.max(320, deskW - 96)
    const raw = Math.floor((avail / A4_WIDTH_PX) * 100) / 100
    return Math.min(1.0, Math.max(A4_MIN_SCALE, raw))
  }

  function applyScale({ force = false } = {}) {
    if (destroyed) return
    zoomScale = zoomMode === 'fit'
      ? computePdfFitScale()
      : Math.min(A4_MAX_SCALE, Math.max(A4_MIN_SCALE, zoomScale))

    const scaleSig = `${zoomScale}|${zoomMode}|${pageEntries.length}|${renderedPages.size}`
    if (!force && scaleSig === lastScaleSignature) return
    lastScaleSignature = scaleSig

    for (const entry of pageEntries) {
      const logicalW = entry.logicalWidth || A4_WIDTH_PX
      const logicalH = entry.logicalHeight || A4_HEIGHT_PX
      entry.scaleBox.style.width = `${Math.round(logicalW * zoomScale)}px`
      entry.scaleBox.style.height = `${Math.round(logicalH * zoomScale)}px`
      entry.pageEl.style.width = `${logicalW}px`
      entry.pageEl.style.height = `${logicalH}px`
      entry.pageEl.style.transformOrigin = 'top left'
      entry.pageEl.style.transform = `scale(${zoomScale})`
    }

    pctEl.textContent = `${Math.round(zoomScale * 100)}%`
    btnFit.classList.toggle('is-active', zoomMode === 'fit')
    btn100.classList.toggle('is-active', zoomMode === 'manual' && Math.abs(zoomScale - 1.0) < 0.005)
  }

  async function renderPdfPage(entry) {
    if (destroyed || !pdfDoc || renderedPages.has(entry.pageNum) || renderingPages.has(entry.pageNum)) return
    renderingPages.add(entry.pageNum)
    try {
      const page = await pdfDoc.getPage(entry.pageNum)
      if (destroyed) return
      const baseVp = page.getViewport({ scale: 1 })
      const logicalScale = A4_WIDTH_PX / Math.max(1, baseVp.width)
      const logicalVp = page.getViewport({ scale: logicalScale })
      entry.logicalWidth = A4_WIDTH_PX
      entry.logicalHeight = Math.round(logicalVp.height)

      const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2)
      const canvas = el('canvas', { className: 'v5-pdf-canvas' })
      canvas.width = Math.round(logicalVp.width * dpr)
      canvas.height = Math.round(logicalVp.height * dpr)
      canvas.style.width = `${A4_WIDTH_PX}px`
      canvas.style.height = `${entry.logicalHeight}px`

      const ctx2d = canvas.getContext?.('2d')
      if (ctx2d) {
        await page.render({
          canvasContext: ctx2d,
          viewport: logicalVp,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        }).promise
      }
      const textLayer = await buildSelectablePdfTextLayer(page, logicalVp, pdfJsRef)
      if (destroyed) return
      entry.pageEl.replaceChildren(...(textLayer ? [canvas, textLayer] : [canvas]))
      renderedPages.add(entry.pageNum)
      applyScale({ force: true })
    } catch (err) {
      console.warn('[v5-pdf] page render failed', entry.pageNum, err)
      if (!destroyed) {
        const retryBtn = el('button', {
          type: 'button',
          className: 'v5-z-btn',
          text: '重试本页',
          dataset: { pdfRetryPage: String(entry.pageNum) },
          on: {
            click: () => {
              renderedPages.delete(entry.pageNum)
              void renderPdfPage(entry)
            },
          },
        })
        const dlLink = hasDownloadUrl
          ? el('a', {
              className: 'v5-z-btn',
              href: downloadUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              download: '',
              text: '下载原文件',
            })
          : null
        entry.pageEl.replaceChildren(
          el(
            'div',
            { className: 'v5-pdf-page-fallback' },
            el('span', { text: `第 ${entry.pageNum} 页渲染失败` }),
            retryBtn,
            dlLink,
          ),
        )
        applyScale({ force: true })
      }
    } finally {
      renderingPages.delete(entry.pageNum)
    }
  }

  function renderNearbyPages(centerPageNum) {
    const start = Math.max(1, centerPageNum - 1)
    const end = Math.min(pageEntries.length, centerPageNum + 2)
    for (let p = start; p <= end; p += 1) {
      const entry = pageEntries[p - 1]
      if (entry) void renderPdfPage(entry)
    }
  }

  function updateCurrentPageOnScroll() {
    if (destroyed || pageEntries.length === 0) return
    const deskTop = desk.getBoundingClientRect ? desk.getBoundingClientRect().top : 0
    let cur = 1
    for (const entry of pageEntries) {
      const top = entry.wrapEl.getBoundingClientRect ? entry.wrapEl.getBoundingClientRect().top : 9999
      if (top - deskTop <= 140) cur = entry.pageNum
    }
    indEl.textContent = `第 ${cur} / ${pageEntries.length} 页`
    for (const entry of pageEntries) entry.gutterEl.classList.toggle('is-cur', entry.pageNum === cur)
    renderNearbyPages(cur)
  }

  btnMinus.addEventListener('click', () => {
    zoomMode = 'manual'
    zoomScale = Math.max(A4_MIN_SCALE, Math.round((zoomScale - A4_ZOOM_STEP) * 100) / 100)
    applyScale()
  })
  btnPlus.addEventListener('click', () => {
    zoomMode = 'manual'
    zoomScale = Math.min(A4_MAX_SCALE, Math.round((zoomScale + A4_ZOOM_STEP) * 100) / 100)
    applyScale()
  })
  btnFit.addEventListener('click', () => {
    zoomMode = 'fit'
    applyScale()
  })
  btn100.addEventListener('click', () => {
    zoomMode = 'manual'
    zoomScale = 1.0
    applyScale()
  })
  desk.addEventListener('scroll', updateCurrentPageOnScroll, { passive: true })

  const ro = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        if (destroyed || zoomMode !== 'fit') return
        const nextW = Number(desk.clientWidth || 0)
        if (nextW > 0 && nextW === prevRoWidth && Math.abs(nextW - lastRoWidth) <= 20) {
          if (nextW > Math.min(nextW, lastRoWidth)) return
        } else if (nextW > 0 && nextW !== lastRoWidth) {
          prevRoWidth = lastRoWidth
          lastRoWidth = nextW
        }
        if (typeof requestAnimationFrame === 'function') {
          if (resizeRafId !== null) return
          resizeRafId = requestAnimationFrame(() => {
            resizeRafId = null
            if (!destroyed && zoomMode === 'fit') applyScale()
          })
        } else {
          applyScale()
        }
      })
    : null
  ro?.observe(desk)

  try {
    const [pdfjsLib, buffer] = await Promise.all([
      loadPdfJs(),
      typeof fetchBuffer === 'function' ? fetchBuffer() : null,
    ])
    if (destroyed) return { destroy() {} }
    if (!pdfjsLib || typeof pdfjsLib.getDocument !== 'function' || !buffer) {
      throw new Error('PDF 渲染引擎暂不可用')
    }
    pdfJsRef = pdfjsLib

    loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer) })
    pdfDoc = await loadingTask.promise
    if (destroyed) {
      void (loadingTask?.destroy?.() ?? pdfDoc?.loadingTask?.destroy?.() ?? pdfDoc?.destroy?.())
      return { destroy() {} }
    }

    const numPages = Math.max(1, Number(pdfDoc.numPages) || 1)
    for (let p = 1; p <= numPages; p += 1) {
      const gutterEl = el('div', { className: `v5-pdf-pg-gutter${p === initialPage ? ' is-cur' : ''}`, text: `P.${p}` })
      const pageEl = el(
        'article',
        { className: 'v5-pdf-page', dataset: { pdfPage: String(p), pageNumber: String(p) } },
        el('div', { className: 'v5-pdf-page-placeholder', text: `第 ${p} 页 · 正在载入…` }),
      )
      const scaleBox = el('div', { className: 'v5-pdf-scale-box' }, pageEl)
      const wrapEl = el('div', { className: 'v5-pdf-page-wrap', dataset: { pdfPage: String(p) } }, gutterEl, scaleBox)
      pageEntries.push({ pageNum: p, logicalWidth: A4_WIDTH_PX, logicalHeight: A4_HEIGHT_PX, gutterEl, scaleBox, pageEl, wrapEl })
      stack.appendChild(wrapEl)
    }

    const clampedInit = Math.min(Math.max(1, initialPage), numPages)
    indEl.textContent = `第 ${clampedInit} / ${numPages} 页`
    applyScale({ force: true })
    renderNearbyPages(clampedInit)
  } catch (err) {
    if (!destroyed) {
      indEl.textContent = '原件下载回退'
      stack.replaceChildren(
        el(
          'div',
          { className: 'v5-fallback-porcelain' },
          el('h3', { className: 'v5-fallback-title', text: file?.filename || 'PDF 文档' }),
          el('p', { className: 'v5-fallback-sub', text: err?.message || fallbackHint || '当前环境无法直接解析此文档，可下载原件查看。' }),
          el('a', { className: 'v5-hairline-btn', href: downloadUrl, target: '_blank', rel: 'noopener noreferrer', download: '', text: '下载原文件' }),
        ),
      )
    }
  }

  return {
    el: shell,
    getPageCount: () => pageEntries.length,
    getScale: () => zoomScale,
    focusTarget({ page = 1 } = {}) {
      const targetNum = Math.min(Math.max(1, Number(page) || 1), Math.max(1, pageEntries.length))
      const entry = pageEntries[targetNum - 1]
      if (!entry) return false
      void renderPdfPage(entry)
      entry.wrapEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      indEl.textContent = `第 ${targetNum} / ${pageEntries.length} 页`
      for (const item of pageEntries) item.gutterEl.classList.toggle('is-cur', item.pageNum === targetNum)
      if (focusTimer) clearTimeout(focusTimer)
      focusTimer = flashFocusPulse(entry.scaleBox, 1500)
      return true
    },
    destroy() {
      destroyed = true
      if (focusTimer) clearTimeout(focusTimer)
      if (resizeRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(resizeRafId)
        resizeRafId = null
      }
      ro?.disconnect()
      desk.removeEventListener('scroll', updateCurrentPageOnScroll)
      try {
        void (loadingTask?.destroy?.() ?? pdfDoc?.loadingTask?.destroy?.() ?? pdfDoc?.destroy?.())
      } catch {
        // ignore
      }
    },
  }
}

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
      el(
        'div',
        { className: 'v5-zoom-ctrl', role: 'group', 'aria-label': '图片查看控制' },
        btnMinus,
        pctEl,
        btnPlus,
        el('span', { className: 'v5-z-sep', 'aria-hidden': 'true' }),
        btnFit,
        btnRot,
      ),
    ),
  )

  const imgEl = el('img', { className: 'v5-img-element', src: resolvedSrc, alt: file?.filename || '图片预览' })
  imgEl.addEventListener('load', () => {
    if (destroyed || !imgEl.naturalWidth || !imgEl.naturalHeight) return
    const parts = [spaceLabel, `${imgEl.naturalWidth} × ${imgEl.naturalHeight}`, file?.bytes ? formatFileSize(file.bytes) : ''].filter(Boolean)
    metaEl.textContent = parts.length > 0 ? `· ${parts.join(' · ')}` : ''
  })

  const frameEl = el('div', { className: 'v5-img-porcelain-frame' }, imgEl)
  const deskEl = el('div', { className: 'v5-img-desk' }, el('div', { className: 'v5-img-stage' }, frameEl))

  const resolvedOcr = String(ocrText || file?.ocrText || '').trim()
  if (resolvedOcr) {
    const ocrDrawer = el(
      'div',
      { className: 'v5-img-ocr-drawer is-hidden' },
      el('div', { className: 'v5-img-ocr-k', text: 'OCR 文本摘录' }),
      el('div', { className: 'v5-img-ocr-body', text: resolvedOcr }),
    )
    const ocrToggle = el('button', {
      type: 'button',
      className: 'v5-img-ocr-toggle',
      text: '查看识图文本',
      on: {
        click: () => {
          showOcr = !showOcr
          ocrDrawer.classList.toggle('is-hidden', !showOcr)
          ocrToggle.textContent = showOcr ? '收起识图文本' : '查看识图文本'
        },
      },
    })
    deskEl.append(
      el(
        'div',
        { className: 'v5-img-whisper-caption' },
        el('span', { className: 'v5-img-cap-l' }, el('span', { className: 'v5-img-cap-dot' }), el('span', { text: '已完成 OCR 文本索引' })),
        ocrToggle,
      ),
      ocrDrawer,
    )
  }

  function applyTransform() {
    frameEl.style.transform = `scale(${scale}) rotate(${rotationDeg}deg)`
    pctEl.textContent = `${Math.round(scale * 100)}%`
    btnFit.classList.toggle('is-active', Math.abs(scale - 1.0) < 0.005 && rotationDeg === 0)
  }

  btnMinus.addEventListener('click', () => {
    scale = Math.max(0.45, Math.round((scale - 0.15) * 100) / 100)
    applyTransform()
  })
  btnPlus.addEventListener('click', () => {
    scale = Math.min(2.0, Math.round((scale + 0.15) * 100) / 100)
    applyTransform()
  })
  btnFit.addEventListener('click', () => {
    scale = 1.0
    rotationDeg = 0
    applyTransform()
  })
  btnRot.addEventListener('click', () => {
    rotationDeg = (rotationDeg + 90) % 360
    applyTransform()
  })

  shell.append(bar, deskEl)
  container.replaceChildren(shell)
  applyTransform()

  return {
    el: shell,
    getState: () => ({ scale, rotationDeg }),
    focusTarget() {
      flashFocusPulse(frameEl, 1500)
      return true
    },
    destroy() {
      destroyed = true
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {
          // ignore
        }
      }
    },
  }
}

// VIEWER C: Strictly Read-Only Native .pdf Preview (`pdfjs-dist`)
// Upgraded for XuZhang V5: Rigid fixed-ratio stacked pages (794px logical plane scaled via transform),
// 34px mono page gutter (`P.N`), sticky 36px zoom bar (`− / % / + / 适配宽度 / 100%`), and 1.5s focus pulse.

import {
  A4_MAX_SCALE,
  A4_MIN_SCALE,
  A4_WIDTH_PX,
  A4_ZOOM_STEP,
} from '../../state.js'
import {
  DEFAULT_ANNOTATION_PRESETS,
  getFileExtension,
  isSharedSpaceScope,
} from '../../workspace-canvas.js'
import { resolvePresetTone } from './annotation-index.js'
import {
  attachAnnotationPopover,
  createAnnotationStatusCard,
} from './annotations-overlay.js'
import {
  makeToolbarBtn,
  makeToolbarLink,
  normalizeSearchPhrase,
  pulseElementFocus,
} from './dom-toolbar-helpers.js'

export function createPdfJsViewer({ loadPdfJsBundle, formatPinLabel }) {
  return {
    id: 'pdfjs-preview',
    label: 'PDF 原件预览',
    priority: 90,
    match(file) {
      const ext = getFileExtension(file?.filename)
      const mime = String(file?.mimeType || '').toLowerCase()
      return ext === '.pdf' || mime === 'application/pdf'
    },
    async mount(container, ctx) {
      const [pdfjsLib, arrayBuffer] = await Promise.all([
        loadPdfJsBundle(),
        ctx.fetchFileBuffer(ctx.file.id),
      ])

      let destroyed = false
      let zoomMode = 'fit'
      let zoomScale = 0.72
      const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) })
      const pdfDoc = await loadingTask.promise
      if (destroyed) {
        await pdfDoc.destroy()
        return { destroy() {} }
      }

      const totalPages = pdfDoc.numPages

      const shell = document.createElement('div')
      shell.className = 'v5-viewer-shell'

      // Sticky 36px V5 PDF Zoom Bar
      const viewerBar = document.createElement('div')
      viewerBar.className = 'v5-viewer-bar'

      const vbLeft = document.createElement('div')
      vbLeft.className = 'v5-vb-left'
      const fileSpan = document.createElement('span')
      fileSpan.className = 'v5-vb-file'
      fileSpan.textContent = ctx.file.filename || 'PDF 原件'
      const metaSpan = document.createElement('span')
      metaSpan.className = 'v5-vb-meta'
      metaSpan.textContent = '· PDF 固定版式'
      vbLeft.append(fileSpan, metaSpan)

      const vbRight = document.createElement('div')
      vbRight.className = 'v5-vb-right'
      const stickyPageInd = document.createElement('span')
      stickyPageInd.className = 'v5-vb-ind'
      stickyPageInd.textContent = `第 1 / ${totalPages} 页`

      const v5ZoomCtrl = document.createElement('div')
      v5ZoomCtrl.className = 'v5-zoom-ctrl'
      const zMinus = document.createElement('button')
      zMinus.type = 'button'
      zMinus.className = 'v5-z-btn'
      zMinus.title = '缩小'
      zMinus.textContent = '−'
      const zPct = document.createElement('span')
      zPct.className = 'v5-z-pct'
      zPct.textContent = '72%'
      const zPlus = document.createElement('button')
      zPlus.type = 'button'
      zPlus.className = 'v5-z-btn'
      zPlus.title = '放大'
      zPlus.textContent = '+'
      const zSep = document.createElement('span')
      zSep.className = 'v5-z-sep'
      zSep.setAttribute('aria-hidden', 'true')
      const zFit = document.createElement('button')
      zFit.type = 'button'
      zFit.className = 'v5-z-btn is-active'
      zFit.textContent = '适配宽度'
      const z100 = document.createElement('button')
      z100.type = 'button'
      z100.className = 'v5-z-btn'
      z100.textContent = '100%'

      v5ZoomCtrl.append(zMinus, zPct, zPlus, zSep, zFit, z100)
      vbRight.append(stickyPageInd, v5ZoomCtrl)
      viewerBar.append(vbLeft, vbRight)

      const viewport = document.createElement('div')
      viewport.className = 'doc-paper-viewport is-pdf-viewport v5-pdf-desk'

      const pagesWrap = document.createElement('div')
      pagesWrap.className = 'pdf-pages-stack v5-pdf-stack'
      viewport.appendChild(pagesWrap)
      shell.append(viewerBar, viewport)
      container.replaceChildren(shell)

      const presets =
        Array.isArray(ctx.annotationPresets) && ctx.annotationPresets.length > 0
          ? ctx.annotationPresets
          : DEFAULT_ANNOTATION_PRESETS
      let currentAnnotations = Array.isArray(ctx.annotations) ? [...ctx.annotations] : []
      const isSharedReadOnly = isSharedSpaceScope(ctx.spaceScope)

      const statusCardCtrl = createAnnotationStatusCard(viewport, {
        presets,
        onJumpTimeline: (annotation) => ctx.onAnnotationClick?.(annotation),
        onDismiss:
          typeof ctx.updateAnnotation === 'function'
            ? async (annotation) => {
                await ctx.updateAnnotation(annotation.id, { status: 'dismissed' })
                ctx.showToast?.('已撤回该批注')
              }
            : null,
      })

      const actionsEl = ctx.toolbarActionsEl
      actionsEl.replaceChildren()

      const pageCounter = document.createElement('span')
      pageCounter.className = 'canvas-pdf-counter mono'
      pageCounter.textContent = `1 / ${totalPages} 页`

      const zoomGroup = document.createElement('div')
      zoomGroup.className = 'canvas-zoom-group'
      const zoomOutBtn = makeToolbarBtn({ label: '−', title: '缩小', className: 'canvas-zoom-btn' })
      const zoomLabel = document.createElement('span')
      zoomLabel.className = 'canvas-zoom-label mono'
      zoomLabel.textContent = '72%'
      const zoomInBtn = makeToolbarBtn({ label: '+', title: '放大', className: 'canvas-zoom-btn' })
      zoomGroup.append(zoomOutBtn, zoomLabel, zoomInBtn)

      const dlPdf = makeToolbarLink({
        id: 'btn-canvas-download-pdf',
        label: '下载 PDF',
        href: ctx.getDownloadUrl(ctx.file.id),
        iconPath: 'M10 4v8.5M6.5 9.5L10 13l3.5-3.5M4.5 15.5h11',
        title: '下载 PDF 原件',
        className: 'canvas-tool-btn is-primary-tool',
        download: true,
      })

      actionsEl.append(pageCounter, zoomGroup, dlPdf)

      const pageEntries = []

      function computePdfFitScale() {
        const avail = Math.max(320, (viewport.clientWidth || 640) - 96)
        const raw = Math.floor((avail / A4_WIDTH_PX) * 100) / 100
        return Math.min(1.0, Math.max(A4_MIN_SCALE, raw))
      }

      function applyPdfScale() {
        const sc = zoomMode === 'fit'
          ? computePdfFitScale()
          : Math.min(A4_MAX_SCALE, Math.max(A4_MIN_SCALE, zoomScale))
        zoomScale = sc

        for (const entry of pageEntries) {
          entry.scaleBox.style.width = `${Math.round(entry.logicalW * sc)}px`
          entry.scaleBox.style.height = `${Math.round(entry.logicalH * sc)}px`
          entry.pageFrame.style.transformOrigin = 'top left'
          entry.pageFrame.style.transform = `scale(${sc})`
        }

        const pctStr = `${Math.round(sc * 100)}%`
        zPct.textContent = pctStr
        zoomLabel.textContent = pctStr
        zFit.classList.toggle('is-active', zoomMode === 'fit')
        z100.classList.toggle('is-active', zoomMode === 'manual' && Math.abs(sc - 1.0) < 0.005)
      }

      function renderPdfPageBadges() {
        pagesWrap.querySelectorAll('.readonly-marker-strip').forEach((n) => n.remove())
        const frames = Array.from(pagesWrap.querySelectorAll('[data-pdf-page]'))
        if (frames.length === 0) return

        const visibleAnns = currentAnnotations.filter((a) => a.status !== 'dismissed')
        if (visibleAnns.length === 0) return

        const byPage = new Map()
        for (const ann of visibleAnns) {
          const loc = ann.anchor?.locator || {}
          let page = typeof loc.page === 'number' && loc.page >= 1 ? loc.page : null
          if (!page && loc.sectionTitle) {
            const m = String(loc.sectionTitle).match(/第\s*(\d+)\s*页/)
            if (m) page = Number(m[1])
          }
          if (!page && loc.exact) {
            const needle = normalizeSearchPhrase(loc.exact)
            const matchedFrame = frames.find((f) =>
              normalizeSearchPhrase(f.querySelector('.pdf-text-layer')?.textContent).includes(needle),
            )
            if (matchedFrame) page = Number(matchedFrame.dataset.pdfPage)
          }
          if (!page) page = 1
          if (!byPage.has(page)) byPage.set(page, [])
          byPage.get(page).push(ann)
        }

        for (const [pageNum, list] of byPage.entries()) {
          const frame = pagesWrap.querySelector(`[data-pdf-page="${pageNum}"]`)
          if (!frame) continue
          const strip = document.createElement('div')
          strip.className = 'readonly-marker-strip is-pdf-strip'
          for (const ann of list) {
            const tone = resolvePresetTone(ann.presetId, presets)
            const badge = document.createElement('button')
            badge.type = 'button'
            const status = ann.status || 'open'
            badge.className = `annotation-inline-pin tone-${tone} status-${status}`
            badge.dataset.annotationId = ann.id
            badge.dataset.annotationStatus = status
            const snippet = ann.anchor?.locator?.exact
              ? ann.anchor.locator.exact.slice(0, 14)
              : ''
            const baseLbl = formatPinLabel ? formatPinLabel(ann) : (status === 'resolved' ? '✓ 已解决' : ann.presetLabel)
            badge.textContent = snippet ? `${baseLbl} · ${snippet}` : baseLbl
            badge.title = `${ann.presetLabel}${ann.comment ? `：${ann.comment}` : ''}`
            badge.addEventListener('click', (e) => {
              e.preventDefault()
              e.stopPropagation()
              statusCardCtrl.show(ann, badge)
              if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
                ctx.onAnnotationClick?.(ann)
              }
            })
            strip.appendChild(badge)
          }
          frame.appendChild(strip)
        }
      }

      async function renderAllPages() {
        pagesWrap.replaceChildren()
        pageEntries.length = 0
        const dpr = Math.min(window.devicePixelRatio || 1, 2)

        for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
          if (destroyed) return
          const page = await pdfDoc.getPage(pageNum)
          const baseViewport = page.getViewport({ scale: 1 })
          const logicalScale = A4_WIDTH_PX / Math.max(1, baseViewport.width)
          const logicalViewport = page.getViewport({ scale: logicalScale })
          const logicalW = Math.round(logicalViewport.width)
          const logicalH = Math.round(logicalViewport.height)

          const pageWrap = document.createElement('div')
          pageWrap.className = 'v5-pdf-page-wrap'
          pageWrap.dataset.pdfWrap = String(pageNum)

          const gutter = document.createElement('div')
          gutter.className = `v5-pdf-pg-gutter${pageNum === 1 ? ' is-cur' : ''}`
          gutter.textContent = `P.${pageNum}`

          const scaleBox = document.createElement('div')
          scaleBox.className = 'v5-pdf-scale-box'

          const pageFrame = document.createElement('div')
          pageFrame.className = 'pdf-page-frame v5-pdf-page'
          pageFrame.dataset.pdfPage = String(pageNum)
          pageFrame.style.width = `${logicalW}px`
          pageFrame.style.height = `${logicalH}px`
          pageFrame.style.setProperty('--scale-factor', String(logicalScale))
          pageFrame.style.setProperty('--total-scale-factor', String(logicalScale))

          const canvas = document.createElement('canvas')
          canvas.className = 'pdf-page-canvas v5-pdf-canvas'
          canvas.width = Math.floor(logicalW * dpr)
          canvas.height = Math.floor(logicalH * dpr)
          canvas.style.width = `${logicalW}px`
          canvas.style.height = `${logicalH}px`

          const textLayerDiv = document.createElement('div')
          textLayerDiv.className = 'pdf-text-layer textLayer'
          textLayerDiv.style.setProperty('--scale-factor', String(logicalScale))
          textLayerDiv.style.setProperty('--total-scale-factor', String(logicalScale))

          pageFrame.append(canvas, textLayerDiv)
          scaleBox.appendChild(pageFrame)
          pageWrap.append(gutter, scaleBox)
          pagesWrap.appendChild(pageWrap)
          pageEntries.push({ pageNum, logicalW, logicalH, gutter, scaleBox, pageFrame, pageWrap })
          applyPdfScale()

          const renderCtx = canvas.getContext('2d')
          await page.render({
            canvasContext: renderCtx,
            viewport: logicalViewport,
            transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
          }).promise

          if (destroyed) return

          try {
            const textContent = await page.getTextContent()
            if (typeof pdfjsLib.TextLayer === 'function') {
              const textLayer = new pdfjsLib.TextLayer({
                textContentSource: textContent,
                container: textLayerDiv,
                viewport: logicalViewport,
              })
              await textLayer.render()
            }
          } catch {
            // Canvas still renders cleanly on scanned image PDFs
          }
        }

        renderPdfPageBadges()
      }

      await renderAllPages()

      const stepZoomOut = () => {
        zoomMode = 'manual'
        zoomScale = Math.max(A4_MIN_SCALE, Math.round((zoomScale - A4_ZOOM_STEP) * 100) / 100)
        applyPdfScale()
      }
      const stepZoomIn = () => {
        zoomMode = 'manual'
        zoomScale = Math.min(A4_MAX_SCALE, Math.round((zoomScale + A4_ZOOM_STEP) * 100) / 100)
        applyPdfScale()
      }

      zMinus.addEventListener('click', stepZoomOut)
      zoomOutBtn.addEventListener('click', stepZoomOut)
      zPlus.addEventListener('click', stepZoomIn)
      zoomInBtn.addEventListener('click', stepZoomIn)
      zFit.addEventListener('click', () => {
        zoomMode = 'fit'
        applyPdfScale()
      })
      z100.addEventListener('click', () => {
        zoomMode = 'manual'
        zoomScale = 1.0
        applyPdfScale()
      })

      const ro = typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (zoomMode === 'fit') applyPdfScale()
          })
        : null
      ro?.observe(viewport)

      const onScroll = () => {
        const vpTop = viewport.getBoundingClientRect().top
        let current = 1
        for (const entry of pageEntries) {
          const rect = entry.pageWrap.getBoundingClientRect()
          if (rect.top - vpTop <= 140) {
            current = entry.pageNum
          }
        }
        pageCounter.textContent = `${current} / ${totalPages} 页`
        stickyPageInd.textContent = `第 ${current} / ${totalPages} 页`
        for (const entry of pageEntries) {
          entry.gutter.classList.toggle('is-cur', entry.pageNum === current)
        }
      }
      viewport.addEventListener('scroll', onScroll, { passive: true })

      function getPdfPageNumber(startNode) {
        const elNode = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
        const frame = elNode?.closest('[data-pdf-page]')
        return frame ? Number(frame.dataset.pdfPage) || null : null
      }

      const popoverCtrl = attachAnnotationPopover({
        viewportEl: viewport,
        getContentRoot: () => pagesWrap,
        getSectionTitle: (startNode) => {
          const page = getPdfPageNumber(startNode)
          return page ? `第 ${page} 页` : ''
        },
        getPageNumber: getPdfPageNumber,
        locatorKind: 'page_region',
        presets,
        canAnnotate: () => Boolean(ctx.project) && typeof ctx.createAnnotation === 'function',
        onAnnotate: async ({ preset, comment, selection }) => {
          const targetKind = isSharedReadOnly ? 'space_file' : 'file'
          const res = await ctx.createAnnotation({
            anchor: {
              targetKind,
              targetId: ctx.file.id,
              ...(ctx.currentVersionLabel ? { version: ctx.currentVersionLabel } : {}),
              locator: {
                kind: 'page_region',
                exact: selection.exact,
                ...(selection.prefix ? { prefix: selection.prefix } : {}),
                ...(selection.suffix ? { suffix: selection.suffix } : {}),
                ...(selection.sectionTitle ? { sectionTitle: selection.sectionTitle } : {}),
                ...(selection.page ? { page: selection.page } : {}),
              },
            },
            presetId: preset.id,
            ...(comment ? { comment } : {}),
          })
          ctx.showToast?.(`已标记「${preset.label}」并同步给专属顾问`)
          return res
        },
        onQuote: ({ sectionTitle, selectedText }) => {
          ctx.quoteToChat({
            fileId: ctx.file.id,
            filename: ctx.file.filename,
            sectionTitle,
            selectedText,
          })
        },
        onError: (msg) => ctx.showToast?.(msg, 'warn'),
      })

      async function focusAnchor(anchor) {
        if (!anchor) return
        statusCardCtrl.hide()
        const loc = anchor.locator || {}
        let page = typeof loc.page === 'number' && loc.page >= 1 ? loc.page : null
        if (!page && loc.sectionTitle) {
          const m = String(loc.sectionTitle).match(/第\s*(\d+)\s*页/)
          if (m) page = Number(m[1])
        }
        let targetFrame = page ? pagesWrap.querySelector(`[data-pdf-page="${page}"]`) : null
        if (!targetFrame && loc.exact) {
          const needle = normalizeSearchPhrase(loc.exact)
          targetFrame =
            Array.from(pagesWrap.querySelectorAll('[data-pdf-page]')).find((f) =>
              normalizeSearchPhrase(f.querySelector('.pdf-text-layer')?.textContent).includes(needle),
            ) || null
        }
        if (targetFrame) {
          targetFrame.scrollIntoView({ behavior: 'smooth', block: 'center' })
          pulseElementFocus(targetFrame, 1500)
        }
      }

      return {
        focusAnchor,
        setAnnotations(nextList) {
          currentAnnotations = Array.isArray(nextList) ? [...nextList] : []
          renderPdfPageBadges()
        },
        setCanvasActivity() {},
        destroy() {
          destroyed = true
          ro?.disconnect()
          viewport.removeEventListener('scroll', onScroll)
          popoverCtrl.destroy()
          statusCardCtrl.destroy()
          try {
            void pdfDoc.destroy()
          } catch {
            // ignore
          }
        },
      }
    },
  }
}

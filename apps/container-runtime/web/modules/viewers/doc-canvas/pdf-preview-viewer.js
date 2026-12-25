// VIEWER C: Strictly Read-Only Native .pdf Preview (`pdfjs-dist`)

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
      let zoomFactor = 1.0
      const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer) })
      const pdfDoc = await loadingTask.promise
      if (destroyed) {
        await pdfDoc.destroy()
        return { destroy() {} }
      }

      const totalPages = pdfDoc.numPages

      const viewport = document.createElement('div')
      viewport.className = 'doc-paper-viewport is-pdf-viewport'

      const pagesWrap = document.createElement('div')
      pagesWrap.className = 'pdf-pages-stack'
      viewport.appendChild(pagesWrap)
      container.replaceChildren(viewport)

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
      zoomLabel.textContent = '100%'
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

      let renderPass = 0

      async function renderAllPages() {
        const currentPass = ++renderPass
        pagesWrap.replaceChildren()
        zoomLabel.textContent = `${Math.round(zoomFactor * 100)}%`

        const availWidth = Math.max(280, viewport.clientWidth - 48)
        const dpr = Math.min(window.devicePixelRatio || 1, 2)

        for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
          if (destroyed || currentPass !== renderPass) return
          const page = await pdfDoc.getPage(pageNum)
          const baseViewport = page.getViewport({ scale: 1 })
          const fitScale = Math.min(1.5, availWidth / baseViewport.width)
          const cssScale = Math.max(0.5, fitScale * zoomFactor)
          const displayViewport = page.getViewport({ scale: cssScale })

          const pageFrame = document.createElement('div')
          pageFrame.className = 'pdf-page-frame'
          pageFrame.dataset.pdfPage = String(pageNum)
          pageFrame.style.width = `${Math.floor(displayViewport.width)}px`
          pageFrame.style.height = `${Math.floor(displayViewport.height)}px`
          pageFrame.style.setProperty('--scale-factor', String(cssScale))
          pageFrame.style.setProperty('--total-scale-factor', String(cssScale))

          const canvas = document.createElement('canvas')
          canvas.className = 'pdf-page-canvas'
          canvas.width = Math.floor(displayViewport.width * dpr)
          canvas.height = Math.floor(displayViewport.height * dpr)
          canvas.style.width = `${Math.floor(displayViewport.width)}px`
          canvas.style.height = `${Math.floor(displayViewport.height)}px`

          const textLayerDiv = document.createElement('div')
          textLayerDiv.className = 'pdf-text-layer textLayer'
          textLayerDiv.style.setProperty('--scale-factor', String(cssScale))
          textLayerDiv.style.setProperty('--total-scale-factor', String(cssScale))

          pageFrame.append(canvas, textLayerDiv)
          pagesWrap.appendChild(pageFrame)

          const renderCtx = canvas.getContext('2d')
          await page.render({
            canvasContext: renderCtx,
            viewport: displayViewport,
            transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
          }).promise

          if (destroyed || currentPass !== renderPass) return

          try {
            const textContent = await page.getTextContent()
            if (typeof pdfjsLib.TextLayer === 'function') {
              const textLayer = new pdfjsLib.TextLayer({
                textContentSource: textContent,
                container: textLayerDiv,
                viewport: displayViewport,
              })
              await textLayer.render()
            }
          } catch {
            // If text layer extraction fails on scanned image PDF, canvas still renders crisply
          }
        }

        renderPdfPageBadges()
      }

      await renderAllPages()

      zoomOutBtn.addEventListener('click', () => {
        zoomFactor = Math.max(0.6, Math.round((zoomFactor - 0.15) * 100) / 100)
        void renderAllPages()
      })

      zoomInBtn.addEventListener('click', () => {
        zoomFactor = Math.min(2.0, Math.round((zoomFactor + 0.15) * 100) / 100)
        void renderAllPages()
      })

      const onScroll = () => {
        const vpTop = viewport.getBoundingClientRect().top
        const frames = pagesWrap.querySelectorAll('.pdf-page-frame')
        let current = 1
        for (const frame of frames) {
          const rect = frame.getBoundingClientRect()
          if (rect.top - vpTop <= 140) {
            current = Number(frame.dataset.pdfPage) || 1
          }
        }
        pageCounter.textContent = `${current} / ${totalPages} 页`
      }
      viewport.addEventListener('scroll', onScroll, { passive: true })

      function getPdfPageNumber(startNode) {
        const el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
        const frame = el?.closest('[data-pdf-page]')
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
          pulseElementFocus(targetFrame, 2000)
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
          renderPass += 1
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

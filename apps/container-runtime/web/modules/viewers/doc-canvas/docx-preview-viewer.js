// VIEWER B: Strictly Read-Only Native .docx Preview (`docx-preview` + `jszip`)
// Upgraded for XuZhang V5: locked Rigid A4 (794×1123) proportional scaling via CSS transform
// inside exact outer scale-boxes + sticky 36px zoom bar (`− / % / + / 适配宽度 / 100%`) + 0 reflow.

import {
  A4_HEIGHT_PX,
  A4_MAX_SCALE,
  A4_MIN_SCALE,
  A4_WIDTH_PX,
  A4_ZOOM_STEP,
  computeA4FitScale,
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
  findNearestHeadingText,
  makeToolbarBtn,
  makeToolbarLink,
  normalizeSearchPhrase,
  pulseElementFocus,
  triggerCleanDocumentPrint,
} from './dom-toolbar-helpers.js'

export function createDocxPreviewViewer({ loadDocxPreviewBundle, formatPinLabel }) {
  return {
    id: 'docx-preview',
    label: 'Word 原件预览',
    priority: 95,
    match(file) {
      const ext = getFileExtension(file?.filename)
      const mime = String(file?.mimeType || '').toLowerCase()
      return ext === '.docx' || mime.includes('wordprocessingml')
    },
    async mount(container, ctx) {
      const [{ renderAsync }, arrayBuffer] = await Promise.all([
        loadDocxPreviewBundle(),
        ctx.fetchFileBuffer(ctx.file.id),
      ])

      let zoomMode = 'fit'
      let zoomScale = 0.72

      const shell = document.createElement('div')
      shell.className = 'v5-a4-shell'

      const zoomBar = document.createElement('div')
      zoomBar.className = 'v5-a4-zoom-bar'
      const zbLeft = document.createElement('div')
      zbLeft.className = 'v5-a4-zb-l'
      const zbFile = document.createElement('span')
      zbFile.className = 'v5-a4-zb-file'
      zbFile.textContent = ctx.file.filename || 'Word 文档'
      const zbTag = document.createElement('span')
      zbTag.className = 'v5-a4-zb-tag'
      zbTag.textContent = '· A4 固定版式'
      zbLeft.append(zbFile, zbTag)

      const zbRight = document.createElement('div')
      zbRight.className = 'v5-a4-zb-r'
      const pageInd = document.createElement('span')
      pageInd.className = 'v5-a4-page-ind'
      pageInd.textContent = '第 1 / 1 页'

      const zoomCtrl = document.createElement('div')
      zoomCtrl.className = 'v5-a4-zoom-ctrl'
      const btnMinus = document.createElement('button')
      btnMinus.type = 'button'
      btnMinus.className = 'v5-z-btn'
      btnMinus.title = '缩小'
      btnMinus.textContent = '−'
      const pctEl = document.createElement('span')
      pctEl.className = 'v5-z-pct'
      pctEl.textContent = '72%'
      const btnPlus = document.createElement('button')
      btnPlus.type = 'button'
      btnPlus.className = 'v5-z-btn'
      btnPlus.title = '放大'
      btnPlus.textContent = '+'
      const sep = document.createElement('span')
      sep.className = 'v5-z-sep'
      sep.setAttribute('aria-hidden', 'true')
      const btnFit = document.createElement('button')
      btnFit.type = 'button'
      btnFit.className = 'v5-z-btn is-active'
      btnFit.textContent = '适配宽度'
      const btn100 = document.createElement('button')
      btn100.type = 'button'
      btn100.className = 'v5-z-btn'
      btn100.textContent = '100%'

      zoomCtrl.append(btnMinus, pctEl, btnPlus, sep, btnFit, btn100)
      zbRight.append(pageInd, zoomCtrl)
      zoomBar.append(zbLeft, zbRight)

      const viewport = document.createElement('div')
      viewport.className = 'doc-paper-viewport is-docx-viewport v5-a4-desk'

      const stage = document.createElement('div')
      stage.className = 'docx-preview-stage v5-a4-stack'

      const styleHost = document.createElement('div')
      styleHost.className = 'docx-preview-styles'
      const bodyHost = document.createElement('div')
      bodyHost.className = 'docx-preview-body'

      stage.append(styleHost, bodyHost)
      viewport.appendChild(stage)
      shell.append(zoomBar, viewport)
      container.replaceChildren(shell)

      await renderAsync(arrayBuffer, bodyHost, styleHost, {
        className: 'ar-docx',
        inWrapper: true,
        ignoreWidth: false,
        ignoreHeight: false,
        ignoreFonts: false,
        breakPages: true,
        useBase64URL: true,
      })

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

      function renderDocxSectionBadges() {
        bodyHost.querySelectorAll('.readonly-marker-strip').forEach((n) => n.remove())
        const sections = Array.from(bodyHost.querySelectorAll('section.ar-docx'))
        if (sections.length === 0) return

        const visibleAnns = currentAnnotations.filter((a) => a.status !== 'dismissed')
        if (visibleAnns.length === 0) return

        const bucketBySection = new Map()
        for (const ann of visibleAnns) {
          const loc = ann.anchor?.locator || {}
          let targetIdx = -1
          if (typeof loc.page === 'number' && loc.page >= 1 && loc.page <= sections.length) {
            targetIdx = loc.page - 1
          } else if (loc.exact) {
            const needle = normalizeSearchPhrase(loc.exact)
            targetIdx = sections.findIndex((sec) =>
              normalizeSearchPhrase(sec.textContent).includes(needle),
            )
          }
          if (targetIdx < 0 && loc.sectionTitle) {
            const titleNeedle = normalizeSearchPhrase(loc.sectionTitle)
            targetIdx = sections.findIndex((sec) =>
              normalizeSearchPhrase(sec.textContent).includes(titleNeedle),
            )
          }
          if (targetIdx < 0) targetIdx = 0
          if (!bucketBySection.has(targetIdx)) bucketBySection.set(targetIdx, [])
          bucketBySection.get(targetIdx).push(ann)
        }

        for (const [idx, list] of bucketBySection.entries()) {
          const sec = sections[idx]
          if (!sec) continue
          const strip = document.createElement('div')
          strip.className = 'readonly-marker-strip'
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
          sec.prepend(strip)
        }
      }

      // Wrap each rendered section.ar-docx in a locked rigid A4 outer box so scaling NEVER reflows text
      const sectionWrappers = []
      const rawSections = Array.from(bodyHost.querySelectorAll('section.ar-docx'))
      rawSections.forEach((sec, idx) => {
        const box = document.createElement('div')
        box.className = 'v5-a4-scale-box is-docx-box'
        box.dataset.docxPage = String(idx + 1)
        sec.parentNode?.insertBefore(box, sec)
        box.appendChild(sec)
        sectionWrappers.push({ box, sec, pageNum: idx + 1 })
      })

      const totalPages = Math.max(1, sectionWrappers.length)
      pageInd.textContent = `第 1 / ${totalPages} 页`

      function fitDocxScale() {
        const deskW = viewport.clientWidth || 680
        const computed = computeA4FitScale(deskW, false)
        const scale = zoomMode === 'fit' ? computed : Math.min(A4_MAX_SCALE, Math.max(A4_MIN_SCALE, zoomScale))
        zoomScale = scale

        for (const { box, sec } of sectionWrappers) {
          const naturalW = sec.offsetWidth > 0 ? sec.offsetWidth : A4_WIDTH_PX
          const naturalH = sec.offsetHeight > 0 ? sec.offsetHeight : A4_HEIGHT_PX
          const pageW = Math.max(A4_WIDTH_PX, naturalW)
          const pageH = Math.max(A4_HEIGHT_PX, naturalH)
          const effectiveScale = (A4_WIDTH_PX / pageW) * scale
          box.style.width = `${Math.round(pageW * effectiveScale)}px`
          box.style.height = `${Math.round(pageH * effectiveScale)}px`
          sec.style.position = 'absolute'
          sec.style.top = '0'
          sec.style.left = '0'
          sec.style.margin = '0'
          sec.style.transformOrigin = 'top left'
          sec.style.transform = `scale(${effectiveScale.toFixed(4)})`
        }

        pctEl.textContent = `${Math.round(scale * 100)}%`
        btnFit.classList.toggle('is-active', zoomMode === 'fit')
        btn100.classList.toggle('is-active', zoomMode === 'manual' && Math.abs(scale - 1.0) < 0.005)
      }

      btnMinus.addEventListener('click', () => {
        zoomMode = 'manual'
        zoomScale = Math.max(A4_MIN_SCALE, Math.round((zoomScale - A4_ZOOM_STEP) * 100) / 100)
        fitDocxScale()
      })
      btnPlus.addEventListener('click', () => {
        zoomMode = 'manual'
        zoomScale = Math.min(A4_MAX_SCALE, Math.round((zoomScale + A4_ZOOM_STEP) * 100) / 100)
        fitDocxScale()
      })
      btnFit.addEventListener('click', () => {
        zoomMode = 'fit'
        fitDocxScale()
      })
      btn100.addEventListener('click', () => {
        zoomMode = 'manual'
        zoomScale = 1.0
        fitDocxScale()
      })

      const onScroll = () => {
        const vpTop = viewport.getBoundingClientRect ? viewport.getBoundingClientRect().top : 0
        let cur = 1
        for (const { box, pageNum } of sectionWrappers) {
          const rect = box.getBoundingClientRect ? box.getBoundingClientRect() : { top: 9999 }
          if (rect.top - vpTop <= 140) cur = pageNum
        }
        pageInd.textContent = `第 ${cur} / ${totalPages} 页`
      }
      viewport.addEventListener('scroll', onScroll, { passive: true })

      renderDocxSectionBadges()
      fitDocxScale()
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => fitDocxScale()) : null
      ro?.observe(viewport)

      const actionsEl = ctx.toolbarActionsEl
      actionsEl.replaceChildren()

      const dlWord = makeToolbarLink({
        id: 'btn-canvas-download-docx',
        label: '下载 Word',
        href: ctx.getDocxExportUrl(ctx.file.id),
        iconPath: 'M10 4v8.5M6.5 9.5L10 13l3.5-3.5M4.5 15.5h11',
        title: '下载 Word (.docx) 原件',
        className: 'canvas-tool-btn is-primary-tool',
        download: true,
      })

      const printBtn = makeToolbarBtn({
        id: 'btn-canvas-print-docx',
        label: '打印 / PDF',
        iconPath: 'M6 7V3.5h8V7M5 13H3.5V8.5h13V13H15M6 11.5h8v5H6z',
        title: '打印文档',
      })
      printBtn.addEventListener('click', () => {
        triggerCleanDocumentPrint({
          title: ctx.file.filename.replace(/\.[^.]+$/, ''),
          versionLabel: ctx.currentVersionLabel,
          contentEl: bodyHost,
        })
      })
      actionsEl.append(dlWord, printBtn)

      function getDocxPageNumber(startNode, rootEl) {
        const elNode = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
        const sec = elNode?.closest('section.ar-docx')
        if (!sec) return null
        const idx = Array.from(rootEl.querySelectorAll('section.ar-docx')).indexOf(sec)
        return idx >= 0 ? idx + 1 : null
      }

      const popoverCtrl = attachAnnotationPopover({
        viewportEl: viewport,
        getContentRoot: () => bodyHost,
        getSectionTitle: (startNode, rootEl) => {
          const heading = findNearestHeadingText(startNode, rootEl)
          if (heading) return heading
          const page = getDocxPageNumber(startNode, rootEl)
          return page ? `第 ${page} 页` : ''
        },
        getPageNumber: getDocxPageNumber,
        locatorKind: 'block',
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
                kind: selection.page ? 'page_region' : 'block',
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
        const sections = Array.from(bodyHost.querySelectorAll('section.ar-docx'))
        let targetEl = null

        if (loc.exact) {
          const needle = normalizeSearchPhrase(loc.exact)
          const candidates = Array.from(bodyHost.querySelectorAll('p, li, td, th, h1, h2, h3, h4, span'))
          targetEl =
            candidates.find((n) => normalizeSearchPhrase(n.textContent).includes(needle)) || null
        }
        if (!targetEl && typeof loc.page === 'number' && sections[loc.page - 1]) {
          targetEl = sections[loc.page - 1]
        }
        if (!targetEl && loc.sectionTitle) {
          const secNeedle = normalizeSearchPhrase(loc.sectionTitle)
          targetEl =
            sections.find((sec) => normalizeSearchPhrase(sec.textContent).includes(secNeedle)) || null
        }
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
          pulseElementFocus(targetEl, 1500)
        }
      }

      return {
        focusAnchor,
        setAnnotations(nextList) {
          currentAnnotations = Array.isArray(nextList) ? [...nextList] : []
          renderDocxSectionBadges()
        },
        setCanvasActivity() {},
        destroy() {
          ro?.disconnect()
          viewport.removeEventListener('scroll', onScroll)
          popoverCtrl.destroy()
          statusCardCtrl.destroy()
        },
      }
    },
  }
}

// VIEWER B: Strictly Read-Only Native .docx Preview (`docx-preview` + `jszip`)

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

      const viewport = document.createElement('div')
      viewport.className = 'doc-paper-viewport is-docx-viewport'

      const stage = document.createElement('div')
      stage.className = 'docx-preview-stage'

      const styleHost = document.createElement('div')
      styleHost.className = 'docx-preview-styles'
      const bodyHost = document.createElement('div')
      bodyHost.className = 'docx-preview-body'

      stage.append(styleHost, bodyHost)
      viewport.appendChild(stage)
      container.replaceChildren(viewport)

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

      function fitDocxScale() {
        const sections = bodyHost.querySelectorAll('section.ar-docx')
        const availWidth = Math.max(280, viewport.clientWidth - 40)
        sections.forEach((sec) => {
          sec.style.transform = ''
          sec.style.marginBottom = ''
          const naturalW = sec.offsetWidth
          if (naturalW > availWidth && naturalW > 0) {
            const scale = availWidth / naturalW
            sec.style.transformOrigin = 'top center'
            sec.style.transform = `scale(${scale.toFixed(4)})`
            const naturalH = sec.offsetHeight
            const collapse = Math.max(0, naturalH * (1 - scale))
            sec.style.marginBottom = `${Math.round(18 - collapse)}px`
          }
        })
      }

      renderDocxSectionBadges()
      fitDocxScale()
      const ro = new ResizeObserver(() => fitDocxScale())
      ro.observe(viewport)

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
        const el = startNode.nodeType === Node.ELEMENT_NODE ? startNode : startNode.parentElement
        const sec = el?.closest('section.ar-docx')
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
            candidates.find((el) => normalizeSearchPhrase(el.textContent).includes(needle)) || null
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
          pulseElementFocus(targetEl, 2000)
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
          ro.disconnect()
          popoverCtrl.destroy()
          statusCardCtrl.destroy()
        },
      }
    },
  }
}

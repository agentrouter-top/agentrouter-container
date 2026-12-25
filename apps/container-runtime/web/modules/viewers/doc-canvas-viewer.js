// Pluggable Document Canvas Viewers (Self-Hosted Open-Source Components):
//   1. Tiptap Rich Document Canvas (.md / .markdown / .txt) with GFM Markdown round-trip,
//      TenderPageBreak + cover/control/TOC DOM preservation, working-draft save,
//      1-click domain-agnostic preset marker bar, multi-mark persistent inline decorations,
//      version diff view, Word (.docx) export & clean A4 Print/PDF.
//   2. Read-only native .docx Preview (`docx-preview` + `jszip`) with section marker pins & focusAnchor.
//   3. Read-only native .pdf Preview (`pdfjs-dist`) with page marker pins & focusAnchor.
//
// Thin orchestrator facade: cohesive sub-modules live under `./doc-canvas/`.

import {
  DEFAULT_ANNOTATION_PRESETS,
  getFileExtension,
  isSharedSpaceScope,
} from '../workspace-canvas.js'
import { imagePreviewViewer } from './image-preview.js'
import { textDataPreviewViewer } from './text-data-preview.js'
import {
  extractLinearDocIndex,
  findAnnotationRangesInDoc,
} from './doc-canvas/annotation-index.js'
import {
  attachAnnotationPopover,
  createAnnotationStatusCard,
  createViewerAnnotationCallbacks,
} from './doc-canvas/annotations-overlay.js'
import {
  buildTocChapterGroups,
  computeViewportScrollTarget,
  createDocPaperShell,
  extractDirectListItemLabel,
  findNearestHeadingText,
  getCleanHeadingText,
  matchInDocTocLabelToHeadingIndex,
  normalizeHeadingLookupKey,
  normalizeSearchPhrase,
  pulseElementFocus,
  scrollViewportToElement,
} from './doc-canvas/dom-toolbar-helpers.js'
import { createDocxPreviewViewer } from './doc-canvas/docx-preview-viewer.js'
import { createDraftAndToolbarController } from './doc-canvas/draft-autosave-export.js'
import {
  PLACEHOLDER_REGEX,
  countChars,
  createGfmTurndownService,
  isRealPlaceholderToken,
  normalizeMarkdownForDiff,
  prepareMarkdownForEditorHtml,
  sanitizeHtml,
  serializeEditorHtmlToGfm,
} from './doc-canvas/markdown-helpers.js'
import { createPdfJsViewer } from './doc-canvas/pdf-preview-viewer.js'
import { createTiptapPluginExtensions } from './doc-canvas/tiptap-plugins.js'
import { createTocController } from './doc-canvas/toc-outline.js'

export {
  attachAnnotationPopover,
  buildTocChapterGroups,
  computeViewportScrollTarget,
  createGfmTurndownService,
  extractDirectListItemLabel,
  extractLinearDocIndex,
  findAnnotationRangesInDoc,
  getCleanHeadingText,
  matchInDocTocLabelToHeadingIndex,
  normalizeHeadingLookupKey,
  normalizeMarkdownForDiff,
  prepareMarkdownForEditorHtml,
  serializeEditorHtmlToGfm,
}

let tiptapBundlePromise = null
let docxBundlePromise = null
let pdfjsBundlePromise = null

function loadTiptapBundle() {
  if (!tiptapBundlePromise) {
    tiptapBundlePromise = import('../../vendor/tiptap-doc-bundle.min.js')
  }
  return tiptapBundlePromise
}

function loadDocxPreviewBundle() {
  if (!docxBundlePromise) {
    docxBundlePromise = import('../../vendor/docx-preview-bundle.min.js')
  }
  return docxBundlePromise
}

function loadPdfJsBundle() {
  if (!pdfjsBundlePromise) {
    pdfjsBundlePromise = import('../../vendor/pdfjs/pdf.min.mjs').then((mod) => {
      if (mod?.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs'
      }
      return mod
    })
  }
  return pdfjsBundlePromise
}

// Anchor inline pin at the enclosing textblock end so pins NEVER split Chinese words or break table/list DOM
function resolveEnclosingTextblockEnd(doc, to) {
  let pinPos = to
  try {
    const resolved = doc.resolve(Math.min(to, doc.content.size))
    for (let d = resolved.depth; d > 0; d -= 1) {
      if (resolved.node(d).isTextblock) {
        pinPos = resolved.end(d)
        break
      }
    }
  } catch {
    pinPos = to
  }
  return pinPos
}

function formatAnnotationPinLabel(annotation) {
  const status = annotation.status || 'open'
  return status === 'resolved'
    ? '✓ 已解决'
    : annotation.presetLabel || annotation.presetId
}

function stripDiffBoilerplateComments(text) {
  return normalizeMarkdownForDiff(text)
    .replace(/<!--\s*(?:cover:start|cover:end|pagebreak)\s*-->/gi, '')
    .replace(/^[ \t]*---pagebreak---[ \t]*$/gim, '')
    .replace(/^\n+|\n+$/g, '')
    .replace(/\n{3,}/g, '\n\n')
}

function cleanDiffRaw(str) {
  return str
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\s*[-*]\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/`([^`\n]+)`/g, '$1')
}

// =========================================================================
// VIEWER A: Tiptap Rich Document Canvas (.md / .markdown / .txt)
// =========================================================================

const tiptapMarkdownViewer = {
  id: 'tiptap-markdown',
  label: '富文档画布',
  priority: 100,
  match(file) {
    const ext = getFileExtension(file?.filename)
    const mime = String(file?.mimeType || '').toLowerCase()
    return (
      ext === '.md' ||
      ext === '.markdown' ||
      ext === '.txt' ||
      mime === 'text/markdown' ||
      mime === 'text/x-markdown' ||
      mime === 'text/plain'
    )
  },
  async mount(container, ctx) {
    const [bundle, loadedRawText] = await Promise.all([
      loadTiptapBundle(),
      ctx.fetchFileText(ctx.file.id),
    ])

    const {
      Editor,
      Extension,
      Node: TiptapNode,
      mergeAttributes,
      Plugin,
      PluginKey,
      Decoration,
      DecorationSet,
      StarterKit,
      Table,
      TableRow,
      TableCell,
      TableHeader,
      marked,
    } = bundle

    const rawText = loadedRawText
    const isPlainText = getFileExtension(ctx.file.filename) === '.txt' && !/^#\s+/m.test(rawText)
    const preparedHtml = prepareMarkdownForEditorHtml(rawText, marked, { isPlainText })
    const safeHtml = sanitizeHtml(preparedHtml)

    const presets =
      Array.isArray(ctx.annotationPresets) && ctx.annotationPresets.length > 0
        ? ctx.annotationPresets
        : DEFAULT_ANNOTATION_PRESETS
    let currentAnnotations = Array.isArray(ctx.annotations) ? [...ctx.annotations] : []
    let currentCanvasActivities = Array.isArray(ctx.canvasActivities) ? [...ctx.canvasActivities] : []

    // Custom Tiptap Nodes preserving formal tender pagination & cover/control/TOC structures
    const customNodes = []
    if (TiptapNode && mergeAttributes) {
      const TenderPageBreak = TiptapNode.create({
        name: 'tenderPageBreak',
        priority: 1000,
        group: 'block',
        atom: true,
        selectable: true,
        parseHTML() {
          return [
            { tag: 'hr[data-pagebreak="true"]', priority: 1000 },
            { tag: 'hr.page-break', priority: 1000 },
          ]
        },
        renderHTML({ HTMLAttributes }) {
          return [
            'hr',
            mergeAttributes(HTMLAttributes, {
              class: 'page-break',
              'data-pagebreak': 'true',
            }),
          ]
        },
      })

      const TenderBlock = TiptapNode.create({
        name: 'tenderBlock',
        priority: 1000,
        group: 'block',
        content: 'block+',
        defining: true,
        addAttributes() {
          return {
            blockKind: {
              default: 'cover',
              parseHTML: (element) => {
                const attr = element.getAttribute('data-tender-block')
                if (attr) return attr
                if (element.classList.contains('tender-control-block')) return 'control'
                if (element.classList.contains('tender-toc-block')) return 'toc'
                return 'cover'
              },
              renderHTML: (attributes) => ({
                'data-tender-block': attributes.blockKind,
              }),
            },
          }
        },
        parseHTML() {
          return [
            { tag: 'div[data-tender-block]', priority: 1000 },
            { tag: 'div.tender-cover-block', priority: 1000 },
            { tag: 'div.tender-control-block', priority: 1000 },
            { tag: 'div.tender-toc-block', priority: 1000 },
          ]
        },
        renderHTML({ node, HTMLAttributes }) {
          const kind = node.attrs.blockKind || 'cover'
          return [
            'div',
            mergeAttributes(HTMLAttributes, {
              class: `tender-${kind}-block`,
              'data-tender-block': kind,
            }),
            0,
          ]
        },
      })

      customNodes.push(TenderPageBreak, TenderBlock)
    }

    // ProseMirror Plugin 1: placeholder, annotation, live activity & heading pulse extensions
    let statusCardCtrl = null
    const {
      pluginExtensions,
      placeholderKey,
      annotationKey,
      canvasActivityKey,
      headingFocusKey,
    } = createTiptapPluginExtensions({
      Extension,
      Plugin,
      PluginKey,
      Decoration,
      DecorationSet,
      presets,
      getInitialAnnotations: () => currentAnnotations,
      getInitialCanvasActivities: () => currentCanvasActivities,
      getStatusCardCtrl: () => statusCardCtrl,
      onAnnotationClick: (annotation) => ctx.onAnnotationClick?.(annotation),
      resolvePinPos: resolveEnclosingTextblockEnd,
      formatPinLabel: formatAnnotationPinLabel,
    })

    // Layout: collapsible TOC rail + porcelain paper viewport
    const { layout, viewport, paper, editorHost, diffHost, updatePaperMeta } = createDocPaperShell({
      initialRawText: rawText,
      countCharsFn: countChars,
      placeholderRegex: PLACEHOLDER_REGEX,
      isRealPlaceholder: isRealPlaceholderToken,
    })

    let editor = null
    let draftCtrl = null
    let popoverCtrl = null

    const tocCtrl = createTocController({
      container,
      layout,
      viewport,
      editorHost,
      getEditor: () => editor,
      getHeadingFocusKey: () => headingFocusKey,
      isDiffMode: () => Boolean(draftCtrl?.isDiffMode()),
      onExitDiff: () => draftCtrl?.setDiffMode(false),
      isSpaceSidebarVisible: () => ctx.isSpaceSidebarVisible?.(),
    })

    layout.append(tocCtrl.tocRail, tocCtrl.tocScrim, viewport)
    container.replaceChildren(layout)

    statusCardCtrl = createAnnotationStatusCard(viewport, {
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

    const isSharedReadOnly = isSharedSpaceScope(ctx.spaceScope)
    const isReadOnly =
      isSharedReadOnly ||
      Boolean(ctx.project?.deliveryReleaseMode === 'manual_release' && !ctx.isExplicitOperator)
    editor = new Editor({
      element: editorHost,
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3, 4] },
        }),
        Table.configure({ resizable: false }),
        TableRow,
        TableHeader,
        TableCell,
        ...customNodes,
        ...pluginExtensions,
      ],
      content: safeHtml,
      editable: !isReadOnly,
    })

    function setSelectedPlaceholderSlot(slotKey) {
      if (!placeholderKey || !editor?.view) return
      try {
        editor.view.dispatch(editor.view.state.tr.setMeta(placeholderKey, { selectedKey: slotKey }))
      } catch {
        // ignore if editor is already destroyed
      }
    }

    const onQuoteCleared = () => setSelectedPlaceholderSlot(null)
    window.addEventListener('ar:quote-cleared', onQuoteCleared)

    function activatePlaceholderPill(pillEl) {
      if (!pillEl) return
      const token = (pillEl.dataset.placeholderToken || pillEl.textContent || '').trim()
      if (!token) return
      const sectionTitle = findNearestHeadingText(pillEl, editorHost)
      const slotKey = pillEl.dataset.slotKey || null
      setSelectedPlaceholderSlot(slotKey)
      popoverCtrl?.hide()
      ctx.quoteToChat({
        fileId: ctx.file.id,
        filename: ctx.file.filename,
        sectionTitle,
        selectedText: token,
      })
    }

    const onEditorClick = (e) => {
      const pinEl = e.target?.closest?.('.annotation-inline-pin')
      if (pinEl) return

      const hlEl = e.target?.closest?.('.annotation-highlight[data-annotation-id]')
      if (hlEl && editorHost.contains(hlEl)) {
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed) return
        const annId = hlEl.dataset.annotationId
        const ann = currentAnnotations.find((a) => a.id === annId)
        if (ann) {
          statusCardCtrl.show(ann, hlEl)
          return
        }
      }

      const pill = e.target?.closest?.('.doc-placeholder-pill')
      if (pill && editorHost.contains(pill)) {
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed && sel.toString().trim().length > (pill.textContent || '').trim().length) {
          return
        }
        e.preventDefault()
        e.stopPropagation()
        try {
          window.getSelection()?.removeAllRanges()
        } catch {
          // ignore
        }
        activatePlaceholderPill(pill)
        return
      }

      // In-document printed TOC (`.tender-toc-block li`) -> jump smoothly to matching chapter heading
      const tocLi = e.target?.closest?.('.tender-toc-block li')
      if (tocLi && editorHost.contains(tocLi)) {
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed && sel.toString().trim().length >= 2) return
        const directP = Array.from(tocLi.children || []).find((c) => c.tagName === 'P')
        if (directP && e.target !== tocLi && !directP.contains(e.target)) return
        const labelText = extractDirectListItemLabel(tocLi)
        const liveHeadings = tocCtrl.getLiveHeadingMetadata()
        const targetIdx = matchInDocTocLabelToHeadingIndex(labelText, liveHeadings)
        if (targetIdx >= 0) {
          e.preventDefault()
          e.stopPropagation()
          tocCtrl.jumpToHeadingIndex(targetIdx)
        }
      }
    }

    const onEditorKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !isReadOnly) {
        e.preventDefault()
        void draftCtrl?.handleSaveDraft()
        return
      }
      if (e.key !== 'Enter' && e.key !== ' ') return
      const pill = e.target?.closest?.('.doc-placeholder-pill')
      if (!pill || !editorHost.contains(pill)) return
      e.preventDefault()
      e.stopPropagation()
      activatePlaceholderPill(pill)
    }

    editorHost.addEventListener('click', onEditorClick)
    editorHost.addEventListener('keydown', onEditorKeyDown)

    tocCtrl.rebuildToc()

    const actionsEl = ctx.toolbarActionsEl
    actionsEl.replaceChildren()
    const tocBtn = tocCtrl.mountToolbarButton(actionsEl)

    draftCtrl = createDraftAndToolbarController({
      ctx,
      bundle,
      editor,
      editorHost,
      paper,
      diffHost,
      actionsEl,
      tocBtn,
      isReadOnly,
      isSharedReadOnly,
      initialRawText: rawText,
      initialFileSha256: ctx.file.sha256 || '',
      updatePaperMeta,
      rebuildToc: tocCtrl.rebuildToc,
      syncTocVisibility: tocCtrl.syncTocVisibility,
      getPopoverCtrl: () => popoverCtrl,
      getStatusCardCtrl: () => statusCardCtrl,
      stripDiffBoilerplateComments,
      cleanDiffRaw,
      onSyncExportLinks: ({ exportWordLink, downloadLink }) => {
        if (exportWordLink) {
          exportWordLink.href = ctx.getDocxExportUrl(ctx.file.id)
        }
        if (downloadLink) {
          downloadLink.href = ctx.getDownloadUrl(ctx.file.id)
        }
      },
    })

    // Reusable 1-click Floating Preset Marker Bar + optional note + Quote-to-Chat fallback
    popoverCtrl = attachAnnotationPopover({
      viewportEl: viewport,
      getContentRoot: () => (draftCtrl.isDiffMode() ? diffHost : editorHost),
      getSectionTitle: (startNode, rootEl) => {
        if (draftCtrl.isDiffMode()) return `${ctx.currentVersionLabel || '最新版本'} 版本改动`
        return findNearestHeadingText(startNode, rootEl)
      },
      locatorKind: 'text_quote',
      presets,
      canAnnotate: () => Boolean(ctx.project) && typeof ctx.createAnnotation === 'function' && !draftCtrl.isDiffMode(),
      ...createViewerAnnotationCallbacks(ctx, {
        isSharedReadOnly,
        resolveLocatorKind: () => 'text_quote',
      }),
    })

    let focusPulseTimer = null
    async function focusAnchor(anchor) {
      if (!anchor) return
      if (draftCtrl.isDiffMode()) {
        await draftCtrl.setDiffMode(false)
      }
      statusCardCtrl.hide()
      const locator = anchor.locator || {}
      const targetAnn =
        currentAnnotations.find(
          (a) =>
            (anchor.annotationId && a.id === anchor.annotationId) ||
            (locator.exact && a.anchor?.locator?.exact === locator.exact),
        ) || null

      const matches = findAnnotationRangesInDoc(editor.state.doc, [
        { id: targetAnn?.id || '__focus__', anchor },
      ])

      if (annotationKey && editor?.view) {
        if (matches.length > 0) {
          const { from, to } = matches[0]
          const focusState = targetAnn
            ? { annotationId: targetAnn.id, range: { from, to } }
            : { annotationId: null, range: { from, to } }
          editor.view.dispatch(editor.view.state.tr.setMeta(annotationKey, { focusState }))

          if (focusPulseTimer) clearTimeout(focusPulseTimer)
          focusPulseTimer = setTimeout(() => {
            try {
              editor.view.dispatch(editor.view.state.tr.setMeta(annotationKey, { focusState: null }))
            } catch {
              // ignore
            }
          }, 2000)

          requestAnimationFrame(() => {
            const hlEl =
              (targetAnn &&
                editorHost.querySelector(
                  `[data-annotation-id="${CSS.escape(targetAnn.id)}"]`,
                )) ||
              editorHost.querySelector('.is-anchor-focus')
            if (hlEl) {
              scrollViewportToElement(viewport, hlEl, { block: 'center', behavior: 'smooth' })
            } else {
              try {
                const domInfo = editor.view.domAtPos(from)
                const node =
                  domInfo.node.nodeType === Node.ELEMENT_NODE
                    ? domInfo.node
                    : domInfo.node.parentElement
                if (node) {
                  scrollViewportToElement(viewport, node, { block: 'center', behavior: 'smooth' })
                }
              } catch {
                // ignore
              }
            }
          })
          return
        }
      }

      // Fallback: match nearest heading by sectionTitle
      if (locator.sectionTitle) {
        const meta = tocCtrl.getLiveHeadingMetadata()
        const matchedIdx = matchInDocTocLabelToHeadingIndex(locator.sectionTitle, meta)
        if (matchedIdx >= 0) {
          tocCtrl.jumpToHeadingIndex(matchedIdx, locator.sectionTitle)
          return
        }
        const needle = normalizeSearchPhrase(locator.sectionTitle).toLowerCase()
        const headings = tocCtrl.getLiveHeadings().concat(Array.from(editorHost.querySelectorAll('h4')))
        const hit = headings.find((h) => {
          const txt = normalizeSearchPhrase(getCleanHeadingText(h)).toLowerCase()
          return txt === needle || txt.includes(needle) || needle.includes(txt)
        })
        if (hit) {
          scrollViewportToElement(viewport, hit, { offsetTop: 24, block: 'start', behavior: 'smooth' })
          pulseElementFocus(hit, 2000)
        }
      }
    }

    function setAnnotations(nextList) {
      currentAnnotations = Array.isArray(nextList) ? [...nextList] : []
      if (annotationKey && editor?.view) {
        try {
          editor.view.dispatch(
            editor.view.state.tr.setMeta(annotationKey, { annotations: currentAnnotations }),
          )
        } catch {
          // ignore
        }
      }
    }

    function setCanvasActivity(activities) {
      currentCanvasActivities = Array.isArray(activities) ? [...activities] : []
      if (canvasActivityKey && editor?.view) {
        try {
          editor.view.dispatch(
            editor.view.state.tr.setMeta(canvasActivityKey, { activities: currentCanvasActivities }),
          )
        } catch {
          // ignore
        }
      }
    }

    tocCtrl.syncTocVisibility()
    if (ctx.initialDiffMode) {
      void draftCtrl.setDiffMode(true)
    }

    return {
      focusAnchor,
      setAnnotations,
      setCanvasActivity,
      setDiffMode: draftCtrl.setDiffMode,
      hasUnsavedChanges: draftCtrl.hasUnsavedChanges,
      flushPendingDraft: draftCtrl.flushPendingDraft,
      destroy() {
        draftCtrl.destroy()
        tocCtrl.destroy()
        if (focusPulseTimer) clearTimeout(focusPulseTimer)
        editorHost.removeEventListener('click', onEditorClick)
        editorHost.removeEventListener('keydown', onEditorKeyDown)
        window.removeEventListener('ar:quote-cleared', onQuoteCleared)
        popoverCtrl.destroy()
        statusCardCtrl.destroy()
        try {
          editor.destroy()
        } catch {
          // ignore
        }
      },
    }
  },
}

const docxPreviewViewer = createDocxPreviewViewer({
  loadDocxPreviewBundle,
  formatPinLabel: formatAnnotationPinLabel,
})

const pdfJsViewer = createPdfJsViewer({
  loadPdfJsBundle,
  formatPinLabel: formatAnnotationPinLabel,
})

export function registerDocumentViewers(registerFn) {
  registerFn(tiptapMarkdownViewer)
  registerFn(docxPreviewViewer)
  registerFn(pdfJsViewer)
  registerFn(imagePreviewViewer)
  registerFn(textDataPreviewViewer)
}

// Interactive Selection Toolbar ("划词标记/批注" + "引用到对话" + "复制")
// & Solid-Porcelain Right-Click Context Menu for XuZhang V5 Left Canvas.
// Strictly safe DOM node construction — solid porcelain overlays, non-modal UX.

import { state } from '../../modules/state.js'
import { copyTextToClipboard, el } from './dom-utils.js'

export const DEFAULT_V5_ANNOTATION_PRESETS = [
  { id: 'revise', label: '需修订', intent: 'revise', tone: 'accent', requiresComment: false },
  { id: 'verify', label: '待核实', intent: 'verify', tone: 'warn', requiresComment: false },
  { id: 'flag_risk', label: '风险标记', intent: 'flag_risk', tone: 'danger', requiresComment: false },
  { id: 'approve', label: '已确认', intent: 'approve', tone: 'success', requiresComment: false },
]

const READABLE_ROOT_CLASSES = [
  'v5-a4-page',
  'v5-md-sheet',
  'v5-md-porcelain',
  'v5-code-full-sheet',
  'v5-pdf-page',
  'v5-sheet-card',
]

const SCROLL_DESK_CLASSES = [
  'v5-a4-desk',
  'v5-pdf-desk',
  'v5-editorial-desk',
  'v5-reader-desk',
  'v5-sheet-desk',
]

export function resolveV5AnnotationPresets(definition = state.definition) {
  const custom = definition?.annotationPresets
  if (Array.isArray(custom) && custom.length > 0) {
    return custom
      .filter((p) => p && typeof p.id === 'string' && p.id.trim())
      .map((p) => ({
        id: p.id.trim(),
        label: String(p.label || p.id).trim(),
        intent: p.intent || 'revise',
        tone: p.tone || 'accent',
        requiresComment: Boolean(p.requiresComment),
      }))
  }
  return DEFAULT_V5_ANNOTATION_PRESETS
}

function asElement(node) {
  if (!node) return null
  return node.nodeType === 1 ? node : node.parentNode || null
}

function isEditableElement(node) {
  let cur = asElement(node)
  while (cur) {
    const tag = String(cur.tagName || '').toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    const ce = cur.getAttribute?.('contenteditable')
    if (ce !== null && ce !== undefined && String(ce).toLowerCase() !== 'false') return true
    cur = cur.parentNode || null
  }
  return false
}

function hasAncestorWithClass(node, classList) {
  let cur = asElement(node)
  while (cur) {
    if (cur.classList && classList.some((c) => cur.classList.contains(c))) return cur
    cur = cur.parentNode || null
  }
  return null
}

function isNodeInside(root, node) {
  let cur = node
  while (cur) {
    if (cur === root) return true
    cur = cur.parentNode || null
  }
  return false
}

function extractPageNumberFromNode(node) {
  let cur = asElement(node)
  while (cur) {
    const raw = cur.dataset?.pageNumber || cur.dataset?.pdfPage || cur.getAttribute?.('data-page-number') || cur.getAttribute?.('data-pdf-page')
    if (raw) {
      const n = Number(raw)
      if (Number.isInteger(n) && n >= 1) return n
    }
    cur = cur.parentNode || null
  }
  return null
}

function extractNearestSectionTitle(node, readableHost) {
  const host = readableHost || asElement(node)
  if (!host || typeof host.querySelectorAll !== 'function') return ''
  const headings = Array.from(host.querySelectorAll('h1, h2, h3, h4'))
  if (headings.length === 0) return ''
  const elNode = asElement(node)
  let best = headings[0]
  if (elNode && typeof elNode.compareDocumentPosition === 'function') {
    for (const h of headings) {
      const pos = h.compareDocumentPosition(elNode)
      // DOCUMENT_POSITION_FOLLOWING (4) or DOCUMENT_POSITION_CONTAINED_BY (16)
      if (h === elNode || (pos & 4) || (pos & 16)) {
        best = h
      }
    }
  }
  const text = String(best?.dataset?.headingText || best?.textContent || '').trim()
  return text.slice(0, 300)
}

function clampPosition(left, top, boxW, boxH) {
  const vw = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? window.innerWidth : 1440
  const vh = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? window.innerHeight : 900
  const pad = 10
  return {
    left: Math.max(pad, Math.min(vw - boxW - pad, Math.round(left))),
    top: Math.max(pad, Math.min(vh - boxH - pad, Math.round(top))),
  }
}

export function extractDocumentFullText(containerEl, activeHandle) {
  if (typeof activeHandle?.getFullText === 'function') {
    const t = String(activeHandle.getFullText() || '').trim()
    if (t) return t
  }
  if (!containerEl || typeof containerEl.querySelector !== 'function') return ''
  const preferred =
    containerEl.querySelector('.v5-md-body') ||
    containerEl.querySelector('.v5-code-pre') ||
    containerEl.querySelector('.v5-a4-stack') ||
    containerEl.querySelector('.v5-pdf-stack')
  return String(preferred?.textContent || '').trim()
}

export function attachV5SelectionActions(
  containerEl,
  {
    getContext,
    onQuoteToChat = null,
    onCreateAnnotation = null,
    onShowToast = null,
    getSelectionImpl = null,
  } = {},
) {
  if (!containerEl) {
    return { destroy() {}, dismiss() {}, getSelectionState: () => null }
  }

  let destroyed = false
  let activeSelection = null // { selectedText, page, sectionTitle, rect }
  let toolbarEl = null
  let annotPopoverEl = null
  let ctxMenuEl = null
  let savingAnnotation = false

  function getOverlayHost() {
    return (typeof document !== 'undefined' && document.body) || containerEl
  }

  function removeNodeSafe(node) {
    if (!node) return
    if (typeof node.remove === 'function') {
      node.remove()
    } else if (node.parentNode) {
      const idx = Array.isArray(node.parentNode.childNodes) ? node.parentNode.childNodes.indexOf(node) : -1
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
      node.parentNode = null
    }
  }

  function dismissContextMenu() {
    if (ctxMenuEl) {
      removeNodeSafe(ctxMenuEl)
      ctxMenuEl = null
    }
  }

  function dismissAnnotPopover() {
    if (annotPopoverEl) {
      removeNodeSafe(annotPopoverEl)
      annotPopoverEl = null
    }
  }

  function dismissToolbar() {
    dismissAnnotPopover()
    if (toolbarEl) {
      removeNodeSafe(toolbarEl)
      toolbarEl = null
    }
  }

  function dismissAll() {
    dismissContextMenu()
    dismissToolbar()
  }

  function readSelectionSnapshot() {
    const sel =
      typeof getSelectionImpl === 'function'
        ? getSelectionImpl()
        : typeof window !== 'undefined' && typeof window.getSelection === 'function'
          ? window.getSelection()
          : null
    if (!sel || sel.isCollapsed) return null
    const rawText = String(sel.toString ? sel.toString() : '').trim()
    if (!rawText) return null

    const anchorNode = sel.anchorNode || (sel.rangeCount > 0 ? sel.getRangeAt(0)?.startContainer : null)
    if (!anchorNode || !isNodeInside(containerEl, anchorNode)) return null
    if (isEditableElement(anchorNode)) return null
    const readableHost = hasAncestorWithClass(anchorNode, READABLE_ROOT_CLASSES)
    if (!readableHost) return null

    let rect = { left: 320, top: 180, right: 480, bottom: 204, width: 160, height: 24 }
    try {
      if (sel.rangeCount > 0 && typeof sel.getRangeAt === 'function') {
        const rangeRect = sel.getRangeAt(0)?.getBoundingClientRect?.()
        if (rangeRect && (rangeRect.width > 0 || rangeRect.height > 0)) {
          rect = rangeRect
        }
      }
    } catch {
      // keep fallback rect
    }

    const page = extractPageNumberFromNode(anchorNode)
    const sectionTitle = extractNearestSectionTitle(anchorNode, readableHost)
    return {
      selectedText: rawText.slice(0, 2000),
      page,
      sectionTitle,
      rect,
    }
  }

  function resolveCanAnnotate(ctx) {
    return Boolean(ctx?.projectId && ctx?.file?.id && ctx?.space !== 'personal' && typeof onCreateAnnotation === 'function')
  }

  async function triggerCopy(text, toastLabel) {
    const ok = await copyTextToClipboard(text)
    onShowToast?.(ok ? toastLabel : '复制失败，请使用 Ctrl+C 复制', ok ? 'ok' : 'warn')
    return ok
  }

  function triggerQuote(snap) {
    if (!snap?.selectedText) return
    const ctx = getContext?.() || {}
    const file = ctx.file || null
    const quote = {
      fileId: String(file?.id || 'readme'),
      filename: String(file?.filename || 'README.md'),
      ...(snap.sectionTitle ? { sectionTitle: snap.sectionTitle } : {}),
      selectedText: snap.selectedText,
      spaceScope: ctx.space === 'personal' ? 'shared_customer' : 'project',
    }
    onQuoteToChat?.(quote)
    dismissAll()
  }

  function openAnnotationComposer(snap, anchorPos) {
    if (!snap?.selectedText) return
    const ctx = getContext?.() || {}
    if (!resolveCanAnnotate(ctx)) return
    dismissAnnotPopover()

    const presets = resolveV5AnnotationPresets(state.definition)
    let selectedPresetId = presets[0]?.id || 'revise'

    const snippet = snap.selectedText.length > 96 ? `${snap.selectedText.slice(0, 96)}…` : snap.selectedText
    const chipsWrap = el('div', { className: 'v5-sel-preset-row', role: 'radiogroup', 'aria-label': '选择批注类型' })
    const chipButtons = []

    for (const preset of presets) {
      const btn = el('button', {
        type: 'button',
        className: `v5-sel-preset-chip is-tone-${preset.tone || 'accent'}${preset.id === selectedPresetId ? ' is-selected' : ''}`,
        text: preset.label,
        dataset: { presetId: preset.id },
        on: {
          click: () => {
            selectedPresetId = preset.id
            for (const b of chipButtons) {
              b.classList.toggle('is-selected', b.dataset.presetId === selectedPresetId)
            }
          },
        },
      })
      chipButtons.push(btn)
      chipsWrap.appendChild(btn)
    }

    const commentInput = el('input', {
      type: 'text',
      className: 'v5-sel-annot-input',
      placeholder: '补充修订说明或核验意见（可选）…',
      'aria-label': '批注说明',
    })

    const saveBtn = el('button', {
      type: 'button',
      className: 'v5-sel-annot-save',
      text: '保存标记',
      dataset: { selAction: 'save-annotation' },
    })

    const cancelBtn = el('button', {
      type: 'button',
      className: 'v5-sel-annot-cancel',
      text: '取消',
      on: { click: () => dismissAnnotPopover() },
    })

    async function handleSave() {
      if (savingAnnotation) return
      const chosenPreset = presets.find((p) => p.id === selectedPresetId) || presets[0]
      const comment = String(commentInput.value || '').trim()
      if (chosenPreset?.requiresComment && !comment) {
        onShowToast?.(`「${chosenPreset.label}」需要填写批注说明`, 'warn')
        commentInput.focus?.()
        return
      }
      savingAnnotation = true
      saveBtn.disabled = true
      saveBtn.textContent = '保存中…'
      try {
        const locator = {
          kind: 'text_quote',
          exact: snap.selectedText,
          ...(snap.sectionTitle ? { sectionTitle: snap.sectionTitle } : {}),
          ...(snap.page ? { page: snap.page } : {}),
        }
        await onCreateAnnotation({
          projectId: ctx.projectId,
          file: ctx.file,
          anchor: {
            targetKind: 'file',
            targetId: ctx.file.id,
            locator,
          },
          presetId: selectedPresetId,
          comment: comment || undefined,
        })
        dismissAll()
      } catch (err) {
        onShowToast?.(err?.message || '保存批注标记失败', 'warn')
        saveBtn.disabled = false
        saveBtn.textContent = '保存标记'
      } finally {
        savingAnnotation = false
      }
    }

    saveBtn.addEventListener('click', () => void handleSave())
    commentInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault?.()
        void handleSave()
      } else if (e.key === 'Escape') {
        e.preventDefault?.()
        dismissAnnotPopover()
      }
    })

    const pos = clampPosition(anchorPos.left, anchorPos.top, 316, 178)
    annotPopoverEl = el(
      'div',
      {
        className: 'v5-sel-annot-popover',
        role: 'dialog',
        'aria-label': '添加划词批注标记',
        style: { left: `${pos.left}px`, top: `${pos.top}px` },
      },
      el('div', { className: 'v5-sel-annot-head' }, el('span', { className: 'v5-sel-annot-k', text: '添加批注标记' }), snap.page ? el('span', { className: 'v5-sel-annot-pg', text: `P.${snap.page}` }) : null),
      el('div', { className: 'v5-sel-annot-quote', text: `“${snippet}”` }),
      chipsWrap,
      commentInput,
      el('div', { className: 'v5-sel-annot-foot' }, cancelBtn, saveBtn),
    )

    getOverlayHost().appendChild(annotPopoverEl)
    commentInput.focus?.()
  }

  function showSelectionToolbar(snap) {
    dismissContextMenu()
    dismissToolbar()
    activeSelection = snap
    const ctx = getContext?.() || {}
    const canAnnotate = resolveCanAnnotate(ctx)

    const toolbarWidth = canAnnotate ? 244 : 164
    const centerX = (Number(snap.rect.left) || 0) + (Number(snap.rect.width) || 0) / 2
    const anchorTop = (Number(snap.rect.top) || 0) - 44
    const pos = clampPosition(centerX - toolbarWidth / 2, anchorTop < 12 ? (Number(snap.rect.bottom) || 40) + 8 : anchorTop, toolbarWidth, 38)

    const copyBtn = el('button', {
      type: 'button',
      className: 'v5-sel-btn',
      text: '复制',
      dataset: { selAction: 'copy' },
      on: {
        click: async () => {
          await triggerCopy(snap.selectedText, '已复制选中内容')
          dismissToolbar()
        },
      },
    })

    const quoteBtn = el('button', {
      type: 'button',
      className: 'v5-sel-btn is-accent',
      text: '引用到对话',
      dataset: { selAction: 'quote' },
      on: { click: () => triggerQuote(snap) },
    })

    const annotateBtn = canAnnotate
      ? el('button', {
          type: 'button',
          className: 'v5-sel-btn is-mark',
          text: '添加标记',
          dataset: { selAction: 'annotate' },
          on: {
            click: () => {
              openAnnotationComposer(snap, { left: pos.left, top: pos.top + 42 })
            },
          },
        })
      : null

    toolbarEl = el(
      'div',
      {
        className: 'v5-sel-toolbar',
        role: 'toolbar',
        'aria-label': '划词操作栏',
        style: { left: `${pos.left}px`, top: `${pos.top}px` },
      },
      copyBtn,
      el('span', { className: 'v5-sel-sep', 'aria-hidden': 'true' }),
      quoteBtn,
      annotateBtn ? el('span', { className: 'v5-sel-sep', 'aria-hidden': 'true' }) : null,
      annotateBtn,
    )

    getOverlayHost().appendChild(toolbarEl)
  }

  function showContextMenu(clientX, clientY) {
    dismissToolbar()
    dismissContextMenu()

    const ctx = getContext?.() || {}
    const snap = readSelectionSnapshot()
    if (snap) activeSelection = snap
    const canAnnotate = resolveCanAnnotate(ctx)
    const filename = String(ctx.file?.filename || (ctx.view === 'brief' ? 'README.md' : '')).trim()
    const fullText = extractDocumentFullText(containerEl, ctx.activeHandle)
    const downloadUrl = ctx.downloadUrl && ctx.downloadUrl !== '#' ? ctx.downloadUrl : ''

    const items = []
    if (snap?.selectedText) {
      items.push(
        el('button', {
          type: 'button',
          className: 'v5-ctx-item',
          text: '复制选中文字',
          dataset: { ctxAction: 'copy-selection' },
          on: {
            click: async () => {
              await triggerCopy(snap.selectedText, '已复制选中内容')
              dismissContextMenu()
            },
          },
        }),
        el('button', {
          type: 'button',
          className: 'v5-ctx-item is-accent',
          text: '引用到对话',
          dataset: { ctxAction: 'quote-selection' },
          on: { click: () => triggerQuote(snap) },
        }),
      )
      if (canAnnotate) {
        items.push(
          el('button', {
            type: 'button',
            className: 'v5-ctx-item is-mark',
            text: '添加批注标记',
            dataset: { ctxAction: 'annotate-selection' },
            on: {
              click: () => {
                dismissContextMenu()
                openAnnotationComposer(snap, { left: clientX, top: clientY })
              },
            },
          }),
        )
      }
      items.push(el('div', { className: 'v5-ctx-sep', role: 'separator' }))
    }

    if (filename) {
      items.push(
        el('button', {
          type: 'button',
          className: 'v5-ctx-item',
          text: '复制文件名',
          dataset: { ctxAction: 'copy-filename' },
          on: {
            click: async () => {
              await triggerCopy(filename, '已复制文件名')
              dismissContextMenu()
            },
          },
        }),
      )
    }

    if (fullText) {
      items.push(
        el('button', {
          type: 'button',
          className: 'v5-ctx-item',
          text: '复制全文',
          dataset: { ctxAction: 'copy-fulltext' },
          on: {
            click: async () => {
              await triggerCopy(fullText, '已复制全文内容')
              dismissContextMenu()
            },
          },
        }),
      )
    }

    if (downloadUrl) {
      items.push(
        el('a', {
          className: 'v5-ctx-item v5-ctx-link',
          href: downloadUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          download: '',
          text: '下载原文件',
          dataset: { ctxAction: 'download' },
          on: { click: () => dismissContextMenu() },
        }),
      )
    }

    if (items.length === 0) return

    const pos = clampPosition(clientX, clientY, 184, items.length * 34 + 14)
    ctxMenuEl = el(
      'div',
      {
        className: 'v5-ctx-menu',
        role: 'menu',
        'aria-label': '文档快捷菜单',
        style: { left: `${pos.left}px`, top: `${pos.top}px` },
      },
      ...items,
    )
    getOverlayHost().appendChild(ctxMenuEl)
  }

  function handleSelectionCheck(e) {
    if (destroyed) return
    if (e?.target && (isNodeInside(toolbarEl, e.target) || isNodeInside(annotPopoverEl, e.target) || isNodeInside(ctxMenuEl, e.target))) {
      return
    }
    if (e?.target && isEditableElement(e.target)) return
    const snap = readSelectionSnapshot()
    if (snap && snap.selectedText.length > 0) {
      showSelectionToolbar(snap)
    } else if (!annotPopoverEl) {
      activeSelection = null
      dismissToolbar()
    }
  }

  function handleContextMenu(e) {
    if (destroyed) return
    const target = e?.target
    if (isEditableElement(target)) return
    const insideReadable = hasAncestorWithClass(target, READABLE_ROOT_CLASSES)
    if (!insideReadable) return
    e.preventDefault?.()
    showContextMenu(Number(e.clientX) || 260, Number(e.clientY) || 180)
  }

  function handleGlobalMouseDown(e) {
    if (destroyed) return
    const target = e?.target
    if (ctxMenuEl && !isNodeInside(ctxMenuEl, target)) {
      dismissContextMenu()
    }
    if ((toolbarEl || annotPopoverEl) && !isNodeInside(toolbarEl, target) && !isNodeInside(annotPopoverEl, target)) {
      dismissToolbar()
    }
  }

  function handleGlobalKeyDown(e) {
    if (destroyed) return
    if (e?.key === 'Escape') {
      dismissAll()
    }
  }

  function handleScrollCapture(e) {
    if (destroyed) return
    const target = e?.target
    if (hasAncestorWithClass(target, SCROLL_DESK_CLASSES) || target?.classList?.contains?.('v5-a4-desk')) {
      dismissContextMenu()
      if (!annotPopoverEl) dismissToolbar()
    }
  }

  containerEl.addEventListener('mouseup', handleSelectionCheck)
  containerEl.addEventListener('keyup', handleSelectionCheck)
  containerEl.addEventListener('contextmenu', handleContextMenu)
  containerEl.addEventListener('scroll', handleScrollCapture, true)

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('mousedown', handleGlobalMouseDown)
    document.addEventListener('keydown', handleGlobalKeyDown)
  }

  return {
    dismiss: dismissAll,
    triggerSelectionCheck: () => handleSelectionCheck({}),
    getSelectionState: () => (activeSelection ? { ...activeSelection } : null),
    destroy() {
      destroyed = true
      dismissAll()
      containerEl.removeEventListener('mouseup', handleSelectionCheck)
      containerEl.removeEventListener('keyup', handleSelectionCheck)
      containerEl.removeEventListener('contextmenu', handleContextMenu)
      containerEl.removeEventListener('scroll', handleScrollCapture, true)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('mousedown', handleGlobalMouseDown)
        document.removeEventListener('keydown', handleGlobalKeyDown)
      }
    },
  }
}

export function bindV5CanvasSelectionBridge(
  viewportEl,
  {
    apiClient,
    getContext,
    dispatchEvent,
    onShowToast,
    getSelectionImpl = null,
  } = {},
) {
  if (!viewportEl) return null
  return attachV5SelectionActions(viewportEl, {
    getContext,
    getSelectionImpl,
    onShowToast,
    onQuoteToChat(quote) {
      state.activeQuote = quote
      dispatchEvent?.('xuzhang:quote-to-chat', quote)
      if (typeof document !== 'undefined') {
        const input = document.getElementById('v5-c3-input') || document.getElementById('chat-input')
        input?.focus?.()
      }
      onShowToast?.('已引用至对话框', 'ok')
    },
    async onCreateAnnotation({ projectId, file, anchor, presetId, comment }) {
      if (!projectId || typeof apiClient?.createAnnotation !== 'function') {
        throw new Error('当前视图不支持添加批注标记')
      }
      const res = await apiClient.createAnnotation(projectId, { anchor, presetId, comment })
      const created = res?.annotation || res
      if (created?.id) {
        const upsert = (arr) => {
          const list = Array.isArray(arr) ? arr : []
          return list.some((a) => a?.id === created.id)
            ? list.map((a) => (a?.id === created.id ? created : a))
            : [...list, created]
        }
        state.annotations = upsert(state.annotations)
        state.previewAnnotations = upsert(state.previewAnnotations)
        getContext?.()?.activeHandle?.addAnnotation?.(created)
        dispatchEvent?.('xuzhang:annotations-changed', {
          projectId,
          fileId: file?.id || anchor?.targetId || null,
          annotation: created,
        })
      }
      onShowToast?.('已添加批注标记', 'ok')
      return created
    },
  })
}


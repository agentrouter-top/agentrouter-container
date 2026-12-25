// Floating Preset Marker Chip Bar (`attachAnnotationPopover`), Compact Status Card
// (`createAnnotationStatusCard`), and shared viewer annotation/quote submission helpers.

import { DEFAULT_ANNOTATION_PRESETS } from '../../workspace-canvas.js'
import {
  ANNOTATION_STATUS_LABELS,
  resolvePresetTone,
} from './annotation-index.js'
import {
  extractSelectionAffixes,
  findNearestHeadingText,
} from './dom-toolbar-helpers.js'

// =========================================================================
// REUSABLE FLOATING PRESET MARKER CHIP BAR (`attachAnnotationPopover`)
// 1-click preset submission (zero forced typing) + optional `+ 备注` + `✦ 引用到对话`
// =========================================================================

export function attachAnnotationPopover({
  viewportEl,
  getContentRoot,
  getSectionTitle,
  getPageNumber,
  locatorKind = 'text_quote',
  presets = DEFAULT_ANNOTATION_PRESETS,
  canAnnotate = () => true,
  onAnnotate,
  onQuote,
  onError,
}) {
  const resolvedPresets =
    Array.isArray(presets) && presets.length > 0 ? presets : DEFAULT_ANNOTATION_PRESETS

  const popover = document.createElement('div')
  popover.className = 'annotation-chip-bar hidden'
  popover.id = 'annotation-chip-bar'
  popover.setAttribute('role', 'toolbar')
  popover.setAttribute('aria-label', '划词批注与引用工具栏')

  const chipsRow = document.createElement('div')
  chipsRow.className = 'annotation-chips-row'

  const chipButtons = []
  for (const preset of resolvedPresets) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = `annotation-preset-chip tone-${preset.tone || 'accent'}`
    chip.dataset.presetId = preset.id
    chip.title = preset.description || `一键标记：${preset.label}`
    const dot = document.createElement('span')
    dot.className = 'annotation-chip-dot'
    dot.setAttribute('aria-hidden', 'true')
    const lbl = document.createElement('span')
    lbl.textContent = preset.label
    chip.append(dot, lbl)
    chipButtons.push({ chip, preset })
    chipsRow.appendChild(chip)
  }

  const noteToggleBtn = document.createElement('button')
  noteToggleBtn.type = 'button'
  noteToggleBtn.className = 'annotation-note-toggle'
  noteToggleBtn.textContent = '+ 备注'
  noteToggleBtn.title = '附带可选文字说明'

  const quoteBtn = document.createElement('button')
  quoteBtn.type = 'button'
  quoteBtn.className = 'annotation-quote-fallback'
  quoteBtn.innerHTML = '<span class="doc-quote-spark" aria-hidden="true">✦</span><span>引用到对话</span>'
  quoteBtn.title = '将选区引用到左侧对话输入框'

  chipsRow.append(noteToggleBtn, quoteBtn)

  const noteRow = document.createElement('div')
  noteRow.className = 'annotation-note-row hidden'
  const noteInput = document.createElement('input')
  noteInput.type = 'text'
  noteInput.className = 'annotation-note-input'
  noteInput.maxLength = 600
  noteInput.placeholder = '输入可选备注后，点击上方标签立即提交…'
  noteRow.appendChild(noteInput)

  popover.append(chipsRow, noteRow)
  viewportEl.appendChild(popover)

  let pendingSelection = null
  let timer = null
  let scrollHideTimer = null
  let noteExpanded = false
  let armedPresetId = null
  let submitting = false
  let interactingInside = false

  function resetNoteRow() {
    noteExpanded = false
    armedPresetId = null
    noteInput.value = ''
    noteInput.placeholder = '输入可选备注后，点击上方标签立即提交…'
    noteRow.classList.add('hidden')
    noteToggleBtn.classList.remove('is-active')
  }

  function hidePopover() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (scrollHideTimer) {
      clearTimeout(scrollHideTimer)
      scrollHideTimer = null
    }
    pendingSelection = null
    interactingInside = false
    popover.classList.add('hidden')
    resetNoteRow()
  }

  function positionPopover(range, rect, vpRect) {
    const wasHidden = popover.classList.contains('hidden')
    popover.style.maxWidth = `${Math.max(240, viewportEl.clientWidth - 24)}px`
    popover.classList.remove('hidden')
    const popWidth = popover.offsetWidth || 340
    const popHeight = popover.offsetHeight || 44
    const GAP = 12
    const EDGE = 8

    const lineRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1)
    const firstLine = lineRects.find((r) => r.bottom >= vpRect.top + EDGE) || lineRects[0] || rect
    const lastLine = lineRects.length ? lineRects[lineRects.length - 1] : rect

    const toRelX = (clientX) => clientX - vpRect.left + viewportEl.scrollLeft
    const toRelY = (clientY) => clientY - vpRect.top + viewportEl.scrollTop
    const visibleTop = viewportEl.scrollTop + EDGE
    const visibleBottom = viewportEl.scrollTop + viewportEl.clientHeight - EDGE

    const topClearance = firstLine.top - vpRect.top
    const topCandidate = toRelY(firstLine.top) - popHeight - GAP
    const bottomCandidate = toRelY(lastLine.bottom) + GAP
    let placement = 'top'
    let top = topCandidate
    if (topCandidate < visibleTop || topClearance < Math.max(76, popHeight + GAP + EDGE)) {
      if (bottomCandidate + popHeight <= visibleBottom) {
        placement = 'bottom'
        top = bottomCandidate
      } else if (topCandidate < visibleTop) {
        placement = 'top'
        top = visibleTop
      }
    }

    const anchorLine = placement === 'top' ? firstLine : lastLine
    const anchorX = toRelX(anchorLine.left + anchorLine.width / 2)
    const minLeft = viewportEl.scrollLeft + 12
    const maxLeft = Math.max(minLeft, viewportEl.scrollLeft + viewportEl.clientWidth - popWidth - 12)
    const left = Math.max(minLeft, Math.min(maxLeft, anchorX - popWidth / 2))
    const caretX = Math.max(18, Math.min(popWidth - 18, anchorX - left))

    if (popover.dataset.placement !== placement && !wasHidden) {
      popover.style.animation = 'none'
      void popover.offsetWidth
      popover.style.animation = ''
    }
    popover.dataset.placement = placement
    popover.style.setProperty('--caret-x', `${Math.round(caretX)}px`)
    popover.style.left = `${Math.round(left)}px`
    popover.style.top = `${Math.round(top)}px`
  }

  function updatePopover() {
    if (interactingInside || submitting) return
    const rootEl = typeof getContentRoot === 'function' ? getContentRoot() : null
    if (!rootEl || !rootEl.isConnected) {
      hidePopover()
      return
    }
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      // Keep popover open while user is typing optional comment inside noteInput
      if (document.activeElement === noteInput && pendingSelection) return
      hidePopover()
      return
    }
    const anchorIn = rootEl.contains(sel.anchorNode)
    const focusIn = rootEl.contains(sel.focusNode)
    if (!anchorIn || !focusIn) {
      hidePopover()
      return
    }

    const rawExact = sel.toString().trim()
    const rawText = rawExact.replace(/\s+/g, ' ').trim()
    if (rawText.length < 2) {
      hidePopover()
      return
    }

    const range = sel.getRangeAt(0)
    const rect = range.getBoundingClientRect()
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hidePopover()
      return
    }

    const vpRect = viewportEl.getBoundingClientRect()
    if (rect.bottom < vpRect.top || rect.top > vpRect.bottom) {
      popover.classList.add('hidden')
      return
    }

    const sectionTitle =
      typeof getSectionTitle === 'function'
        ? getSectionTitle(range.startContainer, rootEl)
        : findNearestHeadingText(range.startContainer, rootEl)
    const pageNum =
      typeof getPageNumber === 'function' ? getPageNumber(range.startContainer, rootEl) : null
    const { prefix, suffix } = extractSelectionAffixes(range, rootEl)

    pendingSelection = {
      selectedText: rawText.length > 600 ? `${rawText.slice(0, 600)}…` : rawText,
      exact: rawText.length > 1800 ? rawText.slice(0, 1800) : rawText,
      prefix,
      suffix,
      sectionTitle: sectionTitle || '',
      page: pageNum || undefined,
      kind: pageNum ? 'page_region' : locatorKind,
    }

    const annotateAllowed = Boolean(canAnnotate())
    for (const { chip } of chipButtons) {
      chip.classList.toggle('is-disabled', !annotateAllowed)
    }
    noteToggleBtn.classList.toggle('hidden', !annotateAllowed)

    positionPopover(range, rect, vpRect)
  }

  function scheduleUpdate() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(updatePopover, 30)
  }

  popover.addEventListener('mousedown', (e) => {
    // Allow clicking into noteInput cleanly while keeping selection preserved for buttons
    if (e.target !== noteInput) {
      e.preventDefault()
    } else {
      interactingInside = true
    }
  })

  noteInput.addEventListener('focus', () => {
    interactingInside = true
  })

  noteInput.addEventListener('blur', () => {
    setTimeout(() => {
      interactingInside = false
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        hidePopover()
      }
    }, 120)
  })

  noteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      hidePopover()
      return
    }
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      const targetPreset =
        chipButtons.find(({ preset }) => preset.id === armedPresetId) || chipButtons[0]
      targetPreset?.chip?.click()
    }
  })

  noteToggleBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    noteExpanded = !noteExpanded
    noteRow.classList.toggle('hidden', !noteExpanded)
    noteToggleBtn.classList.toggle('is-active', noteExpanded)
    if (noteExpanded) {
      interactingInside = true
      noteInput.focus()
    }
  })

  async function submitPresetAnnotation(chip, preset) {
    if (!pendingSelection || submitting) return
    if (!canAnnotate()) {
      onError?.('当前暂未进入项目上下文，请点击「引用到对话」发送给顾问')
      return
    }
    const comment = noteInput.value.trim() || null
    if (preset.requiresComment && !comment) {
      if (!noteExpanded) {
        noteExpanded = true
        noteRow.classList.remove('hidden')
        noteToggleBtn.classList.add('is-active')
      }
      noteInput.focus()
      onError?.(`「${preset.label}」需要补充简短说明后再提交`)
      return
    }

    // For revise/rewrite presets when comment is empty: 1st click opens/focuses optional inline note;
    // 2nd click or Enter submits immediately (preserving requiresComment === false).
    const isRevisePreset =
      preset.intent === 'revise' || preset.id === 'revise' || preset.id === 'rewrite'
    if (isRevisePreset && !comment && !noteExpanded && armedPresetId !== preset.id) {
      armedPresetId = preset.id
      noteExpanded = true
      noteRow.classList.remove('hidden')
      noteToggleBtn.classList.add('is-active')
      noteInput.placeholder = `可选：补充${preset.label}要求（再点「${preset.label}」或按 Enter 直接提交）`
      interactingInside = true
      noteInput.focus()
      return
    }

    submitting = true
    chip.classList.add('is-submitting')
    const snapshot = { ...pendingSelection }
    try {
      await onAnnotate?.({
        preset,
        comment,
        selection: snapshot,
      })
      try {
        window.getSelection()?.removeAllRanges()
      } catch {
        // ignore
      }
      hidePopover()
    } catch (err) {
      onError?.(err?.message || '批注提交失败，请重试')
    } finally {
      submitting = false
      chip.classList.remove('is-submitting')
    }
  }

  for (const { chip, preset } of chipButtons) {
    chip.addEventListener('click', async (e) => {
      e.preventDefault()
      e.stopPropagation()
      await submitPresetAnnotation(chip, preset)
    })
  }

  quoteBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (!pendingSelection) return
    const payload = {
      selectedText: pendingSelection.selectedText,
      sectionTitle: pendingSelection.sectionTitle,
    }
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // ignore
    }
    hidePopover()
    onQuote?.(payload)
  })

  const onDocMouseUp = () => scheduleUpdate()
  const onDocTouchEnd = () => scheduleUpdate()
  const onDocKeyUp = () => scheduleUpdate()
  const onSelectionChange = () => scheduleUpdate()
  const onViewportScroll = () => {
    if (scrollHideTimer) clearTimeout(scrollHideTimer)
    scrollHideTimer = setTimeout(() => {
      scrollHideTimer = null
      // Reposition floating bar if selection stays inside viewport; auto-hides if scrolled offscreen
      updatePopover()
    }, 60)
  }

  document.addEventListener('mouseup', onDocMouseUp)
  viewportEl.addEventListener('touchend', onDocTouchEnd, { passive: true })
  document.addEventListener('keyup', onDocKeyUp)
  document.addEventListener('selectionchange', onSelectionChange)
  viewportEl.addEventListener('scroll', onViewportScroll, { passive: true })

  return {
    hide: hidePopover,
    destroy() {
      if (timer) clearTimeout(timer)
      if (scrollHideTimer) clearTimeout(scrollHideTimer)
      document.removeEventListener('mouseup', onDocMouseUp)
      viewportEl.removeEventListener('touchend', onDocTouchEnd)
      document.removeEventListener('keyup', onDocKeyUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      viewportEl.removeEventListener('scroll', onViewportScroll)
      popover.remove()
    },
  }
}

// Compact Status Card for clicking inline marker pins/badges
export function createAnnotationStatusCard(viewportEl, { presets, onJumpTimeline, onDismiss }) {
  const card = document.createElement('div')
  card.className = 'annotation-focus-card hidden'
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-label', '批注详情')
  viewportEl.appendChild(card)

  let activeAnnotation = null

  function hide() {
    activeAnnotation = null
    card.classList.add('hidden')
  }

  const onOutsidePointerDown = (e) => {
    if (card.classList.contains('hidden')) return
    if (card.contains(e.target)) return
    if (e.target?.closest?.('.annotation-inline-pin, .annotation-highlight[data-annotation-id]')) {
      return
    }
    hide()
  }

  const onEscapeKey = (e) => {
    if (e.key === 'Escape' && !card.classList.contains('hidden')) {
      e.preventDefault()
      e.stopPropagation()
      hide()
    }
  }

  document.addEventListener('pointerdown', onOutsidePointerDown)
  document.addEventListener('keydown', onEscapeKey)

  function show(annotation, anchorEl) {
    if (!annotation) return
    activeAnnotation = annotation
    const tone = resolvePresetTone(annotation.presetId, presets)
    const statusLabel = ANNOTATION_STATUS_LABELS[annotation.status] || annotation.status || '待处理'

    card.replaceChildren()

    const head = document.createElement('div')
    head.className = 'annotation-focus-card-head'
    const presetBadge = document.createElement('span')
    presetBadge.className = `annotation-status-chip tone-${tone}`
    presetBadge.textContent = annotation.presetLabel || annotation.presetId
    const statusPill = document.createElement('span')
    statusPill.className = `annotation-lifecycle-pill status-${annotation.status || 'open'}`
    statusPill.textContent = statusLabel
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'annotation-focus-card-close'
    closeBtn.setAttribute('aria-label', '关闭批注详情')
    closeBtn.textContent = '×'
    closeBtn.addEventListener('click', hide)
    head.append(presetBadge, statusPill, closeBtn)
    card.appendChild(head)

    if (annotation.comment) {
      const commentEl = document.createElement('div')
      commentEl.className = 'annotation-focus-card-note'
      commentEl.textContent = annotation.comment
      card.appendChild(commentEl)
    }

    if (annotation.resolutionNote) {
      const resEl = document.createElement('div')
      resEl.className = 'annotation-focus-card-resolution'
      resEl.textContent = `处理说明：${annotation.resolutionNote}`
      card.appendChild(resEl)
    }

    const actions = document.createElement('div')
    actions.className = 'annotation-focus-card-actions'

    const jumpBtn = document.createElement('button')
    jumpBtn.type = 'button'
    jumpBtn.className = 'annotation-focus-jump-btn'
    jumpBtn.textContent = '查看关联对话'
    jumpBtn.addEventListener('click', () => {
      onJumpTimeline?.(annotation)
      hide()
    })
    actions.appendChild(jumpBtn)

    if (annotation.status === 'open' && typeof onDismiss === 'function') {
      const dismissBtn = document.createElement('button')
      dismissBtn.type = 'button'
      dismissBtn.className = 'annotation-focus-dismiss-btn'
      dismissBtn.textContent = '撤回'
      dismissBtn.addEventListener('click', async () => {
        dismissBtn.disabled = true
        try {
          await onDismiss(annotation)
          hide()
        } finally {
          dismissBtn.disabled = false
        }
      })
      actions.appendChild(dismissBtn)
    }

    card.appendChild(actions)
    card.classList.remove('hidden')

    if (anchorEl && viewportEl) {
      const vpRect = viewportEl.getBoundingClientRect()
      const aRect = anchorEl.getBoundingClientRect()
      const cardW = card.offsetWidth || 260
      const cardH = card.offsetHeight || 130
      const belowTop = aRect.bottom - vpRect.top + viewportEl.scrollTop + 8
      const aboveTop = aRect.top - vpRect.top + viewportEl.scrollTop - cardH - 8
      const visibleBottom = viewportEl.scrollTop + viewportEl.clientHeight - 10
      const visibleTop = viewportEl.scrollTop + 10
      const top =
        belowTop + cardH > visibleBottom && aboveTop >= visibleTop
          ? aboveTop
          : Math.max(visibleTop, belowTop)
      const left = Math.max(
        viewportEl.scrollLeft + 12,
        Math.min(
          viewportEl.scrollLeft + viewportEl.clientWidth - cardW - 12,
          aRect.left - vpRect.left + viewportEl.scrollLeft - cardW / 2,
        ),
      )
      card.style.top = `${Math.round(top)}px`
      card.style.left = `${Math.round(left)}px`
    }
  }

  return {
    show,
    hide,
    getActiveId: () => activeAnnotation?.id || null,
    destroy() {
      document.removeEventListener('pointerdown', onOutsidePointerDown)
      document.removeEventListener('keydown', onEscapeKey)
      card.remove()
    },
  }
}

export function createViewerAnnotationCallbacks(ctx, { isSharedReadOnly, resolveLocatorKind }) {
  return {
    onAnnotate: async ({ preset, comment, selection }) => {
      const targetKind = isSharedReadOnly ? 'space_file' : 'file'
      const kind = typeof resolveLocatorKind === 'function' ? resolveLocatorKind(selection) : 'text_quote'
      const res = await ctx.createAnnotation({
        anchor: {
          targetKind,
          targetId: ctx.file.id,
          ...(ctx.currentVersionLabel ? { version: ctx.currentVersionLabel } : {}),
          locator: {
            kind,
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
  }
}

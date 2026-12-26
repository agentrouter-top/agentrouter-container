// Component #6: C3 Soft Alabaster Pill Composer (`22px` `#F5F4F9`).
// - Clean open placeholder, whisper right ghost paperclip ONLY (ZERO leading `+`, ZERO mode toggle!)
// - Zero-jump 32x32 circular `.v5-c3-orb` smoothly morphing between calm Stop `■`
//   (when running & input empty -> real abort/stop) and `#1A1728` Send/Queue `↑` (when typing >= 1 char).

import { formatBytes } from '../../modules/state.js'
import {
  createEl,
  createPaperclipSvg,
  createSendArrowSvg,
  getDocument,
} from './dom-svg.js'

export const DEFAULT_C3_PLACEHOLDER = '继续补充要求、纠偏，或直接拖入文件…'
export const RUNNING_C3_PLACEHOLDER = '输入即可转为排队发送，或点击右侧 ■ 停止本轮生成…'

export function createC3Composer({
  mountEl,
  doc,
  onSubmit = null,
  onStop = null,
  onEscape = null,
  onFilesPicked = null,
  onRemoveFile = null,
  onClearQuote = null,
  onInputChange = null,
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  mountEl.classList.add('v5-c3-composer-host')

  const pill = createEl(d, 'div', 'v5-c3-pill')
  const quoteSlot = createEl(d, 'div', 'v5-c3-quote-slot hidden')
  const attStrip = createEl(d, 'div', 'v5-c3-attachments hidden')
  const row = createEl(d, 'div', 'v5-c3-row')

  const input = createEl(d, 'textarea', 'v5-c3-input')
  input.id = 'v5-c3-input'
  input.rows = 1
  input.autocomplete = 'off'
  input.placeholder = DEFAULT_C3_PLACEHOLDER
  input.setAttribute('aria-label', '对话输入框')

  // Right-side whisper ghost paperclip ONLY (ZERO leading `+` button!)
  const clipLabel = createEl(d, 'label', 'v5-ghost-clip')
  clipLabel.title = '附入文件'
  clipLabel.setAttribute('aria-label', '附入文件')
  const fileInput = createEl(d, 'input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileInput.hidden = true
  clipLabel.append(createPaperclipSvg(d), fileInput)

  // Fixed 32x32 zero-jump circular orb (morphs Stop ■ <-> Send/Queue ↑)
  const orbBtn = createEl(d, 'button', 'v5-c3-orb')
  orbBtn.type = 'button'
  orbBtn.dataset.orbMode = 'send'
  const stopSquare = createEl(d, 'span', 'v5-c3-stop-sq v5-c3-icon-hidden')
  stopSquare.setAttribute('aria-hidden', 'true')
  const sendArrow = createSendArrowSvg(d)
  orbBtn.append(stopSquare, sendArrow)

  row.append(input, clipLabel, orbBtn)
  pill.append(quoteSlot, attStrip, row)
  mountEl.replaceChildren(pill)

  let isRunning = false
  let isDisabled = false
  let pendingFiles = []
  let activeQuote = null
  let customPlaceholder = null
  let ratingFollowup = false
  let lastQuoteSig = '__none__'
  let hasRenderedFiles = false
  let lastChromeSig = ''

  function autoResize() {
    if (!input.style) return
    input.style.height = 'auto'
    if (Number.isFinite(input.scrollHeight) && input.scrollHeight > 0) {
      input.style.height = `${Math.min(112, input.scrollHeight)}px`
    }
  }

  function hasTypedOrFileContent() {
    return Boolean(String(input.value || '').trim().length > 0 || pendingFiles.length > 0)
  }

  function syncOrbAndChrome() {
    const hasContent = hasTypedOrFileContent()
    const showStop = isRunning && !hasContent && !ratingFollowup && !isDisabled
    const nextPlaceholder = customPlaceholder
      ? customPlaceholder
      : isRunning
        ? RUNNING_C3_PLACEHOLDER
        : DEFAULT_C3_PLACEHOLDER
    const nextSig = `${showStop ? '1' : '0'}|${isRunning ? '1' : '0'}|${isDisabled ? '1' : '0'}|${ratingFollowup ? '1' : '0'}|${nextPlaceholder}`
    if (nextSig === lastChromeSig) return
    lastChromeSig = nextSig

    orbBtn.dataset.orbMode = showStop ? 'stop' : 'send'
    orbBtn.classList.toggle('is-stop', showStop)
    stopSquare.classList.toggle('v5-c3-icon-hidden', !showStop)
    sendArrow.classList.toggle('v5-c3-icon-hidden', showStop)
    orbBtn.disabled = isDisabled

    if (showStop) {
      orbBtn.title = '停止本轮生成 (Esc)'
      orbBtn.setAttribute('aria-label', '停止本轮生成')
    } else if (isRunning) {
      orbBtn.title = '加入队列发送'
      orbBtn.setAttribute('aria-label', '加入队列发送')
    } else {
      orbBtn.title = '发送'
      orbBtn.setAttribute('aria-label', '发送')
    }

    pill.classList.toggle('is-rating-followup', ratingFollowup)
    pill.classList.toggle('is-disabled', isDisabled)
    input.disabled = isDisabled
    fileInput.disabled = isDisabled
    clipLabel.classList.toggle('is-disabled', isDisabled)
    input.placeholder = nextPlaceholder
  }

  function renderQuote(quote = null) {
    const valid = Boolean(
      quote &&
        typeof quote === 'object' &&
        (quote.selectedText || quote.filename || quote.sectionTitle || quote.moduleId),
    )
    const nextSig = valid
      ? `${quote.fileId || ''}|${quote.filename || ''}|${quote.sectionTitle || ''}|${quote.selectedText || ''}|${quote.moduleId || ''}`
      : '__none__'
    if (nextSig === lastQuoteSig) return
    lastQuoteSig = nextSig
    activeQuote = valid ? quote : null
    quoteSlot.replaceChildren()
    if (!activeQuote) {
      quoteSlot.classList.add('hidden')
      return
    }
    quoteSlot.classList.remove('hidden')

    const chip = createEl(d, 'div', 'v5-c3-quote-chip')
    const mark = createEl(d, 'span', 'v5-c3-quote-mark', '❝')
    mark.setAttribute('aria-hidden', 'true')

    const filename = String(activeQuote.filename || '').trim()
    const sectionTitle = String(activeQuote.sectionTitle || '').trim()
    const rawExcerpt = String(activeQuote.selectedText || '').replace(/\s+/g, ' ').trim()
    const excerptChars = Array.from(rawExcerpt)
    const excerpt =
      excerptChars.length > 52 ? `${excerptChars.slice(0, 51).join('').trimEnd()}…` : rawExcerpt

    const docLabel = filename ? `《${filename}》` : sectionTitle ? `《${sectionTitle}》` : ''
    let summaryText = ''
    if (docLabel && excerpt) {
      summaryText = `${docLabel} · "${excerpt}"`
    } else if (docLabel && sectionTitle && sectionTitle !== filename) {
      summaryText = `${docLabel} · ${sectionTitle}`
    } else if (docLabel) {
      summaryText = docLabel
    } else {
      summaryText = `"${excerpt}"`
    }

    const txt = createEl(d, 'span', 'v5-c3-quote-text', summaryText)
    txt.title = summaryText

    const rmBtn = createEl(d, 'button', 'v5-c3-quote-rm', '×')
    rmBtn.type = 'button'
    rmBtn.setAttribute('aria-label', '取消引用')
    rmBtn.title = '取消引用'
    rmBtn.addEventListener('click', () => {
      renderQuote(null)
      onClearQuote?.()
    })

    chip.append(mark, txt, rmBtn)
    quoteSlot.appendChild(chip)
  }

  function renderAttachments(files = []) {
    const nextFiles = Array.isArray(files) ? files.filter(Boolean) : []
    const sameFileList =
      hasRenderedFiles &&
      nextFiles.length === pendingFiles.length &&
      nextFiles.every((f, i) => f === pendingFiles[i])
    if (sameFileList) {
      syncOrbAndChrome()
      return
    }
    hasRenderedFiles = true
    pendingFiles = nextFiles
    attStrip.replaceChildren()
    if (pendingFiles.length === 0) {
      attStrip.classList.add('hidden')
      syncOrbAndChrome()
      return
    }
    attStrip.classList.remove('hidden')
    pendingFiles.forEach((file, idx) => {
      const chip = createEl(d, 'span', 'v5-c3-att-chip')
      const nameSpan = createEl(
        d,
        'span',
        'v5-c3-att-chip-name',
        `${file.name || '文件'}${file.size ? ` (${formatBytes(file.size)})` : ''}`,
      )
      const rmBtn = createEl(d, 'button', 'v5-c3-att-rm', '×')
      rmBtn.type = 'button'
      rmBtn.setAttribute('aria-label', '移除附件')
      rmBtn.addEventListener('click', () => {
        onRemoveFile?.(idx, file)
      })
      chip.append(nameSpan, rmBtn)
      attStrip.appendChild(chip)
    })
    syncOrbAndChrome()
  }

  function handleOrbClick() {
    if (isDisabled) return
    if (orbBtn.dataset.orbMode === 'stop') {
      onStop?.()
      return
    }
    void onSubmit?.(input.value)
  }

  orbBtn.addEventListener('click', handleOrbClick)

  input.addEventListener('input', () => {
    autoResize()
    syncOrbAndChrome()
    onInputChange?.(input.value)
  })

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (!isDisabled) {
        void onSubmit?.(input.value)
      }
      return
    }
    if (e.key === 'Escape') {
      const handled = onEscape?.()
      if (!handled && orbBtn.dataset.orbMode === 'stop' && !isDisabled) {
        e.preventDefault()
        onStop?.()
      }
    }
  })

  input.addEventListener('paste', (e) => {
    if (isDisabled) return
    const rawFiles = e?.clipboardData?.files
    const picked = rawFiles && rawFiles.length > 0 ? Array.from(rawFiles) : []
    if (picked.length > 0) {
      e.preventDefault?.()
      onFilesPicked?.(picked)
    }
  })

  fileInput.addEventListener('change', (e) => {
    const picked = Array.from(e.target?.files || [])
    if (e.target) e.target.value = ''
    if (picked.length > 0) {
      onFilesPicked?.(picked)
    }
  })

  function setValue(val, { focus = false } = {}) {
    input.value = String(val ?? '')
    autoResize()
    syncOrbAndChrome()
    if (focus && !input.disabled) {
      input.focus?.()
    }
  }

  function update({
    running = isRunning,
    disabled = isDisabled,
    placeholder = undefined,
    followup = ratingFollowup,
    files = undefined,
    quote = undefined,
  } = {}) {
    isRunning = Boolean(running)
    isDisabled = Boolean(disabled)
    ratingFollowup = Boolean(followup)
    if (placeholder !== undefined) {
      customPlaceholder = placeholder || null
    }
    if (quote !== undefined) {
      renderQuote(quote)
    }
    if (files !== undefined) {
      renderAttachments(files)
    } else {
      syncOrbAndChrome()
    }
  }

  syncOrbAndChrome()

  return {
    el: pill,
    inputEl: input,
    orbEl: orbBtn,
    update,
    setValue,
    getValue: () => input.value,
    focus: () => {
      if (!input.disabled) input.focus?.()
    },
    getOrbMode: () => orbBtn.dataset.orbMode,
    renderAttachments,
    renderQuote,
    destroy: () => mountEl.replaceChildren(),
  }
}

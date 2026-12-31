// Component #6: Two-row C3 Composer with 3 Semantic Tones (`project | feedback | iteration`),
// Inline `/cmd` Twilight Indigo Highlight Backdrop, Optional Region-Capture Slot (`onCaptureClick`),
// C1 Compact 28px Screenshot Chips (click-to-preview & remove), and Zero-Jump Stop/Send Orb.

import { formatBytes } from '../../modules/state.js'
import {
  createEl,
  createPaperclipSvg,
  createSendArrowSvg,
  getDocument,
} from './dom-svg.js'
import { parseLeadingSlashCommand } from './slash-palette.js'
import {
  CHAT_FIRST_COMPOSER_PLACEHOLDER,
  COLLABORATION_MODE_CHAT_FIRST,
  normalizeCollaborationMode,
} from './chat-mode-control.js'
import { createVoiceDictationController } from './voice-dictation.js'

export const DEFAULT_C3_PLACEHOLDER = '继续补充要求、纠偏，或直接拖入文件…'
export const RUNNING_C3_PLACEHOLDER = '输入即可转为排队发送，或点击右侧 ■ 停止本轮生成…'
export const VALID_C3_TONES = Object.freeze(['project', 'feedback', 'iteration'])

const SVG_NS = 'http://www.w3.org/2000/svg'

function createCaptureIconSvg(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.45')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const corners = doc.createElementNS(SVG_NS, 'path')
  corners.setAttribute(
    'd',
    'M2.2 5.2V3.5a1.3 1.3 0 0 1 1.3-1.3h1.7M10.8 2.2h1.7a1.3 1.3 0 0 1 1.3 1.3v1.7M13.8 10.8v1.7a1.3 1.3 0 0 1-1.3 1.3h-1.7M5.2 13.8H3.5a1.3 1.3 0 0 1-1.3-1.3v-1.7',
  )
  const rect = doc.createElementNS(SVG_NS, 'rect')
  rect.setAttribute('x', '5.2')
  rect.setAttribute('y', '5.2')
  rect.setAttribute('width', '5.6')
  rect.setAttribute('height', '5.6')
  rect.setAttribute('rx', '1')
  rect.setAttribute('stroke-dasharray', '1.6 1.2')
  svg.append(corners, rect)
  return svg
}

function isImageAttachmentFile(file) {
  if (!file || typeof file !== 'object') return false
  if (typeof file.previewUrl === 'string' && file.previewUrl) return true
  if (typeof file.dataUrl === 'string' && file.dataUrl) return true
  const mime = String(file.type || file.mimeType || '').toLowerCase()
  if (mime.startsWith('image/')) return true
  const name = String(file.name || file.filename || '')
  return /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(name)
}

function normalizeTone(rawTone) {
  const t = String(rawTone || '').trim().toLowerCase()
  if (t === 'feedback' || t === 'iteration') return t
  return 'project'
}

export function createC3Composer({
  mountEl,
  doc,
  win = null,
  tone = 'project',
  toneOptions = null,
  voiceEnabled = false,
  getVoiceProjectId = null,
  onTranscribeVoice = null,
  onVoiceNotice = null,
  onSubmit = null,
  onStop = null,
  onEscape = null,
  onKeyDown = null,
  onFilesPicked = null,
  onRemoveFile = null,
  onClearQuote = null,
  onInputChange = null,
  onCaptureClick = null,
  onPreviewFile = null,
  onToneChange = null,
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  mountEl.classList.add('v5-c3-composer-host')

  const whisperHost = createEl(d, 'div', 'v5-c3-whisper-host')
  const chatModeBannerSlot = createEl(d, 'div', 'v5-c3-chat-mode-banner-slot')
  const anchor = createEl(d, 'div', 'v5-c3-anchor')
  const chatModeBarSlot = createEl(d, 'div', 'v5-c3-chat-mode-bar-slot')

  const pill = createEl(d, 'div', 'v5-c3-pill')
  const toneBar = createEl(d, 'div', 'v5-c3-tone-bar hidden')
  const inner = createEl(d, 'div', 'v5-c3-inner')
  const quoteSlot = createEl(d, 'div', 'v5-c3-quote-slot hidden')
  const attStrip = createEl(d, 'div', 'v5-c3-attachments hidden')
  const controls = createEl(d, 'div', 'v5-c3-controls')
  const controlsLeft = createEl(d, 'div', 'v5-c3-controls-left')

  // Mirrored highlight backdrop layer behind native <textarea> (preserves IME, selection, undo, paste!)
  const editorWrap = createEl(d, 'div', 'v5-c3-editor-wrap')
  const highlightBackdrop = createEl(d, 'div', 'v5-c3-highlight-backdrop')
  highlightBackdrop.setAttribute('aria-hidden', 'true')

  const input = createEl(d, 'textarea', 'v5-c3-input')
  input.id = 'v5-c3-input'
  input.rows = 1
  input.autocomplete = 'off'
  input.placeholder = DEFAULT_C3_PLACEHOLDER
  input.setAttribute('aria-label', '对话输入框')
  editorWrap.append(highlightBackdrop, input)

  // Optional region capture in the controls row
  let captureHandler = typeof onCaptureClick === 'function' ? onCaptureClick : null
  const captureBtn = createEl(d, 'button', 'v5-ghost-capture hidden')
  captureBtn.type = 'button'
  captureBtn.title = '区域截图'
  captureBtn.setAttribute('aria-label', '区域截图')
  captureBtn.appendChild(createCaptureIconSvg(d))
  captureBtn.addEventListener('click', () => {
    if (!isDisabled && typeof captureHandler === 'function') {
      captureHandler()
    }
  })

  const clipLabel = createEl(d, 'label', 'v5-ghost-clip v6-composer-add')
  clipLabel.title = '添加文件或引用资产'
  clipLabel.setAttribute('aria-label', '添加文件')
  const fileInput = createEl(d, 'input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileInput.hidden = true
  clipLabel.append(createPaperclipSvg(d), createEl(d, 'span', 'v5-composer-act-label', '附加'), fileInput)

  // Fixed-size send/stop button
  const orbBtn = createEl(d, 'button', 'v5-c3-orb')
  orbBtn.type = 'button'
  orbBtn.dataset.orbMode = 'send'
  const stopSquare = createEl(d, 'span', 'v5-c3-stop-sq v5-c3-icon-hidden')
  stopSquare.setAttribute('aria-hidden', 'true')
  const sendArrow = createSendArrowSvg(d)
  orbBtn.append(stopSquare, sendArrow)

  let isRunning = false
  let isDisabled = false
  let isVoiceEnabled = Boolean(voiceEnabled)
  let pendingFiles = []
  let activeQuote = null
  let customPlaceholder = null
  let activeDefaultPlaceholder = DEFAULT_C3_PLACEHOLDER
  let ratingFollowup = false
  let activeTone = normalizeTone(tone)
  let activeToneOpts = toneOptions && typeof toneOptions === 'object' ? { ...toneOptions } : {}
  let activeCollaborationMode = 'autonomous'

  const voiceDictation = createVoiceDictationController({
    doc: d,
    win,
    inputEl: input,
    whisperHostEl: whisperHost,
    getProjectId: () => getVoiceProjectId?.() || null,
    isEnabled: () => isVoiceEnabled && activeTone === 'project',
    isDisabled: () => isDisabled,
    transcribeAudio: onTranscribeVoice,
    onTextInserted: (nextValue) => {
      autoResize()
      syncHighlightBackdrop()
      syncOrbAndChrome()
      onInputChange?.(nextValue)
    },
    onNotice: onVoiceNotice,
  })

  voiceDictation.btnEl.appendChild(createEl(d, 'span', 'v5-voice-idle-label', '语音'))
  controlsLeft.append(clipLabel, voiceDictation.el, captureBtn, chatModeBarSlot)
  controls.append(controlsLeft, orbBtn)
  inner.append(quoteSlot, attStrip, editorWrap, controls)
  pill.append(toneBar, inner)
  anchor.appendChild(pill)
  mountEl.replaceChildren(whisperHost, chatModeBannerSlot, anchor)

  let lastQuoteSig = '__none__'
  let hasRenderedFiles = false
  let lastChromeSig = ''
  let lastBackdropSig = ''
  let ownedObjectUrls = []
  let activeLightboxEl = null
  let lightboxKeyHandler = null

  function revokeOwnedObjectUrls() {
    if (ownedObjectUrls.length === 0) return
    const revoke = typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
    for (const url of ownedObjectUrls) {
      if (revoke) {
        try {
          URL.revokeObjectURL(url)
        } catch {
          // ignore
        }
      }
    }
    ownedObjectUrls = []
  }

  function resolvePreviewUrl(file) {
    if (typeof file.previewUrl === 'string' && file.previewUrl) return file.previewUrl
    if (typeof file.dataUrl === 'string' && file.dataUrl) return file.dataUrl
    if (
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function' &&
      typeof Blob !== 'undefined' &&
      file instanceof Blob
    ) {
      try {
        const created = URL.createObjectURL(file)
        ownedObjectUrls.push(created)
        return created
      } catch {
        return ''
      }
    }
    return ''
  }

  function closeShotLightbox() {
    if (lightboxKeyHandler) {
      d.removeEventListener?.('keydown', lightboxKeyHandler)
      lightboxKeyHandler = null
    }
    if (activeLightboxEl) {
      activeLightboxEl.remove?.()
      activeLightboxEl = null
    }
  }

  function openShotLightbox(file, previewUrl) {
    if (typeof onPreviewFile === 'function') {
      onPreviewFile(file, previewUrl)
      return
    }
    closeShotLightbox()
    const host = d.body || mountEl
    if (!host) return

    const scrim = createEl(d, 'div', 'v5-shot-lightbox-scrim')
    scrim.setAttribute('role', 'dialog')
    scrim.setAttribute('aria-modal', 'true')
    scrim.setAttribute('aria-label', '截图预览')

    const box = createEl(d, 'div', 'v5-shot-lightbox')
    const head = createEl(d, 'div', 'v5-shot-lb-head')
    const title = createEl(d, 'span', 'v5-shot-lb-title', file.name || file.filename || '区域截图')
    const closeBtn = createEl(d, 'button', 'v5-shot-lb-close', '×')
    closeBtn.type = 'button'
    closeBtn.setAttribute('aria-label', '关闭预览')
    closeBtn.addEventListener('click', closeShotLightbox)
    head.append(title, closeBtn)

    const body = createEl(d, 'div', 'v5-shot-lb-body')
    if (previewUrl) {
      const img = createEl(d, 'img', 'v5-shot-lb-img')
      img.src = previewUrl
      img.alt = file.name || file.filename || '截图预览'
      body.appendChild(img)
    }

    const foot = createEl(d, 'div', 'v5-shot-lb-foot')
    const dims =
      Number(file.width) > 0 && Number(file.height) > 0
        ? `${Math.round(file.width)}×${Math.round(file.height)}`
        : file.size
          ? formatBytes(file.size)
          : ''
    const meta = createEl(d, 'span', 'v5-shot-lb-meta', dims)
    const okBtn = createEl(d, 'button', 'v5-shot-lb-ok', '关闭预览')
    okBtn.type = 'button'
    okBtn.addEventListener('click', closeShotLightbox)
    foot.append(meta, okBtn)

    box.append(head, body, foot)
    scrim.appendChild(box)
    scrim.addEventListener('click', (e) => {
      if (e.target === scrim) closeShotLightbox()
    })

    lightboxKeyHandler = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault?.()
        closeShotLightbox()
      }
    }
    d.addEventListener?.('keydown', lightboxKeyHandler)
    host.appendChild(scrim)
    activeLightboxEl = scrim
  }

  function syncHighlightBackdrop() {
    const raw = String(input.value || '')
    const parsed = activeTone === 'project' ? parseLeadingSlashCommand(raw) : null
    const nextSig = parsed ? `${parsed.kind}|${raw}` : '__plain__'
    if (nextSig === lastBackdropSig) {
      if (parsed && Number.isFinite(input.scrollTop)) {
        highlightBackdrop.scrollTop = input.scrollTop
      }
      return
    }
    lastBackdropSig = nextSig

    highlightBackdrop.replaceChildren()
    if (!parsed) {
      editorWrap.classList.remove('has-slash-highlight')
      return
    }

    editorWrap.classList.add('has-slash-highlight')
    if (parsed.leadingSpace) {
      highlightBackdrop.appendChild(d.createTextNode(parsed.leadingSpace))
    }
    const mark = createEl(
      d,
      'mark',
      `v5-c3-inline-cmd${parsed.kind === 'blocked' ? ' is-blocked' : ''}`,
      parsed.token,
    )
    mark.dataset.slashCmd = parsed.cmd
    highlightBackdrop.appendChild(mark)
    if (parsed.rest) {
      highlightBackdrop.appendChild(d.createTextNode(parsed.rest))
    }
    if (raw.endsWith('\n')) {
      highlightBackdrop.appendChild(d.createTextNode(' '))
    }
    if (Number.isFinite(input.scrollTop)) {
      highlightBackdrop.scrollTop = input.scrollTop
    }
  }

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

  function renderToneBar() {
    const resolvedBanner = activeToneOpts.bannerText || activeToneOpts.toneBanner || ''
    const showBar =
      activeTone !== 'project' &&
      Boolean(resolvedBanner || activeToneOpts.exitLabel)
    toneBar.classList.toggle('hidden', !showBar)
    toneBar.replaceChildren()
    if (!showBar) return

    const left = createEl(d, 'span', 'v5-c3-tone-l')
    const dot = createEl(d, 'span', 'v5-c3-tone-dot')
    dot.setAttribute('aria-hidden', 'true')
    const labelText =
      resolvedBanner ||
      (activeTone === 'iteration'
        ? '产品迭代通道（直达平台工程团队）'
        : '文字反馈模式（不会发给当前项目 Agent）')
    const labelSpan = createEl(d, 'span', 'v5-c3-tone-text', labelText)
    left.append(dot, labelSpan)
    toneBar.appendChild(left)

    if (activeToneOpts.exitLabel || typeof activeToneOpts.onExit === 'function') {
      const exitBtn = createEl(
        d,
        'button',
        'v5-c3-tone-exit',
        activeToneOpts.exitLabel || 'Esc 退出',
      )
      exitBtn.type = 'button'
      exitBtn.dataset.c3ToneExit = 'true'
      exitBtn.addEventListener('click', () => {
        const exitCb = activeToneOpts.onExit
        setTone('project')
        exitCb?.()
      })
      toneBar.appendChild(exitBtn)
    }
  }

  function syncOrbAndChrome() {
    const hasContent = hasTypedOrFileContent()
    const isNonProjectTone = activeTone !== 'project'
    const showStop =
      isRunning && !hasContent && !ratingFollowup && !isNonProjectTone && !isDisabled
    const tonePlaceholder = activeToneOpts.placeholder || null
    const isChatFirst = activeCollaborationMode === COLLABORATION_MODE_CHAT_FIRST
    const nextPlaceholder = tonePlaceholder
      ? tonePlaceholder
      : customPlaceholder
        ? customPlaceholder
        : isRunning
          ? RUNNING_C3_PLACEHOLDER
          : isChatFirst && !isNonProjectTone
            ? CHAT_FIRST_COMPOSER_PLACEHOLDER
            : activeDefaultPlaceholder || DEFAULT_C3_PLACEHOLDER
    const hasCapture = typeof captureHandler === 'function'
    const nextSig = [
      showStop ? '1' : '0',
      isRunning ? '1' : '0',
      isDisabled ? '1' : '0',
      ratingFollowup ? '1' : '0',
      activeTone,
      activeCollaborationMode,
      hasCapture ? '1' : '0',
      activeToneOpts.bannerText || activeToneOpts.toneBanner || '',
      activeToneOpts.exitLabel || '',
      nextPlaceholder,
    ].join('|')
    if (nextSig === lastChromeSig) return
    lastChromeSig = nextSig

    pill.dataset.tone = activeTone
    pill.dataset.collaborationMode = activeCollaborationMode
    pill.classList.toggle('is-tone-project', activeTone === 'project')
    pill.classList.toggle('is-tone-feedback', activeTone === 'feedback')
    pill.classList.toggle('is-tone-iteration', activeTone === 'iteration')
    pill.classList.toggle('is-chat-first', activeTone === 'project' && isChatFirst)
    pill.classList.toggle('is-rating-followup', ratingFollowup)
    pill.classList.toggle('is-disabled', isDisabled)

    orbBtn.dataset.orbMode = showStop ? 'stop' : 'send'
    orbBtn.classList.toggle('is-stop', showStop)
    orbBtn.classList.toggle('is-tone-feedback', !showStop && activeTone === 'feedback')
    orbBtn.classList.toggle('is-tone-iteration', !showStop && activeTone === 'iteration')
    stopSquare.classList.toggle('v5-c3-icon-hidden', !showStop)
    sendArrow.classList.toggle('v5-c3-icon-hidden', showStop)
    orbBtn.disabled = isDisabled

    if (showStop) {
      orbBtn.title = '停止本轮生成 (Esc)'
      orbBtn.setAttribute('aria-label', '停止本轮生成')
    } else if (activeTone === 'feedback') {
      orbBtn.title = '提交反馈 (Enter)'
      orbBtn.setAttribute('aria-label', '提交反馈')
    } else if (activeTone === 'iteration') {
      orbBtn.title = '派发产品迭代 (Enter)'
      orbBtn.setAttribute('aria-label', '派发产品迭代')
    } else if (isRunning) {
      orbBtn.title = '加入队列发送'
      orbBtn.setAttribute('aria-label', '加入队列发送')
    } else {
      orbBtn.title = '发送'
      orbBtn.setAttribute('aria-label', '发送')
    }

    captureBtn.classList.toggle('hidden', !hasCapture)
    captureBtn.disabled = isDisabled
    input.disabled = isDisabled
    fileInput.disabled = isDisabled
    clipLabel.classList.toggle('is-disabled', isDisabled)
    input.placeholder = nextPlaceholder
    renderToneBar()
    syncHighlightBackdrop()
    voiceDictation.sync()
  }

  function setTone(nextTone, opts = {}) {
    activeTone = normalizeTone(nextTone)
    activeToneOpts =
      activeTone === 'project'
        ? {}
        : {
            ...(opts && typeof opts === 'object' ? opts : {}),
          }
    syncOrbAndChrome()
    onToneChange?.(activeTone)
    return activeTone
  }

  function renderQuote(quote = null) {
    const valid = Boolean(
      quote &&
        typeof quote === 'object' &&
        (quote.replyToSeq || quote.replyToExcerpt || quote.selectedText || quote.filename || quote.sectionTitle || quote.moduleId),
    )
    const nextSig = valid
      ? `${quote.replyToSeq ?? ''}|${quote.replyToExcerpt || ''}|${quote.fileId || ''}|${quote.filename || ''}|${quote.sectionTitle || ''}|${quote.selectedText || ''}|${quote.moduleId || ''}`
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

    const isMsgQuote = Boolean(activeQuote.replyToSeq || activeQuote.replyToExcerpt) && !activeQuote.filename
    const chip = createEl(d, 'div', `v5-c3-quote-chip${isMsgQuote ? ' is-msg-quote' : ''}`)
    if (activeQuote.replyToSeq) chip.dataset.replyToSeq = String(activeQuote.replyToSeq)
    const mark = createEl(d, 'span', 'v5-c3-quote-mark', isMsgQuote ? '↩' : '❝')
    mark.setAttribute('aria-hidden', 'true')

    const filename = String(activeQuote.filename || '').trim()
    const sectionTitle = String(activeQuote.sectionTitle || '').trim()
    const rawExcerpt = String(activeQuote.replyToExcerpt || activeQuote.selectedText || '').replace(/\s+/g, ' ').trim()
    const chars = Array.from(rawExcerpt)
    const excerpt = chars.length > 52 ? `${chars.slice(0, 51).join('').trimEnd()}…` : rawExcerpt
    const docLabel = filename ? `《${filename}》` : sectionTitle ? `《${sectionTitle}》` : ''
    const sender = String(activeQuote.senderLabel || '').trim()
    const summaryText = isMsgQuote
      ? sender ? `${sender}：${excerpt || `#${activeQuote.replyToSeq}`}` : excerpt || `引用 #${activeQuote.replyToSeq}`
      : docLabel && excerpt ? `${docLabel} · "${excerpt}"`
      : docLabel && sectionTitle && sectionTitle !== filename ? `${docLabel} · ${sectionTitle}`
      : docLabel || `"${excerpt}"`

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
    revokeOwnedObjectUrls()
    attStrip.replaceChildren()
    if (pendingFiles.length === 0) {
      attStrip.classList.add('hidden')
      syncOrbAndChrome()
      return
    }
    attStrip.classList.remove('hidden')
    pendingFiles.forEach((file, idx) => {
      if (isImageAttachmentFile(file)) {
        const previewUrl = resolvePreviewUrl(file)
        const chip = createEl(d, 'span', 'v5-shot-chip-c1')
        chip.dataset.shotChip = 'true'
        chip.title = '点击预览截图'

        if (previewUrl) {
          const thumb = createEl(d, 'img', 'v5-shot-chip-thumb')
          thumb.src = previewUrl
          thumb.alt = file.name || file.filename || '截图'
          chip.appendChild(thumb)
        }

        const label = file.label || file.name || file.filename || '区域截图'
        const dimSuffix =
          Number(file.width) > 0 && Number(file.height) > 0
            ? ` · ${Math.round(file.width)}×${Math.round(file.height)}`
            : ''
        const metaSpan = createEl(d, 'span', 'v5-shot-chip-meta', `${label}${dimSuffix}`)

        const rmBtn = createEl(d, 'button', 'v5-shot-chip-x', '×')
        rmBtn.type = 'button'
        rmBtn.setAttribute('aria-label', '移除截图')
        rmBtn.title = '移除截图'
        rmBtn.addEventListener('click', (e) => {
          e.stopPropagation?.()
          onRemoveFile?.(idx, file)
        })

        chip.addEventListener('click', () => {
          openShotLightbox(file, previewUrl)
        })
        chip.append(metaSpan, rmBtn)
        attStrip.appendChild(chip)
        return
      }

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
    syncHighlightBackdrop()
    syncOrbAndChrome()
    onInputChange?.(input.value)
  })

  input.addEventListener('scroll', () => {
    if (Number.isFinite(input.scrollTop)) {
      highlightBackdrop.scrollTop = input.scrollTop
    }
  })

  input.addEventListener('compositionend', () => {
    syncHighlightBackdrop()
    onInputChange?.(input.value)
  })

  input.addEventListener('keydown', (e) => {
    if (onKeyDown?.(e) === true) {
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (!isDisabled) {
        void onSubmit?.(input.value)
      }
      return
    }
    if (e.key === 'Escape') {
      if (voiceDictation.handleEscape()) {
        e.preventDefault?.()
        return
      }
      const handled = onEscape?.()
      if (handled) {
        e.preventDefault?.()
        return
      }
      if (activeTone !== 'project' && activeToneOpts.restoreOnEscape !== false) {
        e.preventDefault?.()
        const exitCb = activeToneOpts.onExit
        setTone('project')
        exitCb?.()
        return
      }
      if (orbBtn.dataset.orbMode === 'stop' && !isDisabled) {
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
    syncHighlightBackdrop()
    syncOrbAndChrome()
    if (focus && !input.disabled) {
      input.focus?.()
    }
  }

  function update({
    running = isRunning,
    disabled = isDisabled,
    voiceEnabled: nextVoiceEnabled = undefined,
    placeholder = undefined,
    defaultPlaceholder = activeDefaultPlaceholder,
    followup = ratingFollowup,
    files = undefined,
    quote = undefined,
    tone: nextTone = undefined,
    toneOptions: nextToneOpts = undefined,
    collaborationMode: nextCollaborationMode = undefined,
  } = {}) {
    isRunning = Boolean(running)
    isDisabled = Boolean(disabled)
    if (nextVoiceEnabled !== undefined) {
      isVoiceEnabled = Boolean(nextVoiceEnabled)
    }
    ratingFollowup = Boolean(followup)
    activeDefaultPlaceholder = defaultPlaceholder
    if (placeholder !== undefined) {
      customPlaceholder = placeholder || null
    }
    if (nextCollaborationMode !== undefined) {
      activeCollaborationMode = normalizeCollaborationMode(nextCollaborationMode)
    }
    if (nextTone !== undefined) {
      activeTone = normalizeTone(nextTone)
      if (nextToneOpts !== undefined) {
        activeToneOpts =
          activeTone === 'project'
            ? {}
            : { ...(nextToneOpts && typeof nextToneOpts === 'object' ? nextToneOpts : {}) }
      } else if (activeTone === 'project') {
        activeToneOpts = {}
      }
    }
    if (quote !== undefined) {
      renderQuote(quote)
    }
    if (files !== undefined) {
      renderAttachments(files)
    } else {
      syncOrbAndChrome()
    }
    voiceDictation.sync()
  }

  function setOnCaptureClick(fn) {
    captureHandler = typeof fn === 'function' ? fn : null
    syncOrbAndChrome()
  }

  syncOrbAndChrome()

  return {
    el: pill,
    anchorEl: anchor,
    whisperHostEl: whisperHost,
    chatModeBannerSlotEl: chatModeBannerSlot,
    chatModeBarSlotEl: chatModeBarSlot,
    inputEl: input,
    backdropEl: highlightBackdrop,
    captureBtnEl: captureBtn,
    voiceBtnEl: voiceDictation.btnEl,
    voiceDictation,
    orbEl: orbBtn,
    update,
    setTone,
    getTone: () => activeTone,
    setOnCaptureClick,
    setValue,
    getValue: () => input.value,
    focus: () => {
      if (!input.disabled) input.focus?.()
    },
    getOrbMode: () => orbBtn.dataset.orbMode,
    renderAttachments,
    renderQuote,
    openShotLightbox,
    closeShotLightbox,
    destroy: () => {
      voiceDictation.destroy()
      closeShotLightbox()
      revokeOwnedObjectUrls()
      mountEl.replaceChildren()
    },
  }
}

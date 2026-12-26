// V5 Composer Click-to-Start / Click-to-Stop Voice Dictation Controller (`#v5-c3-voice-btn`).
// Pure DOM API (ZERO raw HTML sinks, ZERO native dialogs), solid-porcelain recording &
// transcribing pills, cursor-preserving textarea insertion, and guaranteed MediaStream teardown.

import { isVoiceCaptureSupported, negotiateAudioMimeType } from '../../modules/voice-recorder.js'
import { createEl } from './dom-svg.js'

export const MIN_DICTATION_DURATION_MS = 500
export const MAX_DICTATION_DURATION_MS = 60_000
const TOAST_AUTO_HIDE_MS = 4_200
const SVG_NS = 'http://www.w3.org/2000/svg'

const MIME_TO_EXT = {
  'audio/webm': '.webm',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/aac': '.aac',
}

export function createMicIconSvg(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.45')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'v5-voice-mic-ico')

  const capsule = doc.createElementNS(SVG_NS, 'rect')
  capsule.setAttribute('x', '5.6')
  capsule.setAttribute('y', '2.1')
  capsule.setAttribute('width', '4.8')
  capsule.setAttribute('height', '7.2')
  capsule.setAttribute('rx', '2.4')

  const arc = doc.createElementNS(SVG_NS, 'path')
  arc.setAttribute('d', 'M3.6 7.6a4.4 4.4 0 0 0 8.8 0')

  const stem = doc.createElementNS(SVG_NS, 'path')
  stem.setAttribute('d', 'M8 12v2.1M5.8 14.1h4.4')

  svg.append(capsule, arc, stem)
  return svg
}

export function formatVoiceTimer(ms) {
  const sec = Math.min(60, Math.max(0, Math.floor(Number(ms || 0) / 1000)))
  const mins = Math.floor(sec / 60)
  const rem = String(sec % 60).padStart(2, '0')
  return `${mins}:${rem}`
}

export function insertTextAtTextareaCursor(inputEl, rawText, savedSelection = null) {
  if (!inputEl) return ''
  const insertText = String(rawText ?? '')
  const current = String(inputEl.value ?? '')
  const len = current.length

  const hasLiveStart =
    typeof inputEl.selectionStart === 'number' && Number.isFinite(inputEl.selectionStart)
  const hasLiveEnd =
    typeof inputEl.selectionEnd === 'number' && Number.isFinite(inputEl.selectionEnd)

  let start = len
  let end = len
  if (savedSelection && Number.isFinite(savedSelection.start) && Number.isFinite(savedSelection.end)) {
    start = Math.max(0, Math.min(len, savedSelection.start))
    end = Math.max(start, Math.min(len, savedSelection.end))
  } else if (hasLiveStart && hasLiveEnd) {
    start = Math.max(0, Math.min(len, inputEl.selectionStart))
    end = Math.max(start, Math.min(len, inputEl.selectionEnd))
  }

  const nextValue = `${current.slice(0, start)}${insertText}${current.slice(end)}`
  const caretPos = start + insertText.length
  inputEl.value = nextValue

  if (typeof inputEl.setSelectionRange === 'function') {
    try {
      inputEl.setSelectionRange(caretPos, caretPos)
    } catch {
      // ignore if browser disallows selection update before focus
    }
  } else {
    inputEl.selectionStart = caretPos
    inputEl.selectionEnd = caretPos
  }

  if (typeof inputEl.dispatchEvent === 'function') {
    const evt =
      typeof Event === 'function'
        ? new Event('input', { bubbles: true })
        : { type: 'input', target: inputEl }
    inputEl.dispatchEvent(evt)
  } else if (typeof inputEl.dispatch === 'function') {
    inputEl.dispatch('input')
  }

  if (!inputEl.disabled && typeof inputEl.focus === 'function') {
    inputEl.focus()
    if (typeof inputEl.setSelectionRange === 'function') {
      try {
        inputEl.setSelectionRange(caretPos, caretPos)
      } catch {
        // ignore
      }
    }
  }

  return nextValue
}

export function mapVoiceDictationError(err) {
  const name = String(err?.name || '')
  const code = String(err?.code || err?.error || '')
  const status = Number(err?.status || 0)

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return '请允许浏览器访问麦克风'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '未检测到可用麦克风设备'
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风正被其他应用占用，请关闭后重试'
  }
  if (
    status === 402 ||
    code === 'insufficient_credits_for_overage' ||
    code === 'project_quota_hard_cap' ||
    code === 'member_monthly_limit_reached'
  ) {
    return err?.message || '当前账户额度或余额不足，请充值或开通月卡后再试'
  }
  if (status === 429 || code === 'RATE_LIMIT_EXCEEDED' || code === 'DAILY_QUOTA_EXCEEDED') {
    return err?.message || '语音转写请求过于频繁或今日额度已达上限，请稍后再试'
  }
  if (status === 403 && code === 'AI_ACCESS_REQUIRES_INVITE') {
    return err?.message || '当前账号暂未开通 AI 语音转写权限'
  }
  if (status === 413 || code === 'payload_too_large') {
    return '录音文件过大，请缩短单次录音时长'
  }
  if (code === 'asr_not_configured') {
    return '语音转写服务暂未开启，请使用文字输入'
  }
  if (status === 504 || code === 'asr_timeout') {
    return '语音转写超时，请缩短录音时长后重试'
  }
  if (status === 503 || code === 'SITE_DAILY_BUDGET_REACHED' || code === 'asr_upstream_rate_limited') {
    return err?.message || '语音转写服务暂不可用，请稍后重试'
  }
  return '语音转写失败，请检查网络或改用文字输入'
}

function stopMediaStreamTracks(session) {
  const stream = session?.stream
  if (!stream) return
  session.stream = null
  try {
    const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : []
    for (const track of tracks) {
      try {
        track?.stop?.()
      } catch {
        // ignore track stop error
      }
    }
  } catch {
    // ignore stream error
  }
}

function resolveAudioFilename(mimeType) {
  const baseMime = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase()
  const ext = MIME_TO_EXT[baseMime] || '.webm'
  return `dictation-${Date.now()}${ext}`
}

export function createVoiceDictationController({
  doc,
  win = null,
  inputEl,
  whisperHostEl = null,
  getProjectId = () => null,
  isEnabled = () => false,
  isDisabled = () => false,
  transcribeAudio = null,
  onTextInserted = null,
  onNotice = null,
  onStateChange = null,
  minDurationMs = MIN_DICTATION_DURATION_MS,
  maxDurationMs = MAX_DICTATION_DURATION_MS,
  nowFn = () => Date.now(),
} = {}) {
  const root = createEl(doc, 'div', 'v5-voice-ctrl hidden')

  const voiceBtn = createEl(doc, 'button', 'v5-ghost-voice')
  voiceBtn.id = 'v5-c3-voice-btn'
  voiceBtn.type = 'button'
  voiceBtn.title = '语音输入（点击开始录音）'
  voiceBtn.setAttribute('aria-label', '语音输入')
  voiceBtn.dataset.voiceState = 'idle'

  const micSvg = createMicIconSvg(doc)
  const recDot = createEl(doc, 'span', 'v5-voice-rec-dot hidden')
  recDot.setAttribute('aria-hidden', 'true')
  const spinDot = createEl(doc, 'span', 'v5-voice-spin-dot hidden')
  spinDot.setAttribute('aria-hidden', 'true')
  const labelEl = createEl(doc, 'span', 'v5-voice-label hidden', '')
  voiceBtn.append(micSvg, recDot, spinDot, labelEl)

  const cancelBtn = createEl(doc, 'button', 'v5-voice-cancel-btn hidden', '取消')
  cancelBtn.id = 'v5-c3-voice-cancel-btn'
  cancelBtn.type = 'button'
  cancelBtn.title = '取消录音 (Esc)'
  cancelBtn.setAttribute('aria-label', '取消录音')

  root.append(voiceBtn, cancelBtn)

  // Non-intrusive inline porcelain whisper toast above C3 pill
  let toastEl = null
  let toastMsgEl = null
  let toastTimer = null
  if (whisperHostEl) {
    toastEl = createEl(doc, 'div', 'v5-voice-toast hidden')
    toastEl.setAttribute('role', 'status')
    toastEl.setAttribute('aria-live', 'polite')
    const left = createEl(doc, 'span', 'v5-voice-toast-l')
    const dot = createEl(doc, 'span', 'v5-voice-toast-dot')
    dot.setAttribute('aria-hidden', 'true')
    toastMsgEl = createEl(doc, 'span', 'v5-voice-toast-msg', '')
    left.append(dot, toastMsgEl)
    const closeBtn = createEl(doc, 'button', 'v5-voice-toast-close', '×')
    closeBtn.type = 'button'
    closeBtn.setAttribute('aria-label', '关闭提示')
    closeBtn.addEventListener('click', () => hideToast())
    toastEl.append(left, closeBtn)
    whisperHostEl.appendChild(toastEl)
  }

  let mode = 'idle' // 'idle' | 'recording' | 'transcribing'
  let activeSession = null
  let tickTimer = null
  let maxTimer = null
  let activeAbortController = null
  let activeTranscribeSeq = 0
  let savedSelection = null
  let destroyed = false
  let docEscBound = false

  function hideToast() {
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    toastEl?.classList.add('hidden')
  }

  function showToast(message, tone = 'warn') {
    const text = String(message || '').trim()
    if (!text) return
    onNotice?.(text, tone)
    if (!toastEl || !toastMsgEl) return
    if (toastTimer) clearTimeout(toastTimer)
    toastMsgEl.textContent = text
    toastEl.classList.toggle('is-info', tone === 'info')
    toastEl.classList.toggle('is-warn', tone !== 'info')
    toastEl.classList.remove('hidden')
    toastTimer = setTimeout(() => {
      toastTimer = null
      toastEl?.classList.add('hidden')
    }, TOAST_AUTO_HIDE_MS)
  }

  function clearRecordingTimers() {
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
    if (maxTimer) {
      clearTimeout(maxTimer)
      maxTimer = null
    }
  }

  function onGlobalKeyDown(evt) {
    if (evt?.key === 'Escape' && mode === 'recording') {
      evt.preventDefault?.()
      evt.stopPropagation?.()
      cancelRecording()
    }
  }

  function setDocEscListener(active) {
    if (active && !docEscBound) {
      doc?.addEventListener?.('keydown', onGlobalKeyDown)
      docEscBound = true
    } else if (!active && docEscBound) {
      doc?.removeEventListener?.('keydown', onGlobalKeyDown)
      docEscBound = false
    }
  }

  function captureInputSelection() {
    if (!inputEl) return
    const val = String(inputEl.value ?? '')
    const start =
      typeof inputEl.selectionStart === 'number' && Number.isFinite(inputEl.selectionStart)
        ? Math.max(0, Math.min(val.length, inputEl.selectionStart))
        : val.length
    const end =
      typeof inputEl.selectionEnd === 'number' && Number.isFinite(inputEl.selectionEnd)
        ? Math.max(start, Math.min(val.length, inputEl.selectionEnd))
        : start
    savedSelection = { start, end }
  }

  function canDisplayButton() {
    return Boolean(isEnabled() && isVoiceCaptureSupported())
  }

  function syncUi() {
    const visible = canDisplayButton()
    const disabledNow = Boolean(isDisabled())

    if ((!visible || disabledNow) && mode !== 'idle') {
      cancelActive()
      return
    }

    root.classList.toggle('hidden', !visible && mode === 'idle')
    voiceBtn.dataset.voiceState = mode
    voiceBtn.classList.toggle('is-recording', mode === 'recording')
    voiceBtn.classList.toggle('is-transcribing', mode === 'transcribing')

    micSvg.classList.toggle('hidden', mode !== 'idle')
    recDot.classList.toggle('hidden', mode !== 'recording')
    spinDot.classList.toggle('hidden', mode !== 'transcribing')
    labelEl.classList.toggle('hidden', mode === 'idle')
    cancelBtn.classList.toggle('hidden', mode !== 'recording')

    if (mode === 'recording') {
      voiceBtn.disabled = false
      voiceBtn.title = '点击结束并转写（Esc 取消）'
      voiceBtn.setAttribute('aria-label', '结束录音并转写')
      if (!labelEl.textContent) {
        labelEl.textContent = '0:00 / 1:00'
      }
    } else if (mode === 'transcribing') {
      voiceBtn.disabled = true
      labelEl.textContent = '转写中…'
      voiceBtn.title = '正在转写语音…'
      voiceBtn.setAttribute('aria-label', '转写中')
    } else {
      voiceBtn.disabled = disabledNow
      labelEl.textContent = ''
      voiceBtn.title = disabledNow ? '当前项目暂不可用语音输入' : '语音输入（点击开始录音）'
      voiceBtn.setAttribute('aria-label', '语音输入')
    }
    setDocEscListener(mode === 'recording')
  }

  function setMode(nextMode) {
    if (mode === nextMode) {
      syncUi()
      return
    }
    mode = nextMode
    syncUi()
    onStateChange?.(mode)
  }

  async function submitTranscription(blob, mimeType, durationMs, projectId) {
    if (destroyed || !isEnabled() || isDisabled() || getProjectId() !== projectId) {
      if (mode !== 'idle') setMode('idle')
      return
    }
    const seq = (activeTranscribeSeq += 1)
    if (activeAbortController) {
      try {
        activeAbortController.abort()
      } catch {
        // ignore
      }
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    activeAbortController = controller
    setMode('transcribing')

    try {
      if (typeof transcribeAudio !== 'function') {
        throw Object.assign(new Error('语音转写服务暂未开启，请使用文字输入'), {
          status: 503,
          code: 'asr_not_configured',
        })
      }
      const res = await transcribeAudio(projectId, blob, {
        mimeType,
        filename: resolveAudioFilename(mimeType),
        durationSec: Math.max(1, Math.round(durationMs / 1000)),
        signal: controller?.signal,
      })

      if (
        destroyed ||
        seq !== activeTranscribeSeq ||
        getProjectId() !== projectId ||
        !isEnabled() ||
        isDisabled()
      ) {
        return
      }
      const text = typeof res?.text === 'string' ? res.text.trim() : ''
      if (!text) {
        showToast('未识别到清晰人声，请重试', 'info')
        return
      }

      const activeSelection =
        doc?.activeElement === inputEl ? null : savedSelection
      const nextVal = insertTextAtTextareaCursor(inputEl, text, activeSelection)
      savedSelection = null
      onTextInserted?.(nextVal, res)
    } catch (err) {
      if (destroyed || seq !== activeTranscribeSeq) return
      if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return
      showToast(mapVoiceDictationError(err), 'warn')
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null
      }
      if (!destroyed && seq === activeTranscribeSeq && mode === 'transcribing') {
        setMode('idle')
      }
    }
  }

  function finalizeSession(session, shouldCancel) {
    if (!session || session.finished) return
    session.finished = true
    session.cancelled = Boolean(shouldCancel)
    clearRecordingTimers()

    if (activeSession === session) {
      activeSession = null
    }

    if (session.initializing) {
      stopMediaStreamTracks(session)
      setMode('idle')
      return
    }

    const recorder = session.recorder
    if (shouldCancel) {
      try {
        if (recorder && recorder.state !== 'inactive') {
          recorder.stop()
        }
      } catch {
        // ignore stop failure on cancel
      } finally {
        stopMediaStreamTracks(session)
      }
      setMode('idle')
      return
    }

    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop()
      } catch {
        stopMediaStreamTracks(session)
        setMode('idle')
        showToast('录音结束异常，请重试', 'warn')
      }
    } else {
      stopMediaStreamTracks(session)
      setMode('idle')
    }
  }

  async function startRecording() {
    if (destroyed || isDisabled() || !canDisplayButton() || mode !== 'idle') return
    const projectId = getProjectId()
    if (!projectId) {
      showToast('请先打开项目后再使用语音输入', 'info')
      return
    }

    hideToast()
    captureInputSelection()

    const sessionGen = activeTranscribeSeq
    const session = {
      projectId,
      gen: sessionGen,
      initializing: true,
      finished: false,
      cancelled: false,
      startedAt: nowFn(),
      stream: null,
      recorder: null,
      chunks: [],
      actualMime: '',
    }
    activeSession = session
    labelEl.textContent = '0:00 / 1:00'
    setMode('recording')

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      session.stream = stream
      session.initializing = false

      if (
        destroyed ||
        session.finished ||
        session.cancelled ||
        session.gen !== activeTranscribeSeq ||
        getProjectId() !== session.projectId ||
        !isEnabled() ||
        isDisabled()
      ) {
        stopMediaStreamTracks(session)
        if (mode === 'recording') setMode('idle')
        return
      }

      const RecorderCtor = (win && win.MediaRecorder) || globalThis.MediaRecorder
      const preferredMime = negotiateAudioMimeType()
      let recorder
      if (preferredMime) {
        try {
          recorder = new RecorderCtor(stream, { mimeType: preferredMime })
        } catch {
          recorder = new RecorderCtor(stream)
        }
      } else {
        recorder = new RecorderCtor(stream)
      }

      session.recorder = recorder
      session.chunks = []
      session.actualMime = recorder.mimeType || preferredMime || ''
      session.startedAt = nowFn()

      recorder.ondataavailable = (evt) => {
        if (evt?.data && evt.data.size > 0) {
          if (!session.actualMime && evt.data.type) {
            session.actualMime = evt.data.type
          }
          session.chunks.push(evt.data)
        }
      }

      recorder.onstop = () => {
        let blob = null
        let resolvedMime = 'audio/webm'
        let durationMs = 0
        try {
          durationMs = Math.max(0, nowFn() - session.startedAt)
          const chunkMime = session.chunks.find((c) => c && c.type)?.type || ''
          resolvedMime =
            session.actualMime || recorder.mimeType || chunkMime || preferredMime || 'audio/webm'
          blob = new Blob(session.chunks, { type: resolvedMime })
        } finally {
          stopMediaStreamTracks(session)
        }

        if (
          destroyed ||
          session.cancelled ||
          session.gen !== activeTranscribeSeq ||
          getProjectId() !== session.projectId ||
          !isEnabled() ||
          isDisabled()
        ) {
          if (mode === 'recording') setMode('idle')
          return
        }
        if (durationMs < minDurationMs || !blob || blob.size === 0) {
          setMode('idle')
          showToast('说话时间太短，请重试', 'info')
          return
        }
        void submitTranscription(
          blob,
          resolvedMime,
          Math.min(maxDurationMs, durationMs),
          session.projectId,
        )
      }

      recorder.onerror = () => {
        clearRecordingTimers()
        stopMediaStreamTracks(session)
        session.finished = true
        if (activeSession === session) activeSession = null
        setMode('idle')
        showToast('录音过程中出现异常，请重试或改用文字输入', 'warn')
      }

      recorder.start()
      labelEl.textContent = '0:00 / 1:00'

      tickTimer = setInterval(() => {
        if (session.finished || destroyed) return
        const elapsed = Math.max(0, nowFn() - session.startedAt)
        labelEl.textContent = `${formatVoiceTimer(elapsed)} / 1:00`
      }, 200)

      maxTimer = setTimeout(() => {
        if (!session.finished && !destroyed) {
          finalizeSession(session, false)
        }
      }, maxDurationMs)
    } catch (err) {
      session.initializing = false
      session.finished = true
      if (activeSession === session) activeSession = null
      clearRecordingTimers()
      stopMediaStreamTracks(session)
      setMode('idle')
      showToast(mapVoiceDictationError(err), 'warn')
    }
  }

  function stopRecording() {
    if (activeSession && !activeSession.finished) {
      finalizeSession(activeSession, false)
    }
  }

  function cancelRecording({ silent = false } = {}) {
    if (activeSession && !activeSession.finished) {
      finalizeSession(activeSession, true)
      if (!silent) hideToast()
      return true
    }
    return false
  }

  function cancelActive() {
    // Unconditionally bump generation so any pending async MediaRecorder.onstop or getUserMedia
    // from a prior project/tone can never launch transcription or mutate the new context.
    activeTranscribeSeq += 1
    cancelRecording({ silent: true })
    if (activeAbortController) {
      try {
        activeAbortController.abort()
      } catch {
        // ignore
      }
      activeAbortController = null
    }
    if (mode !== 'idle') {
      setMode('idle')
    }
  }

  function onVisibilityChange() {
    if (doc?.hidden && activeSession && !activeSession.finished) {
      cancelRecording({ silent: true })
    }
  }

  const handleCaptureCursor = () => captureInputSelection()
  inputEl?.addEventListener?.('keyup', handleCaptureCursor)
  inputEl?.addEventListener?.('mouseup', handleCaptureCursor)
  inputEl?.addEventListener?.('blur', handleCaptureCursor)

  voiceBtn.addEventListener('mousedown', () => captureInputSelection())
  voiceBtn.addEventListener('click', () => {
    if (mode === 'recording') {
      stopRecording()
      return
    }
    if (mode === 'idle') {
      void startRecording()
    }
  })

  cancelBtn.addEventListener('click', () => {
    cancelRecording()
    if (!inputEl?.disabled) inputEl?.focus?.()
  })

  doc?.addEventListener?.('visibilitychange', onVisibilityChange)
  syncUi()

  return {
    el: root,
    btnEl: voiceBtn,
    cancelBtnEl: cancelBtn,
    toastEl,
    sync: syncUi,
    getState: () => mode,
    startRecording,
    stopRecording,
    cancelRecording,
    cancelActive,
    handleEscape: () => {
      if (mode === 'recording') {
        cancelRecording()
        return true
      }
      return false
    },
    destroy: () => {
      destroyed = true
      cancelActive()
      hideToast()
      setDocEscListener(false)
      doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
      inputEl?.removeEventListener?.('keyup', handleCaptureCursor)
      inputEl?.removeEventListener?.('mouseup', handleCaptureCursor)
      inputEl?.removeEventListener?.('blur', handleCaptureCursor)
      toastEl?.remove?.()
    },
  }
}

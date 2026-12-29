// V5 Composer Click-to-Start / Click-to-Stop Voice Dictation Controller (`#v5-c3-voice-btn`).
// Pure DOM API (ZERO raw HTML sinks, ZERO native dialogs), solid-porcelain recording &
// transcribing pills, cursor-preserving textarea insertion, and guaranteed MediaStream teardown.

import { isVoiceCaptureSupported, negotiateAudioMimeType } from '../../modules/voice-recorder.js'
import { createEl } from './dom-svg.js'
import {
  createVoiceMicSwitcherUi,
  formatHumSuspectedToast,
  getPreferredMicDeviceId,
  HUM_SUSPECTED_TOAST,
  resolveActiveTrackDeviceInfo,
  setPreferredMicDeviceId,
} from './voice-mic-devices.js'
import {
  acquireVoiceMediaStream,
  classifyVoiceCapturePrecheck,
  closeAudioContextSafely,
  createMediaRecorderSafe,
  createMicIconSvg,
  createVoiceAudioMonitorAndCapture,
  createVoiceLevelMeter,
  EMPTY_ASR_TOAST,
  formatVoiceTimer,
  MIC_TRACK_ENDED_TOAST,
  MIC_TRACK_MUTED_TOAST,
  prewarmAudioContext,
  resolveAudioFilename,
  SILENT_MIC_TOAST,
  stopMediaStreamTracks,
} from './voice-pcm-capture.js'

export {
  classifyVoiceCapturePrecheck,
  createMicIconSvg,
  EMPTY_ASR_TOAST,
  formatVoiceTimer,
  MIC_TRACK_ENDED_TOAST,
  MIC_TRACK_MUTED_TOAST,
  SILENT_MIC_TOAST,
  HUM_SUSPECTED_TOAST,
  formatHumSuspectedToast,
}
export const MIN_DICTATION_DURATION_MS = 500
export const MAX_DICTATION_DURATION_MS = 60_000
const TOAST_AUTO_HIDE_MS = 5_200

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
    try { inputEl.setSelectionRange(caretPos, caretPos) } catch { /* ignore */ }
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
      try { inputEl.setSelectionRange(caretPos, caretPos) } catch { /* ignore */ }
    }
  }

  return nextValue
}

export function mapVoiceDictationError(err) {
  const name = String(err?.name || '')
  const code = String(err?.code || err?.error || '')
  const status = Number(err?.status || 0)

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return '请允许浏览器访问麦克风'
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '未检测到可用麦克风设备'
  if (name === 'NotReadableError' || name === 'TrackStartError') return '麦克风正被其他应用占用，请关闭后重试'
  if (name === 'OverconstrainedError') return '当前麦克风不支持所选音频参数，请切换设备后重试'
  if (code === 'empty_audio') return '录音内容为空，请靠近麦克风重新录制'
  if (code === 'invalid_audio_type') return '当前浏览器录音格式不受支持，请升级浏览器或改用文字输入'
  if (status === 402 || code === 'insufficient_credits_for_overage' || code === 'project_quota_hard_cap' || code === 'member_monthly_limit_reached') {
    return err?.message || '当前账户额度或余额不足，请充值或开通月卡后再试'
  }
  if (status === 429 || code === 'RATE_LIMIT_EXCEEDED' || code === 'DAILY_QUOTA_EXCEEDED') {
    return err?.message || '语音转写请求过于频繁或今日额度已达上限，请稍后再试'
  }
  if (status === 403 && code === 'AI_ACCESS_REQUIRES_INVITE') return err?.message || '当前账号暂未开通 AI 语音转写权限'
  if (status === 413 || code === 'payload_too_large') return '录音文件过大，请缩短单次录音时长'
  if (code === 'asr_not_configured') return '语音转写服务暂未开启，请使用文字输入'
  if (status === 504 || code === 'asr_timeout') return '语音转写超时，请缩短录音时长后重试'
  if (status === 502 || code === 'asr_upstream_unreachable' || code === 'asr_upstream_error' || code === 'asr_invalid_response') {
    return '语音转写服务暂不可用，请稍后重试'
  }
  if (status === 503 || code === 'SITE_DAILY_BUDGET_REACHED' || code === 'asr_upstream_rate_limited') {
    return err?.message || '语音转写服务暂不可用，请稍后重试'
  }
  return '语音转写失败，请检查网络或改用文字输入'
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
  const meter = createVoiceLevelMeter(doc, createEl)
  const meterEl = meter.el
  const spinDot = createEl(doc, 'span', 'v5-voice-spin-dot hidden')
  spinDot.setAttribute('aria-hidden', 'true')
  const labelEl = createEl(doc, 'span', 'v5-voice-label hidden', '')
  voiceBtn.append(micSvg, recDot, meterEl, spinDot, labelEl)

  const cancelBtn = createEl(doc, 'button', 'v5-voice-cancel-btn hidden', '取消')
  cancelBtn.id = 'v5-c3-voice-cancel-btn'
  cancelBtn.type = 'button'
  cancelBtn.title = '取消录音 (Esc)'
  cancelBtn.setAttribute('aria-label', '取消录音')

  const micUi = createVoiceMicSwitcherUi({
    doc, win, createElFn: createEl, hostEl: whisperHostEl || root,
    onSelected: (dev) => { showToast(`已切换麦克风：「${dev.label}」`, 'info') },
  })
  root.append(voiceBtn, cancelBtn, micUi.switchBtn)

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
    toastEl.append(left, micUi.toastSwitchBtn, closeBtn)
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

  function showToast(message, tone = 'warn', { showMicSwitch = false } = {}) {
    const text = String(message || '').trim()
    if (!text) return
    onNotice?.(text, tone)
    if (showMicSwitch) { micUi.flagIssue(true); void micUi.refreshDevices() }
    else micUi.toastSwitchBtn.classList.add('hidden')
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

  function cleanupSessionAudio(session) {
    if (!session) return
    if (session.audioCapture) {
      try { session.audioCapture.dispose() } catch { /* ignore */ }
      session.audioCapture = null
    }
    if (session.prewarmedAudioCtx) {
      closeAudioContextSafely(session.prewarmedAudioCtx)
      session.prewarmedAudioCtx = null
    }
    stopMediaStreamTracks(session)
    if (!activeSession || activeSession === session) {
      meter.update(0)
    }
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
    meterEl.classList.toggle('hidden', mode !== 'recording')
    if (mode !== 'recording') meter.update(0)
    spinDot.classList.toggle('hidden', mode !== 'transcribing')
    labelEl.classList.toggle('hidden', mode === 'idle')
    cancelBtn.classList.toggle('hidden', mode !== 'recording')

    if (mode === 'recording') {
      voiceBtn.disabled = false
      const micLbl = micUi.getActiveLabel()
      voiceBtn.title = micLbl ? `正在使用「${micLbl}」录音 · 点击结束并转写（Esc 取消）` : '点击结束并转写（Esc 取消）'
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

  async function submitTranscription(blob, mimeType, durationMs, projectId, deviceLabel = '') {
    if (destroyed || !isEnabled() || isDisabled() || getProjectId() !== projectId) {
      if (mode !== 'idle') setMode('idle')
      return
    }
    const seq = (activeTranscribeSeq += 1)
    if (activeAbortController) {
      try { activeAbortController.abort() } catch { /* ignore */ }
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
        const lbl = String(deviceLabel || micUi.getActiveLabel() || '').trim()
        const msg = lbl ? `${EMPTY_ASR_TOAST}（当前麦克风「${lbl}」，可点击切换麦克风）` : EMPTY_ASR_TOAST
        showToast(msg, 'info', { showMicSwitch: true })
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

  function completeSession(session, recorderBlob, resolvedMime) {
    if (!session || session.completed) return
    session.completed = true
    const durationMs = Math.max(0, nowFn() - session.startedAt)
    const isSuperseded = Boolean(activeSession && activeSession !== session)
    cleanupSessionAudio(session)

    if (
      destroyed ||
      isSuperseded ||
      session.cancelled ||
      session.gen !== activeTranscribeSeq ||
      getProjectId() !== session.projectId ||
      !isEnabled() ||
      isDisabled()
    ) {
      if (!isSuperseded && !session.cancelled && session.gen === activeTranscribeSeq && mode === 'recording') {
        setMode('idle')
      }
      return
    }
    if (durationMs < minDurationMs) {
      setMode('idle')
      showToast('说话时间太短，请重试', 'info')
      return
    }

    const wav = session.wavResult
    const precheck = classifyVoiceCapturePrecheck(wav)
    if (!precheck.ok) {
      setMode('idle')
      showToast(precheck.toast, 'warn', { showMicSwitch: precheck.reason === 'mic_hum' || precheck.reason === 'mic_silent' })
      return
    }

    const useWav = Boolean(wav?.blob && wav.blob.size > 44 && !wav.allZeroPcm)
    const uploadBlob = useWav ? wav.blob : recorderBlob
    const uploadMime = useWav ? 'audio/wav' : resolvedMime || 'audio/webm'
    if (!uploadBlob || uploadBlob.size === 0) {
      setMode('idle')
      showToast('说话时间太短，请重试', 'info')
      return
    }
    void submitTranscription(
      uploadBlob, uploadMime, Math.min(maxDurationMs, durationMs),
      session.projectId, wav?.deviceLabel || session.deviceLabel || micUi.getActiveLabel(),
    )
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
      cleanupSessionAudio(session)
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
        cleanupSessionAudio(session)
      }
      setMode('idle')
      return
    }

    if (session.audioCapture) {
      try {
        session.wavResult = session.audioCapture.finishAndBuildWav()
      } catch {
        session.wavResult = null
      }
      session.audioCapture = null
    }
    meter.update(0)

    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop()
      } catch {
        if (session.wavResult?.blob && session.wavResult.blob.size > 44) {
          completeSession(session, null, 'audio/wav')
        } else {
          cleanupSessionAudio(session)
          setMode('idle')
          showToast('录音结束异常，请重试', 'warn')
        }
      }
    } else if (session.wavResult) {
      completeSession(session, null, 'audio/wav')
    } else {
      cleanupSessionAudio(session)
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

    // Pre-warm AudioContext synchronously inside the click gesture so permission prompts
    // never leave Web Audio suspended on Chromium/Quark/Safari.
    const prewarmedAudioCtx = prewarmAudioContext(win)
    const sessionGen = activeTranscribeSeq
    const session = {
      projectId,
      gen: sessionGen,
      initializing: true,
      finished: false,
      completed: false,
      cancelled: false,
      startedAt: nowFn(),
      stream: null,
      recorder: null,
      chunks: [],
      actualMime: '',
      prewarmedAudioCtx,
      audioCapture: null,
      wavResult: null,
    }
    activeSession = session
    labelEl.textContent = '0:00 / 1:00'
    meter.update(0)
    setMode('recording')

    try {
      const preferredDeviceId = getPreferredMicDeviceId(win)
      const stream = await acquireVoiceMediaStream(navigator.mediaDevices, { deviceId: preferredDeviceId })
      session.stream = stream
      session.initializing = false
      const devInfo = resolveActiveTrackDeviceInfo(stream, micUi.getDevices())
      session.deviceId = devInfo.deviceId
      session.deviceLabel = devInfo.deviceLabel
      if (devInfo.deviceLabel) micUi.setActiveLabel(devInfo.deviceLabel)
      void micUi.refreshDevices()

      const isCurrent = activeSession === session
      if (
        destroyed ||
        !isCurrent ||
        session.finished ||
        session.cancelled ||
        session.gen !== activeTranscribeSeq ||
        getProjectId() !== session.projectId ||
        !isEnabled() ||
        isDisabled()
      ) {
        cleanupSessionAudio(session)
        if (isCurrent) {
          activeSession = null
          if (mode === 'recording') setMode('idle')
        }
        return
      }

      const preCtx = session.prewarmedAudioCtx
      session.prewarmedAudioCtx = null
      session.audioCapture = createVoiceAudioMonitorAndCapture({
        stream,
        win,
        audioContext: preCtx,
        maxDurationMs,
        onLevel: (level) => {
          if (!session.finished && !destroyed && activeSession === session) meter.update(level)
        },
      })

      const RecorderCtor = (win && win.MediaRecorder) || globalThis.MediaRecorder
      const preferredMime = negotiateAudioMimeType()
      let recorder = null
      try {
        recorder = createMediaRecorderSafe(RecorderCtor, stream, preferredMime)
      } catch (recErr) {
        if (!session.audioCapture) throw recErr
        recorder = null
      }

      session.recorder = recorder
      session.chunks = []
      session.actualMime = recorder?.mimeType || preferredMime || ''
      session.startedAt = nowFn()

      if (recorder) {
        recorder.ondataavailable = (evt) => {
          if (evt?.data && evt.data.size > 0) {
            if (!session.actualMime && evt.data.type) session.actualMime = evt.data.type
            session.chunks.push(evt.data)
          }
        }

        recorder.onstop = () => {
          const chunkMime = session.chunks.find((c) => c && c.type)?.type || ''
          const resolvedMime =
            session.actualMime || recorder.mimeType || chunkMime || preferredMime || 'audio/webm'
          completeSession(session, new Blob(session.chunks, { type: resolvedMime }), resolvedMime)
        }

        recorder.onerror = () => {
          if (session.finished || session.cancelled || activeSession !== session) {
            cleanupSessionAudio(session)
            return
          }
          if (session.audioCapture) {
            session.recorder = null
            return
          }
          clearRecordingTimers()
          cleanupSessionAudio(session)
          session.finished = true
          activeSession = null
          setMode('idle')
          showToast('录音过程中出现异常，请重试或改用文字输入', 'warn')
        }

        try {
          const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : ''
          const isAppleWebKit =
            /iP(hone|ad|od)|Macintosh.*AppleWebKit/i.test(ua) &&
            !/Chrome|CriOS|Android|Edg|Quark/i.test(ua)
          if (!isAppleWebKit && recorder.start.length >= 1) {
            recorder.start(250)
          } else {
            recorder.start()
          }
        } catch (startErr) {
          try {
            recorder.start()
          } catch {
            if (!session.audioCapture) throw startErr
            session.recorder = null
          }
        }
      }
      labelEl.textContent = '0:00 / 1:00'

      tickTimer = setInterval(() => {
        if (session.finished || destroyed || activeSession !== session) return
        labelEl.textContent = `${formatVoiceTimer(Math.max(0, nowFn() - session.startedAt))} / 1:00`
      }, 200)

      maxTimer = setTimeout(() => {
        if (!session.finished && !destroyed && activeSession === session) {
          finalizeSession(session, false)
        }
      }, maxDurationMs)
    } catch (err) {
      const wasCurrent =
        !session.finished &&
        !session.cancelled &&
        activeSession === session &&
        session.gen === activeTranscribeSeq
      session.initializing = false
      session.finished = true
      cleanupSessionAudio(session)
      if (!wasCurrent || destroyed) return
      activeSession = null
      clearRecordingTimers()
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
      try { activeAbortController.abort() } catch { /* ignore */ }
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
    meterEl,
    cancelBtnEl: cancelBtn,
    micSwitchBtnEl: micUi.switchBtn,
    micMenuEl: micUi.menuEl,
    toastEl,
    getActiveMicLabel: () => micUi.getActiveLabel(),
    refreshMicDevices: () => micUi.refreshDevices(),
    selectMicDevice: (id) => setPreferredMicDeviceId(id, win),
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
      micUi.destroy()
      toastEl?.remove?.()
    },
  }
}

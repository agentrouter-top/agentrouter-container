// WeChat-style Hold-to-Talk voice recorder engine.
// Handles Pointer Events, slide-up > 60px cancel, < 800ms short-tap guard,
// 60s max cap, safe MediaStream track cleanup, and MIME negotiation.

const MIN_DURATION_MS = 800
const MAX_DURATION_MS = 60_000
const CANCEL_SLIDE_THRESHOLD_PX = 60

// Chromium/Firefox prefer built-in libopus WebM ahead of OS-dependent MediaFoundation AAC MP4;
// Safari/iOS WebKit prefers native VideoToolbox MP4/AAC.
const CHROMIUM_PREFERRED_MIMES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/aac',
]

const APPLE_PREFERRED_MIMES = [
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/aac',
]

function isAppleWebKitBrowser() {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /iP(hone|ad|od)|Macintosh.*AppleWebKit/i.test(ua) && !/Chrome|CriOS|Android|Edg|Quark/i.test(ua)
}

function inferFallbackAudioMime() {
  return isAppleWebKitBrowser() ? 'audio/mp4' : 'audio/webm'
}

export function negotiateAudioMimeType() {
  if (typeof window === 'undefined' || typeof window.MediaRecorder !== 'function') {
    return null
  }
  if (typeof window.MediaRecorder.isTypeSupported !== 'function') {
    return ''
  }
  const candidates = isAppleWebKitBrowser() ? APPLE_PREFERRED_MIMES : CHROMIUM_PREFERRED_MIMES
  for (const mime of candidates) {
    try {
      if (window.MediaRecorder.isTypeSupported(mime)) {
        return mime
      }
    } catch {
      // continue
    }
  }
  return ''
}

export function isVoiceCaptureSupported() {
  return Boolean(
    typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' &&
      typeof window !== 'undefined' &&
      typeof window.MediaRecorder === 'function',
  )
}

function formatRecTimer(ms) {
  const sec = Math.min(60, Math.max(0, Math.floor(ms / 1000)))
  const m = Math.floor(sec / 60)
  const s = String(sec % 60).padStart(2, '0')
  return `${m}:${s}`
}

export function createVoiceRecorder({
  holdButton,
  hudElement,
  hudTimerEl,
  hudStatusEl,
  hudHintEl,
  hudBarsContainer,
  onSendVoice,
  onNotice,
  onUnsupportedFallback,
  canRecord = () => true,
}) {
  let activeSession = null
  let tickTimer = null
  let maxTimer = null
  let rafId = null

  const bars = hudBarsContainer ? Array.from(hudBarsContainer.querySelectorAll('.voice-hud-bar')) : []

  function setButtonLabel(text, mode = 'idle') {
    if (!holdButton) return
    const labelEl = holdButton.querySelector('.hold-talk-label')
    if (labelEl) labelEl.textContent = text
    else holdButton.textContent = text
    holdButton.classList.toggle('is-recording', mode === 'recording')
    holdButton.classList.toggle('is-cancelling', mode === 'cancelling')
  }

  function showHud(visible, cancelling = false) {
    if (!hudElement) return
    hudElement.classList.toggle('hidden', !visible)
    hudElement.classList.toggle('is-cancelling', cancelling)
    if (hudStatusEl) {
      hudStatusEl.textContent = cancelling ? '松开手指，取消发送' : '正在录音…'
    }
    if (hudHintEl) {
      hudHintEl.textContent = cancelling ? '已进入取消区域' : '松开发送 · 上滑取消'
    }
  }

  function updateBars(level = 0.25) {
    if (bars.length === 0) return
    const now = performance.now() * 0.012
    bars.forEach((bar, idx) => {
      const wave = 0.35 + 0.65 * Math.abs(Math.sin(now + idx * 0.7))
      const heightPct = Math.round(Math.min(100, Math.max(18, (level * 0.7 + wave * 0.45) * 100)))
      bar.style.height = `${heightPct}%`
    })
  }

  function cleanupTimersAndAudio(session) {
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
    if (maxTimer) {
      clearTimeout(maxTimer)
      maxTimer = null
    }
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    if (session?.stream) {
      for (const track of session.stream.getTracks()) {
        try {
          track.stop()
        } catch {
          // ignore
        }
      }
      session.stream = null
    }
    if (session?.audioCtx) {
      try {
        void session.audioCtx.close()
      } catch {
        // ignore
      }
      session.audioCtx = null
    }
  }

  function resetUiState() {
    showHud(false, false)
    setButtonLabel('按住 说话', 'idle')
    if (hudTimerEl) hudTimerEl.textContent = '0:00'
  }

  function finishSession(session, shouldCancel) {
    if (!session || session.finished) return
    session.finished = true
    session.cancelled = Boolean(shouldCancel)

    if (activeSession === session) {
      activeSession = null
    }

    resetUiState()

    if (session.initializing) {
      // getUserMedia hasn't resolved yet; when it resolves it will stop tracks cleanly.
      const elapsed = Date.now() - session.startedAt
      if (!session.cancelled && elapsed < MIN_DURATION_MS) {
        onNotice?.('说话时间太短', 'warn')
      }
      return
    }

    if (session.recorder && session.recorder.state !== 'inactive') {
      try {
        session.recorder.stop()
      } catch {
        cleanupTimersAndAudio(session)
      }
    } else {
      cleanupTimersAndAudio(session)
    }
  }

  function startWaveformLoop(session) {
    if (!session.stream) return
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    if (AudioCtx) {
      try {
        const ctx = new AudioCtx()
        const src = ctx.createMediaStreamSource(session.stream)
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 32
        src.connect(analyser)
        session.audioCtx = ctx
        session.analyser = analyser
        session.freqData = new Uint8Array(analyser.frequencyBinCount)
      } catch {
        // fallback animation only
      }
    }

    const frame = () => {
      if (session.finished) return
      let level = 0.35
      if (session.analyser && session.freqData) {
        session.analyser.getByteFrequencyData(session.freqData)
        let sum = 0
        for (let i = 0; i < session.freqData.length; i += 1) {
          sum += session.freqData[i]
        }
        level = Math.min(1, Math.max(0.15, sum / (session.freqData.length * 140)))
      }
      updateBars(level)
      rafId = requestAnimationFrame(frame)
    }
    rafId = requestAnimationFrame(frame)
  }

  async function beginSession(session) {
    try {
      let stream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
      } catch (constraintErr) {
        const name = String(constraintErr?.name || '')
        if (
          name === 'NotAllowedError' ||
          name === 'PermissionDeniedError' ||
          name === 'SecurityError' ||
          name === 'NotFoundError' ||
          name === 'DevicesNotFoundError' ||
          name === 'NotReadableError' ||
          name === 'TrackStartError'
        ) {
          throw constraintErr
        }
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      }
      session.stream = stream
      session.initializing = false

      if (session.finished) {
        cleanupTimersAndAudio(session)
        return
      }

      const preferredMime = negotiateAudioMimeType()
      let recorder
      if (preferredMime) {
        try {
          recorder = new MediaRecorder(stream, { mimeType: preferredMime })
        } catch {
          recorder = new MediaRecorder(stream)
        }
      } else {
        recorder = new MediaRecorder(stream)
      }

      session.recorder = recorder
      session.chunks = []
      session.actualMime = recorder.mimeType || preferredMime || ''
      session.startedAt = Date.now()

      recorder.ondataavailable = (evt) => {
        if (evt.data && evt.data.size > 0) {
          if (!session.actualMime && evt.data.type) {
            session.actualMime = evt.data.type
          }
          session.chunks.push(evt.data)
        }
      }

      recorder.onstop = () => {
        const durationMs = Math.max(0, Date.now() - session.startedAt)
        const chunkMime = session.chunks.find((c) => c && c.type)?.type || ''
        const mimeType =
          session.actualMime || recorder.mimeType || chunkMime || preferredMime || inferFallbackAudioMime()
        const blob = new Blob(session.chunks, { type: mimeType })
        cleanupTimersAndAudio(session)

        if (session.cancelled) {
          return
        }
        if (durationMs < MIN_DURATION_MS || blob.size === 0) {
          onNotice?.('说话时间太短', 'warn')
          return
        }
        void onSendVoice?.({
          blob,
          mimeType,
          durationMs: Math.min(MAX_DURATION_MS, durationMs),
        })
      }

      recorder.onerror = () => {
        cleanupTimersAndAudio(session)
        if (activeSession === session) activeSession = null
        resetUiState()
        onNotice?.('录音过程中出现异常，请重试或改用文字输入', 'warn')
      }

      // Start without a small timeslice: iOS Safari fragmented audio/mp4 timeslices can produce
      // corrupted blobs when concatenated on stop, whereas single-blob stop() is reliable everywhere.
      recorder.start()
      showHud(true, session.inCancelZone)
      setButtonLabel(session.inCancelZone ? '松开 取消' : '松开 发送', session.inCancelZone ? 'cancelling' : 'recording')
      startWaveformLoop(session)

      tickTimer = setInterval(() => {
        if (session.finished) return
        const elapsed = Date.now() - session.startedAt
        if (hudTimerEl) {
          hudTimerEl.textContent = `${formatRecTimer(elapsed)} / 1:00`
        }
      }, 200)

      maxTimer = setTimeout(() => {
        if (!session.finished) {
          onNotice?.('单条语音最长 60 秒，已自动发送', 'info')
          finishSession(session, false)
        }
      }, MAX_DURATION_MS)
    } catch (err) {
      session.initializing = false
      session.finished = true
      if (activeSession === session) activeSession = null
      cleanupTimersAndAudio(session)
      resetUiState()

      const msg =
        err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')
          ? '未获得麦克风权限，已为您切换为文字输入，您可以直接打字沟通。'
          : '当前设备暂不支持网页语音录制，已为您切换为文字输入。'
      onUnsupportedFallback?.(msg)
    }
  }

  function onPointerDown(evt) {
    if (evt.button !== undefined && evt.button !== 0 && evt.pointerType === 'mouse') return
    if (!canRecord()) return
    evt.preventDefault()

    if (!isVoiceCaptureSupported()) {
      onUnsupportedFallback?.('当前浏览器暂不支持语音录制，已为您切换为文字输入。')
      return
    }

    if (activeSession && !activeSession.finished) {
      finishSession(activeSession, true)
    }

    try {
      holdButton.setPointerCapture?.(evt.pointerId)
    } catch {
      // ignore if unsupported
    }

    const session = {
      pointerId: evt.pointerId,
      startY: evt.clientY,
      inCancelZone: false,
      initializing: true,
      finished: false,
      cancelled: false,
      startedAt: Date.now(),
      stream: null,
      recorder: null,
      chunks: [],
      actualMime: '',
      audioCtx: null,
      analyser: null,
      freqData: null,
    }
    activeSession = session
    setButtonLabel('松开 发送', 'recording')
    showHud(true, false)
    if (hudTimerEl) hudTimerEl.textContent = '0:00 / 1:00'

    void beginSession(session)
  }

  function onPointerMove(evt) {
    const session = activeSession
    if (!session || session.finished || evt.pointerId !== session.pointerId) return
    const deltaUp = session.startY - evt.clientY
    const nextCancel = deltaUp > CANCEL_SLIDE_THRESHOLD_PX
    if (nextCancel !== session.inCancelZone) {
      session.inCancelZone = nextCancel
      showHud(true, nextCancel)
      setButtonLabel(nextCancel ? '松开 取消' : '松开 发送', nextCancel ? 'cancelling' : 'recording')
    }
  }

  function onPointerUp(evt) {
    const session = activeSession
    if (!session || session.finished || evt.pointerId !== session.pointerId) return
    try {
      holdButton.releasePointerCapture?.(evt.pointerId)
    } catch {
      // ignore
    }
    finishSession(session, session.inCancelZone)
  }

  function onPointerCancel(evt) {
    const session = activeSession
    if (!session || session.finished || evt.pointerId !== session.pointerId) return
    finishSession(session, true)
  }

  function onWindowInterrupt() {
    if (activeSession && !activeSession.finished) {
      finishSession(activeSession, true)
    }
  }

  function onVisibilityChange() {
    if (document.hidden && activeSession && !activeSession.finished) {
      finishSession(activeSession, true)
    }
  }

  if (holdButton) {
    holdButton.addEventListener('pointerdown', onPointerDown)
    holdButton.addEventListener('contextmenu', (e) => e.preventDefault())
  }
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerCancel)
  window.addEventListener('blur', onWindowInterrupt)
  document.addEventListener('visibilitychange', onVisibilityChange)

  return {
    cancelActive() {
      if (activeSession && !activeSession.finished) {
        finishSession(activeSession, true)
      }
    },
    destroy() {
      this.cancelActive()
      if (holdButton) {
        holdButton.removeEventListener('pointerdown', onPointerDown)
      }
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('blur', onWindowInterrupt)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    },
  }
}

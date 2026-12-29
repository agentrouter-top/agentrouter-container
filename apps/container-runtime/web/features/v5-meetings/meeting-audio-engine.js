// Zero-Loss 60+ Minute Segmented Audio Capture Engine (`web/features/v5-meetings/meeting-audio-engine.js`).
// Reuses PR #99 `voice-pcm-capture.js`, keeps RAM flat (< 5 MB) via 45s zero-sample-gap 16 kHz mono PCM WAV cuts,
// drives Float32 4-bar meter + >10s silence watchdog, acquires WakeLock, and checkpoints on pause/interrupted/pagehide.

import {
  acquireVoiceMediaStream,
  closeAudioContextSafely,
  computeByteTimeDomainRms,
  computeRmsAndPeak,
  encodePcmWav16kMono,
  normalizeMeterLevel,
  PCM_TARGET_SAMPLE_RATE,
  prewarmAudioContext,
  SILENT_MIC_PEAK_RMS,
  stopMediaStreamTracks,
} from '../v5-stream/voice-pcm-capture.js'
import {
  analyzeSpeechVsHumSignal,
  getPreferredMicDeviceId,
  publishMeetingMicState,
  registerMeetingMicSwitcher,
  resolveActiveTrackDeviceInfo,
  setPreferredMicDeviceId,
} from '../v5-stream/voice-mic-devices.js'

export const DEFAULT_CHUNK_DURATION_SEC = 45
export const DEFAULT_SILENCE_ALERT_SEC = 10
export const DEFAULT_WORKLET_URL = '/features/v5-meetings/pcm-ring-worklet.js'
const MIN_FLUSH_MS = 200

export async function computeSha256Hex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0)
  const subtle = globalThis.crypto?.subtle
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digest = await subtle.digest('SHA-256', arr)
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('')
    } catch { /* fall through */ }
  }
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < arr.length; i += 1) {
    h1 = Math.imul(h1 ^ arr[i], 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (arr[i] + i), 0x85ebca6b) >>> 0
  }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).repeat(4)
}

export function createMeetingAudioEngine({
  win = null,
  doc = null,
  chunkDurationSec = DEFAULT_CHUNK_DURATION_SEC,
  silenceAlertSeconds = DEFAULT_SILENCE_ALERT_SEC,
  workletUrl = DEFAULT_WORKLET_URL,
  startSeq = 0,
  initialOffsetMs = 0,
  onChunkReady = null,
  onLevel = null,
  deviceId = '',
  onSilenceWarning = null,
  onSilenceCleared = null,
  onHumWarning = null,
  onHumCleared = null,
  onDeviceChange = null,
  onInterrupted = null,
  onError = null,
} = {}) {
  const w = win || (typeof window !== 'undefined' ? window : null)
  const d = doc || (typeof document !== 'undefined' ? document : null)
  const segSec = Math.max(15, Math.min(60, Number(chunkDurationSec) || DEFAULT_CHUNK_DURATION_SEC))
  const silenceLimitMs = Math.max(5, Number(silenceAlertSeconds) || DEFAULT_SILENCE_ALERT_SEC) * 1000

  let state = 'idle'
  let audioCtx = null
  let streamHolder = { stream: null }
  let audioTrack = null
  let sourceNode = null
  let analyser = null
  let workletNode = null
  let scriptNode = null
  let silentGain = null
  let wakeLockSentinel = null
  let sampleRate = 48_000
  let targetInputSamples = Math.round(sampleRate * segSec)
  let nextSeq = Math.max(0, Math.floor(Number(startSeq) || 0))
  let totalOffsetMs = Math.max(0, Math.round(Number(initialOffsetMs) || 0))
  let pendingBuffers = []
  let pendingSamples = 0
  let latestRms = 0
  let latestRmsAt = 0
  let silenceAccumMs = 0
  let silenceAlertActive = false
  let preferredDeviceId = String(deviceId || '').trim()
  let activeDeviceId = ''
  let activeDeviceLabel = ''
  let humWindowBuffers = []
  let humWindowSamples = 0
  let lastHumCheckAt = 0
  let humAlertActive = false
  let unregisterSwitcher = null
  let lastMeterTs = 0
  let meterRafId = null
  let meterTimerId = null
  let listenersBound = false
  let acceptingPcm = false
  let workletFlushResolver = null
  let flushQueue = Promise.resolve()

  async function acquireWakeLock() {
    const wl = w?.navigator?.wakeLock || globalThis.navigator?.wakeLock
    if (!wl || typeof wl.request !== 'function' || state !== 'recording') return false
    try {
      if (wakeLockSentinel && !wakeLockSentinel.released) return true
      wakeLockSentinel = await wl.request('screen')
      wakeLockSentinel?.addEventListener?.('release', () => { wakeLockSentinel = null })
      return true
    } catch { return false }
  }

  async function releaseWakeLock() {
    const sentinel = wakeLockSentinel
    wakeLockSentinel = null
    try { await sentinel?.release?.() } catch { /* ignore */ }
  }

  function handleVisibilityChange() {
    if (!d || d.hidden || state !== 'recording') return
    void acquireWakeLock()
    if (audioCtx?.state === 'suspended') audioCtx.resume?.()?.catch?.(() => {})
  }

  function handlePageHide() {
    if (state === 'recording' && pendingSamples > 0) void flushPendingBuffer({ force: true, reason: 'pagehide' })
  }

  function bindLifecycle() {
    if (listenersBound) return
    d?.addEventListener?.('visibilitychange', handleVisibilityChange)
    w?.addEventListener?.('pagehide', handlePageHide)
    listenersBound = true
  }

  function unbindLifecycle() {
    if (!listenersBound) return
    d?.removeEventListener?.('visibilitychange', handleVisibilityChange)
    w?.removeEventListener?.('pagehide', handlePageHide)
    listenersBound = false
  }

  function enqueueEmitChunk(buffers, seq, offsetMs, rate, reason) {
    flushQueue = flushQueue
      .then(async () => {
        const encoded = encodePcmWav16kMono(buffers, rate, { targetSampleRate: PCM_TARGET_SAMPLE_RATE, normalizeQuiet: false })
        if (!encoded.blob || encoded.byteLength <= 44) return null
        const sha256 = await computeSha256Hex(encoded.bytes)
        const payload = {
          seq, blob: encoded.blob, bytes: encoded.bytes, byteLength: encoded.byteLength, mimeType: 'audio/wav',
          sha256, durationMs: encoded.durationMs, offsetMs, peakRms: encoded.peakRms, peakAbs: encoded.peakAbs,
          sampleRate: PCM_TARGET_SAMPLE_RATE, channels: 1, reason,
        }
        await onChunkReady?.(payload)
        return payload
      })
      .catch((err) => onError?.(err))
    return flushQueue
  }

  function flushPendingBuffer({ force = false, reason = 'segment' } = {}) {
    if (pendingSamples <= 0) return flushQueue
    const approxMs = Math.round((pendingSamples / sampleRate) * 1000)
    if (!force && approxMs < MIN_FLUSH_MS) return flushQueue
    const buffers = pendingBuffers
    const emitSeq = nextSeq
    const emitOffsetMs = totalOffsetMs
    pendingBuffers = []
    pendingSamples = 0
    nextSeq += 1
    totalOffsetMs += approxMs
    return enqueueEmitChunk(buffers, emitSeq, emitOffsetMs, sampleRate, reason)
  }

  function resetHumDetector({ clearPublished = false } = {}) {
    humWindowBuffers = []
    humWindowSamples = 0
    lastHumCheckAt = 0
    if (humAlertActive) {
      humAlertActive = false
      onHumCleared?.()
    }
    if (clearPublished) publishMeetingMicState({ humSuspected: false, zcrPerSec: 0 })
  }

  function inspectHumWindow(rawFrame) {
    if (state !== 'recording' || !rawFrame || rawFrame.length === 0) return
    const copy = new Float32Array(rawFrame.length)
    copy.set(rawFrame)
    humWindowBuffers.push(copy)
    humWindowSamples += copy.length
    const maxSamples = Math.max(sampleRate * 3, Math.round(sampleRate * 3.5))
    while (humWindowSamples > maxSamples && humWindowBuffers.length > 1) {
      const dropped = humWindowBuffers.shift()
      humWindowSamples -= dropped.length
    }
    const minAnalyzeSamples = Math.round(sampleRate * 2.0)
    const now = Date.now()
    if (humWindowSamples < minAnalyzeSamples || (lastHumCheckAt > 0 && now - lastHumCheckAt < 1200)) return
    lastHumCheckAt = now
    const analysis = analyzeSpeechVsHumSignal(humWindowBuffers, sampleRate, { minDurationSec: 1.8 })
    if (analysis.humSuspected) {
      const wasActive = humAlertActive
      humAlertActive = true
      publishMeetingMicState({
        active: true, deviceId: activeDeviceId, deviceLabel: activeDeviceLabel,
        humSuspected: true, zcrPerSec: analysis.zcrPerSec,
      })
      if (!wasActive) {
        onHumWarning?.({ ...analysis, deviceId: activeDeviceId, deviceLabel: activeDeviceLabel })
        onSilenceWarning?.({
          silentSeconds: Math.max(1, Math.round(analysis.durationSec)),
          trackMuted: Boolean(audioTrack?.muted),
          humSuspected: true, zcrPerSec: analysis.zcrPerSec,
          deviceId: activeDeviceId, deviceLabel: activeDeviceLabel, reason: 'low_zcr_hum',
        })
      }
    } else if (humAlertActive && latestRms >= SILENT_MIC_PEAK_RMS) {
      humAlertActive = false
      publishMeetingMicState({ humSuspected: false, zcrPerSec: analysis.zcrPerSec })
      onHumCleared?.()
      if (!silenceAlertActive) onSilenceCleared?.()
    }
  }

  function resolveEffectiveDeviceId(overrideId = '') {
    return String(overrideId || preferredDeviceId || getPreferredMicDeviceId(w) || '').trim()
  }

  function syncActiveTrackInfo(stream) {
    const info = resolveActiveTrackDeviceInfo(stream)
    activeDeviceId = info.deviceId || resolveEffectiveDeviceId()
    activeDeviceLabel = info.deviceLabel
    publishMeetingMicState({
      active: state === 'recording' || state === 'paused',
      deviceId: activeDeviceId, deviceLabel: activeDeviceLabel,
      humSuspected: humAlertActive,
    })
    onDeviceChange?.({ deviceId: activeDeviceId, deviceLabel: activeDeviceLabel })
  }

  function ingestPcmFrame(rawFrame) {
    if ((!acceptingPcm && state !== 'recording') || !rawFrame || rawFrame.length === 0) return
    latestRms = computeRmsAndPeak(rawFrame).rms
    latestRmsAt = Date.now()
    inspectHumWindow(rawFrame)
    let cursor = 0
    while (cursor < rawFrame.length) {
      const take = Math.min(targetInputSamples - pendingSamples, rawFrame.length - cursor)
      const slice = new Float32Array(take)
      slice.set(rawFrame.subarray(cursor, cursor + take))
      pendingBuffers.push(slice)
      pendingSamples += take
      cursor += take
      if (pendingSamples >= targetInputSamples) {
        const buffers = pendingBuffers
        const emitSeq = nextSeq
        const emitOffsetMs = totalOffsetMs
        const chunkMs = Math.round((pendingSamples / sampleRate) * 1000)
        pendingBuffers = []
        pendingSamples = 0
        nextSeq += 1
        totalOffsetMs += chunkMs
        void enqueueEmitChunk(buffers, emitSeq, emitOffsetMs, sampleRate, 'segment')
      }
    }
  }

  function stopMeterLoop() {
    const cancelRaf = w?.cancelAnimationFrame || globalThis.cancelAnimationFrame
    if (meterRafId !== null && typeof cancelRaf === 'function') {
      try { cancelRaf(meterRafId) } catch { /* ignore */ }
      meterRafId = null
    }
    if (meterTimerId !== null) {
      clearInterval(meterTimerId)
      meterTimerId = null
    }
    onLevel?.(0, 0)
  }

  function startMeterLoop() {
    stopMeterLoop()
    const bins = analyser ? analyser.fftSize || 256 : 0
    const floatData = analyser && typeof analyser.getFloatTimeDomainData === 'function' ? new Float32Array(bins) : null
    const byteData = analyser && !floatData && typeof analyser.getByteTimeDomainData === 'function' ? new Uint8Array(bins) : null
    lastMeterTs = Date.now()

    const tickSample = () => {
      const now = Date.now()
      const dt = Math.max(0, Math.min(500, now - lastMeterTs))
      lastMeterTs = now
      if (state !== 'recording') { onLevel?.(0, 0); return }
      if (latestRms > 0 && now - latestRmsAt > 300) latestRms = 0
      let rms = latestRms
      if (analyser && floatData) {
        try { analyser.getFloatTimeDomainData(floatData); rms = Math.max(computeRmsAndPeak(floatData).rms, latestRms) } catch { /* ignore */ }
      } else if (analyser && byteData) {
        try {
          analyser.getByteTimeDomainData(byteData)
          let maxDev = 0
          for (let i = 0; i < byteData.length; i += 1) maxDev = Math.max(maxDev, Math.abs(byteData[i] - 128))
          rms = Math.max(maxDev >= 2 ? computeByteTimeDomainRms(byteData) : 0, latestRms)
        } catch { /* ignore */ }
      }
      onLevel?.(normalizeMeterLevel(rms), rms)
      if (rms < SILENT_MIC_PEAK_RMS) {
        silenceAccumMs += dt
        if (!silenceAlertActive && silenceAccumMs >= silenceLimitMs) {
          silenceAlertActive = true
          onSilenceWarning?.({ silentSeconds: Math.floor(silenceAccumMs / 1000), trackMuted: Boolean(audioTrack?.muted) })
        }
      } else {
        silenceAccumMs = 0
        if (silenceAlertActive) {
          silenceAlertActive = false
          if (!humAlertActive) onSilenceCleared?.()
        }
      }
    }

    const scheduleRaf = w?.requestAnimationFrame || globalThis.requestAnimationFrame
    if (typeof scheduleRaf === 'function') {
      const loop = () => { if (state === 'recording') { tickSample(); meterRafId = scheduleRaf(loop) } }
      meterRafId = scheduleRaf(loop)
    } else {
      meterTimerId = setInterval(tickSample, 80)
    }
  }

  function disconnectSafe(node) {
    try { node?.disconnect?.() } catch { /* ignore */ }
  }

  function resolveWorkletFlush() {
    const fn = workletFlushResolver
    workletFlushResolver = null
    if (fn) fn()
  }

  function drainWorklet(commandType, timeoutMs = 120) {
    if (!workletNode?.port?.postMessage) return Promise.resolve()
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        if (workletFlushResolver === finish) workletFlushResolver = null
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      workletFlushResolver = finish
      try { workletNode.port.postMessage({ type: commandType }) } catch { finish() }
    })
  }

  function teardownGraph({ closeContext = true, stopTracks = true } = {}) {
    stopMeterLoop()
    resolveWorkletFlush()
    if (workletNode) {
      try { workletNode.port?.postMessage?.({ type: 'stop' }); if (workletNode.port) workletNode.port.onmessage = null } catch { /* ignore */ }
      disconnectSafe(workletNode); workletNode = null
    }
    if (scriptNode) { scriptNode.onaudioprocess = null; disconnectSafe(scriptNode); scriptNode = null }
    disconnectSafe(silentGain); silentGain = null
    disconnectSafe(analyser); analyser = null
    disconnectSafe(sourceNode); sourceNode = null
    if (audioTrack) { audioTrack.onended = null; audioTrack = null }
    if (stopTracks) stopMediaStreamTracks(streamHolder)
    if (closeContext && audioCtx) { audioCtx.onstatechange = null; closeAudioContextSafely(audioCtx); audioCtx = null }
  }

  function handleRuntimeInterrupt(reason) {
    if (state !== 'recording') return
    state = 'paused'
    void releaseWakeLock()
    stopMeterLoop()
    void drainWorklet('pause', 80).finally(() => {
      if (state !== 'recording') acceptingPcm = false
      void flushPendingBuffer({ force: true, reason })
    })
    onInterrupted?.({ reason })
  }

  async function attachGraph(ctx, stream) {
    sampleRate = Number(ctx.sampleRate) > 0 ? Number(ctx.sampleRate) : 48_000
    targetInputSamples = Math.max(sampleRate, Math.round(sampleRate * segSec))
    sourceNode = ctx.createMediaStreamSource(stream)
    if (typeof ctx.createAnalyser === 'function') {
      analyser = ctx.createAnalyser(); analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.55
      sourceNode.connect(analyser)
    }
    silentGain = typeof ctx.createGain === 'function' ? ctx.createGain() : null
    if (silentGain?.gain) silentGain.gain.value = 0

    let attachedWorklet = false
    const WorkletCtor = w?.AudioWorkletNode || globalThis.AudioWorkletNode
    if (ctx.audioWorklet && typeof ctx.audioWorklet.addModule === 'function' && typeof WorkletCtor === 'function') {
      try {
        await ctx.audioWorklet.addModule(workletUrl)
        workletNode = new WorkletCtor(ctx, 'xuzhang-pcm-ring-processor', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 })
        workletNode.port.onmessage = (ev) => {
          const msg = ev?.data
          if (msg?.type === 'pcm' && msg.samples) ingestPcmFrame(msg.samples)
          else if (msg?.type === 'flushed') resolveWorkletFlush()
        }
        sourceNode.connect(workletNode)
        if (silentGain && ctx.destination) { workletNode.connect(silentGain); silentGain.connect(ctx.destination) }
        else if (ctx.destination) workletNode.connect(ctx.destination)
        attachedWorklet = true
      } catch { workletNode = null }
    }
    if (!attachedWorklet && typeof ctx.createScriptProcessor === 'function') {
      scriptNode = ctx.createScriptProcessor(4096, 1, 1)
      scriptNode.onaudioprocess = (ev) => { const ch = ev?.inputBuffer?.getChannelData?.(0); if (ch?.length) ingestPcmFrame(ch) }
      sourceNode.connect(scriptNode)
      if (silentGain && ctx.destination) { scriptNode.connect(silentGain); silentGain.connect(ctx.destination) }
      else if (ctx.destination) scriptNode.connect(ctx.destination)
    }
    audioTrack = (typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks()[0] : null) || null
    if (audioTrack) audioTrack.onended = () => handleRuntimeInterrupt('track_ended')
    ctx.onstatechange = () => { if (ctx.state === 'interrupted') handleRuntimeInterrupt('audio_interrupted') }
  }

  async function start({ prewarmedCtx = null, seqOverride = null, offsetMsOverride = null, deviceId: startDeviceId = '' } = {}) {
    if (state === 'recording') return true
    if (startDeviceId) preferredDeviceId = String(startDeviceId).trim()
    if (Number.isFinite(Number(seqOverride))) nextSeq = Math.max(0, Math.floor(Number(seqOverride)))
    if (Number.isFinite(Number(offsetMsOverride))) totalOffsetMs = Math.max(0, Math.round(Number(offsetMsOverride)))
    const ctx = prewarmedCtx || prewarmAudioContext(w)
    if (!ctx) throw new Error('当前浏览器不支持网页录音，请改用「导入手机录音」')
    try {
      const mediaDevices = w?.navigator?.mediaDevices || globalThis.navigator?.mediaDevices
      const targetDeviceId = resolveEffectiveDeviceId(startDeviceId)
      const stream = await acquireVoiceMediaStream(mediaDevices, { deviceId: targetDeviceId })
      audioCtx = ctx
      streamHolder = { stream }
      if (audioCtx.state === 'suspended') await audioCtx.resume?.().catch(() => {})
      silenceAccumMs = 0; silenceAlertActive = false; latestRms = 0; latestRmsAt = 0; acceptingPcm = true; state = 'recording'
      resetHumDetector({ clearPublished: true })
      await attachGraph(audioCtx, stream)
      syncActiveTrackInfo(stream)
      unregisterSwitcher?.()
      unregisterSwitcher = registerMeetingMicSwitcher(switchDevice)
      bindLifecycle()
      void acquireWakeLock()
      startMeterLoop()
      return true
    } catch (err) {
      acceptingPcm = false
      closeAudioContextSafely(ctx); stopMediaStreamTracks(streamHolder); state = 'idle'
      throw err
    }
  }

  async function pause() {
    if (state !== 'recording') return false
    state = 'pausing'; silenceAccumMs = 0
    resetHumDetector({ clearPublished: true })
    if (silenceAlertActive) { silenceAlertActive = false; onSilenceCleared?.() }
    stopMeterLoop()
    await drainWorklet('pause', 120)
    acceptingPcm = false
    if (state === 'pausing') state = 'paused'
    await releaseWakeLock()
    await flushPendingBuffer({ force: true, reason: 'pause' })
    return true
  }

  async function resume() {
    if (state !== 'paused') return false
    const trackAlive = Boolean(audioTrack && audioTrack.readyState === 'live')
    if (!trackAlive || !audioCtx || audioCtx.state === 'closed') {
      teardownGraph({ closeContext: true, stopTracks: true })
      const freshCtx = prewarmAudioContext(w)
      if (!freshCtx) throw new Error('无法恢复麦克风连接，请刷新后继续录音')
      const mediaDevices = w?.navigator?.mediaDevices || globalThis.navigator?.mediaDevices
      const stream = await acquireVoiceMediaStream(mediaDevices, { deviceId: resolveEffectiveDeviceId() })
      audioCtx = freshCtx; streamHolder = { stream }
      if (audioCtx.state === 'suspended') await audioCtx.resume?.().catch(() => {})
      acceptingPcm = true; state = 'recording'
      await attachGraph(audioCtx, stream)
      syncActiveTrackInfo(stream)
    } else {
      if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') await audioCtx.resume?.().catch(() => {})
      acceptingPcm = true; state = 'recording'
      workletNode?.port?.postMessage?.({ type: 'resume' })
    }
    silenceAccumMs = 0; silenceAlertActive = false; latestRms = 0; latestRmsAt = 0
    void acquireWakeLock(); startMeterLoop()
    return true
  }

  async function stop() {
    if (state === 'idle' || state === 'stopped') { await flushQueue; return { emittedChunks: nextSeq, totalOffsetMs } }
    const shouldDrain = state === 'recording' || state === 'pausing'
    state = 'stopping'; silenceAccumMs = 0
    if (silenceAlertActive) { silenceAlertActive = false; onSilenceCleared?.() }
    unbindLifecycle(); stopMeterLoop()
    if (shouldDrain) await drainWorklet('stop', 120)
    acceptingPcm = false; state = 'stopped'
    await releaseWakeLock()
    const pendingDone = flushPendingBuffer({ force: true, reason: 'stop' })
    unregisterSwitcher?.(); unregisterSwitcher = null
    resetHumDetector({ clearPublished: true })
    publishMeetingMicState({ active: false, humSuspected: false })
    teardownGraph({ closeContext: true, stopTracks: true })
    await pendingDone
    return { emittedChunks: nextSeq, totalOffsetMs }
  }

  async function switchDevice(nextDeviceId) {
    preferredDeviceId = setPreferredMicDeviceId(nextDeviceId, w)
    if (state !== 'recording') {
      publishMeetingMicState({ deviceId: preferredDeviceId })
      return true
    }
    const mediaDevices = w?.navigator?.mediaDevices || globalThis.navigator?.mediaDevices
    const nextStream = await acquireVoiceMediaStream(mediaDevices, { deviceId: preferredDeviceId })
    const prevStreamHolder = streamHolder
    streamHolder = { stream: nextStream }
    if (audioTrack) audioTrack.onended = null
    disconnectSafe(sourceNode); sourceNode = null
    stopMediaStreamTracks(prevStreamHolder)
    if (audioCtx && audioCtx.state !== 'closed') {
      sourceNode = audioCtx.createMediaStreamSource(nextStream)
      if (analyser) sourceNode.connect(analyser)
      if (workletNode) sourceNode.connect(workletNode)
      else if (scriptNode) sourceNode.connect(scriptNode)
    }
    audioTrack = (typeof nextStream.getAudioTracks === 'function' ? nextStream.getAudioTracks()[0] : null) || null
    if (audioTrack) audioTrack.onended = () => handleRuntimeInterrupt('track_ended')
    silenceAccumMs = 0
    if (silenceAlertActive) { silenceAlertActive = false; onSilenceCleared?.() }
    resetHumDetector({ clearPublished: true })
    syncActiveTrackInfo(nextStream)
    return true
  }

  function destroy() {
    acceptingPcm = false; state = 'stopped'; pendingBuffers = []; pendingSamples = 0
    unregisterSwitcher?.(); unregisterSwitcher = null
    resetHumDetector({ clearPublished: true })
    publishMeetingMicState({ active: false, humSuspected: false })
    unbindLifecycle(); void releaseWakeLock(); teardownGraph({ closeContext: true, stopTracks: true })
  }

  return {
    start, pause, resume, stop, destroy, ingestPcmFrame, flushPendingBuffer,
    getState: () => state,
    getNextSeq: () => nextSeq,
    getElapsedMs: () => totalOffsetMs + (pendingSamples > 0 ? Math.round((pendingSamples / sampleRate) * 1000) : 0),
    switchDevice,
    getActiveDevice: () => ({ deviceId: activeDeviceId, deviceLabel: activeDeviceLabel }),
    getHumAlertActive: () => humAlertActive,
    getSilenceAlertActive: () => silenceAlertActive,
  }
}

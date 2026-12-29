// Browser-universal 16 kHz mono PCM WAV capture + real-time AnalyserNode/PCM mic level meter.
// Bypasses fragile Windows MediaFoundation AAC / container bugs across Chrome, Edge, Quark, 360,
// Safari, and Firefox, while providing honest real-time mic metering & calibrated silence detection.

import {
  analyzeSpeechVsHumSignal,
  buildVoiceAudioConstraints,
  createMicIconSvg,
  formatHumSuspectedToast,
  HUM_SUSPECTED_TOAST,
  resolveActiveTrackDeviceInfo,
} from './voice-mic-devices.js'

export { createMicIconSvg, formatHumSuspectedToast, HUM_SUSPECTED_TOAST }

export const PCM_TARGET_SAMPLE_RATE = 16_000
// Calibrated between -60 dB muted-mic noise floor (~0.00016-0.0004) and soft -45 dB
// laptop speech (~0.0009+) so quiet normal speech passes while genuinely muted mics are caught.
export const SILENT_MIC_PEAK_RMS = 0.00075
const QUIET_NORM_MIN_PEAK_ABS = 0.0015
const QUIET_NORM_MAX_PEAK_ABS = 0.25
const QUIET_NORM_TARGET_PEAK = 0.5
const QUIET_NORM_MAX_GAIN = 6
export const SILENT_MIC_TOAST =
  '未检测到麦克风声音，请检查电脑麦克风是否静音或浏览器麦克风权限'
export const MIC_TRACK_MUTED_TOAST =
  '麦克风当前处于系统静音状态，请在系统声音设置中取消静音后重试'
export const MIC_TRACK_ENDED_TOAST = '麦克风连接已断开，请检查设备连接后重试'
export const EMPTY_ASR_TOAST = '未识别到清晰人声，请靠近麦克风重试'

export function classifyVoiceCapturePrecheck(wav, { minPeakRms = SILENT_MIC_PEAK_RMS } = {}) {
  if (!wav || typeof wav !== 'object') return { ok: true, reason: null, toast: null }
  if (wav.trackEnded) return { ok: false, reason: 'mic_disconnected', toast: MIC_TRACK_ENDED_TOAST }
  if (wav.trackMuted && wav.peakRms < minPeakRms) {
    return { ok: false, reason: 'mic_muted', toast: MIC_TRACK_MUTED_TOAST }
  }
  if (wav.trustedMeter && wav.peakRms < minPeakRms) {
    return { ok: false, reason: 'mic_silent', toast: SILENT_MIC_TOAST }
  }
  if (wav.humSuspected && wav.trustedMeter !== false) {
    return { ok: false, reason: 'mic_hum', toast: formatHumSuspectedToast(wav.deviceLabel) }
  }
  return { ok: true, reason: null, toast: null }
}
const METER_BAR_WEIGHTS = [0.58, 1.0, 0.84, 0.46]

const MIME_TO_EXT = {
  'audio/webm': '.webm',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/aac': '.aac',
}

export function resolveAudioFilename(mimeType) {
  const baseMime = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase()
  const ext = MIME_TO_EXT[baseMime] || '.webm'
  return `dictation-${Date.now()}${ext}`
}

export function stopMediaStreamTracks(session) {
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

export function formatVoiceTimer(ms) {
  const sec = Math.min(60, Math.max(0, Math.floor(Number(ms || 0) / 1000)))
  const mins = Math.floor(sec / 60)
  const rem = String(sec % 60).padStart(2, '0')
  return `${mins}:${rem}`
}

export function createVoiceLevelMeter(doc, createElFn) {
  const el = createElFn(doc, 'span', 'v5-voice-meter hidden')
  el.setAttribute('aria-hidden', 'true')
  el.dataset.micActive = '0'
  const bars = METER_BAR_WEIGHTS.map(() => {
    const bar = createElFn(doc, 'span', 'v5-voice-meter-bar')
    if (bar.style) bar.style.height = '3px'
    el.appendChild(bar)
    return bar
  })

  function update(level = 0) {
    const clamped = Math.max(0, Math.min(1, Number(level) || 0))
    const active = clamped > 0.04
    el.dataset.micActive = active ? '1' : '0'
    for (let i = 0; i < bars.length; i += 1) {
      const hPx = active ? Math.round(3 + clamped * METER_BAR_WEIGHTS[i] * 10) : 3
      if (bars[i].style) bars[i].style.height = `${hPx}px`
    }
  }

  return { el, bars, update }
}

export function createMediaRecorderSafe(RecorderCtor, stream, preferredMime) {
  if (typeof RecorderCtor !== 'function') return null
  if (preferredMime) {
    try {
      return new RecorderCtor(stream, { mimeType: preferredMime })
    } catch {
      return new RecorderCtor(stream)
    }
  }
  return new RecorderCtor(stream)
}

export const PREFERRED_AUDIO_CONSTRAINTS = Object.freeze({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  channelCount: { ideal: 1 },
})

const TERMINAL_MIC_ERROR_NAMES = new Set([
  'NotAllowedError', 'PermissionDeniedError', 'SecurityError',
  'NotFoundError', 'DevicesNotFoundError', 'NotReadableError', 'TrackStartError',
])
const DEVICE_FALLBACK_ERRORS = new Set(['OverconstrainedError', 'NotFoundError', 'DevicesNotFoundError'])

export async function acquireVoiceMediaStream(mediaDevices, options = {}) {
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
    throw Object.assign(new Error('Microphone API unavailable'), { name: 'NotFoundError' })
  }
  const preferredId = String(options?.deviceId || '').trim()
  if (preferredId && preferredId !== 'default') {
    try {
      return await mediaDevices.getUserMedia({ audio: buildVoiceAudioConstraints(preferredId) })
    } catch (err) {
      const name = String(err?.name || '')
      if (!DEVICE_FALLBACK_ERRORS.has(name) && TERMINAL_MIC_ERROR_NAMES.has(name)) throw err
    }
  }
  try {
    return await mediaDevices.getUserMedia({ audio: buildVoiceAudioConstraints('') })
  } catch (err) {
    if (TERMINAL_MIC_ERROR_NAMES.has(String(err?.name || ''))) throw err
    return await mediaDevices.getUserMedia({ audio: true })
  }
}

export function computeRmsAndPeak(samples) {
  if (!samples || samples.length === 0) return { rms: 0, peakAbs: 0 }
  let sumSq = 0
  let peakAbs = 0
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]
    const a = s < 0 ? -s : s
    if (a > peakAbs) peakAbs = a
    sumSq += s * s
  }
  return { rms: Math.sqrt(sumSq / samples.length), peakAbs }
}

export function computeByteTimeDomainRms(byteSamples) {
  if (!byteSamples || byteSamples.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < byteSamples.length; i += 1) {
    const centered = (byteSamples[i] - 128) / 128
    sumSq += centered * centered
  }
  return Math.sqrt(sumSq / byteSamples.length)
}

export function normalizeMeterLevel(rms) {
  const val = Number(rms)
  if (!Number.isFinite(val) || val < SILENT_MIC_PEAK_RMS) return 0
  return Math.min(1, Math.max(0.08, Math.pow(Math.min(1, val / 0.14), 0.58)))
}

export function downsampleMonoFloat32(samples, inputRate, targetRate = PCM_TARGET_SAMPLE_RATE) {
  if (!samples || samples.length === 0) return new Float32Array(0)
  const srcRate = Number(inputRate) || targetRate
  if (srcRate <= 0 || srcRate === targetRate) {
    return samples instanceof Float32Array ? samples : Float32Array.from(samples)
  }
  const ratio = srcRate / targetRate
  const outLength = Math.max(1, Math.round(samples.length / ratio))
  const out = new Float32Array(outLength)
  if (ratio > 1) {
    for (let i = 0; i < outLength; i += 1) {
      const start = Math.floor(i * ratio)
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
      let sum = 0
      for (let j = start; j < end; j += 1) {
        sum += samples[j]
      }
      out[i] = sum / (end - start)
    }
    return out
  }
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio
    const lo = Math.floor(pos)
    const hi = Math.min(samples.length - 1, lo + 1)
    const frac = pos - lo
    out[i] = samples[lo] * (1 - frac) + samples[hi] * frac
  }
  return out
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}

export function encodePcmWav16kMono(
  chunks,
  inputSampleRate,
  { targetSampleRate = PCM_TARGET_SAMPLE_RATE, normalizeQuiet = true } = {},
) {
  const validChunks = Array.isArray(chunks)
    ? chunks.filter((c) => c && typeof c.length === 'number' && c.length > 0)
    : []
  let totalLength = 0
  for (const chunk of validChunks) totalLength += chunk.length
  if (totalLength === 0) {
    return {
      blob: null,
      bytes: new Uint8Array(0),
      mimeType: 'audio/wav',
      durationMs: 0,
      byteLength: 0,
      sampleCount: 0,
      peakRms: 0,
      peakAbs: 0,
      appliedGain: 1,
    }
  }

  const merged = new Float32Array(totalLength)
  let offset = 0
  for (const chunk of validChunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }

  const resampled = downsampleMonoFloat32(merged, inputSampleRate, targetSampleRate)
  // Measure 100ms-window peak RMS and peak absolute amplitude prior to any quiet-mic gain boost
  const winSize = Math.max(1, Math.round(targetSampleRate / 10))
  let peakRms = 0
  let peakAbs = 0
  for (let i = 0; i < resampled.length; i += winSize) {
    const end = Math.min(resampled.length, i + winSize)
    let wSq = 0
    for (let j = i; j < end; j += 1) {
      const s = resampled[j]
      const a = s < 0 ? -s : s
      if (a > peakAbs) peakAbs = a
      wSq += s * s
    }
    const wRms = Math.sqrt(wSq / (end - i))
    if (wRms > peakRms) peakRms = wRms
  }

  const appliedGain =
    normalizeQuiet && peakAbs >= QUIET_NORM_MIN_PEAK_ABS && peakAbs < QUIET_NORM_MAX_PEAK_ABS
      ? Math.min(QUIET_NORM_MAX_GAIN, QUIET_NORM_TARGET_PEAK / peakAbs)
      : 1

  const dataByteLength = resampled.length * 2
  const buffer = new ArrayBuffer(44 + dataByteLength)
  const view = new DataView(buffer)
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataByteLength, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM fmt chunk size
  view.setUint16(20, 1, true) // PCM format (1)
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, targetSampleRate, true)
  view.setUint32(28, targetSampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataByteLength, true)

  let byteOffset = 44
  for (let i = 0; i < resampled.length; i += 1) {
    const scaled = Math.max(-1, Math.min(1, resampled[i] * appliedGain))
    view.setInt16(byteOffset, scaled < 0 ? scaled * 0x8000 : scaled * 0x7fff, true)
    byteOffset += 2
  }

  const bytes = new Uint8Array(buffer)
  const blob = new Blob([bytes], { type: 'audio/wav' })
  const durationMs = Math.round((resampled.length / targetSampleRate) * 1000)
  return {
    blob,
    bytes,
    mimeType: 'audio/wav',
    durationMs,
    byteLength: bytes.byteLength,
    sampleCount: resampled.length,
    peakRms,
    peakAbs,
    appliedGain,
  }
}

function resolveAudioContextCtor(win) {
  return (
    (win && (win.AudioContext || win.webkitAudioContext)) ||
    globalThis.AudioContext ||
    globalThis.webkitAudioContext ||
    null
  )
}

export function prewarmAudioContext(win = null) {
  const Ctor = resolveAudioContextCtor(win)
  if (typeof Ctor !== 'function') return null
  try {
    const ctx = new Ctor()
    try {
      const p = ctx.resume?.()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch {
      // ignore resume error before stream attach
    }
    return ctx
  } catch {
    return null
  }
}

export function closeAudioContextSafely(ctx) {
  if (!ctx) return
  try {
    if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
      const p = ctx.close()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    }
  } catch {
    // ignore close error
  }
}

export function createVoiceAudioMonitorAndCapture({
  stream,
  win = null,
  audioContext = null,
  onLevel = null,
  maxDurationMs = 60_000,
} = {}) {
  if (!stream) {
    closeAudioContextSafely(audioContext)
    return null
  }
  const ctx =
    audioContext && audioContext.state !== 'closed' ? audioContext : prewarmAudioContext(win)
  if (!ctx || typeof ctx.createMediaStreamSource !== 'function') {
    closeAudioContextSafely(ctx)
    return null
  }

  let disposed = false
  let sourceNode = null
  let analyser = null
  let processor = null
  let silentGain = null
  let rafId = null
  let intervalId = null
  let analyserFrameCount = 0
  let latestPcmRms = 0
  let pcmPeakRms = 0
  let floatAnalyserPeakRms = 0
  let peakAbs = 0
  let pcmSampleCount = 0
  let nonZeroSampleCount = 0
  let pcmChunks = []

  const sampleRate = Number(ctx.sampleRate) > 0 ? Number(ctx.sampleRate) : 48_000
  const maxStoredSamples = Math.ceil(((maxDurationMs + 2_000) / 1000) * sampleRate)
  const audioTrack = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks()[0] || null : null
  const initialDeviceInfo = resolveActiveTrackDeviceInfo(stream)

  try {
    try {
      const p = ctx.resume?.()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } catch {
      // ignore
    }

    sourceNode = ctx.createMediaStreamSource(stream)
    if (typeof ctx.createAnalyser === 'function') {
      analyser = ctx.createAnalyser()
      analyser.fftSize = 256
      analyser.smoothingTimeConstant = 0.55
      sourceNode.connect(analyser)
    }

    if (typeof ctx.createScriptProcessor === 'function') {
      processor = ctx.createScriptProcessor(4096, 1, 1)
      processor.onaudioprocess = (ev) => {
        if (disposed) return
        const inputBuf = ev?.inputBuffer
        if (!inputBuf || typeof inputBuf.getChannelData !== 'function') return
        const ch = inputBuf.getChannelData(0)
        if (!ch || ch.length === 0) return
        const { rms, peakAbs: framePeak } = computeRmsAndPeak(ch)
        latestPcmRms = rms
        if (rms > pcmPeakRms) pcmPeakRms = rms
        if (framePeak > peakAbs) peakAbs = framePeak
        if (framePeak > 0) nonZeroSampleCount += 1
        if (pcmSampleCount < maxStoredSamples) {
          const remaining = maxStoredSamples - pcmSampleCount
          const copyLen = Math.min(ch.length, remaining)
          const copy = new Float32Array(copyLen)
          copy.set(copyLen === ch.length ? ch : ch.subarray(0, copyLen))
          pcmChunks.push(copy)
          pcmSampleCount += copyLen
        }
      }
      sourceNode.connect(processor)
      if (typeof ctx.createGain === 'function' && ctx.destination) {
        silentGain = ctx.createGain()
        if (silentGain.gain) silentGain.gain.value = 0
        processor.connect(silentGain)
        silentGain.connect(ctx.destination)
      } else if (ctx.destination) {
        processor.connect(ctx.destination)
      }
    }
  } catch {
    closeAudioContextSafely(ctx)
    return null
  }

  // Prefer Float32 getFloatTimeDomainData to avoid Chromium's 8-bit uint8 truncation floor
  // (~0.0059 RMS on -60/-90 dB negative noise samples) defeating the silent-mic detector.
  const analyserBins = analyser ? analyser.fftSize || 256 : 0
  const floatTimeDomainData =
    analyser && typeof analyser.getFloatTimeDomainData === 'function'
      ? new Float32Array(analyserBins)
      : null
  const byteTimeDomainData =
    analyser && !floatTimeDomainData && typeof analyser.getByteTimeDomainData === 'function'
      ? new Uint8Array(analyserBins)
      : null
  const scheduleRaf = (win && win.requestAnimationFrame) || globalThis.requestAnimationFrame
  const cancelRaf = (win && win.cancelAnimationFrame) || globalThis.cancelAnimationFrame

  function sampleMeterFrame() {
    if (disposed) return
    let liveRms = latestPcmRms
    if (analyser && floatTimeDomainData) {
      try {
        analyser.getFloatTimeDomainData(floatTimeDomainData)
        const { rms: analyserRms, peakAbs: aPeak } = computeRmsAndPeak(floatTimeDomainData)
        analyserFrameCount += 1
        if (analyserRms > floatAnalyserPeakRms) floatAnalyserPeakRms = analyserRms
        if (aPeak > peakAbs) peakAbs = aPeak
        liveRms = Math.max(analyserRms, latestPcmRms)
      } catch {
        // ignore analyser read failure
      }
    } else if (analyser && byteTimeDomainData && pcmSampleCount === 0) {
      try {
        analyser.getByteTimeDomainData(byteTimeDomainData)
        let maxDev = 0
        for (let i = 0; i < byteTimeDomainData.length; i += 1) {
          const d = Math.abs(byteTimeDomainData[i] - 128)
          if (d > maxDev) maxDev = d
        }
        analyserFrameCount += 1
        // Ignore +/-1 LSB uint8 quantization noise (127/128) when falling back to 8-bit data.
        const byteRms = maxDev >= 2 ? computeByteTimeDomainRms(byteTimeDomainData) : 0
        liveRms = Math.max(byteRms, latestPcmRms)
      } catch {
        // ignore analyser read failure
      }
    }
    onLevel?.(normalizeMeterLevel(liveRms), liveRms)
  }

  if (typeof scheduleRaf === 'function') {
    const tick = () => {
      if (disposed) return
      sampleMeterFrame()
      rafId = scheduleRaf(tick)
    }
    rafId = scheduleRaf(tick)
  } else {
    intervalId = setInterval(sampleMeterFrame, 60)
  }

  function stopNodes() {
    if (rafId !== null && typeof cancelRaf === 'function') {
      try {
        cancelRaf(rafId)
      } catch {
        // ignore
      }
      rafId = null
    }
    if (intervalId !== null) {
      clearInterval(intervalId)
      intervalId = null
    }
    if (processor) {
      processor.onaudioprocess = null
      try {
        processor.disconnect()
      } catch {
        // ignore
      }
      processor = null
    }
    if (silentGain) {
      try {
        silentGain.disconnect()
      } catch {
        // ignore
      }
      silentGain = null
    }
    if (analyser) {
      try {
        analyser.disconnect()
      } catch {
        // ignore
      }
      analyser = null
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect()
      } catch {
        // ignore
      }
      sourceNode = null
    }
    closeAudioContextSafely(ctx)
  }

  function finishAndBuildWav() {
    if (disposed) return null
    const wasRunning = ctx.state === 'running' || pcmSampleCount > 0
    disposed = true
    stopNodes()
    onLevel?.(0, 0)

    const chunks = pcmChunks
    pcmChunks = []
    const trackMuted = Boolean(audioTrack?.muted)
    const trackEnded = Boolean(audioTrack && audioTrack.readyState === 'ended')
    const liveDev = resolveActiveTrackDeviceInfo(stream)
    const deviceId = liveDev.deviceId || initialDeviceInfo.deviceId
    const deviceLabel = liveDev.deviceLabel || initialDeviceInfo.deviceLabel

    if (pcmSampleCount > 0) {
      // Exact bit-for-bit 0.0 across every sample on an unmuted live track signals a broken
      // Web Audio pull graph (common with Chromium/Windows virtual devices or mismatched sinks),
      // NOT a silent user: fall back to MediaRecorder rather than uploading an all-zero WAV or
      // falsely rejecting valid speech with "未检测到麦克风声音".
      const allZeroPcm = nonZeroSampleCount === 0 && floatAnalyserPeakRms === 0
      if (allZeroPcm && !trackMuted && !trackEnded) {
        return {
          blob: null,
          bytes: new Uint8Array(0),
          mimeType: '',
          durationMs: 0,
          byteLength: 0,
          sampleCount: 0,
          peakRms: 0,
          peakAbs: 0,
          appliedGain: 1,
          trustedMeter: false,
          allZeroPcm: true,
          pcmSampleCount, trackMuted, trackEnded,
          deviceId, deviceLabel, humSuspected: false, zcrPerSec: 0,
        }
      }
      const encoded = encodePcmWav16kMono(chunks, sampleRate)
      const humAnalysis = analyzeSpeechVsHumSignal(chunks, sampleRate)
      return {
        ...encoded,
        peakRms: Math.max(pcmPeakRms, encoded.peakRms),
        peakAbs: Math.max(peakAbs, encoded.peakAbs),
        trustedMeter: Boolean(wasRunning),
        allZeroPcm, pcmSampleCount, trackMuted, trackEnded,
        deviceId, deviceLabel,
        humSuspected: humAnalysis.humSuspected,
        zcrPerSec: humAnalysis.zcrPerSec,
      }
    }

    const trustedFloatAnalyser = Boolean(
      wasRunning &&
        floatTimeDomainData &&
        analyserFrameCount >= 5 &&
        (floatAnalyserPeakRms > 0 || trackMuted || trackEnded),
    )
    return {
      blob: null,
      bytes: new Uint8Array(0),
      mimeType: '',
      durationMs: 0,
      byteLength: 0,
      sampleCount: 0,
      peakRms: floatAnalyserPeakRms,
      peakAbs,
      appliedGain: 1,
      trustedMeter: trustedFloatAnalyser,
      allZeroPcm: false,
      pcmSampleCount: 0, trackMuted, trackEnded,
      deviceId, deviceLabel, humSuspected: false, zcrPerSec: 0,
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    pcmChunks = []
    stopNodes()
    onLevel?.(0, 0)
  }

  return {
    finishAndBuildWav,
    dispose,
    getStats: () => ({
      hasMeter: true,
      state: ctx.state,
      sampleRate,
      pcmSampleCount,
      analyserFrameCount,
      peakRms: pcmSampleCount > 0 ? pcmPeakRms : floatAnalyserPeakRms,
      peakAbs,
      trackMuted: Boolean(audioTrack?.muted),
      deviceId: resolveActiveTrackDeviceInfo(stream).deviceId || initialDeviceInfo.deviceId,
      deviceLabel: resolveActiveTrackDeviceInfo(stream).deviceLabel || initialDeviceInfo.deviceLabel,
    }),
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { negotiateAudioMimeType } from '../web/modules/voice-recorder.js'
import {
  acquireVoiceMediaStream,
  downsampleMonoFloat32,
  encodePcmWav16kMono,
  normalizeMeterLevel,
  PCM_TARGET_SAMPLE_RATE,
  SILENT_MIC_PEAK_RMS,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/voice-pcm-capture.js'
import {
  createVoiceDictationController,
  EMPTY_ASR_TOAST,
  SILENT_MIC_TOAST,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/voice-dictation.js'
import {
  analyzeSpeechVsHumSignal,
  formatHumSuspectedToast,
  getPreferredMicDeviceId,
  listAudioInputDevices,
  PREFERRED_MIC_STORAGE_KEY,
  publishMeetingMicState,
  setPreferredMicDeviceId,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/voice-mic-devices.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createMeetingAudioEngine } from '../web/features/v5-meetings/meeting-audio-engine.js'

class MiniTextNode {
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) {
    this.textContent = String(t)
  }
}

class MiniClassList {
  private set = new Set<string>()
  sync(s: string) {
    this.set = new Set(String(s || '').split(/\s+/).filter(Boolean))
  }
  add(...xs: string[]) {
    for (const x of xs) if (x) this.set.add(x)
  }
  remove(...xs: string[]) {
    for (const x of xs) this.set.delete(x)
  }
  toggle(x: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(x)
    if (next) this.set.add(x)
    else this.set.delete(x)
    return next
  }
  contains(x: string) {
    return this.set.has(x)
  }
  toString() {
    return Array.from(this.set).join(' ')
  }
}

class MiniEl {
  tagName: string
  id = ''
  type = ''
  value = ''
  title = ''
  disabled = false
  selectionStart = 0
  selectionEnd = 0
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<MiniEl | MiniTextNode> = []
  parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = new MiniClassList()
  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(v: string) {
    this.classList.sync(v)
  }
  get textContent(): string {
    return this.children.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.children = []
    if (v !== '' && v !== null && v !== undefined) this.appendChild(new MiniTextNode(String(v)))
  }
  appendChild<T extends MiniEl | MiniTextNode>(node: T): T {
    node.parentNode = this
    this.children.push(node)
    return node
  }
  append(...nodes: Array<MiniEl | MiniTextNode | string>) {
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  remove() {}
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'class') this.className = String(v)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((f) => f !== fn),
    )
  }
  dispatchEvent(evt: Record<string, unknown>) {
    for (const fn of [...(this.listeners.get(String(evt.type)) ?? [])]) fn(evt)
    return true
  }
  click() {
    if (!this.disabled) this.dispatchEvent({ type: 'click' })
  }
  focus() {}
  setSelectionRange(s: number, e: number) {
    this.selectionStart = s
    this.selectionEnd = e
  }
}

function makeFakeDoc() {
  return {
    hidden: false,
    activeElement: null,
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

describe('Voice Capture Reliability — MIME Negotiation, Web Audio 16kHz PCM WAV, Live Meter & Silence vs ASR Guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('prefers audio/webm;codecs=opus over MediaFoundation audio/mp4 on Chromium/Quark/Edge/Firefox and keeps audio/mp4 first on Safari', () => {
    class AllSupportedRecorder {
      static isTypeSupported = (mime: string) =>
        mime === 'audio/mp4;codecs=mp4a.40.2' ||
        mime === 'audio/mp4' ||
        mime === 'audio/webm;codecs=opus' ||
        mime === 'audio/webm'
    }
    vi.stubGlobal('window', { MediaRecorder: AllSupportedRecorder })

    // Quark Desktop Chromium
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 QuarkPC/2.5.0 Safari/537.36',
    })
    expect(negotiateAudioMimeType()).toBe('audio/webm;codecs=opus')

    // Edge Desktop Chromium
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0',
    })
    expect(negotiateAudioMimeType()).toBe('audio/webm;codecs=opus')

    // Safari / macOS WebKit
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
    })
    expect(negotiateAudioMimeType()).toBe('audio/mp4;codecs=mp4a.40.2')

    // iPhone Safari
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    })
    expect(negotiateAudioMimeType()).toBe('audio/mp4;codecs=mp4a.40.2')
  })

  it('acquireVoiceMediaStream requests AGC/NS/AEC constraints, falls back on OverconstrainedError, and rethrows permission errors', async () => {
    const fakeStream = { getTracks: () => [] }
    const gumOk = vi.fn().mockResolvedValue(fakeStream)
    await expect(acquireVoiceMediaStream({ getUserMedia: gumOk })).resolves.toBe(fakeStream)
    expect(gumOk).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: { ideal: 1 },
      },
    })

    // Constraint error -> graceful fallback to { audio: true }
    const gumFallback = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('bad constraint'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce(fakeStream)
    await expect(acquireVoiceMediaStream({ getUserMedia: gumFallback })).resolves.toBe(fakeStream)
    expect(gumFallback).toHaveBeenNthCalledWith(2, { audio: true })

    // Permission denied MUST NOT retry
    const gumDenied = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
    await expect(acquireVoiceMediaStream({ getUserMedia: gumDenied })).rejects.toMatchObject({
      name: 'NotAllowedError',
    })
    expect(gumDenied).toHaveBeenCalledTimes(1)
  })

  it('encodes valid 16kHz mono PCM WAV from 48kHz audio, normalizes quiet speech, and never amplifies -60dB noise floor', async () => {
    // 1. 0.5s of 440Hz tone at 48kHz -> downsampled to 16kHz (8000 samples -> 44 + 16000 bytes)
    const srcRate = 48_000
    const srcLen = srcRate / 2
    const speech48k = new Float32Array(srcLen)
    for (let i = 0; i < srcLen; i += 1) {
      speech48k[i] = 0.35 * Math.sin((2 * Math.PI * 440 * i) / srcRate)
    }
    const wav = encodePcmWav16kMono([speech48k], srcRate)
    expect(wav.mimeType).toBe('audio/wav')
    expect(wav.sampleCount).toBe(PCM_TARGET_SAMPLE_RATE / 2)
    expect(wav.byteLength).toBe(44 + wav.sampleCount * 2)
    expect(wav.appliedGain).toBe(1)
    expect(wav.peakRms).toBeGreaterThan(0.2)

    const view = new DataView(wav.bytes.buffer, wav.bytes.byteOffset, wav.bytes.byteLength)
    const tag = (off: number) =>
      String.fromCharCode(
        view.getUint8(off),
        view.getUint8(off + 1),
        view.getUint8(off + 2),
        view.getUint8(off + 3),
      )
    expect(tag(0)).toBe('RIFF')
    expect(tag(8)).toBe('WAVE')
    expect(tag(12)).toBe('fmt ')
    expect(view.getUint16(20, true)).toBe(1) // PCM
    expect(view.getUint16(22, true)).toBe(1) // mono
    expect(view.getUint32(24, true)).toBe(16_000) // 16 kHz
    expect(view.getUint16(34, true)).toBe(16) // 16-bit
    expect(tag(36)).toBe('data')
    expect(view.getUint32(40, true)).toBe(wav.sampleCount * 2)

    // 2. Quiet -30dB speech (peakAbs ~0.025) gets gently boosted without clipping
    const quiet = new Float32Array(8000)
    for (let i = 0; i < quiet.length; i += 1) {
      quiet[i] = 0.025 * Math.sin((2 * Math.PI * 300 * i) / 16_000)
    }
    const quietWav = encodePcmWav16kMono([quiet], 16_000)
    expect(quietWav.peakRms).toBeGreaterThan(SILENT_MIC_PEAK_RMS)
    expect(quietWav.appliedGain).toBeGreaterThan(1)
    expect(quietWav.appliedGain).toBeLessThanOrEqual(6)

    // 3. -60dB noise floor (peakAbs 0.0005) stays below SILENT_MIC_PEAK_RMS and is NOT amplified
    const noise = new Float32Array(8000)
    for (let i = 0; i < noise.length; i += 1) {
      noise[i] = ((i % 2 === 0 ? 1 : -1) * 0.0004)
    }
    const noiseWav = encodePcmWav16kMono([noise], 16_000)
    expect(noiseWav.peakRms).toBeLessThan(SILENT_MIC_PEAK_RMS)
    expect(noiseWav.appliedGain).toBe(1)
    expect(normalizeMeterLevel(noiseWav.peakRms)).toBe(0)
    expect(normalizeMeterLevel(quietWav.peakRms)).toBeGreaterThan(0)
    expect(downsampleMonoFloat32(new Float32Array(0), 48_000, 16_000).length).toBe(0)
  })

  it('distinguishes silent mic (0 ASR calls + actionable hint) vs real speech WAV upload vs non-silent empty ASR vs suspended AudioContext fallback', async () => {
    vi.useFakeTimers()

    type AudioMode = 'speech' | 'silence' | 'suspended'
    let audioMode: AudioMode = 'speech'
    const closedCtxs: number[] = []
    const tracks: Array<{ stop: ReturnType<typeof vi.fn> }> = []

    class FakeAudioContext {
      state: 'running' | 'suspended' | 'closed' = audioMode === 'suspended' ? 'suspended' : 'running'
      sampleRate = 48_000
      destination = {}
      private processorCb: ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null =
        null
      private timer: ReturnType<typeof setInterval> | null = null
      resume = vi.fn(async () => {})
      createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} })
      createGain = () => ({ gain: { value: 1 }, connect: () => {}, disconnect: () => {} })
      createAnalyser = () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        connect: () => {},
        disconnect: () => {},
        getFloatTimeDomainData: (arr: Float32Array) => {
          if (audioMode === 'speech') {
            for (let i = 0; i < arr.length; i += 1) arr[i] = 0.25 * Math.sin(i)
          } else {
            // Alternate +/- 1-LSB (-60 dB / -90 dB negative noise!) to verify Float32 immunity
            for (let i = 0; i < arr.length; i += 1) arr[i] = i % 2 === 0 ? -0.0004 : 0.0004
          }
        },
        getByteTimeDomainData: (arr: Uint8Array) => {
          // Simulate Chromium's 8-bit truncation where -0.0004 becomes 127 (~0.0059 RMS)
          for (let i = 0; i < arr.length; i += 1) {
            arr[i] = audioMode === 'speech' ? 170 : i % 2 === 0 ? 127 : 128
          }
        },
      })
      createScriptProcessor = () => {
        const ctxRef = this
        const node = {
          set onaudioprocess(
            fn: ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null,
          ) {
            ctxRef.processorCb = fn
            if (fn && audioMode !== 'suspended') {
              ctxRef.timer = setInterval(() => {
                const buf = new Float32Array(4096)
                if (audioMode === 'speech') {
                  for (let i = 0; i < buf.length; i += 1) {
                    buf[i] = 0.28 * Math.sin((2 * Math.PI * 320 * i) / 48_000)
                  }
                } else {
                  for (let i = 0; i < buf.length; i += 1) buf[i] = i % 2 === 0 ? -0.0004 : 0.0004
                }
                fn({ inputBuffer: { getChannelData: () => buf } })
              }, 80)
            }
          },
          get onaudioprocess() {
            return ctxRef.processorCb
          },
          connect: () => {},
          disconnect: () => {
            if (ctxRef.timer) {
              clearInterval(ctxRef.timer)
              ctxRef.timer = null
            }
          },
        }
        return node
      }
      close = vi.fn(async () => {
        if (this.timer) clearInterval(this.timer)
        this.state = 'closed'
        closedCtxs.push(1)
      })
    }

    class FakeMediaRecorder {
      static isTypeSupported = (m: string) => m.startsWith('audio/webm')
      state: 'inactive' | 'recording' = 'inactive'
      mimeType = 'audio/webm;codecs=opus'
      ondataavailable: ((e: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      onerror: ((e: unknown) => void) | null = null
      start() {
        this.state = 'recording'
      }
      stop() {
        if (this.state === 'inactive') return
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob([new Uint8Array(900).fill(3)], { type: this.mimeType }) })
        this.onstop?.()
      }
    }

    const doc = makeFakeDoc()
    const inputEl = new MiniEl('textarea')
    const whisperHostEl = new MiniEl('div')
    const win = {
      MediaRecorder: FakeMediaRecorder,
      AudioContext: FakeAudioContext,
    }
    vi.stubGlobal('window', win)
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 QuarkPC/2.5.0',
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          const tr = { stop: vi.fn(), muted: false, readyState: 'live' }
          tracks.push(tr)
          return { getTracks: () => [tr], getAudioTracks: () => [tr] }
        }),
      },
    })

    const transcribeSpy = vi.fn()
    const ctrl = createVoiceDictationController({
      doc,
      win,
      inputEl,
      whisperHostEl,
      getProjectId: () => 'prj_rel_1',
      isEnabled: () => true,
      isDisabled: () => false,
      transcribeAudio: transcribeSpy,
    })

    // 1. Real speech -> live meter activates + uploads universal 16kHz PCM audio/wav!
    audioMode = 'speech'
    transcribeSpy.mockResolvedValueOnce({ text: '核对第三章核心指标' })
    ctrl.btnEl.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1000)
    expect(ctrl.meterEl.classList.contains('hidden')).toBe(false)
    expect(ctrl.meterEl.dataset.micActive).toBe('1')
    ctrl.btnEl.click()
    await flushMicrotasks()
    expect(transcribeSpy).toHaveBeenCalledTimes(1)
    expect(transcribeSpy.mock.calls[0]?.[2]).toMatchObject({
      mimeType: 'audio/wav',
    })
    expect(String(transcribeSpy.mock.calls[0]?.[2]?.filename)).toMatch(/\.wav$/)
    expect(inputEl.value).toBe('核对第三章核心指标')

    // 2. Silent / muted mic -> meter stays flat, 0 MOSS calls, actionable mic toast!
    audioMode = 'silence'
    ctrl.btnEl.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1200)
    expect(ctrl.meterEl.dataset.micActive).toBe('0')
    ctrl.btnEl.click()
    await flushMicrotasks()
    expect(transcribeSpy).toHaveBeenCalledTimes(1) // STILL 1 — ZERO wasted ASR credits!
    expect(ctrl.toastEl!.textContent).toContain(SILENT_MIC_TOAST)
    expect(ctrl.getState()).toBe('idle')

    // 3. Non-silent audio returning empty ASR -> distinct "靠近麦克风重试" toast!
    audioMode = 'speech'
    transcribeSpy.mockResolvedValueOnce({ text: '   ' })
    ctrl.btnEl.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1000)
    ctrl.btnEl.click()
    await flushMicrotasks()
    expect(transcribeSpy).toHaveBeenCalledTimes(2)
    expect(ctrl.toastEl!.textContent).toContain(EMPTY_ASR_TOAST)

    // 4. Suspended AudioContext (0 PCM samples) -> MUST NOT falsely blame silent mic; falls back to MediaRecorder WebM!
    audioMode = 'suspended'
    transcribeSpy.mockResolvedValueOnce({ text: '回退录音正常识别' })
    ctrl.btnEl.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1000)
    ctrl.btnEl.click()
    await flushMicrotasks()
    expect(transcribeSpy).toHaveBeenCalledTimes(3)
    expect(transcribeSpy.mock.calls[2]?.[2]?.mimeType).toBe('audio/webm;codecs=opus')
    expect(inputEl.value).toContain('回退录音正常识别')

    // Every session closed its AudioContext and stopped its MediaStream track cleanly!
    expect(closedCtxs.length).toBe(4)
    expect(tracks.every((t) => t.stop.mock.calls.length === 1)).toBe(true)
    ctrl.destroy()
  })

  it('prevents stale async callbacks (Esc+restart, cancel mid-getUserMedia resolve/reject, project-switch delayed onstop) from clobbering active session2 or leaking resources (P1-2)', async () => {
    vi.useFakeTimers()

    const openCtxs = new Set<number>()
    let nextCtxId = 1
    const liveTracks = new Set<number>()
    let nextTrackId = 1

    class TrackingAudioCtx {
      id = nextCtxId++
      state: 'running' | 'closed' = 'running'
      sampleRate = 48_000
      destination = {}
      constructor() {
        openCtxs.add(this.id)
      }
      resume = vi.fn(async () => {})
      createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} })
      createGain = () => ({ gain: { value: 1 }, connect: () => {}, disconnect: () => {} })
      createAnalyser = () => ({
        fftSize: 256,
        connect: () => {},
        disconnect: () => {},
        getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0.2),
      })
      createScriptProcessor = () => {
        let timer: ReturnType<typeof setInterval> | null = null
        return {
          set onaudioprocess(fn: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null) {
            if (timer) clearInterval(timer)
            if (fn) {
              timer = setInterval(() => {
                const buf = new Float32Array(2048).fill(0.2)
                fn({ inputBuffer: { getChannelData: () => buf } })
              }, 80)
            }
          },
          connect: () => {},
          disconnect: () => {
            if (timer) {
              clearInterval(timer)
              timer = null
            }
          },
        }
      }
      close = vi.fn(async () => {
        this.state = 'closed'
        openCtxs.delete(this.id)
      })
    }

    class DelayedOnstopRecorder {
      static isTypeSupported = () => true
      state: 'inactive' | 'recording' = 'inactive'
      mimeType = 'audio/webm;codecs=opus'
      ondataavailable: ((e: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      onerror: ((e: unknown) => void) | null = null
      start() {
        this.state = 'recording'
      }
      stop() {
        if (this.state === 'inactive') return
        this.state = 'inactive'
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob([new Uint8Array(600).fill(2)], { type: this.mimeType }) })
          this.onstop?.()
        }, 60)
      }
    }

    const makeStream = () => {
      const id = nextTrackId++
      liveTracks.add(id)
      const tr = {
        muted: false,
        readyState: 'live',
        stop: vi.fn(() => {
          liveTracks.delete(id)
        }),
      }
      return { getTracks: () => [tr], getAudioTracks: () => [tr] }
    }

    type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
    const deferred = <T,>(): Deferred<T> => {
      let resolve!: (v: T) => void
      let reject!: (e: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    const gumQueue: Array<() => Promise<ReturnType<typeof makeStream>>> = []
    const win = { MediaRecorder: DelayedOnstopRecorder, AudioContext: TrackingAudioCtx }
    vi.stubGlobal('window', win)
    vi.stubGlobal('MediaRecorder', DelayedOnstopRecorder)
    vi.stubGlobal('AudioContext', TrackingAudioCtx)
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
      mediaDevices: {
        getUserMedia: vi.fn(() => (gumQueue.length > 0 ? gumQueue.shift()!() : Promise.resolve(makeStream()))),
      },
    })

    let activeProj = 'prj_A'
    const transcribeSpy = vi.fn().mockResolvedValue({ text: '正常转写' })
    const ctrl = createVoiceDictationController({
      doc: makeFakeDoc(),
      win,
      inputEl: new MiniEl('textarea'),
      whisperHostEl: new MiniEl('div'),
      getProjectId: () => activeProj,
      isEnabled: () => true,
      isDisabled: () => false,
      transcribeAudio: transcribeSpy,
    })

    // 1. Esc + immediate restart (0ms delay): stale session1 delayed onstop MUST NOT flip session2 to idle!
    ctrl.btnEl.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(300)
    expect(ctrl.handleEscape()).toBe(true)
    expect(ctrl.getState()).toBe('idle')
    ctrl.btnEl.click() // session2 starts immediately while session1 onstop is still 60ms away!
    await flushMicrotasks()
    vi.advanceTimersByTime(200) // session1 delayed onstop fires here!
    expect(ctrl.getState()).toBe('recording')
    expect(openCtxs.size).toBe(1)
    expect(liveTracks.size).toBe(1)
    ctrl.cancelRecording()
    vi.advanceTimersByTime(100)
    expect(openCtxs.size).toBe(0)
    expect(liveTracks.size).toBe(0)

    // 2. Cancel mid-getUserMedia + restart (both late resolve & late NotAllowedError reject!)
    const dResolve = deferred<ReturnType<typeof makeStream>>()
    gumQueue.push(() => dResolve.promise)
    ctrl.btnEl.click() // session1 pending getUserMedia
    ctrl.cancelRecording()
    ctrl.btnEl.click() // session2 starts immediately
    await flushMicrotasks()
    dResolve.resolve(makeStream()) // stale session1 resolves late!
    await flushMicrotasks()
    expect(ctrl.getState()).toBe('recording')
    expect(openCtxs.size).toBe(1)
    expect(liveTracks.size).toBe(1)
    ctrl.cancelRecording()
    vi.advanceTimersByTime(100)
    expect(openCtxs.size).toBe(0)
    expect(liveTracks.size).toBe(0)

    const dReject = deferred<ReturnType<typeof makeStream>>()
    gumQueue.push(() => dReject.promise)
    ctrl.btnEl.click() // session1 pending getUserMedia
    ctrl.cancelRecording()
    ctrl.btnEl.click() // session2 starts
    await flushMicrotasks()
    dReject.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })) // stale reject!
    await flushMicrotasks()
    expect(ctrl.getState()).toBe('recording')
    expect(ctrl.toastEl!.classList.contains('hidden')).toBe(true)
    expect(openCtxs.size).toBe(1)
    expect(liveTracks.size).toBe(1)
    ctrl.cancelRecording()
    vi.advanceTimersByTime(100)
    expect(openCtxs.size).toBe(0)
    expect(liveTracks.size).toBe(0)

    // 3. Stop ProjA (delayed onstop) -> switch to ProjB (cancelActive) -> start ProjB!
    ctrl.btnEl.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(900)
    ctrl.stopRecording() // schedules delayed onstop (60ms)
    activeProj = 'prj_B'
    ctrl.cancelActive()
    ctrl.btnEl.click() // starts session2 on ProjB
    await flushMicrotasks()
    vi.advanceTimersByTime(200) // stale ProjA onstop fires!
    expect(transcribeSpy).not.toHaveBeenCalled()
    expect(ctrl.getState()).toBe('recording')
    expect(openCtxs.size).toBe(1)
    expect(liveTracks.size).toBe(1)
    ctrl.cancelRecording()
    vi.advanceTimersByTime(100)
    expect(openCtxs.size).toBe(0)
    expect(liveTracks.size).toBe(0)

    ctrl.destroy()
  })
})

describe('Wave 11 Track B — Mic Switcher, Device Fallback & Low-ZCR Electrical Hum Detector', () => {
  afterEach(() => {
    publishMeetingMicState({ active: false, deviceId: '', deviceLabel: '', humSuspected: false, zcrPerSec: 0 })
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('selects preferred deviceId in acquireVoiceMediaStream and falls back cleanly on OverconstrainedError / NotFoundError', async () => {
    const fakeStream = { getAudioTracks: () => [{ id: 't1', label: 'USB Headset Mic', getSettings: () => ({ deviceId: 'mic-usb' }), stop: vi.fn() }] }
    const gumOk = vi.fn().mockResolvedValue(fakeStream)
    await acquireVoiceMediaStream({ getUserMedia: gumOk }, { deviceId: 'mic-usb' })
    expect(gumOk).toHaveBeenCalledTimes(1)
    expect(gumOk.mock.calls[0]![0]).toMatchObject({ audio: { deviceId: { exact: 'mic-usb' }, echoCancellation: true } })

    // Preferred device unplugged -> OverconstrainedError -> falls back to default device constraints
    const gumOver = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Overconstrained'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce(fakeStream)
    const s1 = await acquireVoiceMediaStream({ getUserMedia: gumOver }, { deviceId: 'mic-gone' })
    expect(s1).toBe(fakeStream)
    expect(gumOver).toHaveBeenCalledTimes(2)
    expect(gumOver.mock.calls[1]![0].audio.deviceId).toBeUndefined()

    // Preferred device vanished -> NotFoundError -> falls back to default device
    const gumNotFound = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('NotFound'), { name: 'NotFoundError' }))
      .mockResolvedValueOnce(fakeStream)
    const s2 = await acquireVoiceMediaStream({ getUserMedia: gumNotFound }, { deviceId: 'mic-unplugged' })
    expect(s2).toBe(fakeStream)
    expect(gumNotFound).toHaveBeenCalledTimes(2)

    // Permission denied must NOT swallow NotAllowedError
    const gumDenied = vi.fn().mockRejectedValue(Object.assign(new Error('Denied'), { name: 'NotAllowedError' }))
    await expect(acquireVoiceMediaStream({ getUserMedia: gumDenied }, { deviceId: 'mic-usb' })).rejects.toMatchObject({ name: 'NotAllowedError' })
    expect(gumDenied).toHaveBeenCalledTimes(1)
  })

  it('persists preferred mic deviceId via localStorage and deduplicates Windows default/communications entries', async () => {
    const store = new Map<string, string>()
    const fakeWin = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v) },
        removeItem: (k: string) => { store.delete(k) },
      },
    }
    expect(getPreferredMicDeviceId(fakeWin)).toBe('')
    setPreferredMicDeviceId('mic-array-2', fakeWin)
    expect(store.get(PREFERRED_MIC_STORAGE_KEY)).toBe('mic-array-2')
    expect(getPreferredMicDeviceId(fakeWin)).toBe('mic-array-2')
    setPreferredMicDeviceId('default', fakeWin)
    expect(getPreferredMicDeviceId(fakeWin)).toBe('')

    const list = await listAudioInputDevices({
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'default', groupId: 'grp-1', label: '默认 - Realtek Mic' },
        { kind: 'audioinput', deviceId: 'communications', groupId: 'grp-1', label: '通讯 - Realtek Mic' },
        { kind: 'audioinput', deviceId: 'hw-realtek', groupId: 'grp-1', label: 'Realtek Front Mic' },
        { kind: 'audioinput', deviceId: 'hw-usb', groupId: 'grp-2', label: 'Shure MV7 USB' },
        { kind: 'audiooutput', deviceId: 'spk-1', groupId: 'grp-3', label: 'Speakers' },
      ],
    })
    expect(list.map((d: { deviceId: string }) => d.deviceId)).toEqual(['hw-realtek', 'hw-usb'])
    expect(list[0].isDefault).toBe(true)
    expect(list[1].label).toBe('Shure MV7 USB')
  })

  it('analyzeSpeechVsHumSignal separates 90Hz mains hum & decaying capacitor pop from modulated speech', () => {
    const sr = 16_000
    // 1. Pure steady 90Hz electrical mains hum (ZCR = 180/sec)
    const steadyHum = new Float32Array(sr * 3)
    for (let i = 0; i < steadyHum.length; i += 1) {
      steadyHum[i] = 0.22 * Math.sin((2 * Math.PI * 90 * i) / sr)
    }
    const steadyRes = analyzeSpeechVsHumSignal(steadyHum, sr)
    expect(steadyRes.humSuspected).toBe(true)
    expect(steadyRes.reason).toBe('low_zcr_hum')
    expect(steadyRes.zcrPerSec).toBeGreaterThanOrEqual(170)
    expect(steadyRes.zcrPerSec).toBeLessThanOrEqual(190)

    // 2. Live customer repro (mtg_f43b8d5f9948): 13.4s 90Hz hum + capacitor pop exponential decay 0.36 -> 0.047
    const decayingHum = new Float32Array(Math.round(sr * 13.4))
    for (let i = 0; i < decayingHum.length; i += 1) {
      const t = i / sr
      const env = 0.36 * Math.exp(-t * 0.15)
      decayingHum[i] = env * Math.sin((2 * Math.PI * 90 * i) / sr) + 0.03 * Math.exp(-t * 4)
    }
    const decayRes = analyzeSpeechVsHumSignal(decayingHum, sr)
    expect(decayRes.humSuspected).toBe(true)
    expect(decayRes.zcrPerSec).toBeGreaterThanOrEqual(170)
    expect(decayRes.zcrPerSec).toBeLessThanOrEqual(195)
    expect(decayRes.syllableRebounds).toBe(0)

    // 3. Realistic modulated speech: bursty syllables + multi-formant energy (ZCR > 800/sec)
    const speech = new Float32Array(sr * 3)
    for (let i = 0; i < speech.length; i += 1) {
      const t = i / sr
      const syllable = Math.max(0, Math.sin(2 * Math.PI * 3.5 * t))
      const env = syllable > 0.25 ? syllable : 0.01
      speech[i] = env * (
        0.16 * Math.sin(2 * Math.PI * 480 * t) +
        0.12 * Math.sin(2 * Math.PI * 1150 * t) +
        0.08 * Math.sin(2 * Math.PI * 2300 * t)
      )
    }
    const speechRes = analyzeSpeechVsHumSignal(speech, sr)
    expect(speechRes.humSuspected).toBe(false)
    expect(speechRes.zcrPerSec).toBeGreaterThan(800)
    expect(speechRes.syllableRebounds).toBeGreaterThanOrEqual(2)
  })

  it('voice-dictation surfaces Chinese hum toast with active mic label and switches preferred mic in 1 click', async () => {
    vi.useFakeTimers()
    let now = 50_000
    const store = new Map<string, string>()

    class HumAudioCtx {
      state = 'running'
      sampleRate = 16_000
      destination = {}
      private timer: ReturnType<typeof setInterval> | null = null
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn(() => { if (this.timer) clearInterval(this.timer); this.state = 'closed'; return Promise.resolve() })
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() })
      createAnalyser = () => ({
        fftSize: 256, smoothingTimeConstant: 0.55, disconnect: vi.fn(),
        getFloatTimeDomainData: (arr: Float32Array) => {
          for (let i = 0; i < arr.length; i += 1) arr[i] = 0.2 * Math.sin((2 * Math.PI * 90 * i) / 16_000)
        },
      })
      createScriptProcessor = () => {
        let idx = 0
        const self = this
        return {
          connect: vi.fn(), disconnect: vi.fn(),
          set onaudioprocess(fn: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null) {
            if (self.timer) { clearInterval(self.timer); self.timer = null }
            if (fn) {
              self.timer = setInterval(() => {
                const buf = new Float32Array(4096)
                for (let i = 0; i < buf.length; i += 1) {
                  buf[i] = 0.25 * Math.sin((2 * Math.PI * 90 * (idx * 4096 + i)) / 16_000)
                }
                idx += 1
                fn({ inputBuffer: { getChannelData: () => buf } })
              }, 200)
            }
          },
          get onaudioprocess() { return null },
        }
      }
    }

    class MiniRecorder {
      static isTypeSupported = () => true
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: ((e: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob([new Uint8Array(600).fill(2)], { type: this.mimeType }) })
        this.onstop?.()
      }
    }

    const gumSpy = vi.fn().mockImplementation(async (constraints: { audio?: { deviceId?: { exact?: string } } }) => {
      const id = constraints?.audio?.deviceId?.exact || 'hw-bad-line'
      const label = id === 'hw-good-usb' ? 'Shure USB Mic' : 'Realtek Line-In (Unplugged)'
      return {
        getAudioTracks: () => [{ id, label, muted: false, readyState: 'live', getSettings: () => ({ deviceId: id }), stop: vi.fn() }],
        getTracks: () => [{ stop: vi.fn() }],
      }
    })

    const fakeWin = {
      MediaRecorder: MiniRecorder,
      AudioContext: HumAudioCtx,
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v) },
        removeItem: (k: string) => { store.delete(k) },
      },
      navigator: {
        mediaDevices: {
          getUserMedia: gumSpy,
          enumerateDevices: vi.fn().mockResolvedValue([
            { kind: 'audioinput', deviceId: 'hw-bad-line', groupId: 'g1', label: 'Realtek Line-In (Unplugged)' },
            { kind: 'audioinput', deviceId: 'hw-good-usb', groupId: 'g2', label: 'Shure USB Mic' },
          ]),
        },
      },
    }
    vi.stubGlobal('window', fakeWin)
    vi.stubGlobal('MediaRecorder', MiniRecorder)
    vi.stubGlobal('AudioContext', HumAudioCtx)
    vi.stubGlobal('navigator', { userAgent: 'Chrome/130', mediaDevices: fakeWin.navigator.mediaDevices })

    const transcribeSpy = vi.fn().mockResolvedValue({ text: '不应该被上传' })
    const ctrl = createVoiceDictationController({
      doc: makeFakeDoc(),
      win: fakeWin,
      inputEl: new MiniEl('textarea'),
      whisperHostEl: new MiniEl('div'),
      getProjectId: () => 'prj_hum',
      isEnabled: () => true,
      isDisabled: () => false,
      transcribeAudio: transcribeSpy,
      nowFn: () => now,
    })

    // Record 2.0s of pure 90Hz electrical hum -> blocked pre-upload with clear Chinese toast naming the active mic!
    ctrl.btnEl.click()
    await flushMicrotasks()
    now += 2000
    vi.advanceTimersByTime(1400)
    ctrl.stopRecording()
    await flushMicrotasks()

    expect(transcribeSpy).not.toHaveBeenCalled()
    expect(ctrl.toastEl!.textContent).toContain(formatHumSuspectedToast('Realtek Line-In (Unplugged)'))
    expect(ctrl.micSwitchBtnEl.classList.contains('hidden')).toBe(false)

    // Click mic switcher button -> choose Shure USB Mic -> stored in localStorage & used on next recording!
    ctrl.micSwitchBtnEl.click()
    await flushMicrotasks()
    expect(ctrl.micMenuEl.classList.contains('hidden')).toBe(false)
    const usbOpt = ctrl.micMenuEl.children.find(
      (c: MiniEl | MiniTextNode) => c instanceof MiniEl && c.dataset.micDeviceId === 'hw-good-usb',
    ) as MiniEl | undefined
    expect(usbOpt).toBeDefined()
    usbOpt!.click()
    expect(store.get(PREFERRED_MIC_STORAGE_KEY)).toBe('hw-good-usb')

    ctrl.btnEl.click()
    await flushMicrotasks()
    expect(gumSpy).toHaveBeenLastCalledWith({
      audio: expect.objectContaining({ deviceId: { exact: 'hw-good-usb' } }),
    })
    ctrl.cancelRecording()
    ctrl.destroy()
  })

  it('meeting-audio-engine warns immediately on sustained 90Hz hum and hot-swaps mic via switchDevice()', async () => {
    const humWarnings: Array<{ zcrPerSec: number; deviceLabel: string }> = []
    const silenceWarnings: Array<{ humSuspected?: boolean; deviceLabel?: string }> = []
    const stopTrack1 = vi.fn()
    const stopTrack2 = vi.fn()
    const gumSpy = vi.fn()
      .mockResolvedValueOnce({
        getAudioTracks: () => [{ id: 't1', label: 'Broken Jack Mic', muted: false, readyState: 'live', getSettings: () => ({ deviceId: 'mic-1' }), stop: stopTrack1 }],
        getTracks: () => [{ stop: stopTrack1 }],
      })
      .mockResolvedValueOnce({
        getAudioTracks: () => [{ id: 't2', label: 'USB Conference Mic', muted: false, readyState: 'live', getSettings: () => ({ deviceId: 'mic-2' }), stop: stopTrack2 }],
        getTracks: () => [{ stop: stopTrack2 }],
      })

    const fakeCtx = {
      state: 'running',
      sampleRate: 16_000,
      destination: {},
      resume: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({ fftSize: 256, smoothingTimeConstant: 0.55, getFloatTimeDomainData: (a: Float32Array) => a.fill(0.1), disconnect: vi.fn() }),
      createScriptProcessor: () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }),
    }
    const store = new Map<string, string>([[PREFERRED_MIC_STORAGE_KEY, 'mic-1']])
    const fakeWin = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v) },
        removeItem: (k: string) => { store.delete(k) },
      },
      navigator: { mediaDevices: { getUserMedia: gumSpy } },
    }

    const eng = createMeetingAudioEngine({
      win: fakeWin,
      onHumWarning: (info: { zcrPerSec: number; deviceLabel: string }) => humWarnings.push(info),
      onSilenceWarning: (info: { humSuspected?: boolean; deviceLabel?: string }) => silenceWarnings.push(info),
    })

    await eng.start({ prewarmedCtx: fakeCtx })
    expect(gumSpy).toHaveBeenCalledWith({ audio: expect.objectContaining({ deviceId: { exact: 'mic-1' } }) })
    expect(eng.getActiveDevice()).toEqual({ deviceId: 'mic-1', deviceLabel: 'Broken Jack Mic' })

    // Feed 2.5s of pure 90Hz hum -> immediate hum alert!
    const humBuf = new Float32Array(16_000 * 2.5)
    for (let i = 0; i < humBuf.length; i += 1) humBuf[i] = 0.25 * Math.sin((2 * Math.PI * 90 * i) / 16_000)
    eng.ingestPcmFrame(humBuf)
    expect(eng.getHumAlertActive()).toBe(true)
    expect(humWarnings.length).toBe(1)
    expect(humWarnings[0]!.deviceLabel).toBe('Broken Jack Mic')
    expect(silenceWarnings[0]).toMatchObject({ humSuspected: true, deviceLabel: 'Broken Jack Mic' })

    // Hot-swap mic mid-recording -> stops old track, acquires mic-2, clears hum alert!
    await eng.switchDevice('mic-2')
    expect(stopTrack1).toHaveBeenCalledTimes(1)
    expect(gumSpy).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ deviceId: { exact: 'mic-2' } }) })
    expect(eng.getActiveDevice()).toEqual({ deviceId: 'mic-2', deviceLabel: 'USB Conference Mic' })
    expect(eng.getHumAlertActive()).toBe(false)

    eng.destroy()
  })

  it('meeting-audio-engine accumulates sustained 90Hz hum across 128ms chunks while tickSample runs every 80ms', async () => {
    vi.useFakeTimers()
    const humWarnings: Array<{ zcrPerSec: number; deviceLabel: string }> = []
    const humCleared = vi.fn()
    const silenceWarnings: Array<{ humSuspected?: boolean; deviceLabel?: string }> = []
    const levels: number[] = []

    const gumSpy = vi.fn().mockResolvedValue({
      getAudioTracks: () => [{ id: 't1', label: 'Front Jack Mic', muted: false, readyState: 'live', getSettings: () => ({ deviceId: 'mic-jack' }), stop: vi.fn() }],
      getTracks: () => [{ stop: vi.fn() }],
    })
    const fakeCtx = {
      state: 'running',
      sampleRate: 16_000,
      destination: {},
      resume: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
      createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.55,
        getFloatTimeDomainData: (arr: Float32Array) => {
          for (let i = 0; i < arr.length; i += 1) arr[i] = 0.22 * Math.sin((2 * Math.PI * 90 * i) / 16_000)
        },
        disconnect: vi.fn(),
      }),
      createScriptProcessor: () => ({ connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }),
    }
    const fakeWin = {
      navigator: { mediaDevices: { getUserMedia: gumSpy } },
    }
    vi.stubGlobal('requestAnimationFrame', undefined)

    const eng = createMeetingAudioEngine({
      win: fakeWin,
      onLevel: (lvl: number) => levels.push(lvl),
      onHumWarning: (info: { zcrPerSec: number; deviceLabel: string }) => humWarnings.push(info),
      onHumCleared: humCleared,
      onSilenceWarning: (info: { humSuspected?: boolean; deviceLabel?: string }) => silenceWarnings.push(info),
    })

    await eng.start({ prewarmedCtx: fakeCtx })

    // Stream 24 realistic 128ms chunks (~3.07s total) of 90Hz hum while tickSample fires every 80ms!
    const sr = 16_000
    const chunkLen = Math.round(sr * 0.128) // 2048 samples = 128ms
    let sampleCursor = 0
    for (let c = 0; c < 24; c += 1) {
      const chunk = new Float32Array(chunkLen)
      for (let i = 0; i < chunkLen; i += 1) {
        chunk[i] = 0.22 * Math.sin((2 * Math.PI * 90 * (sampleCursor + i)) / sr)
      }
      sampleCursor += chunkLen
      eng.ingestPcmFrame(chunk)
      vi.advanceTimersByTime(128)
    }

    // tickSample MUST have fired many times (>25) without wiping humWindowBuffers or humAlertActive!
    expect(levels.length).toBeGreaterThanOrEqual(25)
    expect(eng.getHumAlertActive()).toBe(true)
    expect(humWarnings.length).toBe(1)
    expect(humWarnings[0]!.zcrPerSec).toBeGreaterThanOrEqual(170)
    expect(humWarnings[0]!.zcrPerSec).toBeLessThanOrEqual(190)
    expect(silenceWarnings[0]).toMatchObject({ humSuspected: true, deviceLabel: 'Front Jack Mic' })
    expect(humCleared).not.toHaveBeenCalled()

    // Once real modulated speech arrives across >3.5s, hum alert clears cleanly!
    for (let c = 0; c < 30; c += 1) {
      const chunk = new Float32Array(chunkLen)
      for (let i = 0; i < chunkLen; i += 1) {
        const t = (sampleCursor + i) / sr
        const syl = Math.max(0, Math.sin(2 * Math.PI * 3.5 * t))
        const env = syl > 0.25 ? syl : 0.01
        chunk[i] = env * (0.16 * Math.sin(2 * Math.PI * 480 * t) + 0.12 * Math.sin(2 * Math.PI * 1200 * t) + 0.08 * Math.sin(2 * Math.PI * 2400 * t))
      }
      sampleCursor += chunkLen
      eng.ingestPcmFrame(chunk)
      vi.advanceTimersByTime(128)
    }
    expect(eng.getHumAlertActive()).toBe(false)
    expect(humCleared).toHaveBeenCalledTimes(1)

    eng.destroy()
  })
})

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

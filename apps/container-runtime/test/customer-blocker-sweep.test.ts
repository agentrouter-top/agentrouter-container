import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  convertOfficeFileToPdf,
  DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS,
  DEFAULT_PRESENTATION_PREVIEW_TIMEOUT_MS,
  resolveEffectivePreviewTimeoutMs,
} from '../server/domains/preview/office-preview-service.ts'
import { transcribeAudioWithProvider } from '../server/domains/voice/asr-client.ts'
import {
  buildPdfDocumentOptions,
  describePdfRenderError,
  isPdfRenderCancelledError,
  mountV5PdfViewer,
  PDF_MAX_CONCURRENT_RENDERS,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/pdf-image-viewers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { mountV5SpreadsheetViewer } from '../web/features/v5-canvas/sheet-code-viewers.js'
import {
  computeSheetFitZoom,
  SHEET_ZOOM_MIN,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/sheet-interactions.js'
import {
  classifyVoiceCapturePrecheck,
  createVoiceDictationController,
  mapVoiceDictationError,
  MIC_TRACK_ENDED_TOAST,
  MIC_TRACK_MUTED_TOAST,
  SILENT_MIC_TOAST,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/voice-dictation.js'
import {
  encodePcmWav16kMono,
  SILENT_MIC_PEAK_RMS,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/voice-pcm-capture.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_VENDOR_PDFJS_DIR = path.resolve(__dirname, '..', 'web', 'vendor', 'pdfjs')
const SAMPLE_PDF_BYTES = new TextEncoder().encode('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n')

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}

class MiniClassList {
  private set = new Set<string>()
  sync(s: string) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)) }
  add(...xs: string[]) { for (const x of xs) if (x) this.set.add(x) }
  remove(...xs: string[]) { for (const x of xs) this.set.delete(x) }
  toggle(x: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(x)
    if (next) this.set.add(x); else this.set.delete(x)
    return next
  }
  contains(x: string) { return this.set.has(x) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniFragment {
  nodeType = 11
  childNodes: Array<MiniEl | MiniTextNode> = []
  appendChild<T extends MiniEl | MiniTextNode>(node: T): T { this.childNodes.push(node); return node }
  append(...nodes: Array<MiniEl | MiniTextNode | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
}

class MiniStyle {
  [key: string]: unknown
  private props = new Map<string, string>()
  setProperty(name: string, value: string) { this.props.set(name, String(value)); this[name] = String(value) }
  getPropertyValue(name: string) { return this.props.get(name) ?? String(this[name] ?? '') }
}

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''; type = ''; href = ''; target = ''; rel = ''; title = ''; value = ''
  disabled = false; selectionStart = 0; selectionEnd = 0
  clientWidth = 720; offsetWidth = 100; offsetHeight = 34; scrollLeft = 0; scrollTop = 0
  width = 0; height = 0
  attrs = new Map<string, string>()
  dataset: Record<string, string> = {}
  style = new MiniStyle()
  childNodes: Array<MiniEl | MiniTextNode> = []
  parentNode: MiniEl | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get textContent(): string { return this.childNodes.length === 0 ? this._text : this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = [] }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(v)
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  appendChild<T extends MiniEl | MiniTextNode | MiniFragment>(node: T): T {
    if (node instanceof MiniFragment) {
      for (const ch of node.childNodes) this.appendChild(ch)
      node.childNodes = []
      return node
    }
    if (node instanceof MiniEl || node instanceof MiniTextNode) node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<MiniEl | MiniTextNode | MiniFragment | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  removeChild(node: MiniEl | MiniTextNode) {
    const i = this.childNodes.indexOf(node)
    if (i >= 0) this.childNodes.splice(i, 1)
    node.parentNode = null
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  replaceChildren(...nodes: Array<MiniEl | MiniTextNode | MiniFragment | string>) {
    this.childNodes = []; this._text = ''; this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const payload = { preventDefault() {}, stopPropagation() {}, target: this, ...evt }
    for (const fn of [...(this.listeners.get(String(evt.type)) ?? [])]) fn(payload)
    return true
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  focus() {}
  scrollIntoView() {}
  setSelectionRange(s: number, e: number) { this.selectionStart = s; this.selectionEnd = e }
  getBoundingClientRect() { return { top: 0, left: 0, width: this.clientWidth, height: this.offsetHeight } }
  getContext() { return {} }

  private matchesCompound(sel: string): boolean {
    let rest = sel.trim()
    if (!rest) return false
    const tagMatch = rest.match(/^([a-z0-9_-]+)/i)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    for (const m of rest.matchAll(/\.([a-z0-9_-]+)/gi)) if (!this.classList.contains(m[1]!)) return false
    for (const m of rest.matchAll(/\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi)) {
      const name = m[1] || ''
      const expected = m[2]
      const val = name.startsWith('data-')
        ? this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : this.attrs.get(name)
      if (val === undefined || (expected !== undefined && val !== expected)) return false
    }
    return true
  }
  querySelectorAll(selector: string): MiniEl[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const out: MiniEl[] = []
    const walk = (node: MiniEl) => {
      for (const ch of node.childNodes) {
        if (ch instanceof MiniEl) {
          if (parts.some((p) => {
            const toks = p.split(/\s+/).filter(Boolean)
            return toks.length === 1 && ch.matchesCompound(toks[0]!)
          })) out.push(ch)
          walk(ch)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniEl | null { return this.querySelectorAll(selector)[0] ?? null }
}

function installDomEnv({ dpr = 1 } = {}) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRO = globalThis.ResizeObserver
  const body = new MiniEl('body')
  let roCallback: (() => void) | null = null
  const winObj = {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: dpr,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }
  ;(globalThis as unknown as { document: unknown }).document = {
    body,
    hidden: false,
    activeElement: null,
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    createTextNode: (t: string) => new MiniTextNode(t),
    createDocumentFragment: () => new MiniFragment(),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  ;(globalThis as unknown as { window: unknown }).window = winObj
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    constructor(cb: () => void) { roCallback = cb }
    observe() {}
    disconnect() {}
  }
  return {
    win: winObj,
    triggerResize: () => roCallback?.(),
    restore() {
      ;(globalThis as unknown as { document: unknown }).document = prevDoc
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = prevRO
    },
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

describe('Customer Blocker Sweep — #1 PPTX Layout Preview (fbk_9a0c9937128f)', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('expands Gotenberg conversion timeout for multi-slide PPTX / large files and retries transient 504 & network resets', async () => {
    expect(
      resolveEffectivePreviewTimeoutMs({ safeExt: '.pptx', fileBytesLength: 2_900_000, requestedTimeoutMs: 45_000 }),
    ).toBe(DEFAULT_PRESENTATION_PREVIEW_TIMEOUT_MS)
    expect(
      resolveEffectivePreviewTimeoutMs({ safeExt: '.pptx', fileBytesLength: 500_000, requestedTimeoutMs: DEFAULT_OFFICE_PREVIEW_TIMEOUT_MS }),
    ).toBe(DEFAULT_PRESENTATION_PREVIEW_TIMEOUT_MS)
    expect(
      resolveEffectivePreviewTimeoutMs({ safeExt: '.docx', fileBytesLength: 2_000_000, requestedTimeoutMs: 45_000 }),
    ).toBe(DEFAULT_PRESENTATION_PREVIEW_TIMEOUT_MS)
    // Explicit short test timeouts are respected untouched
    expect(
      resolveEffectivePreviewTimeoutMs({ safeExt: '.pptx', fileBytesLength: 2_900_000, requestedTimeoutMs: 2_500 }),
    ).toBe(2_500)

    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pptx-retry-'))
    tempDirs.push(cacheDir)
    const srcBytes = new TextEncoder().encode('24-page-pptx-mock-payload')
    const digest = createHash('sha256').update(srcBytes).digest('hex')

    // Attempt 1 hits transient network reset -> Attempt 2 succeeds
    let calls = 0
    const res = await convertOfficeFileToPdf({
      fileBytes: srcBytes,
      filename: '24页汇报材料.pptx',
      sha256: digest,
      cacheDir,
      gotenbergUrl: 'http://gotenberg.local',
      timeoutMs: 15_000,
      retryDelayMs: 5,
      logger: { warn: () => {} },
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) throw new TypeError('fetch failed: ECONNRESET')
        return new Response(SAMPLE_PDF_BYTES, { status: 200 })
      },
    })
    expect(calls).toBe(2)
    expect(res.cacheStatus).toBe('MISS')
    expect(res.pdfFilename).toBe('24页汇报材料.pdf')
  })

  it('vendors self-hosted PDF.js CMap, Standard Font, WASM image/color decoder & ICC assets and wires them into getDocument options', async () => {
    const opts = buildPdfDocumentOptions(SAMPLE_PDF_BYTES.buffer)
    expect(opts.cMapUrl).toBe('/vendor/pdfjs/cmaps/')
    expect(opts.cMapPacked).toBe(true)
    expect(opts.standardFontDataUrl).toBe('/vendor/pdfjs/standard_fonts/')
    expect(opts.wasmUrl).toBe('/vendor/pdfjs/wasm/')
    expect(opts.iccUrl).toBe('/vendor/pdfjs/iccs/')
    expect(opts.useSystemFonts).toBe(true)
    expect(opts.stopAtErrors).toBe(false)

    const cmaps = await readdir(path.join(WEB_VENDOR_PDFJS_DIR, 'cmaps'))
    const fonts = await readdir(path.join(WEB_VENDOR_PDFJS_DIR, 'standard_fonts'))
    const wasm = await readdir(path.join(WEB_VENDOR_PDFJS_DIR, 'wasm'))
    const iccs = await readdir(path.join(WEB_VENDOR_PDFJS_DIR, 'iccs'))
    expect(cmaps).toContain('Adobe-GB1-UCS2.bcmap')
    expect(cmaps).toContain('UniGB-UTF16-H.bcmap')
    expect(fonts.some((f) => f.endsWith('.ttf'))).toBe(true)
    expect(wasm).toContain('openjpeg.wasm')
    expect(wasm).toContain('jbig2.wasm')
    expect(wasm).toContain('qcms_bg.wasm')
    expect(iccs).toContain('CGATS001Compat-v2-micro.icc')
  })

  it('bounds concurrent slide renders, auto-recovers HiDPI dpr=2 OOM at dpr=1, ignores cancelled tasks, and exposes inline retry + whole-doc reload', async () => {
    const env = installDomEnv({ dpr: 2 })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      let inFlight = 0
      let maxInFlight = 0
      const renderedTransforms: Array<number[] | undefined> = []
      const seenDocOpts: Record<string, unknown>[] = []

      const host = new MiniEl('div')
      const handle = await mountV5PdfViewer(host, {
        file: { id: 'f_24p', filename: '季度复盘_24页.pptx', bytes: 2_950_000 },
        downloadUrl: '/dl/f_24p',
        fetchBuffer: async () => SAMPLE_PDF_BYTES.buffer,
        loadPdfJs: async () => ({
          getDocument: (opts: Record<string, unknown>) => {
            seenDocOpts.push(opts)
            return {
              destroy: () => Promise.resolve(),
              promise: Promise.resolve({
                numPages: 24,
                getPage: async (pageNum: number) => ({
                  getViewport: ({ scale }: { scale: number }) => ({ width: 1280 * scale, height: 720 * scale }),
                  render: ({ transform }: { transform?: number[] }) => {
                    renderedTransforms.push(transform)
                    if (pageNum === 1 && transform) {
                      // Simulate HiDPI dpr=2 canvas failure -> viewer MUST auto-retry at dpr=1!
                      return { promise: Promise.reject(new Error('Canvas memory allocation failed')), cancel: () => {} }
                    }
                    inFlight += 1
                    maxInFlight = Math.max(maxInFlight, inFlight)
                    return {
                      cancel: () => {},
                      promise: new Promise<void>((resolve) => {
                        setTimeout(() => {
                          inFlight -= 1
                          resolve()
                        }, 10)
                      }),
                    }
                  },
                }),
              }),
            }
          },
        }),
      })

      await new Promise((r) => setTimeout(r, 60))
      expect(seenDocOpts[0]?.cMapUrl).toBe('/vendor/pdfjs/cmaps/')
      expect(seenDocOpts[0]?.wasmUrl).toBe('/vendor/pdfjs/wasm/')
      expect(maxInFlight).toBeLessThanOrEqual(PDF_MAX_CONCURRENT_RENDERS)
      // Page 1 recovered transparently via dpr=1 fallback with ZERO error card!
      expect(host.querySelector('.v5-pdf-page-fallback')).toBeNull()
      expect(host.querySelector('[data-pdf-page="1"]')).toBeTruthy()
      expect(renderedTransforms.some((t) => Array.isArray(t) && t[0] === 2)).toBe(true)
      expect(renderedTransforms.some((t) => t === undefined)).toBe(true)
      handle.destroy()

      // Whole-document load failure shows "重新加载预览" + "直接下载原文件" and recovers on click
      let fetchCount = 0
      const retryHost = new MiniEl('div')
      const retryHandle = await mountV5PdfViewer(retryHost, {
        file: { id: 'f_24p_err', filename: '超时重试.pptx' },
        downloadUrl: '/dl/f_24p_err',
        fetchBuffer: async () => {
          fetchCount += 1
          if (fetchCount === 1) throw new Error('文档在线转换超时，请稍后重试')
          return SAMPLE_PDF_BYTES.buffer
        },
        loadPdfJs: async () => ({
          getDocument: () => ({
            destroy: () => Promise.resolve(),
            promise: Promise.resolve({
              numPages: 2,
              getPage: async () => ({
                getViewport: ({ scale }: { scale: number }) => ({ width: 960 * scale, height: 540 * scale }),
                render: () => ({ promise: Promise.resolve() }),
              }),
            }),
          }),
        }),
      })
      expect(retryHandle.isFallback()).toBe(true)
      const reloadBtn = retryHost.querySelector('[data-pdf-reload-doc="1"]')
      expect(reloadBtn?.textContent).toBe('重新加载预览')
      expect(retryHost.textContent).toContain('直接下载原文件')

      reloadBtn?.click()
      await new Promise((r) => setTimeout(r, 30))
      expect(retryHandle.isFallback()).toBe(false)
      expect(retryHandle.getPageCount()).toBe(2)
      retryHandle.destroy()

      expect(isPdfRenderCancelledError(Object.assign(new Error('cancelled'), { name: 'RenderingCancelledException' }))).toBe(true)
      expect(describePdfRenderError(new Error('font cmap missing'))).toContain('字体')
    } finally {
      env.restore()
    }
  })
})

describe('Customer Blocker Sweep — #2 Web Chat Voice Input (fbk_65841868a7bf)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('passes soft -45dB speech without false silence rejection and falls back to MediaRecorder when Web Audio outputs bit-exact all-zero PCM', async () => {
    // 1. Soft -45dB speech (peakAbs 0.002 -> RMS ~0.0014 > 0.00075) is accepted & gently amplified
    const softSpeech = new Float32Array(8000)
    for (let i = 0; i < softSpeech.length; i += 1) {
      softSpeech[i] = 0.002 * Math.sin((2 * Math.PI * 260 * i) / 16_000)
    }
    const softWav = encodePcmWav16kMono([softSpeech], 16_000)
    expect(softWav.peakRms).toBeGreaterThan(SILENT_MIC_PEAK_RMS)
    expect(softWav.appliedGain).toBeGreaterThan(1)
    expect(softWav.appliedGain).toBeLessThanOrEqual(6)

    // 2. Broken Web Audio graph emitting exact 0.0 PCM on an unmuted live track -> falls back to MediaRecorder WebM!
    vi.useFakeTimers()
    class AllZeroPcmAudioCtx {
      state: 'running' | 'closed' = 'running'
      sampleRate = 48_000
      destination = {}
      resume = vi.fn(async () => {})
      createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} })
      createGain = () => ({ gain: { value: 1 }, connect: () => {}, disconnect: () => {} })
      createAnalyser = () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        connect: () => {},
        disconnect: () => {},
        getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
      })
      createScriptProcessor = () => {
        let timer: ReturnType<typeof setInterval> | null = null
        return {
          set onaudioprocess(fn: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null) {
            if (timer) clearInterval(timer)
            if (fn) {
              timer = setInterval(() => {
                fn({ inputBuffer: { getChannelData: () => new Float32Array(4096) } })
              }, 80)
            }
          },
          connect: () => {},
          disconnect: () => { if (timer) { clearInterval(timer); timer = null } },
        }
      }
      close = vi.fn(async () => { this.state = 'closed' })
    }

    class WorkingMediaRecorder {
      static isTypeSupported = (m: string) => m.startsWith('audio/webm')
      state: 'inactive' | 'recording' = 'inactive'
      mimeType = 'audio/webm;codecs=opus'
      ondataavailable: ((e: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      onerror: ((e: unknown) => void) | null = null
      start(_timeslice?: number) { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob([new Uint8Array(2400).fill(9)], { type: this.mimeType }) })
        this.onstop?.()
      }
    }

    const doc = {
      hidden: false,
      activeElement: null,
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const inputEl = new MiniEl('textarea')
    const whisperHostEl = new MiniEl('div')
    const win = { MediaRecorder: WorkingMediaRecorder, AudioContext: AllZeroPcmAudioCtx }
    vi.stubGlobal('window', win)
    vi.stubGlobal('MediaRecorder', WorkingMediaRecorder)
    vi.stubGlobal('AudioContext', AllZeroPcmAudioCtx)
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Edg/134.0.0.0',
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          const track = { stop: vi.fn(), muted: false, readyState: 'live' }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        }),
      },
    })

    const transcribeSpy = vi.fn().mockResolvedValue({ text: '正常语音没有被误判为静音' })
    const ctrl = createVoiceDictationController({
      doc,
      win,
      inputEl,
      whisperHostEl,
      getProjectId: () => 'prj_voice_fallback',
      isEnabled: () => true,
      isDisabled: () => false,
      transcribeAudio: transcribeSpy,
    })

    ctrl.btnEl.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1000)
    ctrl.btnEl.click()
    await flushMicrotasks()

    expect(transcribeSpy).toHaveBeenCalledTimes(1)
    expect(transcribeSpy.mock.calls[0]?.[2]?.mimeType).toBe('audio/webm;codecs=opus')
    expect(inputEl.value).toBe('正常语音没有被误判为静音')
    ctrl.destroy()
  })

  it('classifies distinct actionable mic & STT errors and recovers transcript text from diarized segments fallback', async () => {
    expect(classifyVoiceCapturePrecheck({ trackEnded: true, peakRms: 0, trustedMeter: true })).toEqual({
      ok: false,
      reason: 'mic_disconnected',
      toast: MIC_TRACK_ENDED_TOAST,
    })
    expect(classifyVoiceCapturePrecheck({ trackMuted: true, peakRms: 0, trustedMeter: true })).toEqual({
      ok: false,
      reason: 'mic_muted',
      toast: MIC_TRACK_MUTED_TOAST,
    })
    expect(classifyVoiceCapturePrecheck({ trackMuted: false, peakRms: 0.0002, trustedMeter: true })).toEqual({
      ok: false,
      reason: 'mic_silent',
      toast: SILENT_MIC_TOAST,
    })

    expect(mapVoiceDictationError({ name: 'NotAllowedError' })).toContain('允许浏览器访问麦克风')
    expect(mapVoiceDictationError({ name: 'OverconstrainedError' })).toContain('音频参数')
    expect(mapVoiceDictationError({ code: 'empty_audio', status: 400 })).toContain('录音内容为空')
    expect(mapVoiceDictationError({ code: 'asr_upstream_unreachable', status: 502 })).toContain('语音转写服务暂不可用')
    expect(mapVoiceDictationError({ code: 'asr_timeout', status: 504 })).toContain('超时')

    // Server ASR client recovers speech from segments if top-level text is blank
    const res = await transcribeAudioWithProvider({
      baseUrl: 'http://mock-asr.local/v1',
      apiKey: 'sk-test-key',
      model: 'moss-test',
      audioBytes: new Uint8Array(8000).fill(5),
      mimeType: 'audio/wav',
      filename: 'speech.wav',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            text: '   ',
            segments: [
              { id: 's1', start: 0, end: 1.5, text: '你好', speaker: 'S01' },
              { id: 's2', start: 1.5, end: 3.0, text: '帮我看一下表格', speaker: 'S01' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })
    expect(res.text).toBe('你好 帮我看一下表格')
  })
})

describe('Customer Blocker Sweep — #3 Wide XLSX Fit-to-Width & Ergonomics (fbk_a2adfb24c5a4 / fbk_8d83a4c48d1f / fbk_f92d649350cd)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('computes fit-to-width zoom for wide XLSX tables, toggles 自适应 mode, re-fits on fullscreen applyScale(), and supports Shift+Wheel horizontal scroll', async () => {
    // Pure helper math
    expect(computeSheetFitZoom(720, [140, 140, 140, 140, 140, 140, 140, 140])).toBeCloseTo(0.62, 2)
    expect(computeSheetFitZoom(720, Array(20).fill(200))).toBe(SHEET_ZOOM_MIN)
    expect(computeSheetFitZoom(1400, [120, 120, 120])).toBe(1.0)

    const env = installDomEnv()
    try {
      const wideCols = Array.from({ length: 12 }, (_, i) => `指标列_${i + 1}`)
      const wideRow = Array.from({ length: 12 }, (_, i) => `数据详情单元格_${i + 1}_内容`)
      const host = new MiniEl('div')
      const handle = await mountV5SpreadsheetViewer(host, {
        file: { id: 'f_wide_xlsx', filename: '超宽财务台账_12列.xlsx' },
        sheets: [{ name: '宽表明细', rows: [wideCols, wideRow], merges: [] }],
      })

      const fitBtn = host.querySelector('[data-sheet-zoom-fit="1"]')
      expect(fitBtn?.textContent).toBe('自适应')
      expect(handle.getZoomMode()).toBe('manual')
      expect(handle.getZoom()).toBe(1)

      // Click 自适应 -> shrinks wide 12-col table to fit 720px viewport cleanly
      fitBtn?.click()
      expect(handle.getZoomMode()).toBe('fit')
      expect(handle.getZoom()).toBeLessThan(1)
      expect(handle.getZoom()).toBeGreaterThanOrEqual(SHEET_ZOOM_MIN)
      expect(fitBtn?.classList.contains('is-active')).toBe(true)
      expect(fitBtn?.getAttribute('aria-pressed')).toBe('true')

      // Simulate fullscreen expansion (scrollWrap widens 720 -> 1400) + applyScale() -> zoom expands automatically!
      const prevFitZoom = handle.getZoom()
      const scrollWrap = host.querySelector('.v5-sheet-scroll')!
      scrollWrap.clientWidth = 1400
      handle.applyScale()
      expect(handle.getZoomMode()).toBe('fit')
      expect(handle.getZoom()).toBeGreaterThan(prevFitZoom)

      // Clicking manual preset exits fit mode cleanly
      host.querySelector('[data-sheet-zoom-preset="100"]')?.click()
      expect(handle.getZoomMode()).toBe('manual')
      expect(handle.getZoom()).toBe(1)
      expect(fitBtn?.classList.contains('is-active')).toBe(false)

      // Shift+Wheel scrolls wide table horizontally
      scrollWrap.scrollLeft = 0
      scrollWrap.dispatchEvent({ type: 'wheel', shiftKey: true, deltaY: 160, deltaX: 0 })
      expect(scrollWrap.scrollLeft).toBe(160)

      handle.destroy()
    } finally {
      env.restore()
    }
  })
})

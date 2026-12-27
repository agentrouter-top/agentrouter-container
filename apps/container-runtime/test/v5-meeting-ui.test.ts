import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createMeetingAudioEngine } from '../web/features/v5-meetings/meeting-audio-engine.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { concatWavBlobsForRescue, createMeetingIdbSpool } from '../web/features/v5-meetings/meeting-idb-spool.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createMeetingSessionController, mapMeetingErrorMessage } from '../web/features/v5-meetings/meeting-session-controller.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createMeetingUiController } from '../web/features/v5-meetings/meeting-ui.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { encodePcmWav16kMono } from '../web/features/v5-stream/voice-pcm-capture.js'

const BANNED_JARGON_RE = /分片|chunk|indexeddb|asr|diarize|token|通道|租约|沙箱|\bwav\b|\bpcm\b|\brms\b/i
const BANNED_WARM_HEX_RE = /#(?:faf8f5|eae6de|b47120|fbf0d9|fcf9f2|fffdf8|fdf9f1)\b/i

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class MiniClassList {
  private set = new Set<string>()
  sync(s: string) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)) }
  add(...t: string[]) { for (const x of t) if (x) this.set.add(x) }
  remove(...t: string[]) { for (const x of t) this.set.delete(x) }
  toggle(t: string, f?: boolean) { const n = f !== undefined ? Boolean(f) : !this.set.has(t); if (n) this.set.add(t); else this.set.delete(t); return n }
  contains(t: string) { return this.set.has(t) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  disabled = false
  title = ''
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  listeners = new Map<string, Array<(evt: unknown) => void>>()
  classList = new MiniClassList()

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get firstChild(): MiniElement | MiniTextNode | null { return this.children[0] ?? null }
  get textContent(): string { return this.children.map((c) => c.textContent).join(' ') }
  set textContent(v: string) { this.children = []; if (v !== '' && v != null) this.appendChild(new MiniTextNode(String(v))) }

  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.children.indexOf(node)
      if (idx >= 0) node.parentNode.children.splice(idx, 1)
    }
    node.parentNode = this
    this.children.push(node)
    return node
  }
  insertBefore<T extends MiniElement | MiniTextNode>(node: T, ref: MiniElement | MiniTextNode | null): T {
    if (!ref) return this.appendChild(node)
    const idx = this.children.indexOf(ref)
    if (idx < 0) return this.appendChild(node)
    if (node.parentNode) {
      const old = node.parentNode.children.indexOf(node)
      if (old >= 0) node.parentNode.children.splice(old, 1)
    }
    node.parentNode = this
    this.children.splice(idx, 0, node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) if (typeof n === 'string') this.appendChild(new MiniTextNode(n)); else if (n) this.appendChild(n)
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.children) c.parentNode = null
    this.children = []
    this.append(...nodes)
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.children.indexOf(this)
    if (idx >= 0) this.parentNode.children.splice(idx, 1)
    this.parentNode = null
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  addEventListener(type: string, fn: (evt: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (evt: unknown) => void) {
    const arr = this.listeners.get(type)
    if (arr) this.listeners.set(type, arr.filter((x) => x !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const type = String(evt?.type || '')
    const payload = { type, target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {}, stopImmediatePropagation: () => {}, ...evt }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload)
    return true
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  matchesSelector(sel: string): boolean {
    if (sel.startsWith('#')) {
      const [idPart = '', notPart] = sel.split(':not(.')
      if (this.id !== idPart.slice(1)) return false
      if (notPart) return !this.classList.contains(notPart.replace(/\)$/, ''))
      return true
    }
    if (sel.startsWith('.')) {
      const [clsPart = '', notPart] = sel.split(':not(.')
      if (!this.classList.contains(clsPart.slice(1))) return false
      if (notPart) return !this.classList.contains(notPart.replace(/\)$/, ''))
      return true
    }
    const dataMatch = sel.match(/^\[data-([a-z0-9-]+)(?:="([^"]*)")?\]$/i)
    if (dataMatch && dataMatch[1]) {
      const key = dataMatch[1].replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
      if (dataMatch[2] === undefined) return this.dataset[key] !== undefined
      return this.dataset[key] === dataMatch[2]
    }
    return false
  }
  querySelectorAll(sel: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (n: MiniElement) => {
      for (const c of n.children) {
        if (c instanceof MiniElement) {
          if (c.matchesSelector(sel)) out.push(c)
          walk(c)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(sel: string): MiniElement | null { return this.querySelectorAll(sel)[0] ?? null }
}

function createFakeWorkspaceDom() {
  const body = new MiniElement('body')
  const subbarHost = new MiniElement('div')
  subbarHost.id = 'v5-shell-subbar-host'
  const ribbonRight = new MiniElement('div')
  ribbonRight.className = 'v5-canvas-ribbon-right'
  const artifactsBtn = new MiniElement('button')
  artifactsBtn.id = 'v5-btn-artifacts-entry'
  artifactsBtn.textContent = '制品 ▾'
  const verChip = new MiniElement('button')
  verChip.id = 'v5-subbar-ver-chip'
  verChip.textContent = 'v1.0 · 版本记录'
  ribbonRight.append(artifactsBtn, verChip)
  subbarHost.appendChild(ribbonRight)

  const centerIsland = new MiniElement('section')
  centerIsland.id = 'v5-shell-center-island'
  centerIsland.appendChild(subbarHost)
  body.appendChild(centerIsland)

  const docListeners = new Map<string, Array<(evt: unknown) => void>>()
  const winListeners = new Map<string, Array<(evt: unknown) => void>>()

  const doc = {
    body,
    hidden: false,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (t: string) => new MiniTextNode(t),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(t) ?? []
      arr.push(fn)
      docListeners.set(t, arr)
    },
    removeEventListener: (t: string, fn: (e: unknown) => void) => {
      const arr = docListeners.get(t)
      if (arr) docListeners.set(t, arr.filter((x) => x !== fn))
    },
    dispatchKeyDown: (key: string) => {
      let stopped = false
      const evt = {
        key,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
        stopImmediatePropagation() { stopped = true },
      }
      for (const fn of [...(docListeners.get('keydown') ?? [])]) {
        if (stopped) break
        fn(evt)
      }
      return evt
    },
  }

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    navigator: { onLine: true },
    URL: { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() },
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      const arr = winListeners.get(t) ?? []
      arr.push(fn)
      winListeners.set(t, arr)
    },
    removeEventListener: (t: string, fn: (e: unknown) => void) => {
      const arr = winListeners.get(t)
      if (arr) winListeners.set(t, arr.filter((x) => x !== fn))
    },
    emit: (t: string, evt: unknown = {}) => {
      for (const fn of [...(winListeners.get(t) ?? [])]) fn(evt)
    },
  }

  return { doc, win, body, centerIsland, ribbonRight, artifactsBtn }
}

function makeFakeAudioEngineFactory() {
  const callbacks: Record<string, unknown> = {}
  const instances: Array<Record<string, unknown>> = []
  const factory = (opts: Record<string, unknown>) => {
    Object.assign(callbacks, opts)
    let st = 'idle'
    let seq = Number(opts.startSeq || 0)
    let offsetMs = Number(opts.initialOffsetMs || 0)
    const inst = {
      start: vi.fn(async () => { st = 'recording'; return true }),
      pause: vi.fn(async () => { st = 'paused'; return true }),
      resume: vi.fn(async () => { st = 'recording'; return true }),
      stop: vi.fn(async () => { st = 'stopped'; return { emittedChunks: Math.max(1, seq), totalOffsetMs: offsetMs } }),
      destroy: vi.fn(() => { st = 'stopped' }),
      getState: () => st,
      getNextSeq: () => seq,
      getElapsedMs: () => offsetMs,
      setElapsedMs: (ms: number) => { offsetMs = ms },
      emitChunk: async (blob: Blob) => {
        const curSeq = seq++
        await (opts.onChunkReady as (c: unknown) => Promise<void>)?.({
          seq: curSeq, blob, bytes: new Uint8Array(100), byteLength: blob.size, mimeType: 'audio/wav',
          sha256: 'a'.repeat(64), durationMs: 45_000, offsetMs, peakRms: 0.05, sampleRate: 16_000, channels: 1,
        })
        offsetMs += 45_000
      },
      triggerSilence: () => (opts.onSilenceWarning as (p: unknown) => void)?.({ silentSeconds: 10, trackMuted: false }),
      clearSilence: () => (opts.onSilenceCleared as () => void)?.(),
      triggerInterrupted: () => (opts.onInterrupted as (p: unknown) => void)?.({ reason: 'audio_interrupted' }),
    }
    instances.push(inst)
    return inst
  }
  return { factory, instances, callbacks }
}

function makeFakeMeetingsApi() {
  return {
    estimateMeetingCost: vi.fn(async () => ({
      enabled: true, estimatedYuanPerMin: 0.12, chunkDurationSec: 45, silenceAlertSeconds: 10,
      maxFileBytes: 209_715_200, acceptedExtensions: ['.m4a', '.mp3', '.wav', '.webm', '.ogg', '.aac', '.flac', '.mp4'],
      supportsPresignedDirectUpload: false,
    })),
    listProjectMeetings: vi.fn(async (): Promise<{ sessions: Array<Record<string, unknown>> }> => ({ sessions: [] })),
    createMeetingSession: vi.fn(async (_pid: string, body: Record<string, unknown>) => ({
      session: { id: 'mtg_test01', projectId: 'prj_1', title: body.title || '会议录音', status: 'recording', chunkCount: 0, actualAudioSeconds: 0, speakerMap: {} },
    })),
    getMeetingSession: vi.fn(async () => ({
      session: { id: 'mtg_test01', projectId: 'prj_1', title: '会议录音', status: 'recording', chunkCount: 1, actualAudioSeconds: 60, speakerMap: {} },
    })),
    patchMeetingSession: vi.fn(async () => ({ session: { id: 'mtg_test01', status: 'paused' } })),
    uploadMeetingChunk: vi.fn(async () => ({ chunk: { seq: 0, status: 'queued' }, deduplicated: false })),
    presignMeetingImport: vi.fn(async () => { const e = new Error('unsupported') as Error & { status?: number }; e.status = 501; throw e }),
    completeMeetingImport: vi.fn(async () => ({ chunk: { seq: 0 } })),
    addMeetingBookmark: vi.fn(async (_pid: string, _sid: string, body: Record<string, unknown>) => ({
      bookmark: { id: 'mbk_1', ...body }, deduplicated: false,
    })),
    deleteMeetingBookmark: vi.fn(async () => ({ deleted: true })),
    finalizeMeetingSession: vi.fn(async () => ({
      session: { id: 'mtg_test01', status: 'finalizing', chunkCount: 1, actualAudioSeconds: 120 },
    })),
    handoffMeetingSession: vi.fn(async () => ({
      session: { id: 'mtg_test01', status: 'handed_off' }, handoffEventSeq: 42, deduplicated: false,
    })),
    retryMeetingSession: vi.fn(async () => ({
      session: { id: 'mtg_test01', status: 'recording', asrPausedReason: null },
    })),
    deleteMeetingSession: vi.fn(async () => ({ deleted: true, status: 'cancelled' })),
  }
}

afterEach(() => {
  vi.useRealTimers()
  state.activeSpace = 'repo'
  state.previewProjectId = null
  state.previewProject = null
})

describe('V5 Meeting Capture M3-B — Static Craft, Security & Hygiene Gates', () => {
  it('enforces zero .innerHTML, zero window.confirm, zero backdrop-filter, zero warm beige/amber, and <= 800L per file', async () => {
    const jsDir = path.join(WEB_DIR, 'features/v5-meetings')
    const cssPath = path.join(WEB_DIR, 'styles/features/v5-meetings/meeting.css')
    const jsFiles = (await readdir(jsDir)).filter((f) => f.endsWith('.js'))
    expect(jsFiles.length).toBeGreaterThanOrEqual(7)

    for (const file of jsFiles) {
      const src = await readFile(path.join(jsDir, file), 'utf8')
      expect(src.split('\n').length, `${file} exceeds 800L`).toBeLessThanOrEqual(800)
      expect(src, `${file} must never assign innerHTML`).not.toMatch(/\.\s*(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML/)
      expect(src, `${file} must never call window.confirm`).not.toMatch(/window\.confirm|\bconfirm\s*\(/)
      expect(src.toLowerCase(), `${file} must never use backdrop-filter`).not.toContain('backdrop-filter')
    }

    const css = await readFile(cssPath, 'utf8')
    expect(css.split('\n').length, 'meeting.css exceeds 420L').toBeLessThanOrEqual(420)
    expect(css.toLowerCase(), 'meeting.css must have 0 backdrop-filter').not.toContain('backdrop-filter')
    expect(css, 'meeting.css must have 0 warm beige/amber hex colors').not.toMatch(BANNED_WARM_HEX_RE)

    const manifest = await readFile(path.join(WEB_DIR, 'styles.css'), 'utf8')
    expect(manifest).toContain("@import './styles/features/v5-meetings/meeting.css';")
  })
})

describe('V5 Meeting Capture — Audio Engine & IDB Spool Resilience', () => {
  it('emits exact zero-sample-gap 15s PCM WAV chunks and carries residual samples to seq+1', async () => {
    const chunks: Array<{ seq: number; durationMs: number; offsetMs: number; sha256: string; bytes: Uint8Array }> = []
    let onProcessFn: ((ev: unknown) => void) | null = null
    const fakeCtx = {
      sampleRate: 16_000,
      state: 'running',
      destination: {},
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({ fftSize: 256, smoothingTimeConstant: 0.55, getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0.05), disconnect: vi.fn() }),
      createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
      createScriptProcessor: () => {
        const node = {
          set onaudioprocess(fn: (ev: unknown) => void) { onProcessFn = fn },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }
        return node
      },
    }
    const fakeTrack = { readyState: 'live', muted: false, stop: vi.fn(), onended: null }
    const fakeWin = {
      AudioContext: function FakeAudioContext() { return fakeCtx },
      navigator: {
        mediaDevices: { getUserMedia: vi.fn(async () => ({ getAudioTracks: () => [fakeTrack], getTracks: () => [fakeTrack] })) },
        wakeLock: { request: vi.fn(async () => ({ released: false, release: vi.fn(async () => {}), addEventListener: vi.fn() })) },
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }

    const eng = createMeetingAudioEngine({
      win: fakeWin,
      doc: { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() },
      chunkDurationSec: 15,
      onChunkReady: (c: (typeof chunks)[number]) => { chunks.push(c) },
    })

    await eng.start()
    expect(onProcessFn).toBeTypeOf('function')

    // Feed 16 seconds of 16 kHz PCM (256,000 samples) -> 15s full chunk + 1s residual
    const totalSamples = 16 * 16_000
    const wave = new Float32Array(totalSamples)
    for (let i = 0; i < totalSamples; i += 1) wave[i] = Math.sin((i / 16_000) * 440 * Math.PI * 2) * 0.2
    eng.ingestPcmFrame(wave)
    await eng.stop()

    expect(chunks.length).toBe(2)
    const c0 = chunks[0]!
    const c1 = chunks[1]!
    expect(c0.seq).toBe(0)
    expect(c0.durationMs).toBe(15_000)
    expect(c0.offsetMs).toBe(0)
    expect(c0.sha256).toHaveLength(64)
    expect(String.fromCharCode(...c0.bytes.slice(0, 4))).toBe('RIFF')
    expect(c1.seq).toBe(1)
    expect(c1.durationMs).toBe(1000)
    expect(c1.offsetMs).toBe(15_000)
  })

  it('spools chunks before upload, clears local blob on ACK, and rescues un-acked local blobs into 1 WAV', async () => {
    const wav1 = encodePcmWav16kMono([new Float32Array(1600).fill(0.1)], 16_000).blob
    const wav2 = encodePcmWav16kMono([new Float32Array(1600).fill(0.2)], 16_000).blob
    let allowUpload = false
    const uploadedSeqs: number[] = []

    const spool = createMeetingIdbSpool({
      indexedDB: null,
      uploadChunkFn: async (rec: { seq: number }) => {
        if (!allowUpload) throw Object.assign(new Error('offline'), { status: 503 })
        uploadedSeqs.push(rec.seq)
      },
      backoffMs: [20, 40],
    })

    await spool.spoolChunk({ projectId: 'prj_1', sessionId: 'mtg_r1', seq: 0, blob: wav1, sha256: 'a'.repeat(64), durationMs: 100, offsetMs: 0, peakRms: 0.1 })
    await spool.spoolChunk({ projectId: 'prj_1', sessionId: 'mtg_r1', seq: 1, blob: wav2, sha256: 'b'.repeat(64), durationMs: 100, offsetMs: 100, peakRms: 0.2 })

    // Offline rescue concatenates both local blobs cleanly into one valid RIFF WAV
    const rescueBlob = await spool.exportRescueWav('mtg_r1')
    expect(rescueBlob).not.toBeNull()
    const rescueBytes = new Uint8Array(await rescueBlob.arrayBuffer())
    expect(String.fromCharCode(...rescueBytes.slice(0, 4))).toBe('RIFF')
    expect(rescueBytes.byteLength).toBe(44 + 3200 * 2)

    // Reconnect flush uploads both and frees local blobs on ACK
    allowUpload = true
    const flushRes = await spool.flushSession('mtg_r1', { timeoutMs: 2000 })
    expect(flushRes.ok).toBe(true)
    expect(uploadedSeqs).toEqual([0, 1])
    const chunksAfter = await spool.listSessionChunks('mtg_r1')
    expect(chunksAfter.every((c: { state: string; wavBlob: unknown }) => c.state === 'acked' && c.wavBlob === null)).toBe(true)
    spool.destroy()
  })
})

describe('V5 Meeting Capture M3-B UI — Zero-Jargon, Timeline Pins, Collapse, Recovery, Handoff & Esc Stack', () => {
  it('verifies zero banned jargon across every state, 48-bar timeline + pins, collapse/expand, recovery strip, handoff & Esc stacking', async () => {
    const dom = createFakeWorkspaceDom()
    const fakeApi = makeFakeMeetingsApi()
    const fakeEngine = makeFakeAudioEngineFactory()

    state.activeSpace = 'repo'
    state.previewProjectId = 'prj_1'
    state.previewProject = { id: 'prj_1', title: '华东智慧园区' }

    const sessionCtrl = createMeetingSessionController({
      win: dom.win,
      doc: dom.doc,
      api: fakeApi,
      indexedDB: null,
      audioEngineFactory: fakeEngine.factory,
    })
    const uiCtrl = createMeetingUiController({ sessionCtrl, doc: dom.doc, win: dom.win })

    sessionCtrl.setProject('prj_1')
    await Promise.resolve()
    uiCtrl.sync()

    // 1. Entry trigger mounts cleanly BEFORE A3-3 Artifacts button in fallback subbar, AND prefers #v5-stream-island-head when present
    const entryBtn = dom.ribbonRight.querySelector('#v5-btn-meeting-entry')
    expect(entryBtn).not.toBeNull()
    expect(dom.ribbonRight.children.indexOf(entryBtn!)).toBeLessThan(dom.ribbonRight.children.indexOf(dom.artifactsBtn))
    expect(dom.artifactsBtn.textContent).toContain('制品')
    expect(entryBtn!.textContent).toContain('会议录音')

    const streamHead = new MiniElement('header')
    streamHead.id = 'v5-stream-island-head'
    const streamHeadR = new MiniElement('div')
    streamHeadR.className = 'v5-stream-head-r'
    const turnMeta = new MiniElement('span')
    turnMeta.textContent = '1 轮'
    streamHeadR.appendChild(turnMeta)
    streamHead.appendChild(streamHeadR)
    dom.body.appendChild(streamHead)
    uiCtrl.sync()
    expect(streamHeadR.querySelector('#v5-btn-meeting-entry')).not.toBeNull()
    expect(dom.ribbonRight.querySelector('#v5-btn-meeting-entry')).toBeNull()
    const activeEntryBtn = streamHeadR.querySelector('#v5-btn-meeting-entry')!

    const assertZeroJargon = (stageName: string) => {
      const txt = dom.centerIsland.textContent + ' ' + streamHeadR.textContent
      expect(txt, `Banned jargon leaked in stage [${stageName}]: ${txt}`).not.toMatch(BANNED_JARGON_RE)
    }

    // 2. Open Idle Launcher -> shows calm cost hint & consent, zero jargon
    activeEntryBtn.click()
    expect(dom.centerIsland.textContent).toContain('现场录音')
    expect(dom.centerIsland.textContent).toContain('导入手机录音')
    expect(dom.centerIsland.textContent).toContain('约 ¥0.12/分钟 · 仅消耗任务额度，不影响日常对话')
    assertZeroJargon('launcher')

    // 3. Start Live Recording -> 48-bar acoustic timeline, quiet green 已实时保存, 4-bar Float32 meter
    dom.centerIsland.querySelector('[data-action="start-live-recording"]')!.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(sessionCtrl.getSnapshot().phase).toBe('recording')
    expect(dom.centerIsland.querySelectorAll('.v5-m3b-bar').length).toBe(48)
    expect(dom.centerIsland.querySelectorAll('.v5-m3b-meter-bar').length).toBe(4)
    expect(dom.centerIsland.textContent).toContain('已实时保存')
    assertZeroJargon('recording')

    // 4. Add ★ bookmark on timeline & verify plotted pin + stem
    const eng = fakeEngine.instances[0] as { setElapsedMs: (ms: number) => void; triggerSilence: () => void; clearSilence: () => void }
    eng.setElapsedMs(90_000)
    await sessionCtrl.addBookmark('补充接口鉴权要求', 'highlight')
    const pins = dom.centerIsland.querySelectorAll('.v5-m3b-pin')
    expect(pins.length).toBe(1)
    expect(pins[0]!.style.left).toMatch(/%$/)
    assertZeroJargon('bookmarked')

    // 5. >10s Silence alert appears & clears cleanly
    eng.triggerSilence()
    expect(dom.centerIsland.textContent).toContain('已连续 10 秒未检测到声音，请检查麦克风')
    assertZeroJargon('silence-alert')
    eng.clearSilence()
    expect(dom.centerIsland.textContent).not.toContain('已连续 10 秒未检测到声音')

    // 6. Offline status whisper (calm human reassurance, zero jargon)
    dom.win.navigator.onLine = false
    dom.win.emit('offline')
    await new Promise((r) => setTimeout(r, 10))
    expect(dom.centerIsland.textContent).toContain('网络中断 · 已本地暂存，联网后自动保存')
    assertZeroJargon('offline')
    dom.win.navigator.onLine = true
    dom.win.emit('online')
    await new Promise((r) => setTimeout(r, 10))

    // 7. Expand paper sheet -> SSE transcript renders speakers cleanly; Esc closes sheet WITHOUT stopping recording
    dom.centerIsland.querySelector('[data-action="toggle-m3b-sheet"]')!.click()
    sessionCtrl.handleSseChunkTranscribed({
      sessionId: 'mtg_test01',
      seq: 0,
      segments: [
        { id: 's1', chunkSeq: 0, startSec: 12, endSec: 20, speaker: 'S01', speakerLabel: '发言人 A', text: '今天确认一下接口鉴权范围。' },
        { id: 's2', chunkSeq: 0, startSec: 22, endSec: 28, speaker: 'S02', speakerLabel: '发言人 B', text: '同意，旧系统迁移明确排除。' },
      ],
    })
    expect(dom.centerIsland.textContent).toContain('发言人 A')
    expect(dom.centerIsland.textContent).toContain('发言人 B')
    assertZeroJargon('sheet-live')

    // Esc yields if A3-3 Popover is open!
    const a3Pop = new MiniElement('div')
    a3Pop.id = 'v5-a3-popover'
    dom.body.appendChild(a3Pop)
    dom.doc.dispatchKeyDown('Escape')
    expect(sessionCtrl.getSnapshot().sheetOpen).toBe(true)
    a3Pop.remove()

    // Esc closes expandable paper sheet while keeping recording active!
    dom.doc.dispatchKeyDown('Escape')
    expect(sessionCtrl.getSnapshot().sheetOpen).toBe(false)
    expect(sessionCtrl.getSnapshot().phase).toBe('recording')

    // 8. 1-Tap Collapse to Tiny Jewel Pill & Expand Back
    dom.centerIsland.querySelector('[data-action="collapse-m3b"]')!.click()
    expect(dom.centerIsland.querySelector('.v5-m3b-jewel-pill')).not.toBeNull()
    assertZeroJargon('collapsed-jewel')
    dom.centerIsland.querySelector('[data-action="expand-m3b"]')!.click()
    expect(dom.centerIsland.querySelector('.v5-m3b-deck')).not.toBeNull()

    // 9. Finalize -> SSE meeting_session_finalized -> Post-finalize Handoff notice
    dom.centerIsland.querySelector('[data-action="finalize-meeting"]')!.click()
    await new Promise((r) => setTimeout(r, 20))
    sessionCtrl.handleSseSessionFinalized({
      sessionId: 'mtg_test01',
      transcriptFileId: 'fil_tr_1',
      transcriptPath: '01-原始资料/会议记录/2026-12-27_会议纪要.md',
      audioFileId: 'fil_au_1',
      durationSeconds: 180,
      speakerCount: 2,
      bookmarkCount: 1,
      status: 'completed',
    })
    expect(dom.centerIsland.textContent).toContain('会议纪要已归档至 01-原始资料/会议记录/')
    expect(dom.centerIsland.textContent).toContain('交给助手提炼需求变更')
    assertZeroJargon('completed')

    dom.centerIsland.querySelector('[data-action="handoff-meeting"]')!.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(fakeApi.handoffMeetingSession).toHaveBeenCalledWith('prj_1', 'mtg_test01', {}, {})
    expect(sessionCtrl.getSnapshot().phase).toBe('handed_off')
    assertZeroJargon('handed-off')

    // 10. Crash/Reload Recovery Strip & inline 2-click discard confirm (ZERO window.confirm!)
    dom.doc.dispatchKeyDown('Escape') // close completed strip -> idle
    fakeApi.listProjectMeetings.mockResolvedValueOnce({
      sessions: [{ id: 'mtg_recov', title: '上午方案评审会', status: 'paused', chunkCount: 3, actualAudioSeconds: 135 }],
    })
    await sessionCtrl.scanForRecovery('prj_1')
    expect(dom.centerIsland.textContent).toContain('发现上次未完成的会议录音')
    expect(dom.centerIsland.textContent).toContain('继续录音')
    expect(dom.centerIsland.textContent).toContain('直接整理纪要')
    assertZeroJargon('recovery-strip')

    dom.centerIsland.querySelector('[data-action="arm-discard-recovery"]')!.click()
    expect(dom.centerIsland.textContent).toContain('确认放弃')
    dom.centerIsland.querySelector('[data-action="confirm-discard-recovery"]')!.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(fakeApi.deleteMeetingSession).toHaveBeenCalledWith('prj_1', 'mtg_recov', {})
    expect(sessionCtrl.getSnapshot().recoverable).toBeNull()

    // 11. Direct audio file import (.m4a -> PUT /chunks/0 + POST /finalize) & 409 missing_chunks auto-heal
    const fakeAudioFile = {
      name: '手机录音_需求评审.m4a',
      size: 2048,
      type: 'audio/mp4',
      arrayBuffer: async () => new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]).buffer,
    }
    const impOk = await sessionCtrl.importAudioFile(fakeAudioFile)
    expect(impOk).toBe(true)
    expect(fakeApi.uploadMeetingChunk).toHaveBeenCalled()
    expect(fakeApi.finalizeMeetingSession).toHaveBeenCalled()
    expect(sessionCtrl.getSnapshot().phase).toBe('finalizing')
    assertZeroJargon('import-finalizing')

    // 12. Error sanitizer scrubs engineering jargon
    expect(mapMeetingErrorMessage(new Error('IndexedDB chunk ASR token PCM WAV RMS error'))).not.toMatch(BANNED_JARGON_RE)

    uiCtrl.destroy()
    sessionCtrl.destroy()
  })
})

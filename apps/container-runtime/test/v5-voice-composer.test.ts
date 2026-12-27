import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createC3Composer } from '../web/features/v5-stream/c3-composer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5StreamDock } from '../web/features/v5-stream/index.js'
import {
  insertTextAtTextareaCursor,
  mapVoiceDictationError,
  MAX_DICTATION_DURATION_MS,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/voice-dictation.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = path.resolve(__dirname, '../server')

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
  syncFromString(str: string) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t)
  }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string) {
    return this.set.has(token)
  }
  toString() {
    return Array.from(this.set).join(' ')
  }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  placeholder = ''
  title = ''
  rows = 1
  disabled = false
  hidden = false
  focused = false
  selectionStart = 0
  selectionEnd = 0
  scrollTop = 0
  scrollHeight = 40
  clientHeight = 40
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  listeners = new Map<string, Array<(evt: unknown) => void>>()
  classList = new MiniClassList()

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get className() {
    return this.classList.toString()
  }
  set className(v: string) {
    this.classList.syncFromString(v)
  }
  get childNodes() {
    return this.children
  }
  get firstChild(): MiniElement | MiniTextNode | null {
    return this.children[0] ?? null
  }
  get textContent(): string {
    return this.children.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.children = []
    if (v !== '' && v !== null && v !== undefined) {
      this.appendChild(new MiniTextNode(String(v)))
    }
  }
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
    node.parentNode = this
    this.children.splice(idx, 0, node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.children) c.parentNode = null
    this.children = []
    this.append(...nodes)
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null
  }
  addEventListener(type: string, fn: (evt: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: (evt: unknown) => void) {
    const arr = this.listeners.get(type)
    if (!arr) return
    this.listeners.set(
      type,
      arr.filter((x) => x !== fn),
    )
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const type = String(evt?.type || '')
    const payload = {
      type,
      target: this,
      currentTarget: this,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...evt,
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(payload)
    return true
  }
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
  }
  click() {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }
  focus() {
    this.focused = true
  }
  findById(id: string): MiniElement | null {
    if (this.id === id) return this
    for (const c of this.children) {
      if (c instanceof MiniElement) {
        const hit = c.findById(id)
        if (hit) return hit
      }
    }
    return null
  }
}

interface FakeTrack {
  stop: ReturnType<typeof vi.fn>
}

interface FakeRecorderInstance {
  state: 'inactive' | 'recording'
  mimeType: string
  ondataavailable: ((evt: { data: Blob }) => void) | null
  onstop: (() => void) | null
  onerror: ((evt: unknown) => void) | null
  start: () => void
  stop: () => void
}

function createVoiceTestEnv() {
  const docListeners = new Map<string, Array<(evt: unknown) => void>>()
  const winListeners = new Map<string, Array<(evt: unknown) => void>>()
  const body = new MiniElement('body')
  const byId = new Map<string, MiniElement>()

  const root = new MiniElement('div')
  root.id = 'v5-stream-root'
  const sseMount = new MiniElement('div')
  sseMount.id = 'v5-sse-whisper-mount'
  const streamMount = new MiniElement('div')
  streamMount.id = 'v5-s2d-stream-mount'
  const layer2Mount = new MiniElement('div')
  layer2Mount.id = 'v5-dock-layer2-mount'
  const composerMount = new MiniElement('div')
  composerMount.id = 'v5-c3-composer-mount'
  const consoleMount = new MiniElement('div')
  consoleMount.id = 'v5-a3-console-mount'
  root.append(sseMount, streamMount, layer2Mount, composerMount, consoleMount)
  body.appendChild(root)
  for (const el of [root, sseMount, streamMount, layer2Mount, composerMount, consoleMount]) {
    byId.set(el.id, el)
  }

  const doc = {
    body,
    hidden: false,
    activeElement: null as MiniElement | null,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (t: string) => new MiniTextNode(t),
    getElementById: (id: string) => byId.get(id) ?? root.findById(id),
    addEventListener: (type: string, fn: (evt: unknown) => void) => {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (evt: unknown) => void) => {
      docListeners.set(
        type,
        (docListeners.get(type) ?? []).filter((f) => f !== fn),
      )
    },
    dispatchEvent: (evt: Record<string, unknown>) => {
      const type = String(evt?.type || '')
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(evt)
      return true
    },
  }

  const tracks: FakeTrack[] = []
  const recorders: FakeRecorderInstance[] = []
  let getUserMediaImpl: () => Promise<{ getTracks: () => FakeTrack[] }> = async () => {
    const track: FakeTrack = { stop: vi.fn() }
    tracks.push(track)
    return { getTracks: () => [track] }
  }

  class FakeMediaRecorder implements FakeRecorderInstance {
    static isTypeSupported = (mime: string) => mime.startsWith('audio/webm')
    state: 'inactive' | 'recording' = 'inactive'
    mimeType: string
    ondataavailable: ((evt: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null
    onerror: ((evt: unknown) => void) | null = null
    constructor(_stream: unknown, opts?: { mimeType?: string }) {
      this.mimeType = opts?.mimeType || 'audio/webm'
      recorders.push(this)
    }
    start() {
      this.state = 'recording'
    }
    stop() {
      if (this.state === 'inactive') return
      this.state = 'inactive'
      this.ondataavailable?.({ data: new Blob([new Uint8Array(640).fill(5)], { type: this.mimeType }) })
      this.onstop?.()
    }
  }

  const win = {
    MediaRecorder: FakeMediaRecorder,
    addEventListener: (type: string, fn: (evt: unknown) => void) => {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener: (type: string, fn: (evt: unknown) => void) => {
      winListeners.set(
        type,
        (winListeners.get(type) ?? []).filter((f) => f !== fn),
      )
    },
    dispatchEvent: () => true,
  }

  const storageMap = new Map<string, string>()
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => storageMap.set(k, String(v)),
    removeItem: (k: string) => storageMap.delete(k),
  }

  vi.stubGlobal('window', win)
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
  vi.stubGlobal('navigator', {
    userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
    mediaDevices: {
      getUserMedia: vi.fn(() => getUserMediaImpl()),
    },
  })

  return {
    doc,
    win,
    storage,
    root,
    composerMount,
    tracks,
    recorders,
    setGetUserMedia: (fn: () => Promise<{ getTracks: () => FakeTrack[] }>) => {
      getUserMediaImpl = fn
    },
  }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('PR #95 · V5 Composer Microphone Button & Voice Dictation Controller', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
    state.me = null
    state.activeProjectId = null
    state.chatProjectId = null
    state.activeProject = null
    state.events = []
    state.composerPendingFiles = []
    state.activeQuote = null
  })

  it('satisfies strict quality gates: <= 800 lines, 0 backdrop-filter, 0 innerHTML, 0 window.confirm, 0 leaked secrets', async () => {
    const fileChecks: Array<[string, number]> = [
      [path.join(SERVER_DIR, 'domains/voice/asr-client.ts'), 800],
      [path.join(SERVER_DIR, 'routes/voice-transcribe.ts'), 800],
      [path.join(SERVER_DIR, 'routes/auth.ts'), 800],
      [path.join(WEB_DIR, 'features/v5-stream/voice-dictation.js'), 800],
      [path.join(WEB_DIR, 'features/v5-stream/voice-pcm-capture.js'), 800],
      [path.join(WEB_DIR, 'modules/voice-recorder.js'), 800],
      [path.join(WEB_DIR, 'features/v5-stream/c3-composer.js'), 800],
      [path.join(WEB_DIR, 'styles/features/v5-stream/index.css'), 800],
    ]
    for (const [fullPath, limit] of fileChecks) {
      const src = await readFile(fullPath, 'utf8')
      const lines = src.split('\n').length
      expect(lines, `${fullPath} (${lines} lines) must be <= ${limit}`).toBeLessThanOrEqual(limit)
      expect(src).not.toMatch(/sk-[a-zA-Z0-9]{16,}/)
      if (fullPath.endsWith('.js')) {
        expect(src).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML/)
        expect(src).not.toMatch(/\bwindow\.(?:confirm|alert|prompt)\s*\(/)
      }
      if (fullPath.endsWith('.css')) {
        expect(src.toLowerCase()).not.toContain('backdrop-filter')
      }
    }
  })

  it('hides #v5-c3-voice-btn when voiceTranscribeEnabled is false or browser capture unsupported, and shows when enabled', () => {
    const env = createVoiceTestEnv()
    state.activeProjectId = 'prj_voice_1'
    state.chatProjectId = 'prj_voice_1'
    state.activeProject = { id: 'prj_voice_1', title: 'Voice UI', status: 'in_progress' }
    state.me = { authenticated: true, voiceTranscribeEnabled: false }

    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
    })!

    expect(dock.c3Composer!.voiceDictation.el.classList.contains('hidden')).toBe(true)

    state.me = { authenticated: true, voiceTranscribeEnabled: true }
    dock.syncFromState()
    expect(dock.c3Composer!.voiceDictation.el.classList.contains('hidden')).toBe(false)
    expect(dock.c3Composer!.voiceBtnEl.id).toBe('v5-c3-voice-btn')

    // Browser without MediaRecorder hides cleanly
    vi.stubGlobal('window', { ...env.win, MediaRecorder: undefined })
    dock.syncFromState()
    expect(dock.c3Composer!.voiceDictation.el.classList.contains('hidden')).toBe(true)
    dock.destroy()
  })

  it('click-to-start -> live timer -> click-to-stop -> transcribing -> cursor-preserving insert, input event, focus & track.stop()', async () => {
    vi.useFakeTimers()
    const env = createVoiceTestEnv()
    state.activeProjectId = 'prj_voice_2'
    state.chatProjectId = 'prj_voice_2'
    state.activeProject = { id: 'prj_voice_2', title: 'Voice Flow', status: 'in_progress' }
    state.me = { authenticated: true, voiceTranscribeEnabled: true }

    let resolveAsr!: (v: { text: string }) => void
    const transcribeSpy = vi.fn(
      (_projectId: string, _blob: unknown, _opts: unknown) =>
        new Promise<{ text: string }>((resolve) => {
          resolveAsr = resolve
        }),
    )
    const inputChangeSpy = vi.fn()

    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      transcribeVoice: transcribeSpy,
    })!

    const inputEl = dock.c3Composer!.inputEl
    inputEl.addEventListener('input', inputChangeSpy)
    // Pre-existing draft text with cursor in the middle
    dock.c3Composer!.setValue('请补充指标说明')
    inputEl.setSelectionRange(3, 3)

    const voiceBtn = dock.c3Composer!.voiceBtnEl
    const cancelBtn = dock.c3Composer!.voiceDictation.cancelBtnEl

    // Click to start recording
    voiceBtn.dispatchEvent({ type: 'mousedown' })
    voiceBtn.click()
    await flushMicrotasks()

    expect(dock.c3Composer!.voiceDictation.getState()).toBe('recording')
    expect(voiceBtn.classList.contains('is-recording')).toBe(true)
    expect(cancelBtn.classList.contains('hidden')).toBe(false)

    // Advance 3 seconds -> live timer displays 0:03 / 1:00
    vi.advanceTimersByTime(3200)
    expect(voiceBtn.textContent).toContain('0:03 / 1:00')

    // Click to stop -> transcribing pill, MediaStream tracks guaranteed stopped
    voiceBtn.click()
    await flushMicrotasks()
    expect(env.tracks).toHaveLength(1)
    expect(env.tracks[0]!.stop).toHaveBeenCalledTimes(1)
    expect(dock.c3Composer!.voiceDictation.getState()).toBe('transcribing')
    expect(voiceBtn.classList.contains('is-transcribing')).toBe(true)
    expect(voiceBtn.textContent).toContain('转写中…')
    expect(transcribeSpy).toHaveBeenCalledTimes(1)
    expect(transcribeSpy.mock.calls[0]?.[0]).toBe('prj_voice_2')

    // Resolve transcription -> inserted cleanly at cursor position 3 preserving draft!
    resolveAsr({ text: '核心性能' })
    await flushMicrotasks()

    expect(dock.c3Composer!.voiceDictation.getState()).toBe('idle')
    expect(inputEl.value).toBe('请补充核心性能指标说明')
    expect(inputEl.selectionStart).toBe(7)
    expect(inputEl.focused).toBe(true)
    expect(inputChangeSpy).toHaveBeenCalled()
    dock.destroy()
  })

  it('supports inline cancel button, Esc key cancel without sending, 60s auto-stop, and <500ms short-tap guard', async () => {
    vi.useFakeTimers()
    const env = createVoiceTestEnv()
    state.activeProjectId = 'prj_voice_3'
    state.chatProjectId = 'prj_voice_3'
    state.activeProject = { id: 'prj_voice_3', title: 'Voice Controls', status: 'in_progress' }
    state.me = { authenticated: true, voiceTranscribeEnabled: true }

    const transcribeSpy = vi.fn().mockResolvedValue({ text: '自动停止内容' })
    const stopGenSpy = vi.fn()
    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      transcribeVoice: transcribeSpy,
      onStopGeneration: stopGenSpy,
    })!

    const voiceBtn = dock.c3Composer!.voiceBtnEl
    const cancelBtn = dock.c3Composer!.voiceDictation.cancelBtnEl

    // 1. Inline cancel button -> 0 transcribe calls + track stopped
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1500)
    cancelBtn.click()
    await flushMicrotasks()
    expect(dock.c3Composer!.voiceDictation.getState()).toBe('idle')
    expect(transcribeSpy).not.toHaveBeenCalled()
    expect(env.tracks[0]!.stop).toHaveBeenCalledTimes(1)

    // 2. Esc key while recording -> cancels recording cleanly without calling onStopGeneration
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1200)
    dock.c3Composer!.inputEl.dispatchEvent({ type: 'keydown', key: 'Escape' })
    await flushMicrotasks()
    expect(dock.c3Composer!.voiceDictation.getState()).toBe('idle')
    expect(transcribeSpy).not.toHaveBeenCalled()
    expect(stopGenSpy).not.toHaveBeenCalled()
    expect(env.tracks[1]!.stop).toHaveBeenCalledTimes(1)

    // 3. < 500ms short recording -> guarded, 0 API call, non-intrusive toast
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(250)
    voiceBtn.click()
    await flushMicrotasks()
    expect(transcribeSpy).not.toHaveBeenCalled()
    expect(env.tracks[2]!.stop).toHaveBeenCalledTimes(1)
    expect(dock.c3Composer!.voiceDictation.toastEl!.textContent).toContain('说话时间太短')

    // 4. 60s max auto-stop -> automatically submits transcription
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(MAX_DICTATION_DURATION_MS + 100)
    await flushMicrotasks()
    expect(transcribeSpy).toHaveBeenCalledTimes(1)
    expect(dock.c3Composer!.getValue()).toContain('自动停止内容')
    expect(env.tracks[3]!.stop).toHaveBeenCalledTimes(1)
    dock.destroy()
  })

  it('handles permission denied, empty speech, 402/429/503 errors with inline toasts without freezing composer, and preserves slash/Shift+Enter/Enter/Delete/Backspace', async () => {
    vi.useFakeTimers()
    const env = createVoiceTestEnv()
    const sent: string[] = []
    const transcribeSpy = vi.fn()
    const composer = createC3Composer({
      mountEl: env.composerMount,
      doc: env.doc,
      win: env.win,
      voiceEnabled: true,
      getVoiceProjectId: () => 'prj_voice_err',
      onTranscribeVoice: transcribeSpy,
      onSubmit: (v: string) => {
        sent.push(v)
      },
    })!

    const voiceBtn = composer.voiceBtnEl
    const toastEl = composer.voiceDictation.toastEl!

    // 1. Mic permission denied
    env.setGetUserMedia(async () => {
      const err = new Error('Permission denied')
      err.name = 'NotAllowedError'
      throw err
    })
    voiceBtn.click()
    await flushMicrotasks()
    expect(composer.voiceDictation.getState()).toBe('idle')
    expect(toastEl.classList.contains('hidden')).toBe(false)
    expect(toastEl.textContent).toContain('请允许浏览器访问麦克风')

    // Restore working mic
    env.setGetUserMedia(async () => {
      const track = { stop: vi.fn() }
      env.tracks.push(track)
      return { getTracks: () => [track] }
    })

    // 2. Empty speech -> inline toast
    transcribeSpy.mockResolvedValueOnce({ text: '   ' })
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1000)
    voiceBtn.click()
    await flushMicrotasks()
    expect(toastEl.textContent).toContain('未识别到清晰人声，请靠近麦克风重试')
    expect(composer.voiceDictation.getState()).toBe('idle')

    // 3. 402 quota error -> inline toast, composer unlocked
    transcribeSpy.mockRejectedValueOnce(
      Object.assign(new Error('当前账户余额不足，请充值后继续'), {
        status: 402,
        code: 'insufficient_credits_for_overage',
      }),
    )
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1000)
    voiceBtn.click()
    await flushMicrotasks()
    expect(toastEl.textContent).toContain('余额不足')
    expect(composer.inputEl.disabled).toBe(false)
    expect(composer.voiceDictation.getState()).toBe('idle')

    // 4. Error mapping helper covers 429 & 503 cleanly
    expect(mapVoiceDictationError({ status: 429, code: 'DAILY_QUOTA_EXCEEDED', message: '今日上限' })).toContain('今日上限')
    expect(mapVoiceDictationError({ status: 503, code: 'asr_not_configured' })).toContain('暂未开启')

    // 5. Pure cursor insertion helper + Enter / Shift+Enter / Backspace / Delete non-regression
    composer.setValue('hello world')
    composer.inputEl.setSelectionRange(5, 11)
    insertTextAtTextareaCursor(composer.inputEl, ' MOSS')
    expect(composer.inputEl.value).toBe('hello MOSS')

    // Shift+Enter does NOT submit
    composer.inputEl.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: true })
    expect(sent).toHaveLength(0)

    // Delete & Backspace do NOT get intercepted
    const delPrevent = vi.fn()
    composer.inputEl.dispatchEvent({ type: 'keydown', key: 'Delete', preventDefault: delPrevent })
    composer.inputEl.dispatchEvent({ type: 'keydown', key: 'Backspace', preventDefault: delPrevent })
    expect(delPrevent).not.toHaveBeenCalled()

    // Enter submits cleanly
    composer.inputEl.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false })
    expect(sent).toEqual(['hello MOSS'])

    composer.destroy()
  })

  it('prevents async MediaRecorder.onstop race on project switch and guards tone/disabled transitions mid-transcription (P1-2)', async () => {
    vi.useFakeTimers()
    const env = createVoiceTestEnv()

    class AsyncStopMediaRecorder {
      static isTypeSupported = (mime: string) => mime.startsWith('audio/webm')
      state: 'inactive' | 'recording' = 'inactive'
      mimeType: string
      ondataavailable: ((evt: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      onerror: ((evt: unknown) => void) | null = null
      constructor(_stream: unknown, opts?: { mimeType?: string }) {
        this.mimeType = opts?.mimeType || 'audio/webm'
      }
      start() {
        this.state = 'recording'
      }
      stop() {
        if (this.state === 'inactive') return
        this.state = 'inactive'
        // Real Chromium/Edge fires ondataavailable + onstop asynchronously
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob([new Uint8Array(640).fill(7)], { type: this.mimeType }) })
          this.onstop?.()
        }, 40)
      }
    }
    env.win.MediaRecorder = AsyncStopMediaRecorder as unknown as typeof env.win.MediaRecorder
    vi.stubGlobal('MediaRecorder', AsyncStopMediaRecorder)

    state.activeProjectId = 'prj_A'
    state.chatProjectId = 'prj_A'
    state.activeProject = { id: 'prj_A', title: 'Project A', status: 'in_progress' }
    state.me = { authenticated: true, voiceTranscribeEnabled: true }

    const transcribeSpy = vi.fn().mockResolvedValue({ text: '来自A项目的语音' })
    const dock = createV5StreamDock({
      doc: env.doc,
      win: env.win,
      storageOverride: env.storage,
      transcribeVoice: transcribeSpy,
    })!

    const voiceBtn = dock.c3Composer!.voiceBtnEl

    // 1. Record on Project A -> click Stop -> immediately switch to Project B BEFORE async onstop fires
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1200)
    voiceBtn.click() // stop() schedules async onstop in 40ms

    state.activeProjectId = 'prj_B'
    state.chatProjectId = 'prj_B'
    state.activeProject = { id: 'prj_B', title: 'Project B', status: 'in_progress' }
    dock.syncFromState()

    // Now async onstop fires 40ms later: MUST NOT transcribe, MUST NOT lock Project B into transcribing!
    vi.advanceTimersByTime(60)
    await flushMicrotasks()

    expect(transcribeSpy).not.toHaveBeenCalled()
    expect(dock.c3Composer!.voiceDictation.getState()).toBe('idle')
    expect(voiceBtn.dataset.voiceState).toBe('idle')
    expect(voiceBtn.disabled).toBe(false)
    expect(dock.c3Composer!.getValue()).toBe('')
    expect(env.tracks[0]!.stop).toHaveBeenCalledTimes(1)

    // 2. Switching C3 tone to 'feedback' mid-transcription aborts & NEVER mutates inputEl
    let resolveLate!: (v: { text: string }) => void
    transcribeSpy.mockImplementationOnce(
      () =>
        new Promise<{ text: string }>((resolve) => {
          resolveLate = resolve
        }),
    )
    voiceBtn.click()
    await flushMicrotasks()
    vi.advanceTimersByTime(1000)
    voiceBtn.click()
    vi.advanceTimersByTime(50)
    await flushMicrotasks()
    expect(dock.c3Composer!.voiceDictation.getState()).toBe('transcribing')

    dock.c3Composer!.setTone('feedback', { bannerText: '反馈模式' })
    expect(dock.c3Composer!.voiceDictation.getState()).toBe('idle')

    resolveLate({ text: '过期转写内容' })
    await flushMicrotasks()
    expect(dock.c3Composer!.getValue()).toBe('')

    dock.destroy()
  })
})

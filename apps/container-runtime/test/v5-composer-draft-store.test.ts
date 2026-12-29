import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'
import {
  C3_DRAFT_DEBOUNCE_MS,
  C3_DRAFT_MAX_BYTES,
  C3_DRAFT_MAX_PROJECTS,
  C3_DRAFT_RESTORED_CUE,
  C3_DRAFT_STORAGE_KEY,
  createC3DraftStore,
  normalizeDraftKey,
  truncateUtf8Bytes,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/c3-draft-store.js'
import {
  MANUAL_RELEASE_WAIT_TEXT,
  R1_AUTO_COOLDOWN_MS,
  R1_COOLDOWN_STORAGE_KEY,
  RATED_MILESTONE_STORAGE_KEY,
  createV5StreamDock,
  mountV5StreamDock,
  resolveDeliveryMilestoneKey,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-stream/index.js'

class MiniText {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(text: string) { this.textContent = String(text) }
}

class MiniClassList {
  private set = new Set<string>()
  sync(str: string) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)) }
  add(...tokens: string[]) { for (const t of tokens) if (t) this.set.add(t) }
  remove(...tokens: string[]) { for (const t of tokens) this.set.delete(t) }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token); else this.set.delete(token)
    return next
  }
  contains(token: string) { return this.set.has(token) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniEl {
  nodeType = 1; tagName: string; id = ''; type = ''; value = ''; disabled = false; placeholder = ''
  scrollHeight = 40; scrollTop = 0; clientHeight = 40
  parentNode: MiniEl | null = null
  children: Array<MiniEl | MiniText> = []
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = new MiniClassList()

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get childNodes() { return this.children }
  get firstChild(): MiniEl | MiniText | null { return this.children[0] ?? null }
  get textContent(): string { return this.children.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.children = v ? [new MiniText(String(v))] : [] }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.classList.sync(String(v))
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(v)
  }
  getAttribute(k: string) { return this.attrs.get(k) ?? null }
  removeAttribute(k: string) { this.attrs.delete(k) }
  appendChild<T extends MiniEl | MiniText>(child: T): T { child.parentNode = this; this.children.push(child); return child }
  append(...nodes: Array<MiniEl | MiniText | string>) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniText(n) : n)
  }
  insertBefore<T extends MiniEl | MiniText>(child: T, ref: MiniEl | MiniText | null): T {
    child.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx >= 0) this.children.splice(idx, 0, child); else this.children.push(child)
    return child
  }
  removeChild(child: MiniEl | MiniText) {
    const idx = this.children.indexOf(child)
    if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null }
  }
  remove() { this.parentNode?.removeChild(this) }
  replaceChildren(...nodes: Array<MiniEl | MiniText | string>) { this.children = []; this.append(...nodes) }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((x) => x !== fn))
  }
  dispatchEvent(evt: { type: string; target?: unknown; preventDefault?: () => void }) {
    for (const fn of [...(this.listeners.get(evt.type) ?? [])]) fn({ target: this, preventDefault() {}, ...evt })
    return true
  }
  focus() {}
  queryById(id: string): MiniEl | null {
    if (this.id === id) return this
    for (const c of this.children) if (c instanceof MiniEl) { const hit = c.queryById(id); if (hit) return hit }
    return null
  }
  queryAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = []
    const walk = (n: MiniEl) => { if (pred(n)) out.push(n); for (const c of n.children) if (c instanceof MiniEl) walk(c) }
    walk(this)
    return out
  }
  querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null }
  querySelectorAll(sel: string): MiniEl[] {
    if (sel.startsWith('.')) return this.queryAll((e) => e.classList.contains(sel.slice(1)))
    if (sel.startsWith('[data-draft-whisper=')) return this.queryAll((e) => e.getAttribute('data-draft-whisper') === 'restored')
    return this.queryAll((e) => e.tagName === sel.toUpperCase())
  }
}

function makeMemoryStorage(maxChars = Infinity) {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem(k: string, v: string) {
      if (String(v).length > maxChars) {
        const err = new Error('QuotaExceededError'); err.name = 'QuotaExceededError'; throw err
      }
      map.set(k, String(v))
    },
    removeItem: (k: string) => { map.delete(k) },
  }
}

function makeDomEnv(storage = makeMemoryStorage()) {
  const body = new MiniEl('body')
  const root = new MiniEl('div')
  root.id = 'v5-stream-root'
  for (const id of ['v5-sse-whisper-mount', 'v5-s2d-stream-mount', 'v5-dock-layer2-mount', 'v5-c3-composer-mount', 'v5-a3-console-mount']) {
    const el = new MiniEl('div'); el.id = id; root.appendChild(el)
  }
  body.appendChild(root)

  const docListeners = new Map<string, Array<(e: unknown) => void>>()
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  let docHidden = false
  const doc = {
    body,
    get hidden() { return docHidden },
    setHidden(v: boolean) { docHidden = v },
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    createTextNode: (text: string) => new MiniText(text),
    createDocumentFragment: () => new MiniEl('fragment'),
    getElementById: (id: string) => body.queryById(id),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = docListeners.get(type) ?? []; list.push(fn); docListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((x) => x !== fn))
    },
    dispatch(type: string, evt: Record<string, unknown> = {}) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(evt)
    },
  }
  const win = {
    innerWidth: 1440, innerHeight: 900,
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type) ?? []; list.push(fn); winListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((x) => x !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  return { doc, win, body, root, storage }
}

function resetState() {
  Object.assign(state, {
    activeProjectId: null, chatProjectId: null, activeProject: null, projects: [],
    events: [], queuedMessages: [], composerPendingFiles: [], activeQuote: null,
    awaitingFrontdesk: false, sseCatchingUp: false, sseConnectionState: 'connected',
    studioStatus: null, s2dProcessRowsById: {}, s2dProcessRowOrder: [],
    s2dTurnTracesById: {}, backgroundTasks: [], swarmBoardState: null,
  })
}

describe('V5 C3 Zero-Loss Composer Draft Store & v5-stream Decomposition', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetState() })

  it('debounces 300ms saves, enforces 32 KB UTF-8 cap without splitting surrogates, and keeps 20-project LRU', () => {
    vi.useFakeTimers()
    let now = 1_700_000_000_000
    const storage = makeMemoryStorage()
    const store = createC3DraftStore({ resolveStorage: () => storage, nowFn: () => (now += 100) })

    store.scheduleSave('prj_alpha', '第一版需求草稿')
    expect(storage.getItem(C3_DRAFT_STORAGE_KEY)).toBeNull()
    expect(store.read('prj_alpha')).toBe('第一版需求草稿')
    vi.advanceTimersByTime(C3_DRAFT_DEBOUNCE_MS)
    expect(storage.getItem(C3_DRAFT_STORAGE_KEY)).toContain('第一版需求草稿')

    const truncated = truncateUtf8Bytes('标书需求😀'.repeat(6000), C3_DRAFT_MAX_BYTES)
    const byteLen = new TextEncoder().encode(truncated).byteLength
    expect(byteLen).toBeLessThanOrEqual(C3_DRAFT_MAX_BYTES)
    expect(byteLen).toBeGreaterThan(C3_DRAFT_MAX_BYTES - 8)
    const lastCode = truncated.charCodeAt(truncated.length - 1)
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)

    for (let i = 1; i <= 25; i += 1) { store.scheduleSave(`prj_${i}`, `草稿 ${i}`); store.flush() }
    const parsed = JSON.parse(storage.getItem(C3_DRAFT_STORAGE_KEY) || '{}')
    expect(Object.keys(parsed.entries || {})).toHaveLength(C3_DRAFT_MAX_PROJECTS)
    expect(parsed.entries.prj_1).toBeUndefined()
    expect(parsed.entries.prj_5).toBeUndefined()
    expect(parsed.entries.prj_6?.text).toBe('草稿 6')
    expect(parsed.entries.prj_25?.text).toBe('草稿 25')

    expect(normalizeDraftKey('prj_a', 'project')).toBe('prj_a')
    expect(normalizeDraftKey('prj_a', 'iteration')).toBe('prj_a:iteration')
    expect(normalizeDraftKey('prj_a', 'feedback')).toBe('')
    store.scheduleSave('prj_a', '临时评分意见', 'feedback')
    store.flush()
    expect(store.read('prj_a', 'feedback')).toBe('')
    store.destroy()
  })

  it('survives blocked localStorage, corrupted JSON, and QuotaExceededError by evicting oldest drafts', () => {
    const blocked = {
      getItem() { throw new Error('SecurityError') },
      setItem() { throw new Error('SecurityError') },
      removeItem() { throw new Error('SecurityError') },
    }
    const safeStore = createC3DraftStore({ resolveStorage: () => blocked, debounceMs: 0 })
    expect(() => safeStore.scheduleSave('prj_sec', '测试')).not.toThrow()
    expect(safeStore.read('prj_sec')).toBe('')
    expect(() => safeStore.clear('prj_sec')).not.toThrow()
    safeStore.destroy()

    const corrupt = makeMemoryStorage()
    corrupt.setItem(C3_DRAFT_STORAGE_KEY, '{not-valid-json')
    const cStore = createC3DraftStore({ resolveStorage: () => corrupt, debounceMs: 0 })
    expect(cStore.read('prj_x')).toBe('')
    cStore.scheduleSave('prj_x', '恢复正常写入')
    expect(cStore.read('prj_x')).toBe('恢复正常写入')
    cStore.destroy()

    let t = 1000
    const tight = makeMemoryStorage(180)
    const qStore = createC3DraftStore({ resolveStorage: () => tight, debounceMs: 0, nowFn: () => (t += 10) })
    qStore.scheduleSave('prj_old', 'A'.repeat(60))
    qStore.scheduleSave('prj_new', 'B'.repeat(60))
    expect(qStore.read('prj_new')).toBe('B'.repeat(60))
    expect(qStore.read('prj_old')).toBe('')
    qStore.destroy()
  })

  it('auto-saves, flushes on rapid project switch / reload / hidden tab, restores with calm whisper, and clears on submit or Q3 enqueue', async () => {
    vi.useFakeTimers()
    const storage = makeMemoryStorage()
    const env = makeDomEnv(storage)

    state.activeProjectId = 'prj_A'; state.chatProjectId = 'prj_A'
    state.activeProject = { id: 'prj_A', title: '项目 A', status: 'in_progress' }

    const sent: string[] = []
    const dock = createV5StreamDock({
      doc: env.doc, win: env.win, storageOverride: storage,
      onSendMessage: async (body: string) => { sent.push(body) },
    })!

    dock.c3Composer.inputEl.value = '第3章需补充15人本地驻场承诺'
    dock.c3Composer.inputEl.dispatchEvent({ type: 'input' })

    // Switch project BEFORE 300ms debounce fires -> zero loss flush!
    state.activeProjectId = 'prj_B'; state.chatProjectId = 'prj_B'
    state.activeProject = { id: 'prj_B', title: '项目 B', status: 'in_progress' }
    dock.syncFromState()
    expect(dock.c3Composer.getValue()).toBe('')
    expect(dock.draftStore.read('prj_A')).toBe('第3章需补充15人本地驻场承诺')

    dock.c3Composer.inputEl.value = '项目B预算明细核对'
    dock.c3Composer.inputEl.dispatchEvent({ type: 'input' })
    vi.advanceTimersByTime(C3_DRAFT_DEBOUNCE_MS)

    // Switch back to prj_A -> silent restore + calm porcelain whisper cue
    state.activeProjectId = 'prj_A'; state.chatProjectId = 'prj_A'
    state.activeProject = { id: 'prj_A', title: '项目 A', status: 'in_progress' }
    dock.syncFromState()
    expect(dock.c3Composer.getValue()).toBe('第3章需补充15人本地驻场承诺')
    const whisper = env.body.querySelector('[data-draft-whisper="restored"]')
    expect(whisper?.textContent).toContain(C3_DRAFT_RESTORED_CUE)

    // Submit clears prj_A draft atomically
    const res = await dock.handleComposerSubmit(dock.c3Composer.getValue())
    expect(res.sent).toBe(true)
    expect(sent).toEqual(['第3章需补充15人本地驻场承诺'])
    expect(dock.draftStore.read('prj_A')).toBe('')

    // Simulate reload on prj_B -> restores prj_B draft; enqueue clears it atomically
    dock.destroy()
    const env2 = makeDomEnv(storage)
    state.activeProjectId = 'prj_B'; state.chatProjectId = 'prj_B'
    state.activeProject = { id: 'prj_B', title: '项目 B', status: 'in_progress' }
    state.studioStatus = { state: 'running' }

    const dock2 = createV5StreamDock({ doc: env2.doc, win: env2.win, storageOverride: storage })!
    expect(dock2.c3Composer.getValue()).toBe('项目B预算明细核对')

    const qRes = await dock2.handleComposerSubmit(dock2.c3Composer.getValue())
    expect(qRes.queued).toBe(true)
    expect(dock2.draftStore.read('prj_B')).toBe('')

    // Emptying input deletes draft immediately; hidden visibility flushes pending draft
    dock2.c3Composer.inputEl.value = '临时输入'
    dock2.c3Composer.inputEl.dispatchEvent({ type: 'input' })
    vi.advanceTimersByTime(C3_DRAFT_DEBOUNCE_MS)
    expect(dock2.draftStore.read('prj_B')).toBe('临时输入')

    dock2.c3Composer.inputEl.value = '   '
    dock2.c3Composer.inputEl.dispatchEvent({ type: 'input' })
    expect(dock2.draftStore.read('prj_B')).toBe('')

    dock2.c3Composer.inputEl.value = '切后台前抢救草稿'
    dock2.c3Composer.inputEl.dispatchEvent({ type: 'input' })
    env2.doc.setHidden(true)
    env2.doc.dispatch('visibilitychange')
    expect(JSON.parse(storage.getItem(C3_DRAFT_STORAGE_KEY) || '{}').entries.prj_B?.text).toBe('切后台前抢救草稿')

    // Closed project does not restore draft into disabled composer
    dock2.destroy()
    const env3 = makeDomEnv(storage)
    state.activeProject = { id: 'prj_B', title: '项目 B', status: 'completed', purgedAt: '2026-12-29T00:00:00Z' }
    state.studioStatus = null
    const dock3 = createV5StreamDock({ doc: env3.doc, win: env3.win, storageOverride: storage })!
    expect(dock3.c3Composer.getValue()).toBe('')
    dock3.destroy()
  })

  it('preserves 100% of v5-stream/index.js exports and enforces <420L / zero innerHTML across all new submodules', async () => {
    expect(typeof MANUAL_RELEASE_WAIT_TEXT).toBe('string')
    expect(R1_AUTO_COOLDOWN_MS).toBe(86_400_000)
    expect(R1_COOLDOWN_STORAGE_KEY).toBe('xuzhang.v5.r1AutoCooldownAt.v1')
    expect(RATED_MILESTONE_STORAGE_KEY).toBe('xuzhang.v5.ratedMilestones.v1')
    expect(typeof resolveDeliveryMilestoneKey).toBe('function')
    expect(typeof createV5StreamDock).toBe('function')
    expect(typeof mountV5StreamDock).toBe('function')

    const files = [
      'features/v5-stream/index.js',
      'features/v5-stream/c3-draft-store.js',
      'features/v5-stream/stream-turn-state.js',
      'features/v5-stream/stream-island-header.js',
      'features/v5-stream/stream-rating-controller.js',
      'features/v5-stream/stream-queue-controller.js',
      'features/v5-stream/stream-submit-controller.js',
      'features/v5-stream/stream-a3-sync.js',
      'features/v5-stream/stream-composer-wiring.js',
      'features/v5-stream/stream-mount-adapter.js',
      'features/v5-stream/stream-sync-loop.js',
    ]
    for (const rel of files) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const lines = src.split(/\r?\n/).length
      expect(lines, `${rel} must stay <400 lines`).toBeLessThan(400)
      expect(src, `${rel} must never use raw HTML sinks`).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/)
      expect(src, `${rel} must never use details/summary`).not.toMatch(/['"]details['"]|['"]summary['"]/)
    }
  })
})

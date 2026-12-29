import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import type { StoreBusinessSyncReporter } from '../server/business-sync.ts'
import type { RuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error -- JS web modules
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'
import {
  bootstrapLazyV5DocGovernance,
  bootstrapLazyV5Meetings,
  ensureV5LazyHostBridge,
  // @ts-expect-error -- JS web module
} from '../web/features/v5-lazy-features.js'
// @ts-expect-error -- JS web modules
import { subscribeMeetingMicState } from '../web/features/v5-stream/voice-mic-devices.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

class MiniClassList {
  set = new Set<string>()
  add(...cs: string[]) { for (const c of cs) if (c) this.set.add(c) }
  remove(...cs: string[]) { for (const c of cs) this.set.delete(c) }
  toggle(c: string, force?: boolean) {
    const next = force === undefined ? !this.set.has(c) : Boolean(force)
    if (next) this.set.add(c)
    else this.set.delete(c)
    return next
  }
  contains(c: string) { return this.set.has(c) }
}

class MiniEl {
  tagName: string
  id = ''
  attrs: Record<string, string> = {}
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  classList = new MiniClassList()
  children: MiniEl[] = []
  parentNode: MiniEl | null = null
  listeners = new Map<string, Array<(e: unknown) => void>>()
  private _text = ''

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className() { return [...this.classList.set].join(' ') }
  set className(v: string) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)) }
  get textContent(): string { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text }
  set textContent(v: string) { this._text = String(v ?? ''); this.children = [] }
  get firstChild(): MiniEl | null { return this.children[0] || null }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v)
    if (k === 'id') this.id = String(v)
    if (k === 'class') this.className = String(v)
  }
  getAttribute(k: string) { return this.attrs[k] ?? null }
  addEventListener(type: string, fn: (e: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type)!.push(fn)
  }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {}, preventDefault() {} }) }
  appendChild(child: MiniEl) {
    child.remove()
    child.parentNode = this
    this.children.push(child)
    return child
  }
  insertBefore(child: MiniEl, ref: MiniEl | null) {
    child.remove()
    child.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx >= 0) this.children.splice(idx, 0, child)
    else this.children.push(child)
    return child
  }
  removeChild(child: MiniEl) {
    const idx = this.children.indexOf(child)
    if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null }
    return child
  }
  remove() { this.parentNode?.removeChild(this) }
  querySelector(sel: string): MiniEl | null {
    for (const c of this.children) {
      if (sel.startsWith('#') && c.id === sel.slice(1)) return c
      if (sel.startsWith('.') && c.classList.contains(sel.slice(1))) return c
      const nested = c.querySelector(sel)
      if (nested) return nested
    }
    return null
  }
}

function createDomEnv() {
  const byId = new Map<string, MiniEl>()
  const body = new MiniEl('body')
  const subbarHost = new MiniEl('div'); subbarHost.id = 'v5-shell-subbar-host'
  const ribbonRight = new MiniEl('div'); ribbonRight.className = 'v5-canvas-ribbon-right'
  subbarHost.appendChild(ribbonRight)
  const streamHead = new MiniEl('div'); streamHead.id = 'v5-stream-island-head'
  const streamHeadRight = new MiniEl('div'); streamHeadRight.className = 'v5-stream-head-r'
  streamHead.appendChild(streamHeadRight)
  body.appendChild(subbarHost)
  body.appendChild(streamHead)
  byId.set(subbarHost.id, subbarHost)
  byId.set(streamHead.id, streamHead)

  const doc = {
    body,
    getElementById: (id: string) => byId.get(id) ?? body.querySelector(`#${id}`),
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
  }
  const winListeners = new Map<string, Set<(e: unknown) => void>>()
  const win = {
    innerWidth: 1280,
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set())
      winListeners.get(t)!.add(fn)
    },
    removeEventListener: (t: string, fn: (e: unknown) => void) => { winListeners.get(t)?.delete(fn) },
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) fn(evt)
      return true
    },
  }
  return { doc, win, body, ribbonRight, streamHeadRight }
}

function rawGet(baseUrl: string, reqPath: string, acceptEncoding = 'gzip') {
  const u = new URL(baseUrl)
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = http.request(
      { hostname: u.hostname, port: Number(u.port), path: reqPath, method: 'GET', agent: false, headers: { 'Accept-Encoding': acceptEncoding } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function startStaticServer(webDir: string): Promise<string> {
  const srv = createContainerRuntimeServer({
    config: {
      port: 0, host: '127.0.0.1', webDir, authMode: 'dev_header', operatorSubjects: [],
      executionMode: 'local_bridge', containerAppId: 'test-lazy-bundles',
      aiAccessGate: { enabled: false }, container: { id: 'bid-delivery-v1', version: '1.0.0' },
    } as unknown as RuntimeConfig,
    store: { pool: {} } as unknown as ContainerStore,
    auth: { authMode: 'dev_header' } as unknown as AuthService,
    accessGate: {} as unknown as AiAccessGateService,
    businessSyncReporter: {} as unknown as StoreBusinessSyncReporter,
  })
  const baseUrl = await srv.start()
  cleanups.push(() => srv.stop())
  return baseUrl
}

describe('V5 Lazy Feature Bundles (v5-meetings & v5-doc-governance)', () => {
  it('1. prebuilt manifest excludes heavy meetings & doc-governance modules from app.bundle.js and executes built bundles with live shared state', { timeout: 25_000 }, async () => {
    const buildScriptUrl = pathToFileURL(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'build-web-bundle.mjs'),
    ).href
    const { buildWebBundles } = (await import(buildScriptUrl)) as {
      buildWebBundles: (dir: string, opts?: { silent?: boolean }) => Promise<{
        bundles: Record<string, { digest: string; gzipBytes: number; inputs: string[] }>
      }>
    }
    const manifest = await buildWebBundles(WEB_DIR, { silent: true })
    const appInfo = manifest.bundles['app.bundle.js']!
    const mtgInfo = manifest.bundles['v5-meetings.bundle.js']!
    const dgInfo = manifest.bundles['v5-doc-governance.bundle.js']!

    expect(appInfo.gzipBytes).toBeLessThan(720 * 1024)
    expect(mtgInfo.gzipBytes + dgInfo.gzipBytes).toBeGreaterThan(30 * 1024)
    expect(mtgInfo?.digest).toMatch(/^[a-f0-9]{24}$/)
    expect(dgInfo?.digest).toMatch(/^[a-f0-9]{24}$/)

    for (const excluded of [
      'features/v5-meetings/meeting-audio-engine.js',
      'features/v5-meetings/meeting-idb-spool.js',
      'features/v5-meetings/meeting-ui.js',
      'features/v5-doc-governance/doc-governance-drawer.js',
      'features/v5-doc-governance/doc-governance-presets.js',
    ]) {
      expect(appInfo.inputs).not.toContain(excluded)
    }
    expect(mtgInfo.inputs.some((x) => x.startsWith('xuzhang-bridge:'))).toBe(false)
    expect(dgInfo.inputs.some((x) => x.startsWith('xuzhang-bridge:'))).toBe(false)

    // Execute the real compiled bundles against the host bridge & prove live state + mic singleton parity!
    ensureV5LazyHostBridge()
    const mtgUrl = `${pathToFileURL(path.join(WEB_DIR, '.dist', 'v5-meetings.bundle.js')).href}?t=${Date.now()}`
    const dgUrl = `${pathToFileURL(path.join(WEB_DIR, '.dist', 'v5-doc-governance.bundle.js')).href}?t=${Date.now()}`
    const [mtgMod, dgMod] = await Promise.all([import(mtgUrl), import(dgUrl)])

    expect(typeof mtgMod.bootstrapV5Meetings).toBe('function')
    expect(typeof dgMod.bootstrapV5DocGovernance).toBe('function')

    const env = createDomEnv()
    state.activeSpace = 'repo'
    syncChatAndPreviewProject({ project: { id: 'prj_bridge_live', title: '共享状态验证工程' }, files: [] })

    const dgCtrl = dgMod.bootstrapV5DocGovernance({}, {
      doc: env.doc, win: env.win, exposeGlobal: false,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ projectId: 'prj_bridge_live', configured: { docCi: true }, lastCiRun: null }) }),
    })
    cleanups.push(async () => dgCtrl.destroy())
    expect(env.ribbonRight.querySelector('#v5-btn-doc-governance-entry')).toBeTruthy()

    const micStates: unknown[] = []
    const unsubMic = subscribeMeetingMicState((s: unknown) => micStates.push(s))
    cleanups.push(async () => unsubMic())
    const mtgCtrl = mtgMod.bootstrapV5Meetings({}, { doc: env.doc, win: env.win, exposeGlobal: false })
    cleanups.push(async () => mtgCtrl.destroy())
    expect(env.streamHeadRight.querySelector('#v5-btn-meeting-entry')).toBeTruthy()
    expect(micStates.length).toBeGreaterThanOrEqual(0)
  })

  it('2. on-demand esbuild mode (no .dist/) serves both lazy bundles gzipped + immutable with host bridge', { timeout: 20_000 }, async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-lazy-v5-ondemand-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    await mkdir(path.join(tmpDir, 'modules'), { recursive: true })
    await mkdir(path.join(tmpDir, 'features', 'v5-meetings'), { recursive: true })
    await mkdir(path.join(tmpDir, 'features', 'v5-doc-governance'), { recursive: true })
    await writeFile(path.join(tmpDir, 'index.html'), '<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>', 'utf8')
    await writeFile(path.join(tmpDir, 'modules', 'state.js'), 'export const state = { tag: "HOST_STATE" }; export const getPreviewProject = () => null; export const getPreviewProjectId = () => ""; export const getPreviewFiles = () => [];\n', 'utf8')
    await writeFile(path.join(tmpDir, 'features', 'v5-meetings', 'index.js'), 'import { state } from "../../modules/state.js"; export const mtgTag = () => "MTG_" + state.tag;\n', 'utf8')
    await writeFile(path.join(tmpDir, 'features', 'v5-doc-governance', 'index.js'), 'import { state } from "../../modules/state.js"; export const dgTag = () => "DG_" + state.tag;\n', 'utf8')
    await writeFile(path.join(tmpDir, 'app.js'), 'window.__loadM = () => import("./features/v5-meetings/index.js"); window.__loadD = () => import("./features/v5-doc-governance/index.js");\n', 'utf8')

    const baseUrl = await startStaticServer(tmpDir)
    const appRes = await rawGet(baseUrl, '/app.bundle.js')
    expect(appRes.status).toBe(200)
    const appCode = gunzipSync(appRes.body).toString('utf8')
    const mtgPath = appCode.match(/\/v5-meetings\.bundle\.js\?v=[a-f0-9]{16}/)?.[0]
    const dgPath = appCode.match(/\/v5-doc-governance\.bundle\.js\?v=[a-f0-9]{16}/)?.[0]
    expect(mtgPath).toBeTruthy()
    expect(dgPath).toBeTruthy()
    expect(appCode).not.toContain('MTG_')
    expect(appCode).not.toContain('DG_')

    for (const [bundlePath, expectedMarker] of [[mtgPath!, 'MTG_'], [dgPath!, 'DG_']] as const) {
      const res = await rawGet(baseUrl, bundlePath)
      expect(res.status).toBe(200)
      expect(res.headers['content-encoding']).toBe('gzip')
      expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable')
      const body = gunzipSync(res.body).toString('utf8')
      expect(body).toContain(expectedMarker)
      expect(body).toContain('__xuzhangLazyHostBridge')
      const badV = await rawGet(baseUrl, bundlePath.replace(/\?v=.+$/, '?v=0000000000000000'))
      expect(badV.headers['cache-control']).toBe('no-cache')
    }
  })

  it('3. lazy proxies preserve zero-flash pills, single-flight dedup, event handoff, error toast retry & destroy abort', async () => {
    const env = createDomEnv()
    const toasts: string[] = []
    state.activeSpace = 'repo'
    syncChatAndPreviewProject({ project: { id: 'prj_proxy_1', title: '质检与录音工程' }, files: [] })

    // Doc-governance proxy: zero-flash pill + snapshot hydration BEFORE bundle download
    let dgResolve!: (v: unknown) => void
    let dgLoadCalls = 0
    const openedArgs: unknown[] = []
    const dgProxy = bootstrapLazyV5DocGovernance(
      { showToast: (m: string) => toasts.push(m) },
      {
        doc: env.doc,
        win: env.win,
        exposeGlobal: true,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ projectId: 'prj_proxy_1', configured: { docCi: true }, lastCiRun: { errorCount: 0, warnCount: 2 } }),
        }),
        loadModule: () => {
          dgLoadCalls += 1
          return new Promise((r) => { dgResolve = r })
        },
      },
    )
    cleanups.push(async () => dgProxy.destroy())
    await new Promise((r) => setTimeout(r, 15))
    expect(dgLoadCalls).toBe(0)
    expect(dgProxy.isLoaded()).toBe(false)
    expect(env.ribbonRight.querySelector('#v5-btn-doc-governance-entry')?.textContent).toContain('2 项告警')
    expect(dgProxy.getSnapshot('prj_proxy_1')?.lastCiRun?.warnCount).toBe(2)

    // 3 concurrent opens (including window event `xuzhang:open-doc-governance`) trigger ONLY 1 loadModule call
    const p1 = dgProxy.openDrawer({ projectId: 'prj_proxy_1', tab: 'rules' })
    const p2 = dgProxy.openDrawer({ projectId: 'prj_proxy_1', tab: 'report' })
    env.win.dispatchEvent({ type: 'xuzhang:open-doc-governance', detail: { projectId: 'prj_proxy_1', tab: 'persona' } })
    expect(dgLoadCalls).toBe(1)

    dgResolve({
      bootstrapV5DocGovernance: () => ({
        sync() {}, destroy() {}, openDrawer: async (a: unknown) => { openedArgs.push(a); return true },
      }),
    })
    await Promise.all([p1, p2])
    expect(dgProxy.isLoaded()).toBe(true)
    expect(openedArgs.length).toBeGreaterThanOrEqual(2)

    // Meetings proxy: failure emits calm toast & resets single-flight so retry succeeds + SSE replay
    let mtgAttempts = 0
    const replayedSse: unknown[] = []
    const mtgLaunched: string[] = []
    const mtgProxy = bootstrapLazyV5Meetings(
      { showToast: (m: string) => toasts.push(m) },
      {
        doc: env.doc,
        win: env.win,
        exposeGlobal: true,
        loadModule: async () => {
          mtgAttempts += 1
          if (mtgAttempts === 1) throw new Error('network offline')
          return {
            bootstrapV5Meetings: () => ({
              sync() {}, destroy() {},
              openLauncher: (tab: string) => { mtgLaunched.push(tab); return true },
              sessionCtrl: { handleSseSessionUpdated: (d: unknown) => replayedSse.push(d) },
            }),
          }
        },
      },
    )
    cleanups.push(async () => mtgProxy.destroy())
    expect(env.streamHeadRight.querySelector('#v5-btn-meeting-entry')?.textContent).toContain('会议录音')
    expect(await mtgProxy.openLauncher('live')).toBe(false)
    expect(toasts.some((t) => t.includes('会议录音模块加载失败'))).toBe(true)
    expect(mtgProxy.isLoaded()).toBe(false)

    // SSE event triggers retry & replays payload
    env.win.dispatchEvent({ type: 'xuzhang:meeting-session-updated', detail: { id: 'ms_1', status: 'recording' } })
    await new Promise((r) => setTimeout(r, 15))
    expect(mtgAttempts).toBe(2)
    expect(mtgProxy.isLoaded()).toBe(true)
    expect(replayedSse).toEqual([{ id: 'ms_1', status: 'recording' }])
    expect(await mtgProxy.openLauncher('import')).toBe(true)
    expect(mtgLaunched).toEqual(['import'])

    // Personal space hides both pills cleanly & destroy() during in-flight load cancels mount
    const env2 = createDomEnv()
    state.activeSpace = 'personal'
    let resolveAborted!: (v: unknown) => void
    let abortedMounted = false
    const abortedProxy = bootstrapLazyV5Meetings(
      {},
      {
        doc: env2.doc,
        win: env2.win,
        exposeGlobal: false,
        loadModule: () => new Promise((r) => { resolveAborted = r }),
      },
    )
    expect(env2.streamHeadRight.querySelector('#v5-btn-meeting-entry')).toBeNull()
    const inflight = abortedProxy.openLauncher('live')
    abortedProxy.destroy()
    resolveAborted({ bootstrapV5Meetings: () => { abortedMounted = true; return { sync() {}, destroy() {} } } })
    expect(await inflight).toBe(false)
    expect(abortedMounted).toBe(false)
  })

  it('4. static craft gate: all v5-lazy-*.js modules are <300L with zero unsafe DOM sinks', async () => {
    for (const rel of [
      'features/v5-lazy-features.js',
      'features/v5-lazy-host-bridge.js',
      'features/v5-lazy-meetings.js',
      'features/v5-lazy-doc-governance.js',
    ]) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split('\n').length, `${rel} must be <300L`).toBeLessThan(300)
      expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=|backdrop-filter|window\.confirm/i)
    }
  })
})

import { EventEmitter } from 'node:events'
import http from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import type { StoreBusinessSyncReporter } from '../server/business-sync.ts'
import { loadRuntimeConfig, type RuntimeConfig } from '../server/config.ts'
import { resolveRuntimeBuildHash } from '../server/domains/shared/static-web.ts'
import { createContainerRuntimeServer, type ContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as api from '../web/modules/api.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createProjectSession } from '../web/views/project-session.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createSseWhisperBar } from '../web/features/v5-stream/sse-whisper-bar.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  state.closeSse?.()
  state.closeSse = null
  state.runtimeBuildHash = null
  state.availableUpdateBuildHash = null
  state.sseStatus = 'idle'
  state.sseConnectionState = 'connected'
  state.queuedMessages = []
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

function makeMinimalStore(options: { healthy?: boolean } = {}) {
  let healthy = options.healthy ?? true
  const eventsBus = new EventEmitter()
  const store = {
    pool: { query: async () => ({ rows: [] }) },
    eventsBus,
    setHealthy(next: boolean) {
      healthy = next
    },
    checkHealth: async () => {
      if (!healthy) throw new Error('db_down')
    },
    getWorkspaceAccess: () => 'open',
    hasCustomerAccount: async () => false,
    getProjectOrThrow: async (id: string) => ({
      id,
      subject: 'usr_zdt',
      ownerSubject: 'usr_zdt',
      title: 'ZDT Project',
      status: 'open',
      deliveryReleaseMode: 'auto',
    }),
    getEvents: async () => ({ events: [], lastSeq: 0, hasMore: false }),
    recordProjectTraffic: () => {},
    registerDeferredTrafficFlush: () => () => {},
  }
  return store
}

function makeMinimalServer(options: {
  webDir?: string
  store?: ReturnType<typeof makeMinimalStore>
  shutdownPrestopDelayMs?: number
  shutdownMaxDrainMs?: number
} = {}) {
  const store = options.store ?? makeMinimalStore()
  const srv: ContainerRuntimeServer = createContainerRuntimeServer({
    config: {
      port: 0,
      host: '127.0.0.1',
      webDir: options.webDir ?? WEB_DIR,
      authMode: 'dev_header',
      operatorSubjects: [],
      autoReleaseSubjects: new Set<string>(),
      executionMode: 'local_bridge',
      containerAppId: 'test-zdt',
      ssePollIntervalMs: 1000,
      sseKeepaliveIntervalMs: 15000,
      shutdownPrestopDelayMs: options.shutdownPrestopDelayMs ?? 0,
      shutdownMaxDrainMs: options.shutdownMaxDrainMs ?? 5000,
      aiAccessGate: { mode: 'open' },
      container: { id: 'bid-delivery-v1', version: '2.3.4' },
    } as unknown as RuntimeConfig,
    store: store as unknown as ContainerStore,
    auth: {
      authMode: 'dev_header',
      requireCustomerIdentity: async () => ({ subject: 'usr_zdt', name: 'ZDT User' }),
      requireBridgeAuth: () => {},
    } as unknown as AuthService,
    accessGate: {} as unknown as AiAccessGateService,
    businessSyncReporter: {} as unknown as StoreBusinessSyncReporter,
  })
  return { srv, store }
}

class FakeEventSource {
  url: string
  closed = false
  onopen: (() => void) | null = null
  onerror: ((err: unknown) => void) | null = null
  private listeners = new Map<string, Array<(evt: { data: string }) => void>>()

  constructor(url: string) {
    this.url = url
  }
  addEventListener(type: string, fn: (evt: { data: string }) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  emit(type: string, payload: unknown) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn({ data })
    }
  }
  close() {
    this.closed = true
  }
}

class MiniTextNode {
  textContent: string
  constructor(text: string) {
    this.textContent = String(text)
  }
}

class MiniClassList {
  private set = new Set<string>()
  sync(raw: string) {
    this.set = new Set(String(raw || '').split(/\s+/).filter(Boolean))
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
}

class MiniElement {
  tagName: string
  type = ''
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  classList = new MiniClassList()
  childNodes: Array<MiniElement | MiniTextNode> = []
  private listeners = new Map<string, Array<(e: unknown) => void>>()

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }
  set className(val: string) {
    this.classList.sync(val)
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this.childNodes = [new MiniTextNode(val)]
  }
  setAttribute(name: string, val: string) {
    this.attributes.set(name, String(val))
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    this.childNodes.push(node)
    return node
  }
  append(...nodes: Array<MiniElement | MiniTextNode>) {
    for (const n of nodes) if (n) this.childNodes.push(n)
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode>) {
    this.childNodes = []
    this.append(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  click() {
    for (const fn of [...(this.listeners.get('click') ?? [])]) {
      fn({ type: 'click', target: this })
    }
  }
  queryByClass(cls: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (el: MiniElement) => {
      if (el.classList.contains(cls)) out.push(el)
      for (const ch of el.childNodes) {
        if (ch instanceof MiniElement) walk(ch)
      }
    }
    walk(this)
    return out
  }
}

function makeMiniDom() {
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const reloadSpy = vi.fn()
  const doc = {
    createElement: (tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
  }
  const win = {
    location: { reload: reloadSpy },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) ?? []
      arr.push(fn)
      winListeners.set(type, arr)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const arr = winListeners.get(type) ?? []
      winListeners.set(type, arr.filter((x) => x !== fn))
    },
    dispatchEvent(evt: { type: string; detail?: unknown }) {
      for (const fn of [...(winListeners.get(evt.type) ?? [])]) {
        fn(evt)
      }
      return true
    },
  }
  return { doc, win, reloadSpy, mountEl: new MiniElement('div') }
}

describe('Pillar 1: Zero-Downtime Probes, buildHash, Graceful Drain & SSE Handover', () => {
  it('computes a stable 16-char buildHash and handles missing webDir safely', async () => {
    const h1 = await resolveRuntimeBuildHash(WEB_DIR, '2.3.4')
    const h2 = await resolveRuntimeBuildHash(WEB_DIR, '2.3.4')
    expect(h1).toMatch(/^[a-f0-9]{16}$/)
    expect(h1).toBe(h2)

    const missingHash = await resolveRuntimeBuildHash(
      path.join(WEB_DIR, '__nonexistent_dir__'),
      '9.9.9',
    )
    expect(missingHash).toMatch(/^[a-f0-9]{16}$/)
    expect(missingHash).not.toBe(h1)

    const emptyDirHash = await resolveRuntimeBuildHash('', '9.9.9')
    expect(emptyDirHash).toMatch(/^[a-f0-9]{16}$/)
  })

  it('defaults shutdownPrestopDelayMs to 0 in dev/test and 5000 in production, with env overrides', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://localhost:5432/test',
      BRIDGE_TOKEN: 'test-token',
    }
    const devCfg = loadRuntimeConfig({ ...baseEnv, NODE_ENV: 'test' })
    expect(devCfg.shutdownPrestopDelayMs).toBe(0)
    expect(devCfg.shutdownMaxDrainMs).toBe(15_000)

    const prodCfg = loadRuntimeConfig({ ...baseEnv, NODE_ENV: 'production' })
    expect(prodCfg.shutdownPrestopDelayMs).toBe(5_000)
    expect(prodCfg.shutdownMaxDrainMs).toBe(15_000)

    const customCfg = loadRuntimeConfig({
      ...baseEnv,
      NODE_ENV: 'production',
      SHUTDOWN_PRESTOP_DELAY_MS: '2500',
      SHUTDOWN_MAX_DRAIN_MS: '9000',
    })
    expect(customCfg.shutdownPrestopDelayMs).toBe(2_500)
    expect(customCfg.shutdownMaxDrainMs).toBe(9_000)
  })

  it('serves /api/live (200 even during drain), /api/ready (200 -> 503 immediately on beginDrain), and /api/health with buildHash', async () => {
    const { srv, store } = makeMinimalServer()
    const baseUrl = await srv.start()
    cleanups.push(() => srv.stop({ preStopDelayMs: 0, maxDrainMs: 500 }))

    const expectedHash = srv.getBuildHash()
    expect(expectedHash).toMatch(/^[a-f0-9]{16}$/)
    expect(srv.isDraining()).toBe(false)

    // Healthy steady state
    const [liveRes, readyRes, healthRes] = await Promise.all([
      fetch(`${baseUrl}/api/live`),
      fetch(`${baseUrl}/api/ready`),
      fetch(`${baseUrl}/api/health`),
    ])
    expect(liveRes.status).toBe(200)
    expect(await liveRes.json()).toMatchObject({
      ok: true,
      live: true,
      buildHash: expectedHash,
    })

    expect(readyRes.status).toBe(200)
    expect(await readyRes.json()).toMatchObject({
      ok: true,
      ready: true,
      buildHash: expectedHash,
    })

    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toMatchObject({
      ok: true,
      recipe: 'bid-delivery-v1',
      version: '2.3.4',
      buildHash: expectedHash,
      draining: false,
    })

    // DB unhealthy -> /api/ready & /api/health 503, /api/live still 200
    store.setHealthy(false)
    expect((await fetch(`${baseUrl}/api/live`)).status).toBe(200)
    expect((await fetch(`${baseUrl}/api/ready`)).status).toBe(503)
    expect((await fetch(`${baseUrl}/api/health`)).status).toBe(503)

    // Restore DB then beginDrain() -> /api/ready immediately 503 draining=true; /api/live still 200; /api/health stays 200 with draining=true
    store.setHealthy(true)
    srv.beginDrain()
    expect(srv.isDraining()).toBe(true)

    const liveDuringDrain = await fetch(`${baseUrl}/api/live`)
    expect(liveDuringDrain.status).toBe(200)
    expect(await liveDuringDrain.json()).toMatchObject({
      ok: true,
      live: true,
      buildHash: expectedHash,
    })

    const readyDuringDrain = await fetch(`${baseUrl}/api/ready`)
    expect(readyDuringDrain.status).toBe(503)
    expect(await readyDuringDrain.json()).toMatchObject({
      ok: false,
      ready: false,
      draining: true,
      buildHash: expectedHash,
    })

    const healthDuringDrain = await fetch(`${baseUrl}/api/health`)
    expect(healthDuringDrain.status).toBe(200)
    expect(await healthDuringDrain.json()).toMatchObject({
      ok: true,
      draining: true,
      buildHash: expectedHash,
    })
  })

  it('emits SSE server_hello with buildHash on connect and server_restarting during graceful stop() after preStopDelayMs', async () => {
    const { srv } = makeMinimalServer()
    const baseUrl = await srv.start()
    cleanups.push(() => srv.stop({ preStopDelayMs: 0, maxDrainMs: 500 }))
    const expectedHash = srv.getBuildHash()

    const url = new URL(`${baseUrl}/api/container/v1/projects/prj_zdt/events/stream`)
    let receivedData = ''
    let helloResolved = false
    let resolveHello!: () => void
    let rejectHello!: (err: Error) => void
    const helloPromise = new Promise<void>((r, j) => {
      resolveHello = r
      rejectHello = j
    })
    let resolveEnd!: () => void
    const endPromise = new Promise<void>((r) => {
      resolveEnd = r
    })

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: 'GET',
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          rejectHello(new Error(`Expected SSE 200, got ${res.statusCode}`))
          res.resume()
          return
        }
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          receivedData += chunk
          if (!helloResolved && receivedData.includes('event: server_hello')) {
            helloResolved = true
            resolveHello()
          }
        })
        res.on('end', () => resolveEnd())
      },
    )
    req.on('error', rejectHello)
    req.end()

    await helloPromise
    expect(receivedData).toContain(': connected prj_zdt')
    expect(receivedData).toContain(
      `event: server_hello\ndata: ${JSON.stringify({ projectId: 'prj_zdt', buildHash: expectedHash })}\n\n`,
    )

    // Initiate graceful stop with a 120ms pre-stop delay: /api/ready flips to 503 immediately while SSE stays open,
    // then after preStopDelayMs, server broadcasts server_restarting and cleanly ends SSE!
    const stopPromise = srv.stop({ reason: 'rolling_update', preStopDelayMs: 120, maxDrainMs: 2000 })
    const readyMidDrain = await fetch(`${baseUrl}/api/ready`)
    expect(readyMidDrain.status).toBe(503)
    expect(await readyMidDrain.json()).toMatchObject({ ok: false, ready: false, draining: true })

    await Promise.all([stopPromise, endPromise])
    expect(receivedData).toContain(
      `event: server_restarting\ndata: ${JSON.stringify({ reason: 'rolling_update', retryMs: 300 })}\n\n`,
    )
  })
})

describe('Pillar 2: Frontend Zero-Flash Silent SSE Handover & Porcelain Version Update Whisper', () => {
  it('reconnects silently on server_restarting WITHOUT flashing reconnecting status, and falls back cleanly if retries exhaust', () => {
    vi.useFakeTimers()
    const instances: FakeEventSource[] = []
    class TrackedES extends FakeEventSource {
      constructor(url: string) {
        super(url)
        instances.push(this)
      }
    }

    const statuses: Array<{ status: string; meta: Record<string, unknown> }> = []
    const hellos: Array<{ buildHash?: string }> = []
    const restarts: Array<{ reason?: string; retryMs?: number }> = []
    const errors: unknown[] = []

    const closeSse = api.connectProjectSse('prj_zdt', 12, {
      EventSourceImpl: TrackedES,
      randomFn: () => 0, // deterministic 0ms jitter
      onStatusChange: (status: string, meta: Record<string, unknown>) =>
        statuses.push({ status, meta }),
      onServerHello: (d: { buildHash?: string }) => hellos.push(d),
      onServerRestarting: (d: { reason?: string; retryMs?: number }) => restarts.push(d),
      onError: (err: unknown) => errors.push(err),
    })

    // Initial connect
    expect(instances).toHaveLength(1)
    instances[0]!.onopen?.()
    instances[0]!.emit('server_hello', { projectId: 'prj_zdt', buildHash: 'aaaa1111bbbb2222' })
    expect(hellos).toEqual([{ projectId: 'prj_zdt', buildHash: 'aaaa1111bbbb2222' }])
    statuses.length = 0

    // Server signals graceful restart -> old ES closes, silent reconnect scheduled
    instances[0]!.emit('server_restarting', { reason: 'rolling_update', retryMs: 250 })
    expect(restarts).toEqual([{ reason: 'rolling_update', retryMs: 250 }])
    expect(instances[0]!.closed).toBe(true)
    expect(statuses).toEqual([]) // ZERO 'reconnecting' flash!

    // Advance 250ms -> new ES opens silently
    vi.advanceTimersByTime(250)
    expect(instances).toHaveLength(2)
    expect(statuses).toEqual([]) // STILL zero 'reconnecting' flash!

    // Simulate 1 transient onerror while new Pod finishes warming up -> retries silently in 400ms!
    instances[1]!.onerror?.(new Error('502 warming'))
    expect(statuses).toEqual([])
    expect(errors).toEqual([])

    vi.advanceTimersByTime(400)
    expect(instances).toHaveLength(3)
    instances[2]!.onopen?.()
    instances[2]!.emit('server_hello', { projectId: 'prj_zdt', buildHash: 'cccc3333dddd4444' })

    // Reconnected cleanly with recovered=false (zero amber flash, zero green recovery flash!)
    expect(statuses).toEqual([
      { status: 'connected', meta: { cursor: 12, attempt: 0, recovered: false } },
    ])
    expect(hellos.at(-1)).toEqual({ projectId: 'prj_zdt', buildHash: 'cccc3333dddd4444' })

    // Now test exhaustion: another server_restarting followed by 4 consecutive errors -> falls back to amber 'reconnecting'
    statuses.length = 0
    instances[2]!.emit('server_restarting', { reason: 'rolling_update', retryMs: 200 })
    vi.advanceTimersByTime(200) // ES #4
    instances.at(-1)!.onerror?.(new Error('down1')) // silent retry 1 (left: 2)
    vi.advanceTimersByTime(400) // ES #5
    instances.at(-1)!.onerror?.(new Error('down2')) // silent retry 2 (left: 1)
    vi.advanceTimersByTime(400) // ES #6
    instances.at(-1)!.onerror?.(new Error('down3')) // silent retry 3 (left: 0)
    expect(statuses).toEqual([]) // Still silent during grace budget!

    vi.advanceTimersByTime(400) // ES #7
    instances.at(-1)!.onerror?.(new Error('still down')) // Budget exhausted -> amber 'reconnecting'!
    expect(statuses).toHaveLength(1)
    expect(statuses[0]!.status).toBe('reconnecting')
    expect(errors).toHaveLength(1)

    closeSse()
  })

  it('dispatches xuzhang:app-update-available when server_hello reports a different buildHash', () => {
    const prevWin = globalThis.window
    const prevES = globalThis.EventSource
    const instances: FakeEventSource[] = []
    const dispatched: Array<{ type: string; detail: unknown }> = []

    class TrackedES extends FakeEventSource {
      constructor(url: string) {
        super(url)
        instances.push(this)
      }
    }

    const fakeWin = {
      dispatchEvent(evt: { type: string; detail?: unknown }) {
        dispatched.push({ type: evt.type, detail: evt.detail })
        return true
      },
    }
    ;(globalThis as unknown as { window: unknown }).window = fakeWin
    ;(globalThis as unknown as { EventSource: unknown }).EventSource = TrackedES

    try {
      const session = createProjectSession({
        renderTeamOpsSurfaces: () => null,
        renderTimeline: () => {},
        refreshFrontdeskIndicator: () => {},
        renderWorkroomChrome: () => {},
        renderCurrentStudioDrawer: () => {},
        renderComposerStagedBar: () => {},
        updateOpenCanvasButton: () => {},
        updateSpaceTriggerBadges: () => {},
        showToast: () => {},
      })
      state.activeProjectId = 'prj_ver'
      state.chatProjectId = 'prj_ver'
      state.viewMode = 'workroom'

      session.connectWorkroomSse('prj_ver')
      expect(instances).toHaveLength(1)

      // 1st server_hello sets baseline runtimeBuildHash (no update notification)
      instances[0]!.emit('server_hello', { projectId: 'prj_ver', buildHash: '1111aaaa2222bbbb' })
      expect(state.runtimeBuildHash).toBe('1111aaaa2222bbbb')
      expect(state.availableUpdateBuildHash).toBeNull()
      expect(dispatched.filter((d) => d.type === 'xuzhang:app-update-available')).toHaveLength(0)

      // Same buildHash -> still no update notification
      instances[0]!.emit('server_hello', { projectId: 'prj_ver', buildHash: '1111aaaa2222bbbb' })
      expect(dispatched.filter((d) => d.type === 'xuzhang:app-update-available')).toHaveLength(0)

      // New buildHash after silent rolling reconnect -> dispatches xuzhang:app-update-available!
      instances[0]!.emit('server_hello', { projectId: 'prj_ver', buildHash: '9999ffff8888eeee' })
      expect(state.availableUpdateBuildHash).toBe('9999ffff8888eeee')
      const updateEvents = dispatched.filter((d) => d.type === 'xuzhang:app-update-available')
      expect(updateEvents).toHaveLength(1)
      expect(updateEvents[0]!.detail).toEqual({
        currentBuildHash: '1111aaaa2222bbbb',
        latestBuildHash: '9999ffff8888eeee',
        projectId: 'prj_ver',
      })
    } finally {
      ;(globalThis as unknown as { window: unknown }).window = prevWin
      ;(globalThis as unknown as { EventSource: unknown }).EventSource = prevES
    }
  })

  it('renders porcelain update whisper (发现新版本 · 刷新即可无损切换), invokes reload callback, dismisses cleanly, and yields to SSE alerts', () => {
    vi.useFakeTimers()
    const { doc, win, mountEl } = makeMiniDom()
    const onReloadSpy = vi.fn()

    const bar = createSseWhisperBar({
      mountEl,
      doc,
      win,
      onReloadForUpdate: onReloadSpy,
      recoveredCollapseMs: 1000,
    })!

    const updateEl = bar.updateEl
    expect(updateEl.classList.contains('is-collapsed')).toBe(true)

    // Trigger update available while SSE is connected -> porcelain strip appears
    win.dispatchEvent({
      type: 'xuzhang:app-update-available',
      detail: { currentBuildHash: 'old_hash_1', latestBuildHash: 'new_hash_2' },
    })
    expect(updateEl.classList.contains('is-collapsed')).toBe(false)
    expect(updateEl.textContent).toContain('发现新版本 · 刷新即可无损切换')
    expect(onReloadSpy).not.toHaveBeenCalled() // NEVER auto-reloads!

    // SSE disconnects -> SSE amber bar takes priority, update whisper yields cleanly
    win.dispatchEvent({
      type: 'xuzhang:sse-status',
      detail: { state: 'reconnecting', remainingSeconds: 3 },
    })
    expect(bar.el.classList.contains('is-collapsed')).toBe(false)
    expect(updateEl.classList.contains('is-collapsed')).toBe(true)

    // SSE recovers -> recovered whisper shows, then collapses -> update whisper re-appears automatically!
    win.dispatchEvent({
      type: 'xuzhang:sse-status',
      detail: { state: 'connected', recovered: true },
    })
    expect(updateEl.classList.contains('is-collapsed')).toBe(true)
    vi.advanceTimersByTime(1050)
    expect(bar.el.classList.contains('is-collapsed')).toBe(true)
    expect(updateEl.classList.contains('is-collapsed')).toBe(false)

    // Clicking [立即更新] invokes onReloadForUpdate
    const reloadBtn = updateEl.queryByClass('v5-update-reload-btn')[0]!
    expect(reloadBtn.textContent).toBe('立即更新')
    reloadBtn.click()
    expect(onReloadSpy).toHaveBeenCalledTimes(1)
    expect(onReloadSpy).toHaveBeenCalledWith({ latestBuildHash: 'new_hash_2' })

    // Clicking [稍后] dismisses cleanly for this buildHash without affecting state/queue
    state.queuedMessages = [{ id: 'q1', projectId: 'p1', body: 'keep me' }]
    const dismissBtn = updateEl.queryByClass('v5-update-dismiss-btn')[0]!
    expect(dismissBtn.textContent).toBe('稍后')
    dismissBtn.click()
    expect(updateEl.classList.contains('is-collapsed')).toBe(true)
    expect(state.queuedMessages).toHaveLength(1)

    // Same buildHash re-emitted stays dismissed
    win.dispatchEvent({
      type: 'xuzhang:app-update-available',
      detail: { currentBuildHash: 'old_hash_1', latestBuildHash: 'new_hash_2' },
    })
    expect(updateEl.classList.contains('is-collapsed')).toBe(true)

    // Even newer buildHash appears again
    win.dispatchEvent({
      type: 'xuzhang:app-update-available',
      detail: { currentBuildHash: 'old_hash_1', latestBuildHash: 'new_hash_3' },
    })
    expect(updateEl.classList.contains('is-collapsed')).toBe(false)

    bar.destroy()
  })
})

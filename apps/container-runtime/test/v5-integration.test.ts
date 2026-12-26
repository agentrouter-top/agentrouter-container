import { readFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import type { StoreBusinessSyncReporter } from '../server/business-sync.ts'
import type { RuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer, type ContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'
import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV5Integration } from '../web/features/v5-integration.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { paginateTextForA4 } from '../web/features/v5-extras/share-guest-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { setActiveLeftTab, setActiveSpace, state, syncChatAndPreviewProject } from '../web/modules/state.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
  syncChatAndPreviewProject({ project: null, files: [], annotations: [], masterDoc: null })
  state.layer = 'storefront'
  state.viewMode = 'welcome'
  state.activeSpace = 'repo'
  state.activeLeftTab = 'brief'
  state.activePreviewFile = null
  state.me = null
})

async function startStaticServer(webDir: string): Promise<string> {
  const srv: ContainerRuntimeServer = createContainerRuntimeServer({
    config: {
      port: 0,
      host: '127.0.0.1',
      webDir,
      authMode: 'dev_header',
      operatorSubjects: [],
      executionMode: 'local_bridge',
      containerAppId: 'test-v5-integration',
      aiAccessGate: { enabled: false },
      container: { id: 'bid-delivery-v1', version: '1.0.0' },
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

function rawGet(baseUrl: string, reqPath: string): Promise<{ status: number; contentType: string; body: string }> {
  const url = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: Number(url.port), path: reqPath, method: 'GET', agent: false },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

class FakeClassList {
  private set = new Set<string>()
  constructor(initial: string[] = []) {
    for (const c of initial) if (c) this.set.add(c)
  }
  add(...names: string[]) {
    for (const n of names) this.set.add(n)
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n)
  }
  toggle(name: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(name)) {
        this.set.delete(name)
        return false
      }
      this.set.add(name)
      return true
    }
    if (force) this.set.add(name)
    else this.set.delete(name)
    return force
  }
  contains(name: string) {
    return this.set.has(name)
  }
}

class FakeNode {
  id: string
  classList: FakeClassList
  dataset: Record<string, string> = {}
  parentNode: FakeNode | null = null
  children: FakeNode[] = []
  constructor(id: string, classes: string[] = []) {
    this.id = id
    this.classList = new FakeClassList(classes)
  }
  set className(val: string) {
    this.classList = new FakeClassList(String(val || '').split(/\s+/).filter(Boolean))
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) {
      child.parentNode.children = child.parentNode.children.filter((c) => c !== child)
    }
    child.parentNode = this
    this.children.push(child)
    return child
  }
  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (child.parentNode) {
      child.parentNode.children = child.parentNode.children.filter((c) => c !== child)
    }
    child.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx >= 0) this.children.splice(idx, 0, child)
    else this.children.push(child)
    return child
  }
}

describe('XuZhang V5 Full Integration (FE-1..FE-5 + /share/:token SPA fallback)', () => {
  it('serves index.html SPA fallback for /share/:token (incl. dotted tokens) while preserving 403 traversal and 404 missing asset guards', async () => {
    const baseUrl = await startStaticServer(WEB_DIR)

    const cleanShare = await rawGet(baseUrl, '/share/AbCdEf_1234567890-xyz')
    expect(cleanShare.status).toBe(200)
    expect(cleanShare.contentType).toContain('text/html')
    expect(cleanShare.body).toContain('id="v5-workroom-mounts"')

    const dottedShare = await rawGet(baseUrl, '/share/token.v1.preview')
    expect(dottedShare.status).toBe(200)
    expect(dottedShare.contentType).toContain('text/html')
    expect(dottedShare.body).toContain('id="v5-workroom-mounts"')

    const traversal = await rawGet(baseUrl, '/share/..%2F..%2Fpackage.json')
    expect(traversal.status).toBe(403)

    const missingAsset = await rawGet(baseUrl, '/does-not-exist.js')
    expect(missingAsset.status).toBe(404)
  })

  it('includes all 5 V5 feature CSS modules + v5-integration.css in styles.css and obeys zero-blur / zero-XSS bans', async () => {
    const manifest = await readFile(path.join(WEB_DIR, 'styles.css'), 'utf8')
    expect(manifest).toContain("@import './styles/features/v5-shell/index.css';")
    expect(manifest).toContain("@import './styles/features/v5-canvas/index.css';")
    expect(manifest).toContain("@import './styles/features/v5-swarm/index.css';")
    expect(manifest).toContain("@import './styles/features/v5-stream/index.css';")
    expect(manifest).toContain("@import './styles/features/v5-extras/index.css';")
    expect(manifest).toContain("@import './styles/features/v5-integration.css';")

    const integrationCss = await readFile(path.join(WEB_DIR, 'styles/features/v5-integration.css'), 'utf8')
    expect(integrationCss).not.toContain('backdrop-filter')
    expect(integrationCss).toContain('minmax(0, calc(100% - var(--v5-right-col-pct, 40%))) minmax(320px, var(--v5-right-col-pct, 40%))')
    expect(integrationCss).toContain('.v5-split-resizer.is-rail-resizer')
    expect(integrationCss).toContain('.v5-split-resizer.is-main-resizer')
    expect(integrationCss).toContain('#app.v5-shell-active > .studio-topbar')
    expect(integrationCss).toContain('#app.v5-shell-active > #quota-banner')
    expect(integrationCss).toContain('#app.v5-shell-active > #workroom-banner')
    expect(integrationCss).toContain('#v5-workroom-mounts input[type="text"].v5-rail-search-input')
    expect(integrationCss).toContain('#v5-workroom-mounts textarea.v5-c3-input')
    const integrationJs = await readFile(path.join(WEB_DIR, 'features/v5-integration.js'), 'utf8')
    expect(integrationJs).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|window\.confirm/)

    const appJs = await readFile(path.join(WEB_DIR, 'app.js'), 'utf8')
    expect(appJs).toContain("from './features/v5-extras/index.js'")
    expect(appJs).toContain('bootstrapV5Extras(')
    expect(appJs).toContain('isGuestShareRoute')
  })

  it('stitches portal mounts onto body, reparents canvas/swarm/extras inside main viewport, and synchronizes all 5 V5 modules cleanly', () => {
    const nodes = new Map<string, FakeNode>()
    const reg = (id: string, classes: string[] = []) => {
      const n = new FakeNode(id, classes)
      nodes.set(id, n)
      return n
    }

    const body = reg('body')
    const app = reg('app')
    const mounts = reg('v5-workroom-mounts', ['hidden'])
    const shellRoot = reg('v5-shell-root', ['hidden'])
    const idMount = reg('v5-shell-identity-dialog-mount')
    const acctMount = reg('v5-shell-account-popover-mount')
    const notifyMount = reg('v5-shell-notify-popover-mount')
    const confirmMount = reg('v5-shell-confirm-popover-mount')
    const mainViewport = reg('v5-shell-main-viewport')
    const viewportHost = reg('v5-shell-viewport-host')
    const toastHost = reg('v5-shell-toast-host')
    const canvasRoot = reg('v5-canvas-root', ['hidden'])
    const swarmRoot = reg('v5-swarm-root', ['hidden'])
    const streamRoot = reg('v5-stream-root', ['hidden'])

    body.appendChild(app)
    app.appendChild(mounts)
    mounts.appendChild(shellRoot)
    shellRoot.appendChild(idMount)
    shellRoot.appendChild(acctMount)
    shellRoot.appendChild(notifyMount)
    shellRoot.appendChild(confirmMount)
    mainViewport.appendChild(viewportHost)
    mainViewport.appendChild(toastHost)
    mounts.appendChild(canvasRoot)
    mounts.appendChild(swarmRoot)
    mounts.appendChild(streamRoot)

    const fakeDoc = {
      body,
      getElementById: (id: string) => nodes.get(id) ?? null,
      createElement: () => {
        const n = new FakeNode('')
        return new Proxy(n, {
          set(target, prop, value) {
            ;(target as unknown as Record<PropertyKey, unknown>)[prop] = value
            if (prop === 'id' && typeof value === 'string' && value) {
              nodes.set(value, target)
            }
            return true
          },
        })
      },
    }

    const listeners = new Map<string, Set<(e: unknown) => void>>()
    const fakeWin = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent: (evt: { type: string; detail?: unknown }) => {
        for (const fn of listeners.get(evt.type) ?? []) fn(evt)
        return true
      },
    }

    const canvasOpenBrief = vi.fn()
    const canvasOpenDoc = vi.fn()
    const canvasOpenVersions = vi.fn()
    const swarmRender = vi.fn()
    const streamSync = vi.fn()
    const extrasSync = vi.fn()
    const refreshReposAndPersonalSpace = vi.fn(async () => {})
    let extrasOverlay: string | null = null

    const fakeShell = {
      sync: () => {
        const active = state.layer === 'workroom'
        app.classList.toggle('v5-shell-active', active)
        mounts.classList.toggle('hidden', !active)
        shellRoot.classList.toggle('hidden', !active)
        const hasProj = Boolean(state.previewProject?.id)
        const mode =
          state.activeSpace === 'personal'
            ? 'personal'
            : !hasProj
              ? 'empty'
              : state.activeLeftTab === 'delivery'
                ? 'delivery'
                : 'yield'
        viewportHost.dataset.v5ViewportMode = mode
        viewportHost.classList.toggle('is-yielded', mode === 'yield')
      },
      refreshReposAndPersonalSpace,
    }

    const fakeExtras = {
      sync: extrasSync,
      getActiveOverlay: () => extrasOverlay,
      openPlans: () => {
        extrasOverlay = 'plans'
      },
      closePlans: () => {
        extrasOverlay = null
      },
      openPreferences: async () => {
        extrasOverlay = 'preferences'
      },
      closePreferences: () => {
        extrasOverlay = null
      },
      openSwarmGate: () => {
        extrasOverlay = 'swarm-gate'
      },
    }

    const ctx = {
      v5Shell: fakeShell,
      v5Extras: fakeExtras,
      workspaceCanvas: {
        getV5Canvas: () => ({
          openBrief: canvasOpenBrief,
          openRigidA4Doc: canvasOpenDoc,
          openVersions: canvasOpenVersions,
          getState: () => ({ view: 'brief' }),
        }),
      },
      teamBoardKit: {
        getHybridBoard: () => ({ render: swarmRender }),
      },
      v5Stream: { syncFromState: streamSync },
    }

    const integration = createV5Integration(ctx, { doc: fakeDoc, win: fakeWin })
    integration.mount()

    const extrasMount = integration.getExtrasViewportMount()
    expect(extrasMount).toBeTruthy()
    expect(extrasMount.parentNode).toBe(mainViewport)

    // 1. Portal mounts moved directly onto body (IdentityDialog visible over Landing Page!)
    expect(idMount.parentNode).toBe(body)
    expect(acctMount.parentNode).toBe(body)
    expect(notifyMount.parentNode).toBe(body)
    expect(confirmMount.parentNode).toBe(body)

    // 2. Canvas, Swarm & Extras reparented inside #v5-shell-main-viewport before toastHost
    expect(canvasRoot.parentNode).toBe(mainViewport)
    expect(swarmRoot.parentNode).toBe(mainViewport)
    expect(mainViewport.children.indexOf(canvasRoot)).toBeLessThan(mainViewport.children.indexOf(toastHost))
    expect(mainViewport.children.indexOf(swarmRoot)).toBeLessThan(mainViewport.children.indexOf(toastHost))
    expect(mainViewport.children.indexOf(extrasMount)).toBeLessThan(mainViewport.children.indexOf(toastHost))

    // 3. Storefront layer keeps V5 workroom surfaces hidden
    state.layer = 'storefront'
    integration.sync()
    expect(streamRoot.classList.contains('hidden')).toBe(true)
    expect(canvasRoot.classList.contains('hidden')).toBe(true)
    expect(swarmRoot.classList.contains('hidden')).toBe(true)
    expect(extrasMount.classList.contains('hidden')).toBe(true)

    // 4. Empty workspace shows Right 40% stream + Left shell empty workspace
    state.layer = 'workroom'
    state.me = { authenticated: true, subject: 'usr_test_1' }
    integration.sync()
    expect(streamRoot.classList.contains('hidden')).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(true)
    expect(swarmRoot.classList.contains('hidden')).toBe(true)
    expect(extrasMount.classList.contains('hidden')).toBe(true)
    expect(extrasSync).toHaveBeenCalled()
    expect(refreshReposAndPersonalSpace).toHaveBeenCalledTimes(1)

    // 5. Active Engineering Repo -> brief opens v5-canvas and hides swarm
    syncChatAndPreviewProject({
      project: { id: 'prj_123', title: 'Test Repo' },
      files: [],
      annotations: [],
      masterDoc: null,
    })
    setActiveSpace('repo')
    setActiveLeftTab('brief')
    integration.sync()
    expect(canvasRoot.classList.contains('hidden')).toBe(false)
    expect(swarmRoot.classList.contains('hidden')).toBe(true)
    expect(canvasOpenBrief).toHaveBeenCalledWith('prj_123')

    // 6. FE-5 Plans modal floats independently over untouched center canvas & rail; Swarm Gate replaces center canvas
    fakeExtras.openPlans()
    expect(extrasMount.classList.contains('hidden')).toBe(false)
    expect(extrasMount.classList.contains('is-plans-modal-open')).toBe(true)
    expect(canvasRoot.classList.contains('hidden')).toBe(false)
    expect(swarmRoot.classList.contains('hidden')).toBe(true)
    expect(viewportHost.classList.contains('is-extras-overlay')).toBe(false)

    fakeExtras.closePlans()
    expect(extrasMount.classList.contains('hidden')).toBe(true)
    expect(extrasMount.classList.contains('is-plans-modal-open')).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(false)

    fakeExtras.openSwarmGate()
    expect(extrasMount.classList.contains('hidden')).toBe(false)
    expect(extrasMount.classList.contains('is-plans-modal-open')).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(true)
    expect(viewportHost.classList.contains('is-extras-overlay')).toBe(true)
    extrasOverlay = null
    integration.sync()
    expect(extrasMount.classList.contains('hidden')).toBe(true)
    expect(canvasRoot.classList.contains('hidden')).toBe(false)

    // 7. Switch to Swarm tab -> shows #v5-swarm-root, hides #v5-canvas-root, renders Hybrid Board
    fakeWin.dispatchEvent({ type: 'xuzhang:canvas-focus', detail: { view: 'swarm', projectId: 'prj_123' } })
    expect(swarmRoot.classList.contains('hidden')).toBe(false)
    expect(canvasRoot.classList.contains('hidden')).toBe(true)
    expect(swarmRender).toHaveBeenCalled()

    // 8. Switch to Personal Space -> shows FE-1 shell viewport; clicking a file overlays FE-2 canvas
    fakeWin.dispatchEvent({ type: 'xuzhang:preview-space-change', detail: { space: 'personal' } })
    expect(canvasRoot.classList.contains('hidden')).toBe(true)
    expect(swarmRoot.classList.contains('hidden')).toBe(true)

    fakeWin.dispatchEvent({
      type: 'xuzhang:canvas-focus',
      detail: { view: 'personal', fileId: 'spf_1', basename: 'spec.pdf' },
    })
    expect(canvasRoot.classList.contains('hidden')).toBe(false)
    expect(viewportHost.classList.contains('is-personal-file-overlay')).toBe(true)

    // Returning to Personal Space overview clears file preview overlay
    fakeWin.dispatchEvent({ type: 'xuzhang:preview-space-change', detail: { space: 'personal' } })
    expect(canvasRoot.classList.contains('hidden')).toBe(true)
    expect(viewportHost.classList.contains('is-personal-file-overlay')).toBe(false)

    integration.destroy()
  })

  it('guards MutationObserver against WHATWG classList microtask re-entrancy loops on initial load', async () => {
    const nodes = new Map<string, FakeNode>()
    let extrasClassMutations = 0
    let observerCallbackCount = 0

    class TrackingClassList extends FakeClassList {
      onWrite?: () => void
      override add(...names: string[]) {
        super.add(...names)
        this.onWrite?.()
      }
      override remove(...names: string[]) {
        super.remove(...names)
        this.onWrite?.()
      }
      override toggle(name: string, force?: boolean) {
        const res = super.toggle(name, force)
        this.onWrite?.()
        return res
      }
    }

    const reg = (id: string, classes: string[] = []) => {
      const n = new FakeNode(id, classes)
      n.classList = new TrackingClassList(classes)
      nodes.set(id, n)
      return n
    }

    const body = reg('body')
    const app = reg('app')
    const mounts = reg('v5-workroom-mounts', ['hidden'])
    const shellRoot = reg('v5-shell-root', ['hidden'])
    const acctMount = reg('v5-shell-account-popover-mount')
    const mainViewport = reg('v5-shell-main-viewport')
    const viewportHost = reg('v5-shell-viewport-host')
    const toastHost = reg('v5-shell-toast-host')
    const canvasRoot = reg('v5-canvas-root', ['hidden'])
    const swarmRoot = reg('v5-swarm-root', ['hidden'])
    const streamRoot = reg('v5-stream-root', ['hidden'])
    const extrasMount = reg('v5-extras-viewport-mount', ['hidden'])

    body.appendChild(app)
    app.appendChild(mounts)
    mounts.appendChild(shellRoot)
    shellRoot.appendChild(acctMount)
    mainViewport.appendChild(viewportHost)
    mainViewport.appendChild(extrasMount)
    mainViewport.appendChild(toastHost)
    mounts.appendChild(canvasRoot)
    mounts.appendChild(swarmRoot)
    mounts.appendChild(streamRoot)

    const observers: Array<{
      target: FakeNode | null
      cb: (records: Array<{ target: FakeNode; attributeName?: string }>) => void
      pending: Array<{ target: FakeNode; attributeName?: string }>
      scheduled: boolean
    }> = []

    class FakeWhatwgMutationObserver {
      entry: (typeof observers)[number]
      constructor(cb: (records: Array<{ target: FakeNode; attributeName?: string }>) => void) {
        this.entry = { target: null, cb, pending: [], scheduled: false }
        observers.push(this.entry)
      }
      observe(target: FakeNode) {
        this.entry.target = target
      }
      takeRecords() {
        const out = this.entry.pending.splice(0)
        return out
      }
      disconnect() {
        this.entry.target = null
        this.entry.pending = []
      }
    }

    ;(extrasMount.classList as TrackingClassList).onWrite = () => {
      extrasClassMutations += 1
      for (const obs of observers) {
        if (obs.target === extrasMount) {
          obs.pending.push({ target: extrasMount, attributeName: 'class' })
          if (!obs.scheduled) {
            obs.scheduled = true
            queueMicrotask(() => {
              obs.scheduled = false
              const recs = obs.pending.splice(0)
              if (recs.length > 0 && observerCallbackCount < 50) {
                observerCallbackCount += 1
                obs.cb(recs)
              }
            })
          }
        }
      }
    }

    vi.stubGlobal('MutationObserver', FakeWhatwgMutationObserver)

    const fakeDoc = {
      body,
      getElementById: (id: string) => nodes.get(id) ?? null,
    }
    const fakeWin = {
      addEventListener: () => {},
      removeEventListener: () => {},
    }

    const integration = createV5Integration(
      {
        v5Shell: { sync: () => {} },
        v5Extras: { sync: () => {}, getActiveOverlay: () => null },
      },
      { doc: fakeDoc, win: fakeWin },
    )
    integration.mount()
    integration.sync()
    integration.sync()

    await new Promise((r) => setTimeout(r, 20))

    // Zero redundant class writes on already-hidden extrasMount and zero microtask feedback loops!
    expect(extrasClassMutations).toBe(0)
    expect(observerCallbackCount).toBe(0)
    integration.destroy()
  })

  it('prevents openRigidA4Doc re-mount loops on canvas-tab-change and collapses rail on xuzhang:rail-toggle', () => {
    const nodes = new Map<string, FakeNode>()
    const reg = (id: string, classes: string[] = []) => {
      const n = new FakeNode(id, classes)
      nodes.set(id, n)
      return n
    }

    const body = reg('body')
    const app = reg('app', ['v5-shell-active'])
    const mounts = reg('v5-workroom-mounts')
    const shellRoot = reg('v5-shell-root')
    const canvasBody = reg('v5-shell-canvas-body')
    const spaceRail = reg('v5-space-rail')
    const mainViewport = reg('v5-shell-main-viewport')
    const viewportHost = reg('v5-shell-viewport-host', ['is-yielded'])
    viewportHost.dataset.v5ViewportMode = 'yield'
    const toastHost = reg('v5-shell-toast-host')
    const canvasRoot = reg('v5-canvas-root')
    const swarmRoot = reg('v5-swarm-root', ['hidden'])
    const streamRoot = reg('v5-stream-root')

    body.appendChild(app)
    app.appendChild(mounts)
    mounts.appendChild(shellRoot)
    mainViewport.appendChild(viewportHost)
    mainViewport.appendChild(toastHost)
    mounts.appendChild(canvasRoot)
    mounts.appendChild(swarmRoot)
    mounts.appendChild(streamRoot)

    const fakeDoc = {
      body,
      getElementById: (id: string) => nodes.get(id) ?? null,
      createElement: () => new FakeNode('v5-extras-viewport-mount'),
    }

    const listeners = new Map<string, Set<(e: unknown) => void>>()
    const fakeWin = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent: (evt: { type: string; detail?: unknown }) => {
        for (const fn of listeners.get(evt.type) ?? []) fn(evt)
        return true
      },
    }

    let resolvedDocFile: { id: string } | null = null
    let shellSyncCount = 0
    const openRigidA4Doc = vi.fn(() => {
      resolvedDocFile = { id: 'fil_primary_1' }
      fakeWin.dispatchEvent({
        type: 'xuzhang:canvas-tab-change',
        detail: { tab: 'doc', projectId: 'prj_doc_1', file: resolvedDocFile },
      })
    })

    state.layer = 'workroom'
    state.activeSpace = 'repo'
    state.activeLeftTab = 'doc'
    state.activePreviewFile = null
    syncChatAndPreviewProject({
      project: { id: 'prj_doc_1', title: 'Doc Loop Regression' },
      files: [],
      annotations: [],
      masterDoc: null,
    })

    const integration = createV5Integration(
      {
        v5Shell: {
          sync: () => {
            shellSyncCount += 1
            canvasBody.classList.toggle('is-tree-collapsed', Boolean(state.railCollapsed))
            spaceRail.classList.toggle('is-collapsed', Boolean(state.railCollapsed))
          },
        },
        v5Extras: { sync: () => {}, getActiveOverlay: () => null },
        workspaceCanvas: {
          getV5Canvas: () => ({
            openBrief: vi.fn(),
            openRigidA4Doc,
            openVersions: vi.fn(),
            getState: () => ({ view: 'doc', file: resolvedDocFile }),
          }),
        },
        v5Stream: { syncFromState: vi.fn() },
      },
      { doc: fakeDoc, win: fakeWin },
    )

    integration.mount()
    // Calling sync repeatedly with state.activePreviewFile === null must NOT re-invoke openRigidA4Doc!
    integration.sync()
    integration.sync()
    expect(openRigidA4Doc).toHaveBeenCalledTimes(1)

    // xuzhang:rail-toggle from FE-5 Plans immediately collapses & restores the rail via shell.sync()
    const beforeSyncs = shellSyncCount
    fakeWin.dispatchEvent({ type: 'xuzhang:rail-toggle', detail: { collapsed: true } })
    expect(state.railCollapsed).toBe(true)
    expect(canvasBody.classList.contains('is-tree-collapsed')).toBe(true)
    expect(spaceRail.classList.contains('is-collapsed')).toBe(true)
    expect(shellSyncCount).toBeGreaterThan(beforeSyncs)

    fakeWin.dispatchEvent({ type: 'xuzhang:rail-toggle', detail: { collapsed: false } })
    expect(state.railCollapsed).toBe(false)
    expect(canvasBody.classList.contains('is-tree-collapsed')).toBe(false)
    expect(spaceRail.classList.contains('is-collapsed')).toBe(false)

    integration.destroy()
  })

  it('re-attaches FE-5 pinned preferences anchor after shell.sync() on openPreferences & keeps guest A4 headings with next block', async () => {
    const callOrder: string[] = []
    const nodes = new Map<string, FakeNode>()
    const reg = (id: string, classes: string[] = []) => {
      const n = new FakeNode(id, classes)
      nodes.set(id, n)
      return n
    }
    const body = reg('body')
    const app = reg('app', ['v5-shell-active'])
    const mounts = reg('v5-workroom-mounts')
    const shellRoot = reg('v5-shell-root')
    const mainViewport = reg('v5-shell-main-viewport')
    const viewportHost = reg('v5-shell-viewport-host')
    const toastHost = reg('v5-shell-toast-host')
    const canvasRoot = reg('v5-canvas-root', ['hidden'])
    const swarmRoot = reg('v5-swarm-root', ['hidden'])
    const streamRoot = reg('v5-stream-root')
    body.appendChild(app)
    app.appendChild(mounts)
    mounts.appendChild(shellRoot)
    mainViewport.appendChild(viewportHost)
    mainViewport.appendChild(toastHost)
    mounts.appendChild(canvasRoot)
    mounts.appendChild(swarmRoot)
    mounts.appendChild(streamRoot)

    let overlay: string | null = null
    const fakeExtras = {
      sync: () => {
        callOrder.push('extras.sync')
      },
      getActiveOverlay: () => overlay,
      openPreferences: async () => {
        overlay = 'preferences'
        callOrder.push('openPreferences')
      },
    }

    state.layer = 'workroom'
    state.activeSpace = 'personal'
    const integration = createV5Integration(
      {
        v5Shell: {
          sync: () => {
            callOrder.push('shell.sync')
          },
        },
        v5Extras: fakeExtras,
        v5Stream: { syncFromState: () => {} },
      },
      {
        doc: {
          body,
          getElementById: (id: string) => nodes.get(id) ?? null,
          createElement: () => new FakeNode('v5-extras-viewport-mount'),
        },
        win: { addEventListener: () => {}, removeEventListener: () => {} },
      },
    )

    integration.mount()
    callOrder.length = 0
    await fakeExtras.openPreferences()
    expect(callOrder).toEqual(['openPreferences', 'shell.sync', 'extras.sync'])
    integration.destroy()

    // Guest A4 keep-with-next pagination: never orphan a heading at the bottom of page 1
    const sampleDoc = [
      '# 一、总体方案概述',
      '本方案提供全栈企业级高可用保障体系。'.repeat(18),
      '## 二、核心指标矩阵',
      '| 维度 | 指标 | 响应 |\n| --- | --- | --- |\n| 可用性 | 99.99% | 7x24 |\n| 故障恢复 | <=15分钟 | 本地驻场 |\n| 安全合规 | 等保三级 | 定期演练 |',
      '## 三、信息安全保障与等保三级响应承诺',
      '全部交付资产实行最小权限隔离与全链路审计。'.repeat(16),
    ].join('\n\n')

    const pages = paginateTextForA4(sampleDoc)
    expect(pages.length).toBeGreaterThanOrEqual(2)
    for (const pg of pages) {
      const blocks = pg.split(/\n{2,}/)
      expect(blocks[blocks.length - 1]).not.toMatch(/^#{1,4}\s+/)
    }
    const sec3Page = pages.find((pg: string) => pg.includes('## 三、信息安全保障与等保三级响应承诺'))
    expect(sec3Page).toBeTruthy()
    expect(sec3Page).toContain('全部交付资产实行最小权限隔离与全链路审计。')
  })

  it('coalesces burst xuzhang:v5-state-sync events via rAF and skips redundant extras.sync on telemetry-only kinds', () => {
    const nodes = new Map<string, FakeNode>()
    const reg = (id: string, classes: string[] = []) => {
      const n = new FakeNode(id, classes)
      nodes.set(id, n)
      return n
    }
    const body = reg('body')
    const app = reg('app', ['v5-shell-active'])
    const mounts = reg('v5-workroom-mounts')
    const shellRoot = reg('v5-shell-root')
    const mainViewport = reg('v5-shell-main-viewport')
    const viewportHost = reg('v5-shell-viewport-host', ['is-yielded'])
    viewportHost.dataset.v5ViewportMode = 'yield'
    const toastHost = reg('v5-shell-toast-host')
    const canvasRoot = reg('v5-canvas-root')
    const swarmRoot = reg('v5-swarm-root', ['hidden'])
    const streamRoot = reg('v5-stream-root')
    body.appendChild(app)
    app.appendChild(mounts)
    mounts.appendChild(shellRoot)
    mainViewport.appendChild(viewportHost)
    mainViewport.appendChild(toastHost)
    mounts.appendChild(canvasRoot)
    mounts.appendChild(swarmRoot)
    mounts.appendChild(streamRoot)

    const listeners = new Map<string, Set<(e: unknown) => void>>()
    const rafCbs: Array<() => void> = []
    const fakeWin = {
      requestAnimationFrame: (cb: () => void) => {
        rafCbs.push(cb)
        return rafCbs.length
      },
      cancelAnimationFrame: () => {},
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent: (evt: { type: string; detail?: unknown }) => {
        for (const fn of listeners.get(evt.type) ?? []) fn(evt)
        return true
      },
    }

    const shellSync = vi.fn()
    const extrasSync = vi.fn()
    const streamSync = vi.fn()
    state.layer = 'workroom'
    syncChatAndPreviewProject({ project: { id: 'prj_raf', title: 'rAF Coalesce' }, files: [] })

    const integration = createV5Integration(
      {
        v5Shell: { sync: shellSync },
        v5Extras: { sync: extrasSync, getActiveOverlay: () => null },
        workspaceCanvas: { getV5Canvas: () => ({ openBrief: vi.fn(), getState: () => ({ view: 'brief' }) }) },
        v5Stream: { syncFromState: streamSync },
      },
      {
        doc: {
          body,
          getElementById: (id: string) => nodes.get(id) ?? null,
          createElement: () => new FakeNode('v5-extras-viewport-mount'),
        },
        win: fakeWin,
      },
    )

    integration.mount()
    shellSync.mockClear()
    extrasSync.mockClear()
    streamSync.mockClear()

    // Burst 20 telemetry-only xuzhang:v5-state-sync events in one frame
    for (let i = 0; i < 20; i += 1) {
      fakeWin.dispatchEvent({ type: 'xuzhang:v5-state-sync', detail: { kind: 'turn_trace' } })
    }
    expect(rafCbs).toHaveLength(1)
    rafCbs.splice(0).forEach((cb) => cb())

    // Coalesced into 1 single streamSync, 0 shellSync, 0 extrasSync!
    expect(streamSync).toHaveBeenCalledTimes(1)
    expect(shellSync).toHaveBeenCalledTimes(0)
    expect(extrasSync).toHaveBeenCalledTimes(0)

    // Pure Left-Canvas navigation (`xuzhang:canvas-tab-change` / `xuzhang:left-tab-change`) MUST NOT trigger Right streamSync!
    streamSync.mockClear()
    fakeWin.dispatchEvent({ type: 'xuzhang:canvas-tab-change', detail: { tab: 'doc', projectId: 'prj_raf', file: { id: 'f_1' } } })
    fakeWin.dispatchEvent({ type: 'xuzhang:left-tab-change', detail: { tab: 'brief', projectId: 'prj_raf' } })
    expect(streamSync).toHaveBeenCalledTimes(0)

    integration.destroy()
  })
})

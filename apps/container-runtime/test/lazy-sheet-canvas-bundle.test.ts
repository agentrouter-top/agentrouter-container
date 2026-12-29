import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { AiAccessGateService } from '../server/access-gate.ts'
import type { AuthService } from '../server/auth.ts'
import type { RuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import type { ContainerStore } from '../server/store.ts'
// @ts-expect-error untyped ESM web module
import { createLazySheetCanvasViewer, matchesLazySheetCanvasViewer, registerLazySheetViewers } from '../web/kit/lazy-sheet-viewer.js'
// @ts-expect-error untyped ESM web module
import { sheetCanvasViewer } from '../web/sheet-canvas-viewer.js'
import { WEB_DIR } from './helpers/read-web-css.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function startStaticServer(webDir: string): Promise<string> {
  const runtime = createContainerRuntimeServer({
    config: {
      port: 0,
      host: '127.0.0.1',
      webDir,
      authMode: 'dev_header',
      operatorSubjects: [],
      executionMode: 'local_bridge',
      containerAppId: 'test-lazy-sheet-bundle',
      aiAccessGate: { enabled: false },
      container: { id: 'bid-delivery-v1', version: '1.0.0' },
    } as unknown as RuntimeConfig,
    store: { pool: {} } as unknown as ContainerStore,
    auth: { authMode: 'dev_header' } as unknown as AuthService,
    accessGate: {} as unknown as AiAccessGateService,
  })
  const baseUrl = await runtime.start()
  cleanups.push(() => runtime.stop())
  return baseUrl
}

async function rawGet(
  baseUrl: string,
  reqPath: string,
  headers: Record<string, string> = { 'Accept-Encoding': 'gzip' },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl)
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      })
    })
    req.on('error', reject)
  })
}

describe('Lazy sheet-canvas-viewer bundle split & proxy parity', () => {
  it('1. buildWebBundles splits sheet-canvas-viewer + sheet-reconcile out of app.bundle.js and keeps vendor sheet engine externalized', { timeout: 25_000 }, async () => {
    // @ts-expect-error untyped build script ESM module
    const { buildWebBundles } = (await import('../scripts/build-web-bundle.mjs')) as {
      buildWebBundles: (
        webDir?: string,
        opts?: { silent?: boolean },
      ) => Promise<{
        bundles: Record<string, { digest: string; bytes: number; gzipBytes: number; inputs: string[] }>
      }>
    }

    const manifest = await buildWebBundles(WEB_DIR, { silent: true })
    const appInfo = manifest.bundles['app.bundle.js']!
    const sheetInfo = manifest.bundles['sheet-canvas-viewer.bundle.js']!

    expect(appInfo).toBeTruthy()
    expect(sheetInfo).toBeTruthy()
    expect(appInfo.gzipBytes).toBeLessThan(720 * 1024)
    expect(sheetInfo.digest).toMatch(/^[a-f0-9]{24}$/)
    // Keeps sheet-canvas-viewer + reconcile (~26 KB gz) lazy while keeping vendor/sheet-engine externalized (<60 KB gz)
    expect(sheetInfo.gzipBytes).toBeGreaterThan(15 * 1024)
    expect(sheetInfo.gzipBytes).toBeLessThan(60 * 1024)

    for (const excluded of [
      'sheet-canvas-viewer.js',
      'modules/sheet-reconcile.js',
      'modules/sheet-reconcile/reconcile-engine.js',
      'modules/sheet-reconcile/anomaly-detectors.js',
      'modules/sheet-reconcile/matching-passes.js',
    ]) {
      expect(appInfo.inputs).not.toContain(excluded)
    }

    expect(sheetInfo.inputs).toContain('sheet-canvas-viewer.js')
    expect(sheetInfo.inputs).toContain('modules/sheet-reconcile.js')
    expect(sheetInfo.inputs).toContain('modules/workspace-canvas/canvas-registry-core.js')
    expect(sheetInfo.inputs).not.toContain('modules/workspace-canvas/canvas-controller.js')
    expect(sheetInfo.inputs).not.toContain('vendor/sheet-engine-bundle.min.js')

    const appCode = await readFile(path.join(WEB_DIR, '.dist', 'app.bundle.js'), 'utf8')
    const sheetCode = await readFile(path.join(WEB_DIR, '.dist', 'sheet-canvas-viewer.bundle.js'), 'utf8')
    expect(appCode).toMatch(/import\(["']\/sheet-canvas-viewer\.bundle\.js\?v=[a-f0-9]{16}["']\)/)
    expect(sheetCode).toMatch(/import\(["']\/vendor\/sheet-engine-bundle\.min\.js\?v=[a-f0-9]{16}["']\)/)

    // Verify compiled bundle executes standalone without any host-bridge global
    const prevBridge = (globalThis as Record<string, unknown>).__xuzhangLazyHostBridge
    delete (globalThis as Record<string, unknown>).__xuzhangLazyHostBridge
    try {
      const sheetUrl = `${pathToFileURL(path.join(WEB_DIR, '.dist', 'sheet-canvas-viewer.bundle.js')).href}?t=${Date.now()}`
      const mod = (await import(sheetUrl)) as {
        sheetCanvasViewer?: { id?: string; match?: unknown; mount?: unknown }
        registerSheetViewers?: unknown
      }
      expect(mod.sheetCanvasViewer?.id).toBe('sheet-canvas')
      expect(typeof mod.sheetCanvasViewer?.match).toBe('function')
      expect(typeof mod.sheetCanvasViewer?.mount).toBe('function')
      expect(typeof mod.registerSheetViewers).toBe('function')
    } finally {
      if (prevBridge !== undefined) {
        ;(globalThis as Record<string, unknown>).__xuzhangLazyHostBridge = prevBridge
      }
    }
  })

  it('2. on-demand esbuild mode (no .dist/) serves sheet-canvas-viewer.bundle.js gzipped + immutable with module redirects & external vendor', { timeout: 20_000 }, async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-lazy-sheet-ondemand-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    await mkdir(path.join(tmpDir, 'modules', 'workspace-canvas'), { recursive: true })
    await mkdir(path.join(tmpDir, 'vendor'), { recursive: true })

    await writeFile(
      path.join(tmpDir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="/app.js"></script></body></html>',
      'utf8',
    )
    await writeFile(
      path.join(tmpDir, 'modules', 'workspace-canvas', 'canvas-registry-core.js'),
      'export function getFileExtension(f){ const s=String(f||"").toLowerCase(); const i=s.lastIndexOf("."); return i>0?s.slice(i):""; }\n',
      'utf8',
    )
    await writeFile(
      path.join(tmpDir, 'modules', 'workspace-canvas.js'),
      'export const HEAVY_WORKSPACE_SENTINEL = "MUST_NOT_BE_BUNDLED_INTO_SHEET_LAZY";\nexport { getFileExtension } from "./workspace-canvas/canvas-registry-core.js";\n',
      'utf8',
    )
    await writeFile(
      path.join(tmpDir, 'vendor', 'sheet-engine-bundle.min.js'),
      'export const VENDOR_SHEET_ENGINE_SENTINEL = "MUST_STAY_EXTERNAL_VENDOR";\n',
      'utf8',
    )
    await writeFile(
      path.join(tmpDir, 'sheet-canvas-viewer.js'),
      'import { getFileExtension } from "./modules/workspace-canvas.js";\nexport const SHEET_LAZY_MARKER = "SHEET_VIEWER_LAZY_OK";\nexport const loadVendor = () => import("./vendor/sheet-engine-bundle.min.js");\nexport const ext = () => getFileExtension("ledger.xlsx");\n',
      'utf8',
    )
    await writeFile(
      path.join(tmpDir, 'app.js'),
      'window.__loadSheet = () => import("./sheet-canvas-viewer.js");\n',
      'utf8',
    )

    const baseUrl = await startStaticServer(tmpDir)
    const appRes = await rawGet(baseUrl, '/app.bundle.js')
    expect(appRes.status).toBe(200)
    const appCode = gunzipSync(appRes.body).toString('utf8')
    const sheetPath = appCode.match(/\/sheet-canvas-viewer\.bundle\.js\?v=[a-f0-9]{16}/)?.[0]
    expect(sheetPath).toBeTruthy()
    expect(appCode).not.toContain('SHEET_VIEWER_LAZY_OK')

    const sheetRes = await rawGet(baseUrl, sheetPath!)
    expect(sheetRes.status).toBe(200)
    expect(sheetRes.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(sheetRes.headers['content-encoding']).toBe('gzip')
    expect(sheetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const sheetBody = gunzipSync(sheetRes.body).toString('utf8')
    expect(sheetBody).toContain('SHEET_VIEWER_LAZY_OK')
    expect(sheetBody).not.toContain('MUST_NOT_BE_BUNDLED_INTO_SHEET_LAZY')
    expect(sheetBody).not.toContain('MUST_STAY_EXTERNAL_VENDOR')
    expect(sheetBody).toMatch(/import\(["']\/vendor\/sheet-engine-bundle\.min\.js\?v=[a-f0-9]{16}["']\)/)

    const staleRes = await rawGet(baseUrl, '/sheet-canvas-viewer.bundle.js?v=0000000000000000')
    expect(staleRes.status).toBe(200)
    expect(staleRes.headers['cache-control']).toBe('no-cache')
  })

  it('3. lazy proxy preserves exact match() parity, immediate CSS preload, single-flight dedup, retry recovery & handle delegation', async () => {
    const docCtx = { definition: { canvasPluginId: 'doc-canvas' } }
    const finCtx = { definition: { canvasPluginId: 'sheet' } }
    const finAliasCtx = { definition: { canvasPluginId: 'sheet-canvas' } }
    const cases: Array<[Record<string, unknown> | null, Record<string, unknown>]> = [
      [null, finCtx],
      [{ filename: 'ledger.xlsx' }, docCtx],
      [{ filename: 'ledger.xls' }, docCtx],
      [{ filename: 'reconciliation-ledger.sheet.json' }, docCtx],
      [{ filename: 'bank.csv', mimeType: 'text/csv' }, docCtx],
      [{ filename: 'bank.csv', mimeType: 'text/csv' }, finCtx],
      [{ filename: 'bank.csv', mimeType: 'text/csv' }, finAliasCtx],
      [{ filename: 'summary.json', mimeType: 'application/json' }, docCtx],
      [{ filename: 'summary.json', mimeType: 'application/json' }, finCtx],
      [{ filename: 'proposal.md', mimeType: 'text/markdown' }, docCtx],
      [{ filename: 'report.pdf', mimeType: 'application/pdf' }, finCtx],
      [{ filename: 'sheet.bin', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, finCtx],
    ]

    for (const [file, ctx] of cases) {
      expect(matchesLazySheetCanvasViewer(file, ctx)).toBe(sheetCanvasViewer.match(file, ctx))
    }

    // Single-flight dedup + immediate CSS trigger + delegation
    let loadCalls = 0
    let cssCalls = 0
    let resolveImport!: (mod: unknown) => void
    const mountedCalls: Array<{ container: unknown; ctx: unknown }> = []
    const fakeHandle = {
      updateContext: () => {},
      setAnnotations: () => {},
      focusAnchor: async () => {},
      destroy: () => {},
    }

    const viewer = createLazySheetCanvasViewer({
      ensureCss: () => {
        cssCalls += 1
      },
      loadModule: () => {
        loadCalls += 1
        return new Promise((r) => {
          resolveImport = r
        })
      },
    })

    expect(viewer.id).toBe('sheet-canvas')
    expect(viewer.pluginId).toBe('sheet')
    expect(viewer.priority).toBe(100)

    const fakeContainer = { ownerDocument: {} }
    const p1 = viewer.mount(fakeContainer, finCtx)
    const p2 = viewer.mount(fakeContainer, docCtx)
    expect(cssCalls).toBe(2)
    expect(loadCalls).toBe(1)

    resolveImport({
      sheetCanvasViewer: {
        mount: async (container: unknown, ctx: unknown) => {
          mountedCalls.push({ container, ctx })
          return fakeHandle
        },
      },
    })

    const [h1, h2] = await Promise.all([p1, p2])
    expect(h1).toBe(fakeHandle)
    expect(h2).toBe(fakeHandle)
    expect(mountedCalls).toHaveLength(2)

    // Failure recovery + missing-export guard + registerLazySheetViewers
    let attempt = 0
    const retryViewer = createLazySheetCanvasViewer({
      ensureCss: () => {},
      loadModule: async () => {
        attempt += 1
        if (attempt === 1) throw new Error('network_offline')
        if (attempt === 2) return {}
        return { sheetCanvasViewer: { mount: async () => fakeHandle } }
      },
    })
    await expect(retryViewer.mount(fakeContainer, finCtx)).rejects.toThrow('network_offline')
    await expect(retryViewer.mount(fakeContainer, finCtx)).rejects.toThrow('missing sheetCanvasViewer.mount')
    await expect(retryViewer.mount(fakeContainer, finCtx)).resolves.toBe(fakeHandle)
    expect(attempt).toBe(3)

    const registered: unknown[] = []
    registerLazySheetViewers((v: unknown) => registered.push(v))
    expect(registered).toHaveLength(1)
  })

  it('4. lazy-sheet-viewer.js enforces craft & security hygiene (<150L, zero raw HTML injection / backdrop-filter / window.confirm)', async () => {
    const src = await readFile(path.join(WEB_DIR, 'kit', 'lazy-sheet-viewer.js'), 'utf8')
    const lineCount = src.split('\n').length
    expect(lineCount).toBeLessThan(150)
    expect(src).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/)
    expect(src).not.toMatch(/backdrop-filter/i)
    expect(src).not.toMatch(/\bwindow\.confirm\b/)
  })
})

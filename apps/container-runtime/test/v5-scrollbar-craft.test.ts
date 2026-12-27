import { readdir, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { serveChangelogPage } from '../server/domains/releases/changelog-page.ts'
import { listCssImports, readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createExternalRefsModalController } from '../web/features/v5-shell/external-refs-ui.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

const REPO_ROOT = path.resolve(WEB_DIR, '..', '..', '..')
const STYLES_DIR = path.join(WEB_DIR, 'styles')
const SCROLLBARS_CSS_PATH = path.join(STYLES_DIR, 'base', 'scrollbars.css')
const CHANGELOG_HTML_PATH = path.join(WEB_DIR, 'changelog.html')
const SHEET_CANVAS_CSS_PATH = path.join(WEB_DIR, 'sheet-canvas.css')
const OWNERSHIP_JSON_PATH = path.join(REPO_ROOT, 'MODULE_OWNERSHIP.json')

const MAX_SCROLLBARS_LINES = 180

async function walkCss(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await walkCss(full)))
    else if (e.name.endsWith('.css')) out.push(full)
  }
  return out
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * Remove every `@supports not selector(::-webkit-scrollbar) { ... }` block so any remaining
 * `scrollbar-width: thin` or `scrollbar-color` declaration can be caught as an unguarded
 * Chromium 121+ WebKit-disabling violation.
 */
function stripGuardedFirefoxSupportsBlocks(css: string): string {
  const bare = stripCssComments(css)
  const guardRe = /@supports\s+not\s+selector\(\s*::-webkit-scrollbar\s*\)\s*\{/gi
  let out = ''
  let cursor = 0
  for (const match of bare.matchAll(guardRe)) {
    const start = match.index ?? 0
    if (start < cursor) continue
    out += bare.slice(cursor, start)
    let depth = 0
    let i = start + match[0].length - 1
    for (; i < bare.length; i += 1) {
      const ch = bare[i]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          i += 1
          break
        }
      }
    }
    cursor = i
  }
  out += bare.slice(cursor)
  return out
}

function extractAllCssBlocks(css: string, selectorNeedle: string): string[] {
  const bare = stripCssComments(css)
  const blocks: string[] = []
  let from = 0
  while (true) {
    const idx = bare.indexOf(selectorNeedle, from)
    if (idx < 0) break
    const open = bare.indexOf('{', idx)
    const close = bare.indexOf('}', open)
    if (open > idx && close > open) blocks.push(bare.slice(open + 1, close))
    from = close > open ? close + 1 : idx + selectorNeedle.length
  }
  return blocks
}

function extractCssBlock(css: string, selectorNeedle: string): string {
  const blocks = extractAllCssBlocks(css, selectorNeedle)
  expect(blocks.length, `missing selector ${selectorNeedle}`).toBeGreaterThan(0)
  return blocks[0]!
}

function braceBalance(css: string): number {
  const bare = stripCssComments(css).replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""')
  let depth = 0
  for (const ch of bare) {
    if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
    if (depth < 0) return -1
  }
  return depth
}

describe('XuZhang V5 Unified Flagship Scrollbar Craft System', () => {
  it('1. Registers styles/base/scrollbars.css <= 180L, imported early in styles.css, standalone /changelog, and MODULE_OWNERSHIP.json', async () => {
    const [sbCss, manifestCss, changelogHtml, ownershipRaw] = await Promise.all([
      readFile(SCROLLBARS_CSS_PATH, 'utf8'),
      readFile(path.join(WEB_DIR, 'styles.css'), 'utf8'),
      readFile(CHANGELOG_HTML_PATH, 'utf8'),
      readFile(OWNERSHIP_JSON_PATH, 'utf8'),
    ])

    const lines = sbCss.trimEnd().split('\n').length
    expect(lines, `scrollbars.css has ${lines} lines (max ${MAX_SCROLLBARS_LINES})`).toBeLessThanOrEqual(MAX_SCROLLBARS_LINES)
    expect(sbCss.endsWith('\n')).toBe(true)
    expect(braceBalance(sbCss)).toBe(0)
    expect(sbCss.toLowerCase()).not.toContain('backdrop-filter')
    // Zero warm beige/yellow tints in scrollbar stylesheet
    expect(stripCssComments(sbCss)).not.toMatch(/#(?:FFF[89A-E][0-9A-F]{2}|FDF[89]|FBF|FCF[89]|F7EE|E2A9|B471|A668)/i)

    // Imported early in styles.css (right after tokens.css & base.css, before feature layers)
    const imports = listCssImports(manifestCss)
    const baseIdx = imports.indexOf('./styles/base.css')
    const sbIdx = imports.indexOf('./styles/base/scrollbars.css')
    expect(baseIdx).toBeGreaterThanOrEqual(0)
    expect(sbIdx).toBe(baseIdx + 1)

    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('*::-webkit-scrollbar-button')
    expect(resolvedCss).toContain('*::-webkit-scrollbar-corner')
    expect(resolvedCss).toContain('@supports not selector(::-webkit-scrollbar)')

    // Standalone /changelog loads unified scrollbars.css before changelog.css
    const sbLinkIdx = changelogHtml.indexOf('/styles/base/scrollbars.css')
    const clLinkIdx = changelogHtml.indexOf('/styles/changelog.css')
    expect(sbLinkIdx).toBeGreaterThan(-1)
    expect(clLinkIdx).toBeGreaterThan(sbLinkIdx)

    // Registered cleanly in MODULE_OWNERSHIP.json
    const ownership = JSON.parse(ownershipRaw) as {
      repositories: {
        'agentrouter-container': {
          sharedCore: { paths: string[] }
          zones: Array<{ id: string; paths: string[] }>
        }
      }
    }
    expect(ownership.repositories['agentrouter-container'].sharedCore.paths).toContain(
      'apps/container-runtime/web/styles/base/scrollbars.css',
    )
    const toolingZone = ownership.repositories['agentrouter-container'].zones.find((z) => z.id === 'tooling-ci')
    expect(toolingZone?.paths).toContain('apps/container-runtime/test/v5-scrollbar-craft.test.ts')
  })

  it('2. Serves standalone /changelog HTML with content-hash versioned /styles/base/scrollbars.css?v=...', async () => {
    let statusCode = 0
    let bodyBuf: Buffer = Buffer.alloc(0)
    const fakeReq = { headers: {} } as IncomingMessage
    const fakeRes = {
      writeHead(code: number) {
        statusCode = code
        return fakeRes
      },
      end(chunk?: Buffer | string) {
        if (chunk) bodyBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
        return fakeRes
      },
    } as unknown as ServerResponse

    await serveChangelogPage(WEB_DIR, false, fakeReq, fakeRes)
    expect(statusCode).toBe(200)
    const html = bodyBuf.toString('utf8')
    expect(html).toMatch(/href="\/styles\/base\/scrollbars\.css\?v=[0-9a-f]{16}"/)
    expect(html).toMatch(/href="\/styles\/changelog\.css\?v=[0-9a-f]{16}"/)
  })

  it('3. Defines Misty Alabaster x Twilight Indigo floating-pill geometry, zero arrows/corners, compact & wide sheet variants', async () => {
    const sbCss = await readFile(SCROLLBARS_CSS_PATH, 'utf8')
    const bare = stripCssComments(sbCss)

    const baseBar = extractCssBlock(sbCss, '*::-webkit-scrollbar {')
    expect(baseBar).toMatch(/\bwidth\s*:\s*10px\b/)
    expect(baseBar).toMatch(/\bheight\s*:\s*10px\b/)

    const cornerBlock = extractCssBlock(sbCss, '*::-webkit-scrollbar-corner {')
    expect(cornerBlock).toMatch(/\bbackground\s*:\s*transparent\b/)

    const buttonBlock = extractCssBlock(sbCss, '*::-webkit-scrollbar-button {')
    expect(buttonBlock).toMatch(/\bdisplay\s*:\s*none\b/)

    const thumbRest = extractCssBlock(sbCss, '*::-webkit-scrollbar-thumb {')
    expect(thumbRest).toContain('rgba(43, 37, 66, 0.14)')
    expect(thumbRest).toMatch(/\bbackground-clip\s*:\s*content-box\b/)
    expect(thumbRest).toMatch(/\bborder\s*:\s*3px solid transparent\b/)
    expect(thumbRest).toMatch(/\bborder-radius\s*:\s*999px\b/)

    const containerHoverIdx = bare.indexOf('*:hover::-webkit-scrollbar-thumb')
    const thumbHoverIdx = bare.indexOf('*::-webkit-scrollbar-thumb:hover')
    const thumbActiveIdx = bare.indexOf('*::-webkit-scrollbar-thumb:active')
    expect(containerHoverIdx).toBeGreaterThan(-1)
    expect(thumbHoverIdx).toBeGreaterThan(containerHoverIdx)
    expect(thumbActiveIdx).toBeGreaterThan(thumbHoverIdx)

    const thumbHover = extractCssBlock(sbCss, '*::-webkit-scrollbar-thumb:hover {')
    expect(thumbHover).toContain('rgba(91, 77, 150, 0.44)')
    expect(thumbHover).toMatch(/\bborder\s*:\s*2px solid transparent\b/)

    const thumbActive = extractCssBlock(sbCss, '*::-webkit-scrollbar-thumb:active {')
    expect(thumbActive).toContain('rgba(91, 77, 150, 0.62)')

    // Compact variant coverage
    for (const sel of ['.v5-a3-list', '.v5-wx-body', '.v5-agent-viewport', '.v5-rail-body', '.v5-s2d-stream-host']) {
      expect(bare, `compact variant missing ${sel}`).toContain(`${sel}::-webkit-scrollbar`)
    }

    // Wide Spreadsheet / Data-Table / Canvas variant coverage
    for (const sel of [
      '.sheet-viewer',
      '.sheet-table-scroll',
      '.v5-sheet-wrap',
      '.v5-sheet-scroll',
      '.v5-canvas-body',
      '.doc-canvas-scroll',
      '.v5-a4-desk',
      'pre',
    ]) {
      expect(bare, `wide variant missing ${sel}`).toContain(`${sel}::-webkit-scrollbar`)
    }

    // Firefox fallback strictly inside @supports not selector(::-webkit-scrollbar)
    expect(bare).toMatch(/@supports\s+not\s+selector\(\s*::-webkit-scrollbar\s*\)\s*\{[\s\S]*scrollbar-width\s*:\s*thin[\s\S]*scrollbar-color\s*:\s*rgba\(43,\s*37,\s*66,\s*0\.22\)\s*transparent/)
  })

  it('4. Guarantees ZERO unguarded scrollbar-width: thin or scrollbar-color outside @supports not selector(::-webkit-scrollbar) across web/styles/** and sheet-canvas.css', async () => {
    const cssFiles = [...(await walkCss(STYLES_DIR)), SHEET_CANVAS_CSS_PATH]
    const violations: string[] = []

    for (const file of cssFiles) {
      const src = await readFile(file, 'utf8')
      const rel = path.relative(WEB_DIR, file).replace(/\\/g, '/')
      const unguarded = stripGuardedFirefoxSupportsBlocks(src)

      if (/\bscrollbar-width\s*:\s*thin\b/i.test(unguarded)) {
        violations.push(`${rel}: unguarded 'scrollbar-width: thin' breaks Chromium 121+ ::-webkit-scrollbar`)
      }
      if (/\bscrollbar-color\s*:/i.test(unguarded)) {
        violations.push(`${rel}: unguarded 'scrollbar-color' breaks Chromium 121+ ::-webkit-scrollbar`)
      }
    }

    expect(violations).toEqual([])
  })

  it('5. Preserves all intentionally hidden horizontal tab strips (scrollbar-width: none) and removes conflicting scattered sliver overrides', async () => {
    const checks: Array<{ rel: string; selector: string; expectWebkitHidden: boolean }> = [
      { rel: 'styles/features/v5-canvas/index.css', selector: '.v5-sheet-tabs-l', expectWebkitHidden: true },
      { rel: 'styles/features/workspace-split/canvas-toolbar-host.css', selector: '.canvas-file-tabs', expectWebkitHidden: true },
      { rel: 'styles/features/workroom/motion-responsive.css', selector: '.cosmos-filters', expectWebkitHidden: true },
      { rel: 'styles/features/workroom/astra-design-system.css', selector: '.preview-tabs-rail', expectWebkitHidden: false },
      { rel: 'styles/features/workroom/astra-design-system.css', selector: '.preview-tabs-controls', expectWebkitHidden: false },
      { rel: 'sheet-canvas.css', selector: '.sheet-tabs-bar', expectWebkitHidden: true },
      { rel: 'sheet-canvas.css', selector: '.sheet-kpi-strip', expectWebkitHidden: true },
    ]

    for (const { rel, selector, expectWebkitHidden } of checks) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      const blocks = extractAllCssBlocks(src, `${selector} {`)
      expect(
        blocks.some((b) => /\bscrollbar-width\s*:\s*none\b/.test(b)),
        `${rel} ${selector} lost scrollbar-width: none`,
      ).toBe(true)
      if (expectWebkitHidden) {
        const wkBlocks = extractAllCssBlocks(src, `${selector}::-webkit-scrollbar`)
        expect(
          wkBlocks.some((b) => /\bdisplay\s*:\s*none\b/.test(b)),
          `${rel} ${selector}::-webkit-scrollbar lost display: none`,
        ).toBe(true)
      }
    }

    // Scattered raw sliver overrides must NOT linger outside styles/base/scrollbars.css
    const cssFiles = await walkCss(STYLES_DIR)
    const lingeringSlivers: string[] = []
    for (const file of cssFiles) {
      if (path.resolve(file) === path.resolve(SCROLLBARS_CSS_PATH)) continue
      const src = stripCssComments(await readFile(file, 'utf8'))
      const rel = path.relative(WEB_DIR, file).replace(/\\/g, '/')
      // Only hidden-scrollbar (`display: none`) rules are allowed outside scrollbars.css
      const matches = src.matchAll(/([^\n{}]*::-webkit-scrollbar[^{]*)\{([^}]*)\}/g)
      for (const m of matches) {
        const sel = (m[1] ?? '').trim()
        const body = (m[2] ?? '').trim()
        if (!/\bdisplay\s*:\s*none\b/i.test(body)) {
          lingeringSlivers.push(`${rel}: ${sel} { ${body} }`)
        }
      }
    }
    expect(lingeringSlivers).toEqual([])
  })
})

describe('External Refs Modal WeChat Quick-Entry Strip (Zero-Jargon, Single-Modal Handoff)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    state.me = null
  })

  function createMiniDomEnv() {
    class MiniNode {
      nodeType = 1
      tagName: string
      id = ''
      className = ''
      attributes = new Map<string, string>()
      dataset: Record<string, string> = {}
      style: Record<string, string> = {}
      childNodes: Array<MiniNode | { nodeType: 3; textContent: string; parentNode: MiniNode | null }> = []
      parentNode: MiniNode | null = null
      listeners = new Map<string, Array<(e: unknown) => void>>()
      constructor(tag: string) { this.tagName = tag.toUpperCase() }
      get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
      set textContent(v: string) { this.childNodes = v ? [{ nodeType: 3, textContent: String(v), parentNode: this }] : [] }
      get firstChild(): MiniNode | { nodeType: 3; textContent: string; parentNode: MiniNode | null } | null {
        return this.childNodes[0] ?? null
      }
      appendChild<T extends MiniNode | { nodeType: 3; textContent: string; parentNode: MiniNode | null }>(c: T): T {
        c.parentNode = this
        this.childNodes.push(c)
        return c
      }
      removeChild<T extends MiniNode | { nodeType: 3; textContent: string; parentNode: MiniNode | null }>(c: T): T {
        const idx = this.childNodes.indexOf(c)
        if (idx >= 0) this.childNodes.splice(idx, 1)
        c.parentNode = null
        return c
      }
      remove() { this.parentNode?.removeChild(this) }
      setAttribute(k: string, v: string) {
        this.attributes.set(k, String(v))
        if (k === 'id') this.id = String(v)
        if (k === 'class') this.className = String(v)
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
          this.dataset[camel] = String(v)
        }
      }
      getAttribute(k: string) { return this.attributes.get(k) ?? null }
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      removeEventListener(type: string, fn: (e: unknown) => void) {
        this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn))
      }
      click() {
        for (const fn of [...(this.listeners.get('click') ?? [])]) {
          fn({ target: this, currentTarget: this, preventDefault: () => {}, stopPropagation: () => {} })
        }
      }
      findByTestId(tid: string): MiniNode | null {
        if (this.dataset.testid === tid) return this
        for (const c of this.childNodes) {
          if (c.nodeType === 1) {
            const hit = (c as MiniNode).findByTestId(tid)
            if (hit) return hit
          }
        }
        return null
      }
    }
    const body = new MiniNode('BODY')
    const dispatched: Array<{ type: string; detail?: Record<string, unknown> }> = []
    const doc = {
      body,
      createElement: (tag: string) => new MiniNode(tag),
      createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
      createTextNode: (text: string) => ({ nodeType: 3 as const, textContent: String(text), parentNode: null }),
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const win = {
      document: doc,
      dispatchEvent: (evt: { type: string; detail?: Record<string, unknown> }) => {
        dispatched.push(evt)
        return true
      },
    }
    return { doc, win, body, dispatched }
  }

  it('6. Hides WeChat strip for guests/unauthenticated, shows bound/unbound status for authenticated users, closes modal cleanly, and dispatches xuzhang:open-wechat-bind-modal', async () => {
    const extRefsSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-shell', 'external-refs-ui.js'), 'utf8')
    expect(extRefsSrc.split('\n').length).toBeLessThanOrEqual(800)
    expect(extRefsSrc).not.toMatch(/\.innerHTML\s*=|backdrop-filter/i)

    const apiClient = {
      getProjectExternalRefCatalog: vi.fn(async () => ({ personalSpace: { folders: [], files: [] }, projects: [] })),
    }
    const bannedJargonRe = /端点|连接器|长轮询|租约|分片|ilink|token|通道|webhook|沙箱|索引|ssrf|\baes\b/i

    // A. Guest / unauthenticated: strip stays cleanly hidden
    state.me = { authenticated: true, isGuest: true, subject: 'gst_1' }
    const guestEnv = createMiniDomEnv()
    const guestCtrl = createExternalRefsModalController({ doc: guestEnv.doc, win: guestEnv.win, apiClient })
    await guestCtrl.openMountModal('prj_guest_1', [])
    expect(guestEnv.body.findByTestId('ext-ref-wechat-strip')).toBeNull()
    guestCtrl.destroy()

    // B. Authenticated non-guest + active WeChat binding -> shows green `已连接 · 管理`, zero jargon, closes modal & dispatches event
    state.me = { authenticated: true, isGuest: false, subject: 'usr_1' }
    const authEnv = createMiniDomEnv()
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ endpoints: [{ id: 'ep_wx_1', kind: 'wechat_ilink', status: 'active' }] }),
    }))
    const authCtrl = createExternalRefsModalController({
      doc: authEnv.doc,
      win: authEnv.win,
      fetchImpl: fetchMock,
      apiClient,
    })
    await authCtrl.openMountModal('prj_wx_42', [])
    await vi.waitFor(() => {
      const btn = authEnv.body.findByTestId('ext-ref-wechat-btn')
      expect(btn?.textContent).toContain('已连接 · 管理')
    })

    const strip = authEnv.body.findByTestId('ext-ref-wechat-strip')!
    expect(strip.textContent).toContain('微信收件')
    expect(strip.textContent).toContain('从微信发来的资料可直接归入本项目或个人收件箱')
    expect(strip.textContent).not.toMatch(bannedJargonRe)

    // Click button -> closes External Refs modal cleanly (no stacked modals!) & dispatches handoff event with projectId
    authEnv.body.findByTestId('ext-ref-wechat-btn')!.click()
    expect(authCtrl.isOpen()).toBe(false)
    expect(authEnv.body.findByTestId('mount-ref-modal')).toBeNull()
    expect(authEnv.dispatched).toHaveLength(1)
    expect(authEnv.dispatched[0]?.type).toBe('xuzhang:open-wechat-bind-modal')
    expect(authEnv.dispatched[0]?.detail).toEqual({ source: 'external_refs_modal', projectId: 'prj_wx_42' })

    // C. Paused & reauth_required statuses render exact zero-jargon labels
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ endpoints: [{ id: 'ep_wx_1', kind: 'wechat_ilink', status: 'paused' }] }),
    })
    await authCtrl.openMountModal('prj_wx_42', [])
    await vi.waitFor(() => expect(authEnv.body.findByTestId('ext-ref-wechat-btn')?.textContent).toContain('已暂停 · 管理'))
    authCtrl.close()

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ endpoints: [{ id: 'ep_wx_1', kind: 'wechat_ilink', status: 'reauth_required' }] }),
    })
    await authCtrl.openMountModal('prj_wx_42', [])
    await vi.waitFor(() => expect(authEnv.body.findByTestId('ext-ref-wechat-btn')?.textContent).toContain('需重连'))
    authCtrl.destroy()
  })
})

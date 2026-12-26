import { describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { detectPreviewKind, isNonTextBinaryFile } from '../web/features/v5-canvas/dom-utils.js'
import {
  HTML_DRAFT_SANDBOX_ATTR,
  mountHtmlDraftViewer,
  sanitizeChoiceText,
  validateArtifactChoiceMessage,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/features/v5-canvas/html-draft-viewer.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createArtifactGuestShareViewController } from '../web/features/v5-artifacts/share-guest-artifact-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createShareGuestViewController } from '../web/features/v5-extras/share-guest-view.js'

// ---- Lightweight Deterministic DOM Harness --------------------------------------------------------------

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
  title = ''
  href = ''
  src = ''
  alt = ''
  download = ''
  rel = ''
  disabled = false
  focused = false
  clientWidth = 1200
  contentWindow: { postMessage: ReturnType<typeof vi.fn> } | null = null
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
    if (this.tagName === 'IFRAME') {
      this.contentWindow = { postMessage: vi.fn() }
    }
  }
  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }
  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1)
  }
  get firstChild(): MiniElement | MiniTextNode | null {
    return this.childNodes[0] ?? null
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this.childNodes = val === '' ? [] : [new MiniTextNode(String(val))]
  }
  appendChild<T extends MiniElement | MiniTextNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  removeChild<T extends MiniElement | MiniTextNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of [...this.childNodes]) c.parentNode = null
    this.childNodes = []
    for (const n of nodes) {
      if (typeof n === 'string') this.appendChild(new MiniTextNode(n))
      else if (n) this.appendChild(n)
    }
  }
  remove() {
    this.parentNode?.removeChild(this)
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value))
    if (name === 'id') this.id = String(value)
    if (name === 'class') this.className = String(value)
    if (name === 'type') this.type = String(value)
    if (name === 'src') this.src = String(value)
    if (name === 'href') this.href = String(value)
    if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
      this.dataset[camel] = String(value)
    }
  }
  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    return this.attributes.has(name) ? this.attributes.get(name)! : null
  }
  removeAttribute(name: string) {
    this.attributes.delete(name)
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(type, list.filter((f) => f !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const e: Record<string, unknown> & { defaultPrevented: boolean } = {
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
      target: this,
      currentTarget: this,
      ...evt,
    }
    for (const fn of [...(this.listeners.get(String(e.type ?? '')) || [])]) fn(e)
    return !e.defaultPrevented
  }
  click() {
    if (!this.disabled) this.dispatchEvent({ type: 'click' })
  }
  focus() {
    this.focused = true
  }
  matches(selector: string): boolean {
    const attrMatches = [...selector.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)]
    const clean = selector.replace(/\[[^\]]+\]/g, '')
    for (const m of attrMatches) {
      const attr = m[1] ?? ''
      const expected = m[2]
      const actual = attr.startsWith('data-')
        ? this.dataset[attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
        : this.getAttribute(attr)
      if (expected !== undefined ? actual !== expected : actual === undefined || actual === null) return false
    }
    const tokens = clean.match(/([#.][^#.]+)|([^#.]+)/g) || []
    for (const tok of tokens) {
      if (tok.startsWith('#')) { if (this.id !== tok.slice(1)) return false }
      else if (tok.startsWith('.')) { if (!this.classList.contains(tok.slice(1))) return false }
      else if (tok && this.tagName !== tok.toUpperCase()) return false
    }
    return true
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (n: MiniElement) => {
      for (const c of n.children) {
        if (c.matches(selector)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createMiniEnv(pathname = '/share/tok_demo') {
  const body = new MiniElement('BODY')
  const winListeners = new Map<string, Array<(e: unknown) => void>>()
  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (t: string) => new MiniTextNode(t),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  }
  const win = {
    location: { origin: 'https://xuzhang.test', pathname, search: '' },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type) || []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = winListeners.get(type)
      if (!list) return
      winListeners.set(type, list.filter((f) => f !== fn))
    },
    dispatchEvent(evt: Record<string, unknown>) {
      for (const fn of [...(winListeners.get(String(evt.type)) || [])]) fn(evt)
      return true
    },
    getListenerCount(type: string) {
      return (winListeners.get(type) || []).length
    },
  }
  ;(globalThis as unknown as { document?: unknown }).document = doc
  return { doc, win, body }
}

function makeJsonResponse(status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  const hdrs = new Map<string, string>([['content-type', 'application/json; charset=utf-8']])
  for (const [k, v] of Object.entries(extraHeaders)) hdrs.set(k.toLowerCase(), v)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => hdrs.get(k.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)).buffer,
  }
}

describe('XuZhang V5 Track Blue-4: HTML Draft Sandbox Viewer & Public Guest Artifact/Pack View', () => {
  it('classifies .html/.htm as html_draft while keeping .svg blocked as binary', () => {
    expect(detectPreviewKind({ filename: 'PPT排版设计稿.html' })).toBe('html_draft')
    expect(detectPreviewKind({ filename: 'cover.HTM' })).toBe('html_draft')
    expect(detectPreviewKind({ filename: 'draft', mimeType: 'text/html' })).toBe('html_draft')
    expect(detectPreviewKind({ filename: 'evil.svg', mimeType: 'image/svg+xml' })).toBe('binary')
    expect(isNonTextBinaryFile({ filename: 'PPT排版设计稿.html' })).toBe(true)
  })

  it('mounts strict <iframe sandbox="allow-scripts"> ONLY, validates bridgeNonce/source/origin/size/rate-limit, and enforces ZERO auto-send (RT-01/RT-03)', () => {
    const env = createMiniEnv('/')
    const host = env.doc.createElement('div')
    const composerInput = env.doc.createElement('textarea')
    composerInput.id = 'v5-c3-input'
    env.body.appendChild(host)
    env.body.appendChild(composerInput)

    const quoteEvents: Array<Record<string, unknown>> = []
    const toasts: string[] = []
    env.win.addEventListener('xuzhang:quote-to-chat', (e: unknown) => {
      quoteEvents.push(((e as { detail?: Record<string, unknown> })?.detail) || {})
    })

    let fakeNow = 10_000
    const viewer = mountHtmlDraftViewer(host, {
      file: { id: 'fil_html1', filename: 'PPT排版设计稿.html', versionNum: 4 },
      artifactId: 'art_html01',
      projectId: 'prj_demo',
      previewUrl: '/api/container/v1/projects/prj_demo/artifacts/art_html01/html-preview?bridge=1&versionNum=4',
      doc: env.doc,
      win: env.win,
      nowFn: () => fakeNow,
      onShowToast: (m: string) => toasts.push(m),
    })

    const iframe = viewer.getIframe() as MiniElement
    expect(iframe).not.toBeNull()
    expect(iframe.className).toBe('v5-html-draft-frame')
    expect(iframe.getAttribute('sandbox')).toBe(HTML_DRAFT_SANDBOX_ATTR)
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-forms')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-popups')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-modals')
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')

    // Load fires 128-bit hex bridgeNonce handshake
    const nonce = viewer.getBridgeNonce()
    expect(nonce).toMatch(/^[a-f0-9]{32}$/)
    iframe.dispatchEvent({ type: 'load' })
    expect(iframe.contentWindow?.postMessage).toHaveBeenCalledWith(
      { type: 'xuzhang:artifact-init', nonce, artifactId: 'art_html01', readOnly: false },
      '*',
    )

    // Adversarial messages MUST ALL be dropped:
    const badCases = [
      { source: {}, origin: 'null', data: { type: 'xuzhang:artifact-choice', nonce, label: '方案 A' } }, // wrong source
      { source: iframe.contentWindow, origin: 'https://evil.test', data: { type: 'xuzhang:artifact-choice', nonce, label: '方案 A' } }, // non-null origin
      { source: iframe.contentWindow, origin: 'null', data: { type: 'xuzhang:artifact-choice', nonce: 'wrong', label: '方案 A' } }, // wrong nonce
      { source: iframe.contentWindow, origin: 'null', data: { type: 'xuzhang:artifact-choice', nonce, label: '方案 A', autoSend: true } }, // extra forbidden key
      { source: iframe.contentWindow, origin: 'null', data: { type: 'xuzhang:artifact-choice', nonce, label: '方案 A', summary: 'x'.repeat(2500) } }, // > 2048B
      { source: iframe.contentWindow, origin: 'null', data: { type: 'xuzhang:artifact-choice', nonce, label: '   ' } }, // empty label
    ]
    for (const bad of badCases) {
      env.win.dispatchEvent({ type: 'message', ...bad })
    }
    expect(quoteEvents.length).toBe(0)
    expect(composerInput.value).toBe('')

    // Valid choice with XSS payload + bidi/control chars -> sanitized plain text, quotes & pre-fills empty input, ZERO auto-send
    env.win.dispatchEvent({
      type: 'message',
      source: iframe.contentWindow,
      origin: 'null',
      data: {
        type: 'xuzhang:artifact-choice',
        nonce,
        optionId: 'scheme-b',
        label: '方案 B\u202e <img src=x onerror=alert(1)>',
        summary: '高密度双栏矩阵\u0007',
      },
    })
    expect(quoteEvents.length).toBe(1)
    expect(String(quoteEvents[0]?.sectionTitle)).not.toContain('\u202e')
    expect(String(quoteEvents[0]?.selectedText)).not.toContain('\u0007')
    expect(composerInput.value).toContain('采用「方案 B <img src=x onerror=alert(1)>」')
    expect(composerInput.focused).toBe(true)
    expect(toasts[0]).toContain('确认后即可发送')

    // Rate limit (< 300ms) drops immediate burst
    fakeNow += 100
    env.win.dispatchEvent({
      type: 'message',
      source: iframe.contentWindow,
      origin: 'null',
      data: { type: 'xuzhang:artifact-choice', nonce, label: '方案 C' },
    })
    expect(quoteEvents.length).toBe(1)

    // After 300ms, existing composer text is NEVER overwritten
    fakeNow += 400
    composerInput.value = '我已输入自定义修改意见'
    env.win.dispatchEvent({
      type: 'message',
      source: iframe.contentWindow,
      origin: 'null',
      data: { type: 'xuzhang:artifact-choice', nonce, label: '方案 C' },
    })
    expect(quoteEvents.length).toBe(2)
    expect(composerInput.value).toBe('我已输入自定义修改意见')

    // Reload rotates bridgeNonce
    viewer.reload()
    expect(viewer.getBridgeNonce()).toMatch(/^[a-f0-9]{32}$/)
    expect(viewer.getBridgeNonce()).not.toBe(nonce)
    viewer.destroy()

    // Pure helpers check
    expect(sanitizeChoiceText('a\u0000b\u202ec', 10)).toBe('abc')
    expect(validateArtifactChoiceMessage(null, { expectedSource: {}, expectedNonce: 'x' })).toBeNull()
  })

  it('disables choice bridge completely in readOnly guest mode (0 message listeners, 0 init handshake)', () => {
    const env = createMiniEnv('/share/html_tok')
    const host = env.doc.createElement('div')
    env.body.appendChild(host)

    const viewer = mountHtmlDraftViewer(host, {
      artifact: { artifactId: 'art_html01', title: '封面设计稿.html', versionLabel: 'v2' },
      previewUrl: '/api/public/v1/shares/html_tok/artifacts/art_html01/html-preview',
      readOnly: true,
      allowSelectionBridge: true, // readOnly MUST override this!
      doc: env.doc,
      win: env.win,
    })

    expect(viewer.isBridgeEnabled()).toBe(false)
    expect(viewer.getBridgeNonce()).toBe('')
    expect(env.win.getListenerCount('message')).toBe(0)
    const iframe = viewer.getIframe() as MiniElement
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    iframe.dispatchEvent({ type: 'load' })
    expect(iframe.contentWindow?.postMessage).not.toHaveBeenCalled()
    viewer.destroy()
  })

  it('renders public /share/:token single HTML draft, pack showcase, allowDownload=false enforcement, passcode unlock (403/429/200), and 404/410 states', async () => {
    // 1. Pack showcase with allowDownload=true -> shows artifact list + 1-click ZIP + switches preview
    const envPack = createMiniEnv('/share/pack_tok')
    const packHost = envPack.doc.createElement('div')
    envPack.body.appendChild(packHost)
    const packFetch = vi.fn(async (url: string) => {
      if (url === '/api/public/v1/shares/pack_tok') {
        return makeJsonResponse(200, {
          shareKind: 'artifact',
          scope: 'pack',
          title: '智慧政务云一期 · 正式正件',
          versionMode: 'live_head',
          allowDownload: true,
          requiresPasscode: false,
          unlocked: true,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          packDownloadUrl: '/api/public/v1/shares/pack_tok/pack.zip',
          artifacts: [
            {
              artifactId: 'art_html01',
              kind: 'design_draft',
              kindLabel: 'HTML 设计稿',
              title: 'PPT排版设计稿.html',
              summary: '交互比稿',
              filename: 'PPT排版设计稿.html',
              previewKind: 'html_draft',
              bytes: 48000,
              versionLabel: 'v4',
              htmlPreviewUrl: '/api/public/v1/shares/pack_tok/artifacts/art_html01/html-preview',
              contentUrl: '/api/public/v1/shares/pack_tok/artifacts/art_html01/content',
            },
            {
              artifactId: 'art_md01',
              kind: 'official',
              kindLabel: '正式正件',
              title: '实施摘要.md',
              summary: '核心里程碑',
              filename: '实施摘要.md',
              previewKind: 'markdown',
              bytes: 2048,
              versionLabel: 'v3',
              contentUrl: '/api/public/v1/shares/pack_tok/artifacts/art_md01/content',
            },
          ],
        })
      }
      if (url.includes('/art_md01/content')) {
        return makeJsonResponse(200, '# 实施摘要\n\n- 180 天分阶段上线', { 'content-type': 'text/markdown' })
      }
      return makeJsonResponse(404, { error: { code: 'not_found' } })
    })

    const packGuest = createArtifactGuestShareViewController({
      token: 'pack_tok',
      hostEl: packHost,
      doc: envPack.doc,
      win: envPack.win,
      fetchImpl: packFetch,
    })
    await packGuest.mount(packHost)
    expect(packGuest.getViewState()).toBe('unlocked')
    expect(packHost.querySelector('#v5-art-guest-pack-view')).not.toBeNull()
    expect(packHost.querySelector('#v5-art-guest-pack-zip-btn')).not.toBeNull()
    expect(packHost.querySelector('.v5-html-draft-frame')?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(envPack.win.getListenerCount('message')).toBe(0)

    // Switch pack item to Markdown artifact
    packHost.querySelector('[data-artifact-id="art_md01"]')?.click()
    await new Promise((r) => setTimeout(r, 15))
    expect(packGuest.getSelectedArtifactId()).toBe('art_md01')
    expect(packHost.textContent).toContain('180 天分阶段上线')
    packGuest.destroy()

    // 2. allowDownload === false hides ALL download & ZIP controls
    const envNoDl = createMiniEnv('/share/nodl_tok')
    const noDlHost = envNoDl.doc.createElement('div')
    envNoDl.body.appendChild(noDlHost)
    const noDlGuest = createArtifactGuestShareViewController({
      token: 'nodl_tok',
      hostEl: noDlHost,
      doc: envNoDl.doc,
      win: envNoDl.win,
      initialData: {
        shareKind: 'artifact',
        scope: 'pack',
        title: '受控只读包',
        versionMode: 'locked_snapshot',
        allowDownload: false,
        requiresPasscode: false,
        unlocked: true,
        packDownloadUrl: '/api/public/v1/shares/nodl_tok/pack.zip',
        artifacts: [
          {
            artifactId: 'art_1',
            title: '设计稿.html',
            filename: '设计稿.html',
            previewKind: 'html_draft',
            versionLabel: 'v2',
            htmlPreviewUrl: '/api/public/v1/shares/nodl_tok/artifacts/art_1/html-preview',
          },
        ],
      },
    })
    await noDlGuest.mount(noDlHost)
    expect(noDlHost.querySelector('#v5-art-guest-pack-zip-btn')).toBeNull()
    expect(noDlHost.querySelector('[data-action="download-pack-item"]')).toBeNull()
    expect(noDlHost.textContent).toContain('仅在线只读浏览')
    noDlGuest.destroy()

    // 3. Passcode flow (403 -> 429 retry-after -> 200 unlock)
    const envPc = createMiniEnv('/share/pc_tok')
    const pcHost = envPc.doc.createElement('div')
    envPc.body.appendChild(pcHost)
    let unlocked = false
    let unlockAttempt = 0
    const pcFetch = vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      if (url === '/api/public/v1/shares/pc_tok/unlock' && init?.method === 'POST') {
        unlockAttempt += 1
        if (unlockAttempt === 1) return makeJsonResponse(403, { error: { code: 'invalid_passcode' } })
        if (unlockAttempt === 2) return makeJsonResponse(429, { error: { code: 'rate_limited' } }, { 'retry-after': '45' })
        unlocked = true
        return makeJsonResponse(200, { shareAccessToken: 'sat_art_ok' })
      }
      if (url === '/api/public/v1/shares/pc_tok') {
        return makeJsonResponse(200, {
          shareKind: 'artifact',
          scope: 'single_artifact',
          title: '机密方案.html',
          versionMode: 'locked_snapshot',
          allowDownload: true,
          requiresPasscode: true,
          unlocked,
          artifacts: unlocked
            ? [{ artifactId: 'art_sec', title: '机密方案.html', filename: '机密方案.html', previewKind: 'html_draft', versionLabel: 'v1', htmlPreviewUrl: '/api/public/v1/shares/pc_tok/artifacts/art_sec/html-preview' }]
            : [],
        })
      }
      return makeJsonResponse(404, {})
    })
    const pcGuest = createArtifactGuestShareViewController({
      token: 'pc_tok',
      hostEl: pcHost,
      doc: envPc.doc,
      win: envPc.win,
      fetchImpl: pcFetch,
    })
    await pcGuest.mount(pcHost)
    expect(pcGuest.getViewState()).toBe('passcode')

    const inp = pcHost.querySelector('#v5-art-pc-input')!
    inp.value = '0000'
    inp.dispatchEvent({ type: 'input' })
    pcHost.querySelector('#v5-art-pc-form')?.dispatchEvent({ type: 'submit' })
    await new Promise((r) => setTimeout(r, 15))
    expect(pcHost.querySelector('#v5-art-pc-error')?.textContent).toContain('密码不正确')

    pcHost.querySelector('#v5-art-pc-form')?.dispatchEvent({ type: 'submit' })
    await new Promise((r) => setTimeout(r, 15))
    expect(pcHost.querySelector('#v5-art-pc-error')?.textContent).toContain('45 秒')

    pcHost.querySelector('#v5-art-pc-form')?.dispatchEvent({ type: 'submit' })
    await new Promise((r) => setTimeout(r, 20))
    expect(pcGuest.getViewState()).toBe('unlocked')
    expect(pcHost.querySelector('#v5-art-guest-single-dl-btn')).not.toBeNull()
    pcGuest.destroy()

    // 4. Unified share-guest-view router: probes /api/public/v1/shares/:token first, falls back to legacy ONLY on 404, never on 410!
    const envRevoked = createMiniEnv('/share/rev_tok')
    const revHost = envRevoked.doc.createElement('div')
    envRevoked.body.appendChild(revHost)
    const revUrls: string[] = []
    const revCtrl = createShareGuestViewController({
      token: 'rev_tok',
      hostEl: revHost,
      doc: envRevoked.doc,
      win: envRevoked.win,
      fetchImpl: vi.fn(async (url: string) => {
        revUrls.push(url)
        return makeJsonResponse(410, { error: { code: 'share_revoked', message: '分享链接已被分享人撤销' } })
      }),
    })
    await revCtrl.mount(revHost)
    expect(revUrls).toEqual(['/api/public/v1/shares/rev_tok'])
    expect(revCtrl.getViewState()).toBe('revoked')
    expect(revHost.textContent).toContain('已被分享人撤销')
    revCtrl.destroy()

    const envLegacy = createMiniEnv('/share/leg_tok')
    const legHost = envLegacy.doc.createElement('div')
    envLegacy.body.appendChild(legHost)
    const legUrls: string[] = []
    const legCtrl = createShareGuestViewController({
      token: 'leg_tok',
      hostEl: legHost,
      doc: envLegacy.doc,
      win: envLegacy.win,
      fetchImpl: vi.fn(async (url: string) => {
        legUrls.push(url)
        if (url === '/api/public/v1/shares/leg_tok') {
          return makeJsonResponse(404, { error: { code: 'share_not_found' } })
        }
        return makeJsonResponse(200, {
          title: '旧版简报',
          scope: 'readme',
          requiresPasscode: false,
          unlocked: true,
          readme: { markdown: '# 旧版简报', version: 'v1' },
        })
      }),
    })
    await legCtrl.mount(legHost)
    expect(legUrls).toEqual(['/api/public/v1/shares/leg_tok', '/api/shares/leg_tok'])
    expect(legHost.querySelector('#v5x-guest-readme-sheet')).not.toBeNull()
    legCtrl.destroy()
  })

  it('classifies server-tagged .html files (previewKind=code + charset MIME) as html_draft while keeping SVG blocked', () => {
    expect(
      detectPreviewKind({
        filename: '方案A-现代蓝白风格.html',
        mimeType: 'text/html; charset=utf-8',
        previewKind: 'code',
      }),
    ).toBe('html_draft')
    expect(
      detectPreviewKind({
        filename: 'diagram.svg',
        mimeType: 'image/svg+xml',
        previewKind: 'html_draft',
      }),
    ).toBe('binary')
  })

  it('Round-1 UX regressions: renders guest .docx via docx-preview when previewPdfUrl is null (0 HTTP 503s, allowDownload=false) and reloads HTML draft to latest v2 URL', async () => {
    // 1. Public guest .docx without Gotenberg (`previewPdfUrl: null`) & `allowDownload: false`
    const env = createMiniEnv('/share/docx_tok')
    const host = env.doc.createElement('div')
    env.body.appendChild(host)
    const fetchedUrls: string[] = []
    const docxCtrl = createArtifactGuestShareViewController({
      token: 'docx_tok',
      hostEl: host,
      doc: env.doc,
      win: env.win,
      fetchImpl: vi.fn(async (url: string) => {
        fetchedUrls.push(url)
        if (url === '/api/public/v1/shares/docx_tok') {
          return makeJsonResponse(200, {
            shareKind: 'artifact',
            scope: 'single_artifact',
            title: '标书正文.docx',
            versionMode: 'live_head',
            allowDownload: false,
            requiresPasscode: false,
            unlocked: true,
            expiresAt: null,
            packDownloadUrl: null,
            artifacts: [
              {
                artifactId: 'art_docx_1',
                kind: 'official',
                kindLabel: '正式正件',
                title: '标书正文.docx',
                summary: '',
                filename: '标书正文.docx',
                mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                previewKind: 'a4_doc',
                bytes: 4096,
                sha256: 'a'.repeat(64),
                versionNum: 1,
                versionLabel: 'v1',
                updatedAt: '2026-12-27T00:00:00.000Z',
                contentUrl: '/api/public/v1/shares/docx_tok/artifacts/art_docx_1/content',
                previewPdfUrl: null,
                htmlPreviewUrl: null,
              },
            ],
          })
        }
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']]),
          arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
        }
      }),
      loadDocxPreview: async () => ({
        renderAsync: async (_buf: ArrayBuffer, stagingHost: MiniElement) => {
          const sec = env.doc.createElement('section')
          sec.className = 'ar-docx'
          sec.textContent = 'DOCX_GUEST_RENDERED_BODY'
          stagingHost.appendChild(sec)
        },
      }),
    })
    await docxCtrl.mount(host)
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchedUrls.some((u) => u.includes('/preview-pdf'))).toBe(false)
    expect(fetchedUrls).toContain('/api/public/v1/shares/docx_tok/artifacts/art_docx_1/content')
    expect(host.querySelector('.v5x-a4-page.is-docx-page')).not.toBeNull()
    expect(host.textContent).toContain('DOCX_GUEST_RENDERED_BODY')
    docxCtrl.destroy()

    // 2. HTML draft reloadDraft resolves latest version URL dynamically (v1 -> v2)
    let latestVer = 1
    const envHtml = createMiniEnv('/')
    const stage = envHtml.doc.createElement('div')
    envHtml.body.appendChild(stage)
    const viewer = mountHtmlDraftViewer(stage, {
      artifactId: 'art_html_1',
      projectId: 'prj_1',
      previewUrl: '/api/container/v1/projects/prj_1/artifacts/art_html_1/html-preview?bridge=1&versionNum=1',
      resolvePreviewUrl: () =>
        `/api/container/v1/projects/prj_1/artifacts/art_html_1/html-preview?bridge=1&versionNum=${latestVer}`,
      doc: envHtml.doc,
      win: envHtml.win,
    })
    expect(String(viewer.getIframe()?.src || '')).toContain('versionNum=1')
    latestVer = 2
    viewer.reload()
    expect(String(viewer.getIframe()?.src || '')).toContain('versionNum=2')
    viewer.destroy()
  })
})

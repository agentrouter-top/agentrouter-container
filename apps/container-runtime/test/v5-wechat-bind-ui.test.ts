import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readResolvedWebCss, WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildQrSvgPathData, createQrSvgElement, generateQrMatrix } from '../web/features/v5-shell/qr-svg.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createWechatBindModalController, WECHAT_COPY } from '../web/features/v5-shell/wechat-bind-modal.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createTopbarPopoversController } from '../web/features/v5-shell/topbar-popovers.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state, syncChatAndPreviewProject } from '../web/modules/state.js'

const QR_SVG_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'qr-svg.js')
const MODAL_JS_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'wechat-bind-modal.js')
const MODAL_CSS_PATH = path.join(WEB_DIR, 'styles', 'features', 'v5-shell', 'wechat-bind.css')
const ACCT_JS_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'account-popover.js')
const TOPBAR_JS_PATH = path.join(WEB_DIR, 'features', 'v5-shell', 'topbar-popovers.js')
const BANNED_JARGON_RE = /端点|连接器|长轮询|租约|分片|ilink|token|通道|webhook|沙箱|索引|ssrf|\baes\b/i

class MiniTextNode {
  nodeType = 3
  textContent: string
  parentNode: MiniElement | null = null
  constructor(text: string) { this.textContent = String(text) }
}

class MiniClassList {
  private set = new Set<string>()
  syncFromString(str: string) { this.set = new Set(String(str || '').split(/\s+/).filter(Boolean)) }
  add(...tokens: string[]) { for (const t of tokens) if (t) this.set.add(t) }
  remove(...tokens: string[]) { for (const t of tokens) this.set.delete(t) }
  toggle(token: string, force?: boolean) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(token)
    if (next) this.set.add(token)
    else this.set.delete(token)
    return next
  }
  contains(token: string) { return this.set.has(token) }
  toString() { return Array.from(this.set).join(' ') }
}

class MiniElement {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  value = ''
  disabled = false
  selected = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<(e: unknown) => void>>()

  constructor(tagName = 'DIV') { this.tagName = tagName.toUpperCase() }
  get className(): string { return this.classList.toString() }
  set className(val: string) { this.classList.syncFromString(val) }
  get children(): MiniElement[] { return this.childNodes.filter((n): n is MiniElement => n.nodeType === 1) }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(val: string) {
    this.childNodes = []
    if (val !== undefined && val !== null && String(val).length > 0) {
      const t = new MiniTextNode(String(val))
      t.parentNode = this
      this.childNodes.push(t)
    }
  }
  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }
  removeChild<T extends MiniElement | MiniTextNode>(node: T): T {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) { this.childNodes.splice(idx, 1); node.parentNode = null }
    return node
  }
  remove() { this.parentNode?.removeChild(this) }
  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
  }
  setAttribute(name: string, val: string) {
    const k = name.toLowerCase()
    const s = String(val)
    this.attributes.set(k, s)
    if (k === 'id') this.id = s
    else if (k === 'class') this.className = s
    else if (k === 'type') this.type = s
    else if (k === 'value') this.value = s
    else if (k.startsWith('data-')) {
      this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = s
    }
  }
  getAttribute(name: string): string | null {
    const k = name.toLowerCase()
    if (k === 'id') return this.id || null
    if (k === 'class') return this.className || null
    return this.attributes.has(k) ? this.attributes.get(k)! : null
  }
  contains(target: unknown): boolean {
    if (target === this) return true
    for (const c of this.childNodes) {
      if (c === target || (c instanceof MiniElement && c.contains(target))) return true
    }
    return false
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type)
    if (list) this.listeners.set(type, list.filter((x) => x !== fn))
  }
  dispatchEvent(evt: Record<string, unknown>) {
    const eventObj = {
      target: this, currentTarget: this, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true }, stopPropagation() {}, stopImmediatePropagation() {}, ...evt,
    }
    for (const fn of [...(this.listeners.get(String(evt.type || '')) ?? [])]) fn(eventObj)
    return !eventObj.defaultPrevented
  }
  click() { if (!this.disabled) this.dispatchEvent({ type: 'click' }) }
  querySelectorAll(selector: string): MiniElement[] {
    const trimmed = selector.trim()
    const results: MiniElement[] = []
    const matchOne = (el: MiniElement) => {
      if (trimmed.startsWith('#')) return el.id === trimmed.slice(1)
      if (trimmed.startsWith('.')) return el.classList.contains(trimmed.slice(1))
      if (trimmed.includes('.')) {
        const [tag, cls] = trimmed.split('.')
        return el.tagName === tag!.toUpperCase() && el.classList.contains(cls!)
      }
      return el.tagName === trimmed.toUpperCase()
    }
    const walk = (node: MiniElement) => {
      for (const child of node.children) { if (matchOne(child)) results.push(child); walk(child) }
    }
    walk(this)
    return results
  }
  querySelector(selector: string): MiniElement | null { return this.querySelectorAll(selector)[0] ?? null }
}

type ListenerEntry = { fn: (e: unknown) => void; capture: boolean }

function createDomEnv() {
  const body = new MiniElement('BODY')
  const topbarHost = new MiniElement('DIV'); topbarHost.id = 'v5-shell-topbar-mount'
  const acctHost = new MiniElement('DIV'); acctHost.id = 'v5-shell-account-popover-mount'
  body.appendChild(topbarHost)
  body.appendChild(acctHost)

  const docListeners = new Map<string, ListenerEntry[]>()
  const winListeners = new Map<string, ListenerEntry[]>()
  const addL = (m: Map<string, ListenerEntry[]>, type: string, fn: (e: unknown) => void, opts?: unknown) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean((opts as { capture?: boolean } | null)?.capture)
    const list = m.get(type) ?? []
    list.push({ fn, capture })
    m.set(type, list)
  }
  const remL = (m: Map<string, ListenerEntry[]>, type: string, fn: (e: unknown) => void, opts?: unknown) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean((opts as { capture?: boolean } | null)?.capture)
    const list = m.get(type)
    if (list) m.set(type, list.filter((x) => !(x.fn === fn && x.capture === capture)))
  }

  const confirmSpy = vi.fn()
  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniTextNode(text),
    getElementById: (id: string) => body.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    addEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => addL(docListeners, t, f, o),
    removeEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => remL(docListeners, t, f, o),
  }
  const win = {
    document: doc, innerWidth: 1440, innerHeight: 900, confirm: confirmSpy,
    location: { origin: 'https://xuzhang.example.com', reload: vi.fn() },
    addEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => addL(winListeners, t, f, o),
    removeEventListener: (t: string, f: (e: unknown) => void, o?: unknown) => remL(winListeners, t, f, o),
    dispatchEvent: (evt: { type: string; detail?: unknown }) => {
      for (const entry of [...(winListeners.get(evt.type) ?? [])]) entry.fn(evt)
      return true
    },
    dispatchKeydown: (key: string) => {
      let immediateStopped = false
      let propagationStopped = false
      const eventObj = {
        type: 'keydown', key, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() { propagationStopped = true },
        stopImmediatePropagation() { propagationStopped = true; immediateStopped = true },
      }
      const wL = winListeners.get('keydown') ?? []
      const dL = docListeners.get('keydown') ?? []
      for (const phase of [wL.filter((l) => l.capture), dL.filter((l) => l.capture), dL.filter((l) => !l.capture), wL.filter((l) => !l.capture)]) {
        if (propagationStopped || immediateStopped) break
        for (const entry of [...phase]) { if (immediateStopped) break; entry.fn(eventObj) }
      }
      return { eventObj, propagationStopped }
    },
  }
  return { doc, win, body, topbarHost, acctHost, confirmSpy }
}

// Independent ISO/IEC 18004 Decoder + Reed-Solomon GF(256) Syndrome Verifier
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
for (let i = 0, v = 1; i < 255; i += 1) {
  GF_EXP[i] = GF_EXP[i + 255] = v; GF_LOG[v] = i; v = (v << 1) ^ (v & 0x80 ? 0x11d : 0)
}
const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!)

const VER_SPEC_M: Record<number, { ecc: number; blocks: number[]; align: number[] }> = {
  1: { ecc: 10, blocks: [16], align: [] },
  2: { ecc: 16, blocks: [28], align: [6, 18] },
  3: { ecc: 26, blocks: [44], align: [6, 22] },
  4: { ecc: 18, blocks: [32, 32], align: [6, 26] },
  5: { ecc: 24, blocks: [43, 43], align: [6, 30] },
  6: { ecc: 16, blocks: [27, 27, 27, 27], align: [6, 34] },
  7: { ecc: 18, blocks: [31, 31, 31, 31], align: [6, 22, 38] },
  8: { ecc: 22, blocks: [38, 38, 39, 39], align: [6, 24, 42] },
  9: { ecc: 22, blocks: [36, 36, 36, 37, 37], align: [6, 26, 46] },
  10: { ecc: 26, blocks: [43, 43, 43, 43, 44], align: [6, 28, 50] },
  11: { ecc: 30, blocks: [50, 51, 51, 51, 51], align: [6, 30, 54] },
  12: { ecc: 22, blocks: [36, 36, 36, 36, 36, 36, 37, 37], align: [6, 32, 58] },
  13: { ecc: 22, blocks: [37, 37, 37, 37, 37, 37, 37, 37, 38], align: [6, 34, 62] },
  14: { ecc: 24, blocks: [40, 40, 40, 40, 41, 41, 41, 41, 41], align: [6, 26, 46, 66] },
}

function verifyAndDecodeQrMatrix(qr: { version: number; size: number; mask: number; modules: Uint8Array[] }): string {
  const { version, size, mask, modules } = qr
  const spec = VER_SPEC_M[version]!
  expect(size).toBe(4 * version + 17)
  expect(modules[4 * version + 9]![8]).toBe(1)

  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
    for (let dr = 0; dr < 7; dr += 1) {
      for (let dc = 0; dc < 7; dc += 1) {
        const exp = dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4) ? 1 : 0
        expect(modules[top + dr]![left + dc]).toBe(exp)
      }
    }
  }
  for (let i = 8; i < size - 8; i += 1) {
    expect(modules[6]![i]).toBe((i & 1) === 0 ? 1 : 0)
    expect(modules[i]![6]).toBe((i & 1) === 0 ? 1 : 0)
  }

  let fmtA = 0
  for (const c of [0, 1, 2, 3, 4, 5, 7, 8]) fmtA = (fmtA << 1) | modules[8]![c]!
  for (const r of [7, 5, 4, 3, 2, 1, 0]) fmtA = (fmtA << 1) | modules[r]![8]!
  let fmtB = 0
  for (let i = 0; i < 7; i += 1) fmtB = (fmtB << 1) | modules[size - 1 - i]![8]!
  for (let i = 0; i < 8; i += 1) fmtB = (fmtB << 1) | modules[8]![size - 8 + i]!
  expect(fmtA).toBe(fmtB)
  const unmaskedFmt = fmtA ^ 0x5412
  let fmtRem = unmaskedFmt
  for (let i = 14; i >= 10; i -= 1) if ((fmtRem >> i) & 1) fmtRem ^= 0x537 << (i - 10)
  expect(fmtRem).toBe(0)
  expect((unmaskedFmt >> 13) & 0x3).toBe(0) // ECC-M
  expect((unmaskedFmt >> 10) & 0x7).toBe(mask)

  if (version >= 7) {
    let vA = 0; let vB = 0
    for (let i = 17; i >= 0; i -= 1) {
      const a = Math.floor(i / 3); const b = i % 3
      vA = (vA << 1) | modules[size - 11 + b]![a]!
      vB = (vB << 1) | modules[a]![size - 11 + b]!
    }
    expect(vA).toBe(vB)
    let vRem = vA
    for (let i = 17; i >= 12; i -= 1) if ((vRem >> i) & 1) vRem ^= 0x1f25 << (i - 12)
    expect(vRem).toBe(0)
    expect(vA >> 12).toBe(version)
  }

  const isFn = Array.from({ length: size }, () => new Uint8Array(size))
  const markRect = (r0: number, c0: number, h: number, w: number) => {
    for (let r = Math.max(0, r0); r < Math.min(size, r0 + h); r += 1) {
      for (let c = Math.max(0, c0); c < Math.min(size, c0 + w); c += 1) isFn[r]![c] = 1
    }
  }
  markRect(0, 0, 9, 9); markRect(0, size - 8, 9, 8); markRect(size - 8, 0, 8, 9)
  for (let i = 0; i < size; i += 1) { isFn[6]![i] = 1; isFn[i]![6] = 1 }
  if (version >= 7) { markRect(size - 11, 0, 3, 6); markRect(0, size - 11, 6, 3) }
  for (const cr of spec.align) for (const cc of spec.align) if (!isFn[cr]![cc]) markRect(cr - 2, cc - 2, 5, 5)

  const maskFn = (r: number, c: number) => {
    if (mask === 0) return ((r + c) & 1) === 0
    if (mask === 1) return (r & 1) === 0
    if (mask === 2) return c % 3 === 0
    if (mask === 3) return (r + c) % 3 === 0
    if (mask === 4) return (((r >> 1) + Math.floor(c / 3)) & 1) === 0
    if (mask === 5) return ((r * c) % 2) + ((r * c) % 3) === 0
    if (mask === 6) return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0
    return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0
  }

  const rawBits: number[] = []
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx
        if (!isFn[r]![c]) rawBits.push(modules[r]![c]! ^ (maskFn(r, c) ? 1 : 0))
      }
    }
    upward = !upward
  }

  const totalCw = spec.blocks.reduce((a, b) => a + b, 0) + spec.blocks.length * spec.ecc
  const cw = new Uint8Array(totalCw)
  for (let i = 0; i < totalCw; i += 1) {
    let byte = 0
    for (let b = 0; b < 8; b += 1) byte = (byte << 1) | rawBits[i * 8 + b]!
    cw[i] = byte
  }

  const dataBlocks = spec.blocks.map((len) => new Uint8Array(len))
  const eccBlocks = spec.blocks.map(() => new Uint8Array(spec.ecc))
  let ptr = 0
  for (let col = 0; col < Math.max(...spec.blocks); col += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) if (col < dataBlocks[b]!.length) dataBlocks[b]![col] = cw[ptr++]!
  }
  for (let col = 0; col < spec.ecc; col += 1) {
    for (let b = 0; b < eccBlocks.length; b += 1) eccBlocks[b]![col] = cw[ptr++]!
  }
  for (let b = 0; b < dataBlocks.length; b += 1) {
    const full = new Uint8Array(dataBlocks[b]!.length + spec.ecc)
    full.set(dataBlocks[b]!, 0); full.set(eccBlocks[b]!, dataBlocks[b]!.length)
    for (let s = 0; s < spec.ecc; s += 1) {
      let acc = 0
      for (let k = 0; k < full.length; k += 1) acc = gfMul(acc, GF_EXP[s]!) ^ full[k]!
      expect(acc, `RS syndrome ${s} of block ${b} must be 0`).toBe(0)
    }
  }

  const allBits: number[] = []
  for (const blk of dataBlocks) for (const byte of blk) for (let bit = 7; bit >= 0; bit -= 1) allBits.push((byte >> bit) & 1)
  const readBits = (pos: number, len: number) => {
    let v = 0
    for (let i = 0; i < len; i += 1) v = (v << 1) | allBits[pos + i]!
    return v
  }
  expect(readBits(0, 4)).toBe(0b0100)
  const lenBits = version >= 10 ? 16 : 8
  const byteLen = readBits(4, lenBits)
  const out = new Uint8Array(byteLen)
  for (let i = 0; i < byteLen; i += 1) out[i] = readBits(4 + lenBits + i * 8, 8)
  return new TextDecoder().decode(out)
}

const jsonResp = (status: number, body: Record<string, unknown>) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
})

describe('PR #102 · Zero-Jargon Minimalist WeChat Receive & Binding Modal (`v5-shell`)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    state.me = null
    state.projects = []
    syncChatAndPreviewProject({ project: null, files: [] })
  })

  it('1. Enforces line ceilings, zero-blur, zero-innerHTML, zero-confirm, Misty Alabaster palette, manifest inclusion & clean esbuild bundle', async () => {
    const files = [
      ['qr-svg.js', QR_SVG_PATH, 320],
      ['wechat-bind-modal.js', MODAL_JS_PATH, 550],
      ['wechat-bind.css', MODAL_CSS_PATH, 260],
      ['account-popover.js', ACCT_JS_PATH, 800],
      ['topbar-popovers.js', TOPBAR_JS_PATH, 800],
    ] as const

    const bannedPatterns = [
      /\bbackdrop-filter\b/i, /-webkit-backdrop-filter/i, /\.innerHTML\b/, /\.outerHTML\b/,
      /\.insertAdjacentHTML\b/, /\bwindow\.(?:confirm|alert|prompt)\b/, /#FAF8F5\b/i,
      /#EAE6DE\b/i, /api\.qrserver\.com/i, /chart\.googleapis\.com/i, /quickchart\.io/i,
    ]
    for (const [label, filePath, maxLines] of files) {
      const src = await readFile(filePath, 'utf8')
      expect(src.split('\n').length, `${label} exceeds ${maxLines} lines`).toBeLessThanOrEqual(maxLines)
      for (const re of bannedPatterns) expect(re.test(src), `${label} matched ${re}`).toBe(false)
      if (label.endsWith('.css')) expect(src.endsWith('\n'), `${label} must end with newline`).toBe(true)
    }

    const resolvedCss = await readResolvedWebCss()
    expect(resolvedCss).toContain('.v5-wx-modal')
    expect(resolvedCss).toContain('width: min(460px, calc(100vw - 24px))')
    expect(resolvedCss).toContain('height: min(528px, calc(100vh - 32px))')
    expect(resolvedCss).toContain('#5B4D96')
    expect(resolvedCss).toContain('#397D68')

    const bundleRes = await build({
      entryPoints: [QR_SVG_PATH, MODAL_JS_PATH, ACCT_JS_PATH, TOPBAR_JS_PATH],
      bundle: true, format: 'esm', platform: 'browser', write: false, outdir: 'out',
    })
    expect(bundleRes.errors).toEqual([])
  })

  it('2. Mathematically verifies local ISO/IEC 18004 QR matrix (V1-V14, ECC-M, RS syndromes == 0) & pure-DOM SVG output', () => {
    const samples = [
      { url: 'https://a.co/1', expectedVersion: 1 },
      { url: 'https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=0123456789abcdef0123456789abcdef&t=1700000000', expectedVersion: 6 },
      { url: `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=${'ab'.repeat(32)}&extra=${'xy'.repeat(16)}`, expectedVersion: 8 },
      { url: `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=${'ab'.repeat(90)}`, expectedVersion: 11 },
      { url: `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=${'cd'.repeat(150)}`, expectedVersion: 14 },
      { url: 'https://liteapp.weixin.qq.com/q/7GiQu1?tag=序章收件', expectedVersion: 4 },
    ]
    const env = createDomEnv()
    for (const s of samples) {
      const qr = generateQrMatrix(s.url)
      expect(qr.eccLevel).toBe('M')
      expect(qr.version).toBe(s.expectedVersion)
      expect(verifyAndDecodeQrMatrix(qr)).toBe(s.url)

      const pathData = buildQrSvgPathData(qr, 4)
      const svg = createQrSvgElement(s.url, { doc: env.doc })!
      expect(svg.tagName).toBe('SVG')
      expect(svg.getAttribute('viewBox')).toBe(`0 0 ${qr.size + 8} ${qr.size + 8}`)
      expect(svg.querySelector('rect')?.getAttribute('fill')).toBe('#FFFFFF')
      expect(svg.querySelector('path')?.getAttribute('fill')).toBe('#151320')
      expect(svg.querySelector('path')?.getAttribute('d')).toBe(pathData)
    }
    expect(() => generateQrMatrix('')).toThrow()
    expect(() => generateQrMatrix('x'.repeat(400))).toThrow()
  })

  it('3. Drives Unbound QR lifecycle (waiting -> scanned -> verifyCode -> confirmed -> connected), expired refresh, 503 fallback & abort-on-close', async () => {
    vi.useFakeTimers()
    const env = createDomEnv()
    state.me = { authenticated: true, isGuest: false, subject: 'usr_1', name: 'Lin', username: 'lin@example.com' }
    const projA = { id: 'prj_a', title: '智算中心投标项目', status: 'in_progress' }
    state.projects = [projA]
    syncChatAndPreviewProject({ project: projA, files: [] })

    const qrUrl = 'https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=0123456789abcdef0123456789abcdef'
    const connectedEndpoint = {
      id: 'eep_wx1', kind: 'wechat_ilink', displayName: '微信收件', status: 'active', hasCredentials: true, defaultProjectId: 'prj_a',
    }

    let statusStep = 0
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/container/v1/external-endpoints') return jsonResp(200, { endpoints: [] })
      if (url === '/api/external-endpoints/wechat/qr-start') return jsonResp(201, { sessionId: 'sess_1', qrUrl, expiresAt: '2026-12-27T15:00:00.000Z' })
      if (url.startsWith('/api/external-endpoints/wechat/qr-status/sess_1')) {
        statusStep += 1
        if (statusStep === 1) return jsonResp(200, { sessionId: 'sess_1', status: 'waiting', rawStatus: 'wait', endpoint: null })
        if (statusStep === 2) return jsonResp(200, { sessionId: 'sess_1', status: 'scanned', rawStatus: 'scaned', endpoint: null })
        if (statusStep === 3) return jsonResp(200, { sessionId: 'sess_1', status: 'needs_verify_code', rawStatus: 'need_verifycode', endpoint: null })
        if (url.includes('verifyCode=482910')) return jsonResp(200, { sessionId: 'sess_1', status: 'confirmed', rawStatus: 'confirmed', endpoint: connectedEndpoint })
      }
      return jsonResp(404, {})
    })

    const toastSpy = vi.fn()
    const statusSpy = vi.fn()
    const modal = createWechatBindModalController({
      doc: env.doc, win: env.win, fetchImpl: fetchMock, pollDelayMs: 50, confirmedDelayMs: 50,
      onShowToast: toastSpy, onStatusChange: statusSpy,
    })

    await modal.open()
    const modalEl = env.doc.getElementById('v5-wx-modal')!
    expect(modalEl.querySelector('svg.v5-wx-qr-svg')).not.toBeNull()
    expect(env.doc.getElementById('v5-wx-qr-status')?.textContent).toContain('等待微信扫码')
    expect(BANNED_JARGON_RE.test(modalEl.textContent)).toBe(false)

    await vi.advanceTimersByTimeAsync(60)
    expect(env.doc.getElementById('v5-wx-qr-status')?.textContent).toContain('等待微信扫码')

    await vi.advanceTimersByTimeAsync(60)
    expect(env.doc.getElementById('v5-wx-qr-status')?.textContent).toContain('已扫码，请在手机上确认')
    expect(BANNED_JARGON_RE.test(modalEl.textContent)).toBe(false)

    await vi.advanceTimersByTimeAsync(60)
    const verifyInput = env.doc.getElementById('v5-wx-verify-input')!
    expect(verifyInput).not.toBeNull()
    verifyInput.value = '482910'
    verifyInput.dispatchEvent({ type: 'input' })
    env.doc.getElementById('v5-wx-verify-submit')?.click()
    await vi.advanceTimersByTimeAsync(0)

    expect(env.doc.getElementById('v5-wx-qr-status')?.textContent).toContain('连接成功')
    expect(toastSpy).toHaveBeenCalled()
    expect(statusSpy).toHaveBeenLastCalledWith(connectedEndpoint)

    await vi.advanceTimersByTimeAsync(80)
    expect(modal.getState().viewMode).toBe('connected')
    expect(modalEl.textContent).toContain('微信已连接')
    expect(modalEl.textContent).toContain('默认存入：《智算中心投标项目》')
    expect(modalEl.textContent).toContain('仅支持与 ClawBot 1 对 1 私聊投递；单微信号限连 1 台助手')
    expect(BANNED_JARGON_RE.test(modalEl.textContent)).toBe(false)
    modal.destroy()

    // Expired refresh & abort-on-close cancels in-flight poll immediately
    let qrCalls = 0
    let aborted = false
    const pollCancelFetch = vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
      if (url === '/api/container/v1/external-endpoints') return jsonResp(200, { endpoints: [] })
      if (url === '/api/external-endpoints/wechat/qr-start') {
        qrCalls += 1
        return jsonResp(201, { sessionId: `sess_exp_${qrCalls}`, qrUrl, expiresAt: '2026-12-27T15:05:00.000Z' })
      }
      if (url.includes('sess_exp_1')) return jsonResp(200, { sessionId: 'sess_exp_1', status: 'expired', rawStatus: 'expired', endpoint: null })
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { aborted = true; const e = new Error('aborted'); e.name = 'AbortError'; reject(e) })
      })
    })
    const modal2 = createWechatBindModalController({ doc: env.doc, win: env.win, fetchImpl: pollCancelFetch, pollDelayMs: 30 })
    await modal2.open()
    await vi.advanceTimersByTimeAsync(40)
    expect(env.doc.getElementById('v5-wx-qr-refresh-btn')?.textContent).toContain('二维码已过期 · 点击刷新')

    env.doc.getElementById('v5-wx-qr-refresh-btn')?.click()
    await vi.advanceTimersByTimeAsync(40)
    const callsBeforeClose = pollCancelFetch.mock.calls.length
    modal2.close()
    await vi.advanceTimersByTimeAsync(300)
    expect(aborted).toBe(true)
    expect(pollCancelFetch.mock.calls.length).toBe(callsBeforeClose)

    // 503 credential_vault_unconfigured -> calm zero-jargon notice
    const unavailFetch = vi.fn(async (url: string) =>
      url === '/api/container/v1/external-endpoints'
        ? jsonResp(200, { endpoints: [] })
        : jsonResp(503, { error: { code: 'credential_vault_unconfigured', message: 'vault master key unset' } }),
    )
    const modal503 = createWechatBindModalController({ doc: env.doc, win: env.win, fetchImpl: unavailFetch })
    await modal503.open()
    const txt503 = env.doc.getElementById('v5-wx-modal')!.textContent
    expect(txt503).toContain('当前环境尚未开启微信收件服务')
    expect(BANNED_JARGON_RE.test(txt503)).toBe(false)
    modal503.destroy()

    // Round-1 P1 #7: Oversize (>362B) qrUrl must NEVER crash or blank modal; shows clean error mask + refresh CTA & 0 polls
    const oversizeFetch = vi.fn(async (url: string) =>
      url === '/api/container/v1/external-endpoints'
        ? jsonResp(200, { endpoints: [] })
        : jsonResp(201, { sessionId: 'sess_huge', qrUrl: `https://liteapp.weixin.qq.com/q/7GiQu1?q=${'z'.repeat(900)}`, expiresAt: '2026-12-27T16:00:00.000Z' }),
    )
    const modalHuge = createWechatBindModalController({ doc: env.doc, win: env.win, fetchImpl: oversizeFetch, pollDelayMs: 20 })
    await modalHuge.open()
    expect(modalHuge.getState().qrState).toBe('error')
    expect(env.doc.getElementById('v5-wx-qr-mask')).not.toBeNull()
    expect(env.doc.getElementById('v5-wx-qr-refresh-btn')?.textContent).toContain('点击刷新二维码')
    expect(BANNED_JARGON_RE.test(env.doc.getElementById('v5-wx-modal')!.textContent)).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    expect(oversizeFetch.mock.calls.filter(([u]) => String(u).includes('/qr-status/'))).toHaveLength(0)
    modalHuge.destroy()
  })

  it('4. Manages Connected controls (target dropdown, pause/resume, inline 2-step disconnect with 0 window.confirm) & Reauth flow', async () => {
    const env = createDomEnv()
    state.me = { authenticated: true, isGuest: false, subject: 'usr_1', name: 'Lin', username: 'lin@example.com' }
    const projA = { id: 'prj_a', title: '华东新能源标书', status: 'in_progress' }
    const projB = { id: 'prj_b', title: '城轨弱电改造', status: 'in_progress' }
    state.projects = [projA, projB]
    syncChatAndPreviewProject({ project: projA, files: [] })

    let endpoint: Record<string, unknown> | null = {
      id: 'eep_wx2', kind: 'wechat_ilink', displayName: '微信收件', status: 'active', hasCredentials: true, defaultProjectId: 'prj_a',
    }
    const patchCalls: Array<Record<string, unknown>> = []
    let deleteCount = 0

    const fetchMock = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method || 'GET'
      if (url === '/api/container/v1/external-endpoints' && method === 'GET') return jsonResp(200, { endpoints: endpoint ? [endpoint] : [] })
      if (url === '/api/container/v1/external-endpoints/eep_wx2' && method === 'PATCH') {
        const body = JSON.parse(init?.body || '{}') as Record<string, unknown>
        patchCalls.push(body); endpoint = { ...endpoint!, ...body }
        return jsonResp(200, { endpoint })
      }
      if (url === '/api/container/v1/external-endpoints/eep_wx2' && method === 'DELETE') {
        deleteCount += 1; endpoint = null
        return jsonResp(200, { ok: true, id: 'eep_wx2', status: 'revoked' })
      }
      if (url === '/api/external-endpoints/wechat/qr-start') {
        return jsonResp(201, {
          sessionId: 'sess_rebind', qrUrl: 'https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=fedcba9876543210fedcba9876543210', expiresAt: '2026-12-27T16:00:00.000Z',
        })
      }
      return jsonResp(200, { sessionId: 'sess_rebind', status: 'waiting', rawStatus: 'wait', endpoint: null })
    })

    const modal = createWechatBindModalController({ doc: env.doc, win: env.win, fetchImpl: fetchMock, pollDelayMs: 10_000 })
    await modal.open()

    const select = env.doc.getElementById('v5-wx-target-select')!
    expect(select.value).toBe('prj_a')
    expect(select.textContent).toContain('默认存入：《华东新能源标书》')
    expect(select.textContent).toContain('存入项目：《城轨弱电改造》')
    expect(select.textContent).toContain('先存个人收件箱')

    select.value = ''
    select.dispatchEvent({ type: 'change' })
    await vi.waitFor(() => expect(env.doc.getElementById('v5-wx-saved-hint')?.textContent).toBe('已保存'))
    expect(patchCalls).toContainEqual({ defaultProjectId: null })

    env.doc.getElementById('v5-wx-pause-toggle')?.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-wx-pause-toggle')?.textContent).toBe('恢复接收'))
    expect(patchCalls).toContainEqual({ status: 'paused' })
    expect(BANNED_JARGON_RE.test(env.doc.getElementById('v5-wx-modal')!.textContent)).toBe(false)

    env.doc.getElementById('v5-wx-pause-toggle')?.click()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-wx-pause-toggle')?.textContent).toBe('暂停接收'))
    expect(patchCalls).toContainEqual({ status: 'active' })

    // Inline 2-step disconnect (ZERO window.confirm!)
    env.doc.getElementById('v5-wx-disconnect-btn')?.click()
    expect(env.confirmSpy).not.toHaveBeenCalled()
    expect(env.doc.getElementById('v5-wx-disconnect-confirm')).not.toBeNull()
    env.doc.getElementById('v5-wx-disconnect-cancel')?.click()
    expect(env.doc.getElementById('v5-wx-disconnect-confirm')).toBeNull()
    expect(deleteCount).toBe(0)

    env.doc.getElementById('v5-wx-disconnect-btn')?.click()
    env.doc.getElementById('v5-wx-disconnect-confirm-btn')?.click()
    await vi.waitFor(() => expect(deleteCount).toBe(1))
    await vi.waitFor(() => expect(modal.getState().qrState).toBe('waiting'))
    expect(env.confirmSpy).not.toHaveBeenCalled()
    modal.close()

    // Reauth Required state
    endpoint = {
      id: 'eep_wx_stale', kind: 'wechat_ilink', displayName: '微信收件', status: 'reauth_required', hasCredentials: true, defaultProjectId: 'prj_a',
    }
    await modal.open()
    const reauthText = env.doc.getElementById('v5-wx-modal')!.textContent
    expect(modal.getState().viewMode).toBe('reauth')
    expect(reauthText).toContain('微信连接已过期，重新扫码即可恢复')
    expect(reauthText).toContain('重新扫码连接')
    expect(BANNED_JARGON_RE.test(reauthText)).toBe(false)

    env.doc.getElementById('v5-wx-reauth-btn')?.click()
    await vi.waitFor(() => expect(modal.getState().qrState).toBe('waiting'))
    expect(env.doc.getElementById('v5-wx-modal')?.querySelector('svg.v5-wx-qr-svg')).not.toBeNull()
    modal.destroy()
  })

  it('5. Integrates cleanly in Account Popover (green dot when connected, 0 topbar crowding) and protects underlying A3-3 / Fullscreen Esc stack', async () => {
    const env = createDomEnv()
    state.me = { authenticated: true, isGuest: false, subject: 'usr_1', name: 'Lin', username: 'lin@example.com' }

    const fetchMock = vi.fn(async (url: string) =>
      url === '/api/container/v1/external-endpoints'
        ? jsonResp(200, { endpoints: [{ id: 'eep_wx3', kind: 'wechat_ilink', displayName: '微信收件', status: 'active', hasCredentials: true, defaultProjectId: null }] })
        : jsonResp(404, {}),
    )

    let a3Open = true
    const a3Esc = (e: unknown) => {
      const evt = e as { key?: string; defaultPrevented?: boolean; preventDefault?: () => void; stopImmediatePropagation?: () => void }
      if (a3Open && evt.key === 'Escape' && !evt.defaultPrevented) {
        evt.preventDefault?.(); evt.stopImmediatePropagation?.(); a3Open = false
      }
    }
    env.doc.addEventListener('keydown', a3Esc, true)

    const topbar = createTopbarPopoversController({
      topbarMountEl: env.topbarHost, accountMountEl: env.acctHost, doc: env.doc, win: env.win, fetchImpl: fetchMock,
    })
    topbar.bind()
    topbar.sync()

    expect(env.doc.getElementById('v5-topbar')?.textContent).not.toContain('微信')

    topbar.openAccountPopover()
    await vi.waitFor(() => expect(env.doc.getElementById('v5-acct-wx-status')?.classList.contains('is-connected')).toBe(true))
    const wxEntry = env.doc.getElementById('v5-acct-btn-wechat')!
    expect(wxEntry.textContent).toContain('微信收件')
    expect(wxEntry.textContent).toContain('已连接')
    expect(BANNED_JARGON_RE.test(wxEntry.textContent)).toBe(false)

    wxEntry.click()
    await vi.waitFor(() => expect(topbar.wechatBindModal.isOpen()).toBe(true))
    expect(topbar.isAccountOpen()).toBe(false)
    expect(env.doc.getElementById('v5-wx-modal')).not.toBeNull()

    env.win.dispatchKeydown('Escape')
    expect(topbar.wechatBindModal.isOpen()).toBe(false)
    expect(env.doc.getElementById('v5-wx-modal')).toBeNull()
    expect(a3Open).toBe(true)

    env.win.dispatchKeydown('Escape')
    expect(a3Open).toBe(false)

    // Round-1 P1 #8: Sign-out MUST clear stale WeChat status badge in Account Popover
    state.me = { authenticated: false, isGuest: false }
    topbar.openAccountPopover()
    const wxAfterSignout = env.doc.getElementById('v5-acct-wx-status')!
    expect(wxAfterSignout.classList.contains('is-connected')).toBe(false)
    expect(wxAfterSignout.textContent).not.toContain('已连接')
    expect(wxAfterSignout.textContent).not.toContain('已暂停')
    expect(wxAfterSignout.textContent).toContain('连接微信')

    for (const [k, v] of Object.entries(WECHAT_COPY)) {
      expect(BANNED_JARGON_RE.test(String(v)), `WECHAT_COPY.${k} matched jargon`).toBe(false)
    }
    env.doc.removeEventListener('keydown', a3Esc, true)
    topbar.destroy()
  })
})

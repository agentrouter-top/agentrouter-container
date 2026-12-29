import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { sanitizeSafePreviewUrl } from '../web/modules/viewers/ops-canvas/miniprogram-ops-panel.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { normalizeOpsCanvasData, opsCanvasViewer } from '../web/modules/viewers/ops-canvas-viewer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  href = ''
  src = ''
  alt = ''
  loading = ''
  target = ''
  rel = ''
  title = ''
  value = ''
  placeholder = ''
  rows = 0
  disabled = false
  className = ''
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: MiniNode[] = []
  parentNode: MiniNode | null = null
  listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  private _text = ''

  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get textContent(): string { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = [] }
  classList = {
    add: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => c && s.add(c)); this.className = Array.from(s).join(' ') },
    remove: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => s.delete(c)); this.className = Array.from(s).join(' ') },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  }
  appendChild(c: MiniNode) {
    if (c.tagName === '#FRAGMENT') { for (const k of [...c.childNodes]) this.appendChild(k); c.childNodes = []; return c }
    c.parentNode = this; this.childNodes.push(c); return c
  }
  append(...items: Array<MiniNode | string | null | undefined>) {
    for (const c of items) {
      if (c && typeof c === 'object') this.appendChild(c)
      else if (typeof c === 'string') { const t = new MiniNode('#text'); t.textContent = c; this.appendChild(t) }
    }
  }
  replaceChildren(...items: MiniNode[]) { this.childNodes = []; items.forEach((c) => c && this.appendChild(c)) }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); if (k === 'id') this.id = String(v) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, [...(this.listeners.get(t) || []), fn]) }
  click() { for (const fn of this.listeners.get('click') || []) fn({ target: this, preventDefault() {} }) }
  contains(node: MiniNode): boolean { return node === this || this.childNodes.some((c) => c.contains(node)) }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    return this.tagName === sel.toUpperCase()
  }
  querySelector(sel: string): MiniNode | null {
    for (const c of this.childNodes) { if (c.matches(sel)) return c; const hit = c.querySelector(sel); if (hit) return hit }
    return null
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = []
    for (const c of this.childNodes) { if (c.matches(sel)) out.push(c); out.push(...c.querySelectorAll(sel)) }
    return out
  }
}

const origDoc = globalThis.document
function stubDom() {
  ;(globalThis as unknown as Record<string, unknown>).document = {
    createElement: (tag: string) => new MiniNode(tag),
    createDocumentFragment: () => new MiniNode('#fragment'),
    createTextNode: (t: string) => { const n = new MiniNode('#text'); n.textContent = t; return n },
    activeElement: null,
  }
}

afterEach(() => {
  if (origDoc === undefined) delete (globalThis as unknown as Record<string, unknown>).document
  else (globalThis as unknown as Record<string, unknown>).document = origDoc
})

const STUDIO_DEF = {
  id: 'miniprogram-devops-v1',
  name: '小工坊',
  branding: { title: '小工坊 · 应用研发与运维工作台' },
  canvasPluginId: 'ops-canvas',
  gatePolicy: { delegationLevel: 'approval_always', zeroSecretIsolation: true, requireReasonOnReject: true },
  metadata: { recipeFamily: 'miniprogram_devops' },
}

describe('「小工坊」 Multi-Target DevOps Canvas UX (Web/H5 + Mini-Program + Mini-Game + Server Ops)', () => {
  it('1. renders 小工坊 header/target badges, HTTPS-only Web/H5 previews, Mini-Program QR, health & receipts', async () => {
    stubDom()
    const openFile = vi.fn()
    const respondToCard = vi.fn(async () => {})
    const container = new MiniNode('DIV')
    const artifact = {
      recipeFamily: 'miniprogram_devops',
      webPreviews: [
        { label: '文旅官网 H5', url: 'https://h5.tourism.example.com/preview', targetType: 'h5', version: 'v1.2.3', status: 'live', updatedAt: '2026-12-29T08:40:00Z' },
        { label: 'XSS 注入拦截', url: 'javascript:alert(1)', targetType: 'web', status: 'live' },
        { label: 'Data URL 拦截', url: 'data:text/html,<script>alert(1)</script>', targetType: 'web', status: 'live' },
        { label: 'HTTP 明文拦截', url: 'http://insecure.example.com', targetType: 'web', status: 'live' },
        { label: '凭证 URL 拦截', url: 'https://user:pass@secret.example.com', targetType: 'web', status: 'live' },
      ],
      previewQr: { fileId: 'f_qr_1', projectType: 'miniProgram', version: 'v1.2.3', framework: 'uni-app', desc: '景区门票预约与导览优化', generatedAt: '2026-12-29T07:50:00Z' },
      serverHealth: [
        { name: 'prod-tourism-01', host: '118.25.10.8', status: 'healthy', uptime: '24天 6小时', cpuPct: 18, memPct: 46, diskPct: 52, tlsExpiryDays: 63, httpStatus: 200, httpLatencyMs: 38, services: [{ name: 'tourism-api', status: 'running' }, { name: 'nginx', status: 'active' }], checkedAt: '2026-12-29T07:52:00Z' },
        { name: 'prod-worker-02', host: '118.25.10.9', status: 'degraded', cpuPct: 86, memPct: 79, diskPct: 68, tlsExpiryDays: 9, services: [{ name: 'ticket-sync', status: 'restarting', healthy: false }] },
      ],
      routeDiff: { summary: '升级景区门票接口镜像至 v1.2.3', targetService: 'tourism-api', targetVersion: 'v1.2.3', diffLines: ['- image: tourism-api:v1.2.2', '+ image: tourism-api:v1.2.3'] },
      rollbackPlan: { summary: '若发布后探活异常立即切回 v1.2.2 镜像', command: 'docker compose up -d --no-deps tourism-api:v1.2.2', steps: ['切回 v1.2.2 镜像', '复核 /healthz HTTP 200'] },
      deployReceipts: [
        { receiptId: 'rcpt_1', kind: 'deploy', status: 'succeeded', target: 'tourism-api', version: 'v1.2.2', approvalCardId: 'card_old', operatorName: '张工', preHealth: '200', postHealth: '200', rollbackNote: 'docker compose rollback', executedAt: '2026-12-28T10:00:00Z' },
      ],
    }

    const handle = await opsCanvasViewer.mount(container, {
      definition: STUDIO_DEF,
      project: { id: 'prj_mp', title: '黄山文旅应用', status: 'active' },
      file: { id: 'f_ops', filename: 'ops-decision.json', area: 'deliverables' },
      files: [{ id: 'f_qr_1', filename: 'mp-preview-qr.png', area: 'deliverables', updatedAt: '2026-12-29T07:50:00Z' }],
      events: [
        { id: 'ev_1', createdAt: '2026-12-29T07:51:00Z', payload: { kind: 'card', cardId: 'card_mp_1', status: 'open', card: { type: 'approval_gate', title: '确认发布 tourism-api v1.2.3' } } },
        { id: 'ev_2', createdAt: '2026-12-29T07:53:00Z', payload: { kind: 'text', body: 'uploaded', meta: { mpUploadReceipt: { receiptId: 'rcpt_up_2', version: 'v1.2.3', target: 'wx-tourism', status: 'succeeded', approvalCardId: 'card_up_1', summary: '已上传至微信后台待提交审核' } } } },
      ],
      fetchFileText: vi.fn(async () => JSON.stringify(artifact)),
      getDownloadUrl: (id: string) => `/api/files/${id}/download`,
      openFile,
      respondToCard,
    })

    const fullText = container.textContent
    expect(fullText).toContain('小工坊 · 应用研发与运维工作台')
    for (const badge of ['网页 / H5', '微信小程序', '微信小游戏', '服务器运维', '只读巡检随时可用', '变更需人工审批', '零密钥隔离']) {
      expect(fullText).toContain(badge)
    }
    expect(fullText).not.toContain('候选商家')
    expect(fullText).not.toContain('查看原始探针日志')

    const webLinks = container.querySelectorAll('.mp-web-open-link')
    expect(webLinks).toHaveLength(1)
    expect(webLinks[0]!.href).toBe('https://h5.tourism.example.com/preview')
    expect(webLinks[0]!.rel).toBe('noopener noreferrer')
    expect(webLinks[0]!.target).toBe('_blank')
    expect(container.querySelector('#mp-web-preview-card')!.textContent).not.toContain('XSS 注入拦截')
    expect(sanitizeSafePreviewUrl('javascript:alert(1)')).toBe('')
    expect(sanitizeSafePreviewUrl('data:text/html,hi')).toBe('')
    expect(sanitizeSafePreviewUrl('https://ok.example.com/app')).toBe('https://ok.example.com/app')

    const qrImg = container.querySelector('.mp-ops-qr-img')!
    expect(qrImg.src).toBe('/api/files/f_qr_1/download')
    expect(container.querySelector('.mp-qr-type-pill')!.textContent).toBe('微信小程序')
    container.querySelector('#btn-mp-qr-open')!.click()
    expect(openFile).toHaveBeenCalledWith('f_qr_1')

    expect(container.querySelectorAll('.mp-health-card')).toHaveLength(2)
    expect(container.querySelector('#mp-rollback-cmd')!.textContent).toContain('docker compose up -d')
    expect(container.querySelectorAll('.mp-receipt-item')).toHaveLength(2)

    container.querySelector('#btn-ops-approve')!.click()
    await vi.waitFor(() => expect(respondToCard).toHaveBeenCalledWith('card_mp_1', { action: 'approve', comment: undefined }))
    handle.destroy()
  })

  it('2. renders 微信小游戏 badge for projectType=miniGame & shows calm empty states when unpublished', async () => {
    stubDom()
    const container = new MiniNode('DIV')
    const handle = await opsCanvasViewer.mount(container, {
      definition: { id: 'miniprogram-devops-v1', canvasPluginId: 'ops-canvas' },
      project: { id: 'prj_game', title: '文旅寻宝小游戏', status: 'active' },
      file: { id: 'f_ops', filename: 'ops-decision.json', area: 'deliverables' },
      files: [{ id: 'f_game_qr', area: 'deliverables', filename: 'minigame-preview-qr.png', updatedAt: '2026-12-29T08:50:00Z' }],
      events: [],
      fetchFileText: vi.fn(async () => JSON.stringify({
        recipeFamily: 'miniprogram_devops',
        previewQr: { fileId: 'f_game_qr', projectType: 'miniGame', version: 'v0.9.0', desc: '小游戏首包体验版' },
      })),
      getDownloadUrl: (id: string) => `/api/files/${id}/download`,
    })
    expect(container.querySelector('#mp-ops-header')!.textContent).toContain('小工坊 · 应用研发与运维工作台')
    expect(container.querySelector('#mp-web-preview-card')!.textContent).toContain('尚未发布 Web / H5 预览入口')
    expect(container.querySelector('.mp-qr-type-pill')!.textContent).toBe('微信小游戏')
    expect(container.querySelector('.mp-qr-type-pill')!.classList.contains('is-minigame')).toBe(true)
    expect(container.querySelector('#mp-preview-qr-card')!.textContent).toContain('微信小游戏体验版二维码')
    handle.destroy()
  })

  it('3. preserves supply-ops-v1 default mode & enforces porcelain hygiene and strict line budgets', async () => {
    const supplyData = normalizeOpsCanvasData({
      definition: { id: 'supply-ops-v1', canvasPluginId: 'ops-canvas' },
      project: { id: 'prj_sup', title: 'Supply' },
      events: [],
    }, {})
    expect(supplyData.isMiniprogramDevops).toBe(false)
    expect(supplyData.miniprogramOps).toBeNull()
    expect(supplyData.approval.title).toBe('供给路由变更审批门禁')

    const checks: Array<[string, number]> = [
      ['modules/viewers/ops-canvas-viewer.js', 139],
      ['modules/viewers/ops-canvas/miniprogram-ops-normalize.js', 319],
      ['modules/viewers/ops-canvas/miniprogram-ops-panel.js', 319],
      ['modules/viewers/ops-canvas/normalize.js', 319],
      ['modules/viewers/ops-canvas/plan-and-approval.js', 280],
      ['styles/viewers/ops-canvas/miniprogram-ops.css', 240],
    ]
    for (const [rel, cap] of checks) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split(/\r?\n/).length, `${rel} must stay <= ${cap}L`).toBeLessThanOrEqual(cap)
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|window\.(confirm|alert|prompt)|::-webkit-scrollbar/)
    }
  })
})

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { buildWebPreviewsFromTargets, normalizeProtectedBranches, sanitizeSafeDeployBaseUrl, summarizeDevopsTargets, validateAndBuildDevopsTargetPayload } from '../web/modules/viewers/ops-canvas/devops-targets-api.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { renderDevopsTargetsPanel } from '../web/modules/viewers/ops-canvas/devops-targets-panel.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { opsCanvasViewer } from '../web/modules/viewers/ops-canvas-viewer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

class MiniNode {
  nodeType = 1
  tagName: string
  id = ''; name = ''; type = ''; href = ''; target = ''; rel = ''
  value = ''; placeholder = ''; autocomplete = ''; className = ''
  rows = 0; disabled = false; required = false; checked = false; selected = false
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
    toggle: (c: string, force?: boolean) => { const has = this.classList.contains(c); const on = force === undefined ? !has : Boolean(force); if (on) this.classList.add(c); else this.classList.remove(c); return on },
  }
  appendChild(c: MiniNode) {
    if (c.tagName === '#FRAGMENT') { for (const k of [...c.childNodes]) this.appendChild(k); c.childNodes = []; return c }
    if (c.parentNode) c.parentNode.removeChild(c)
    c.parentNode = this; this.childNodes.push(c)
    if (this.tagName === 'SELECT' && c.tagName === 'OPTION' && (c.selected || this.value === '')) this.value = c.value
    return c
  }
  removeChild(c: MiniNode) { const i = this.childNodes.indexOf(c); if (i >= 0) { this.childNodes.splice(i, 1); c.parentNode = null } return c }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  append(...items: Array<MiniNode | string | null | undefined>) {
    for (const c of items) {
      if (c && typeof c === 'object') this.appendChild(c)
      else if (typeof c === 'string') { const t = new MiniNode('#text'); t.textContent = c; this.appendChild(t) }
    }
  }
  replaceChildren(...items: MiniNode[]) { this.childNodes.forEach((k) => { k.parentNode = null }); this.childNodes = []; items.forEach((c) => c && this.appendChild(c)) }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); if (k === 'id') this.id = String(v) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(t: string, fn: (ev: Record<string, unknown>) => void) { this.listeners.set(t, [...(this.listeners.get(t) || []), fn]) }
  dispatch(t: string, ev: Record<string, unknown> = {}) {
    const payload = { target: this, preventDefault() {}, stopPropagation() {}, ...ev }
    for (const fn of this.listeners.get(t) || []) fn(payload)
  }
  click() { this.dispatch('click') }
  contains(node: MiniNode): boolean { return node === this || this.childNodes.some((c) => c.contains(node)) }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    const attr = sel.match(/^\[([^=\]]+)="([^"]*)"\]$/)
    if (attr && attr[1] !== undefined && attr[2] !== undefined) {
      const k = attr[1]; const v = attr[2]
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
        return this.dataset[camel] === v || this.getAttribute(k) === v
      }
      return this.getAttribute(k) === v
    }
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
const origWin = globalThis.window
function stubDom() {
  const body = new MiniNode('BODY')
  const winListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>()
  ;(globalThis as unknown as Record<string, unknown>).document = {
    body,
    createElement: (tag: string) => new MiniNode(tag),
    createDocumentFragment: () => new MiniNode('#fragment'),
    createTextNode: (t: string) => { const n = new MiniNode('#text'); n.textContent = t; return n },
    activeElement: null,
  }
  ;(globalThis as unknown as Record<string, unknown>).window = {
    addEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => { winListeners.set(t, [...(winListeners.get(t) || []), fn]) },
    removeEventListener: (t: string, fn: (ev: Record<string, unknown>) => void) => { winListeners.set(t, (winListeners.get(t) || []).filter((f) => f !== fn)) },
  }
  return { body }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

afterEach(() => {
  if (origDoc === undefined) delete (globalThis as unknown as Record<string, unknown>).document
  else (globalThis as unknown as Record<string, unknown>).document = origDoc
  if (origWin === undefined) delete (globalThis as unknown as Record<string, unknown>).window
  else (globalThis as unknown as Record<string, unknown>).window = origWin
})

const SAMPLE_TARGETS = [
  {
    id: 'tgt-git-1', projectId: 'proj-xgf', kind: 'git_repo', label: '小工坊主仓库',
    config: { repoUrl: 'https://github.com/acme/xgf-web.git', defaultBranch: 'main', workBranchPrefix: 'xgf/', protectedBranches: ['main', 'master', 'production', 'release'], authKind: 'pat' },
    hasSecret: true, secretHint: 'pat ***89ab', updatedAt: '2026-12-29T10:00:00Z',
  },
  {
    id: 'tgt-web-1', projectId: 'proj-xgf', kind: 'agentdeploy_app', label: '客户网页预览底座',
    config: { providerBaseUrl: 'https://api.agentrouter.top', appId: 'app-xgf-preview', previewUrl: 'https://preview.xgf.example.com', port: 3000, healthPath: '/healthz', environmentScope: 'preview', registryAddress: null },
    hasSecret: true, secretHint: 'sk-***77cc', updatedAt: '2026-12-29T10:05:00Z',
  },
  {
    id: 'tgt-ssh-1', projectId: 'proj-xgf', kind: 'ssh_host', label: '客户测试主机',
    config: { host: '10.0.1.24', port: 2222, user: 'deploy', workspaceRoot: '/srv/xgf-app', knownHostsEntries: [], pinnedFingerprints: ['SHA256:abc1234567890'], policyMode: 'read_only', authKind: 'private_key' },
    hasSecret: true, secretHint: 'ssh-key ***ef01', updatedAt: '2026-12-29T10:10:00Z',
  },
]

describe('DevOps targets API validation & preview merging', () => {
  it('enforces mandatory protected branches, rejects embedded git credentials, and preserves/clears secrets cleanly', () => {
    expect(normalizeProtectedBranches('release, staging')).toEqual(['main', 'master', 'production', 'release', 'staging'])
    expect(validateAndBuildDevopsTargetPayload('git_repo', { label: 'Repo', repoUrl: 'https://ghp_secret123@github.com/acme/repo.git' }).error).toContain('不能内嵌')
    expect(validateAndBuildDevopsTargetPayload('git_repo', { label: 'Repo', repoUrl: 'file:///etc/passwd' }).error).toContain('仅支持')
    expect(validateAndBuildDevopsTargetPayload('git_repo', { label: 'Repo', repoUrl: 'http://github.com/acme/repo.git' }).error).toContain('仅支持')
    expect(validateAndBuildDevopsTargetPayload('git_repo', { label: 'Repo', repoUrl: 'ssh://user:pass@github.com/acme/repo.git' }).error).toContain('不能内嵌')
    expect(validateAndBuildDevopsTargetPayload('git_repo', { label: 'Repo', repoUrl: 'ssh://git@github.com/acme/repo.git' }).error).toBeUndefined()

    const editKeep = validateAndBuildDevopsTargetPayload('git_repo', { label: '主仓库', repoUrl: 'https://github.com/acme/repo.git', authKind: 'pat', secretToken: '' }, SAMPLE_TARGETS[0])
    expect(editKeep.error).toBeUndefined()
    expect(editKeep.targetId).toBe('tgt-git-1')
    expect('secret' in editKeep.payload).toBe(false)
    expect('clearSecret' in editKeep.payload).toBe(false)
    expect(editKeep.payload.config.protectedBranches).toEqual(['main', 'master', 'production'])

    const editClear = validateAndBuildDevopsTargetPayload('git_repo', { label: '主仓库', repoUrl: 'https://github.com/acme/repo.git', authKind: 'pat', clearSecret: true }, SAMPLE_TARGETS[0])
    expect(editClear.payload.clearSecret).toBe(true)
    expect('secret' in editClear.payload).toBe(false)
  })

  it('validates agentdeploy_app and ssh_host constraints and merges only safe https:// preview URLs', () => {
    expect(sanitizeSafeDeployBaseUrl('http://127.0.0.1:4010/')).toBe('http://127.0.0.1:4010')
    expect(sanitizeSafeDeployBaseUrl('http://localhost:8080/api/')).toBe('http://localhost:8080/api')
    expect(sanitizeSafeDeployBaseUrl('https://api.agentrouter.top/?foo=1')).toBe('')
    expect(sanitizeSafeDeployBaseUrl('https://api.agentrouter.top/#hash')).toBe('')
    const loopbackRes = validateAndBuildDevopsTargetPayload('agentdeploy_app', { label: 'Local', providerBaseUrl: 'http://127.0.0.1:4010/', appId: 'dev-1' })
    expect(loopbackRes.error).toBeUndefined()
    expect(loopbackRes.payload.config.providerBaseUrl).toBe('http://127.0.0.1:4010')
    expect(validateAndBuildDevopsTargetPayload('agentdeploy_app', { label: 'Web', providerBaseUrl: 'https://api.agentrouter.top?x=1', appId: 'app-1' }).error).toContain('查询参数')
    expect(validateAndBuildDevopsTargetPayload('agentdeploy_app', { label: 'Web', providerBaseUrl: 'https://api.agentrouter.top', appId: 'app-1', previewUrl: 'javascript:alert(1)' }).error).toContain('https://')
    expect(validateAndBuildDevopsTargetPayload('ssh_host', { label: 'Box', host: 'build.example.com', user: 'deploy', port: '22', workspaceRoot: '/srv/../etc' }).error).toContain('POSIX')

    const sshValid = validateAndBuildDevopsTargetPayload('ssh_host', {
      label: '编译主机', host: 'build.example.com', user: 'deploy', port: '2222', workspaceRoot: '/srv/builds',
      pinnedFingerprints: 'SHA256:aaa\nSHA256:bbb', knownHostsEntries: 'build.example.com ssh-ed25519 AAAA',
      policyMode: 'approval_gated', authKind: 'private_key', secretPrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc', secretPassphrase: 'pw',
    })
    expect(sshValid.error).toBeUndefined()
    expect(sshValid.payload.config.pinnedFingerprints).toEqual(['SHA256:aaa', 'SHA256:bbb'])
    expect(sshValid.payload.config.knownHostsEntries).toEqual(['build.example.com ssh-ed25519 AAAA'])
    expect(sshValid.payload.secret).toEqual({ privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc', passphrase: 'pw' })

    const dedup = buildWebPreviewsFromTargets(
      [SAMPLE_TARGETS[1], { id: 'tgt-unsafe', kind: 'agentdeploy_app', label: 'Unsafe', config: { providerBaseUrl: 'https://api.agentrouter.top', appId: 'bad', previewUrl: 'http://evil.example.com/x' } }],
      [{ label: 'Artifact Preview', targetLabel: 'Web', url: 'https://preview.xgf.example.com/', statusLabel: '可访问', statusCls: 'is-ok' }],
    )
    expect(dedup).toHaveLength(1)

    const mergedNew = buildWebPreviewsFromTargets([SAMPLE_TARGETS[1]], [])
    expect(mergedNew).toHaveLength(1)
    expect(mergedNew[0].url).toBe('https://preview.xgf.example.com/')
    expect(mergedNew[0].statusCls).toBe('tone-healthy')
    expect(summarizeDevopsTargets(SAMPLE_TARGETS)).toMatchObject({ hasGit: true, hasWebDeploy: true, hasSsh: true })
  })
})

describe('ops-canvas-viewer + DevOps target binding panel & persistent modal', () => {
  it('fetches targets, renders chips & preview card, persists modal across SSE updates, saves PUT and deletes via 2-step confirm', async () => {
    const { body } = stubDom()
    let store = [...SAMPLE_TARGETS]
    const apiCalls: Array<{ url: string; method: string; body?: unknown }> = []
    const devopsFetchFn = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method || 'GET'
      const parsedBody = init?.body ? JSON.parse(init.body) : undefined
      apiCalls.push({ url, method, body: parsedBody })
      if (method === 'GET') return { targets: store }
      if (method === 'PUT') {
        const saved = {
          id: url.endsWith('/tgt-git-1') ? 'tgt-git-1' : 'tgt-new-2', projectId: 'proj-xgf', ...parsedBody,
          hasSecret: Boolean(parsedBody.secret) || (url.endsWith('/tgt-git-1') && !parsedBody.clearSecret),
          secretHint: parsedBody.clearSecret ? null : 'pat ***new1', updatedAt: '2026-12-29T12:00:00Z',
        }
        delete saved.secret; delete saved.clearSecret
        store = [...store.filter((t) => t.id !== saved.id), saved]
        return { target: saved, created: !url.endsWith('/tgt-git-1') }
      }
      if (method === 'DELETE') {
        const id = url.split('/').pop()
        store = store.filter((t) => t.id !== id)
        return { ok: true, deleted: true, targetId: id }
      }
      return {}
    })

    const container = new MiniNode('DIV')
    const handle = await opsCanvasViewer.mount(container as unknown as HTMLElement, {
      definition: { id: 'miniprogram-devops-v1', canvasPluginId: 'ops-canvas' },
      project: { id: 'proj-xgf', name: '小工坊项目', uiMode: 'ops_canvas', recipeId: 'miniprogram-devops-v1' },
      file: { isVirtualOpsCanvas: true },
      cards: [],
      devopsFetchFn,
    })
    await flush(); await flush()

    expect(apiCalls[0]).toEqual({ url: '/api/container/v1/projects/proj-xgf/devops-targets', method: 'GET', body: undefined })
    const txt = container.textContent
    expect(txt).toContain('Git 已接入')
    expect(txt).toContain('网页预览底座已就绪')
    expect(txt).toContain('SSH 已绑定')
    expect(txt).toContain('分支保护：禁止直推 main')
    expect(txt).toContain('环境：预览')
    expect(txt).toContain('策略：只读优先')
    expect(txt).toContain('指纹已固定 (1)')
    expect(txt).toContain('pat ***89ab')

    const openLink = container.querySelector('#mp-web-preview-card')?.querySelector('a')
    expect(openLink?.href).toBe('https://preview.xgf.example.com/')
    expect(openLink?.target).toBe('_blank')
    expect(openLink?.rel).toBe('noopener noreferrer')

    container.querySelector('[data-testid="btn-devops-edit-tgt-git-1"]')?.click()
    const modal = body.querySelector('#mp-devops-modal')
    expect(modal?.getAttribute('role')).toBe('dialog')
    expect(modal?.getAttribute('aria-modal')).toBe('true')
    expect(modal?.querySelector('.mp-devops-kind-tabs')).toBeNull()
    expect(modal?.querySelector('#devops-clear-secret')).not.toBeNull()
    const tokenInput = modal?.querySelector('#devops-git-token')
    expect(tokenInput?.value).toBe('')
    if (tokenInput) tokenInput.value = 'ghp_live_write_only_token'

    // SSE updateContext re-renders canvas without destroying document.body modal or typed secret
    handle.updateContext({ cards: [{ id: 'c1', type: 'status', title: 'SSE heartbeat' }] })
    expect(body.querySelector('#mp-devops-modal')).toBe(modal)
    expect(body.querySelector('#devops-git-token')?.value).toBe('ghp_live_write_only_token')

    // Validation error preserves typed secret instead of resetting the form
    const labelInput = modal?.querySelector('#devops-label')
    if (labelInput) labelInput.value = ''
    modal?.querySelector('#mp-devops-target-form')?.dispatch('submit')
    expect(body.querySelector('#mp-devops-modal-error')?.textContent).toContain('接入名称')
    expect(body.querySelector('#devops-git-token')?.value).toBe('ghp_live_write_only_token')

    if (labelInput) labelInput.value = '小工坊主仓库 V2'
    modal?.querySelector('#mp-devops-target-form')?.dispatch('submit')
    await flush(); await flush()
    const putCall = apiCalls.find((c) => c.method === 'PUT')
    expect(putCall?.url).toBe('/api/container/v1/projects/proj-xgf/devops-targets/tgt-git-1')
    expect((putCall?.body as Record<string, unknown>).secret).toEqual({ token: 'ghp_live_write_only_token' })
    expect(body.querySelector('#mp-devops-modal')).toBeNull()

    container.querySelector('[data-testid="btn-devops-del-tgt-ssh-1"]')?.click()
    const confirmDel = container.querySelector('[data-testid="btn-devops-confirm-del-tgt-ssh-1"]')
    expect(confirmDel?.textContent).toBe('确认解绑')
    confirmDel?.click()
    await flush()
    expect(apiCalls.some((c) => c.method === 'DELETE' && c.url.endsWith('/tgt-ssh-1'))).toBe(true)
    expect(container.textContent).not.toContain('客户测试主机')

    container.querySelector('#btn-mp-add-devops-target')?.click()
    expect(body.querySelector('#mp-devops-modal-scrim')).not.toBeNull()
    handle.destroy()
    expect(body.querySelector('#mp-devops-modal-scrim')).toBeNull()
  })

  it('does not fetch targets on supply-ops-v1 projects and renders 3 empty quick-bind CTAs', async () => {
    stubDom()
    const fetchSpy = vi.fn(async () => ({ targets: [] }))
    const container = new MiniNode('DIV')
    const handle = await opsCanvasViewer.mount(container as unknown as HTMLElement, {
      definition: { id: 'supply-ops-v1', canvasPluginId: 'ops-canvas' },
      project: { id: 'proj-supply', name: '产线运维', uiMode: 'ops_canvas', recipeId: 'supply-ops-v1' },
      file: { isVirtualOpsCanvas: true },
      cards: [],
      devopsFetchFn: fetchSpy,
    })
    await flush()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(container.querySelector('#mp-devops-targets-panel')).toBeNull()
    handle.destroy()

    const emptyPanel = renderDevopsTargetsPanel({ targets: [], onOpenModal: vi.fn() })
    expect(emptyPanel.querySelector('[data-testid="btn-devops-quick-git_repo"]')).not.toBeNull()
    expect(emptyPanel.querySelector('[data-testid="btn-devops-quick-agentdeploy_app"]')).not.toBeNull()
    expect(emptyPanel.querySelector('[data-testid="btn-devops-quick-ssh_host"]')).not.toBeNull()
  })

  it('uses miniprogram-ops.css tone classes (tone-healthy/tone-degraded/tone-down) and drops stale project-A responses after switching projects', async () => {
    stubDom()
    const envPanel = renderDevopsTargetsPanel({
      targets: [
        { ...SAMPLE_TARGETS[1], id: 'w-p', config: { ...SAMPLE_TARGETS[1]!.config, environmentScope: 'preview' } },
        { ...SAMPLE_TARGETS[1], id: 'w-s', config: { ...SAMPLE_TARGETS[1]!.config, environmentScope: 'staging' } },
        { ...SAMPLE_TARGETS[1], id: 'w-r', config: { ...SAMPLE_TARGETS[1]!.config, environmentScope: 'production' } },
      ],
      onOpenModal: vi.fn(),
    })
    const pillClasses = (envPanel as MiniNode).querySelectorAll('.mp-status-pill').map((n: MiniNode) => n.className)
    expect(pillClasses).toEqual(['mp-status-pill tone-healthy', 'mp-status-pill tone-degraded', 'mp-status-pill tone-down'])

    let resolveProjA!: (v: unknown) => void
    const deferredA = new Promise((r) => { resolveProjA = r })
    const raceFetch = vi.fn((url: string) => {
      if (url.includes('proj-A')) return deferredA
      return Promise.resolve({ targets: [{ ...SAMPLE_TARGETS[0], id: 'tgt-B', projectId: 'proj-B', label: 'Project B Repo' }] })
    })
    const container = new MiniNode('DIV')
    const handle = await opsCanvasViewer.mount(container as unknown as HTMLElement, {
      definition: { id: 'miniprogram-devops-v1', canvasPluginId: 'ops-canvas' },
      project: { id: 'proj-A', name: 'A', uiMode: 'ops_canvas', recipeId: 'miniprogram-devops-v1' },
      file: { isVirtualOpsCanvas: true },
      cards: [],
      devopsFetchFn: raceFetch,
    })
    handle.updateContext({ project: { id: 'proj-B', name: 'B', uiMode: 'ops_canvas', recipeId: 'miniprogram-devops-v1' } })
    await flush()
    resolveProjA({ targets: [{ ...SAMPLE_TARGETS[0], id: 'tgt-A', projectId: 'proj-A', label: 'Stale Project A Repo' }] })
    await flush(); await flush()
    expect(container.textContent).toContain('Project B Repo')
    expect(container.textContent).not.toContain('Stale Project A Repo')
    handle.destroy()
  })

})

describe('Track 3 static craft, XSS, and module hygiene invariants', () => {
  it('enforces <420L per file, 0 innerHTML, 0 window.confirm, 0 backdrop-filter, 0 custom scrollbars, 0 internal hostnames', async () => {
    const jsFiles = [
      'modules/viewers/ops-canvas-viewer.js',
      'modules/viewers/ops-canvas/devops-targets-api.js',
      'modules/viewers/ops-canvas/devops-targets-panel.js',
      'modules/viewers/ops-canvas/devops-targets-modal.js',
      'modules/viewers/ops-canvas/devops-targets-modal-fields.js',
      'modules/viewers/ops-canvas/miniprogram-ops-panel.js',
    ]
    for (const rel of jsFiles) {
      const src = await readFile(path.join(WEB_DIR, rel), 'utf8')
      expect(src.split(/\r?\n/).length, `${rel} exceeds 420L`).toBeLessThanOrEqual(420)
      expect(src, `${rel} must not use innerHTML`).not.toMatch(/\.(innerHTML|outerHTML)\b|insertAdjacentHTML/)
      expect(src, `${rel} must not use window.confirm/alert/prompt`).not.toMatch(/\b(confirm|alert|prompt)\s*\(/)
      expect(src, `${rel} must not leak internal dev hostnames`).not.toMatch(/\bmodpc-lan\b|\bDESKTOP-[A-Z0-9]+\b/i)
    }
    const css = await readFile(path.join(WEB_DIR, 'styles/viewers/ops-canvas/miniprogram-ops.css'), 'utf8')
    expect(css.split(/\r?\n/).length).toBeLessThanOrEqual(420)
    expect(css).not.toMatch(/backdrop-filter|::-webkit-scrollbar|scrollbar-width/)
  })
})

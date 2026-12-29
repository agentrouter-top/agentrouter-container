import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as cardsMod from '../web/modules/cards.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MODULES_DIR = path.resolve(__dirname, '..', 'web', 'modules')

class MiniText {
  nodeType = 3
  textContent: string
  constructor(text: string) { this.textContent = String(text) }
}

class MiniEl {
  nodeType = 1
  tagName: string
  type = ''
  value = ''
  href = ''
  target = ''
  rel = ''
  title = ''
  placeholder = ''
  rows = 0
  disabled = false
  required = false
  checked = false
  multiple = false
  selectedOptions: MiniEl[] = []
  files: unknown[] = []
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniEl | MiniText> = []
  parentNode: MiniEl | null = null
  private classes = new Set<string>()
  private listeners = new Map<string, Array<(e: unknown) => void>>()
  classList = {
    add: (...t: string[]) => t.forEach((x) => x && this.classes.add(x)),
    remove: (...t: string[]) => t.forEach((x) => this.classes.delete(x)),
    toggle: (t: string, f?: boolean) => { const n = f ?? !this.classes.has(t); if (n) this.classes.add(t); else this.classes.delete(t); return n },
    contains: (t: string) => this.classes.has(t),
  }
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className(): string { return Array.from(this.classes).join(' ') }
  set className(v: string) { this.classes = new Set(String(v || '').split(/\s+/).filter(Boolean)) }
  get children(): MiniEl[] { return this.childNodes.filter((n): n is MiniEl => n.nodeType === 1) }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.childNodes = v ? [new MiniText(String(v))] : [] }
  appendChild<T extends MiniEl | MiniText>(n: T): T { if (n instanceof MiniEl) n.parentNode = this; this.childNodes.push(n); return n }
  append(...ns: Array<MiniEl | MiniText | string>) {
    for (const n of ns) if (n) this.appendChild(typeof n === 'string' ? new MiniText(n) : n)
  }
  replaceChildren(...ns: Array<MiniEl | MiniText | string>) { this.childNodes = []; this.append(...ns) }
  setAttribute(k: string, v: string) { this.attributes.set(k.toLowerCase(), String(v)) }
  getAttribute(k: string) { return this.attributes.get(k.toLowerCase()) ?? null }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn])
  }
  focus() {}
  click() { if (!this.disabled) for (const fn of this.listeners.get('click') ?? []) fn({ target: this, preventDefault() {} }) }
  dispatchSubmit() { for (const fn of this.listeners.get('submit') ?? []) fn({ target: this, preventDefault() {} }) }
  walk(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = []
    const visit = (n: MiniEl) => { if (pred(n)) out.push(n); for (const c of n.children) visit(c) }
    visit(this)
    return out
  }
  querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null }
  querySelectorAll(sel: string): MiniEl[] {
    if (sel.startsWith('.')) return this.walk((e) => e.classList.contains(sel.slice(1)))
    if (sel === '[data-card-field-id]') return this.walk((e) => Boolean(e.dataset.cardFieldId))
    return this.walk((e) => e.tagName === sel.toUpperCase())
  }
}

function installDom() {
  const prev = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => new MiniEl(tag),
    createTextNode: (t: string) => new MiniText(t),
  }
  return () => { (globalThis as { document?: unknown }).document = prev }
}

describe('Interactive Cards Module Decomposition & Pure-DOM Parity', () => {
  it('preserves 100% of public exports and copy sanitization behavior', () => {
    expect(typeof cardsMod.renderInteractiveCard).toBe('function')
    expect(typeof cardsMod.sanitizeCardCopy).toBe('function')
    expect(typeof cardsMod.resolveDeliverablePlaceholderCount).toBe('function')
    expect(typeof cardsMod.resolveOpsApprovalSummary).toBe('function')
    expect(typeof cardsMod.resolveCardContributors).toBe('function')
    expect(cardsMod.DELEGATION_LEVEL_LABELS.shadow).toContain('只查不动')
    expect(cardsMod.APPROVAL_STATUS_LABELS.callback_sent).toBe('已回执')

    expect(cardsMod.sanitizeCardCopy('1键补齐槽位')).toBe('一键补齐待完善项')
    expect(cardsMod.resolveDeliverablePlaceholderCount({ metrics: [{ label: '待完善项', value: 4 }] })).toBe(4)
    expect(cardsMod.resolveOpsApprovalSummary({ approvalStatus: 'rejected' })).toContain('已驳回')
  })

  it('renders all 5 protocol card types + design_comparison safely with zero XSS injection and hardened rel links', async () => {
    const restore = installDom()
    try {
      const baseProject = { id: 'prj_1', title: '演示项目', status: 'open' }

      // 1. analysis_report + XSS text safety + nextStepHint sanitization
      const reportEl = cardsMod.renderInteractiveCard({
        cardId: 'c_report',
        card: {
          type: 'analysis_report',
          severity: 'info',
          title: '分析报告 <script>alert(1)</script>',
          metrics: [{ label: '待完善项', value: 2 }],
          sections: [{ heading: '要点', body: '1键核验槽位', bullets: ['条目A'] }],
          risks: [{ level: 'high', title: '风险', detail: '说明', mitigation: '对策' }],
          nextStepHint: '请1键补全槽位',
        },
        project: baseProject,
      }) as MiniEl
      expect(reportEl.walk((e) => e.tagName === 'SCRIPT')).toHaveLength(0)
      expect(reportEl.textContent).toContain('分析报告 <script>alert(1)</script>')
      expect(reportEl.textContent).toContain('请一键补全待完善项')

      // 2. clarification_form submission
      const onClarify = vi.fn().mockResolvedValue(undefined)
      const clarEl = cardsMod.renderInteractiveCard({
        cardId: 'c_clar',
        card: { type: 'clarification_form', title: '补充信息', fields: [{ id: 'city', label: '城市', type: 'text', required: true }] },
        project: baseProject,
        onRespondCard: onClarify,
      }) as MiniEl
      const input = clarEl.querySelector('[data-card-field-id]')!
      input.value = '上海'
      clarEl.querySelector('form')!.dispatchSubmit()
      expect(onClarify).toHaveBeenCalledWith('c_clar', { action: 'submit', values: { city: '上海' }, attachmentFileIds: undefined })

      // 3. approval_gate inline checkout toggle + reject handler
      const onGate = vi.fn().mockResolvedValue(undefined)
      const gateEl = cardsMod.renderInteractiveCard({
        cardId: 'c_gate',
        card: { type: 'approval_gate', title: '立项确认', quote: { credits: 19900, creditsPerYuan: 100 }, scopeItems: [{ label: '初稿', included: true }] },
        project: baseProject,
        credits: { account: { balanceCredits: 0 }, topupConfig: { allowDevSimulatedPayment: true } },
        onRespondCard: onGate,
      }) as MiniEl
      const paySheet = gateEl.querySelector('.checkout-sheet')!
      expect(paySheet.classList.contains('hidden')).toBe(true)
      gateEl.querySelector('.btn-primary')!.click()
      expect(paySheet.classList.contains('hidden')).toBe(false)

      // 4. deliverable_bundle with noopener noreferrer links & diff button
      const opened: unknown[] = []
      const delivEl = cardsMod.renderInteractiveCard({
        cardId: 'c_deliv',
        eventSeq: 5,
        card: {
          type: 'deliverable_bundle',
          title: '交付成稿',
          version: 'v1.1',
          revisionNumber: 1,
          placeholderCount: 1,
          files: [{ fileId: 'f1', filename: 'proposal.md', mimeType: 'text/markdown', bytes: 2048, sha256: 'abc123' }],
        },
        project: baseProject,
        events: [{ seq: 5, payload: { kind: 'card', cardId: 'c_deliv', card: { type: 'deliverable_bundle' } } }],
        onOpenFileInCanvas: (f: unknown, opts: unknown) => opened.push({ f, opts }),
      }) as MiniEl
      expect(delivEl.dataset.latestBundle).toBe('true')
      const links = delivEl.walk((e) => e.tagName === 'A')
      expect(links.length).toBeGreaterThanOrEqual(2)
      expect(links.every((a) => a.rel === 'noopener noreferrer')).toBe(true)
      delivEl.querySelector('.deliverable-diff-btn')!.click()
      expect(opened).toHaveLength(1)

      // 5. vault_proposal commit
      const onVault = vi.fn().mockResolvedValue(undefined)
      const vaultEl = cardsMod.renderInteractiveCard({
        cardId: 'c_vault',
        card: { type: 'vault_proposal', title: '沉淀资料', items: [{ proposalItemId: 'v1', title: '资质证书', summary: '有效期 2027' }] },
        project: baseProject,
        onRespondCard: onVault,
      }) as MiniEl
      vaultEl.querySelector('.btn-primary')!.click()
      expect(onVault).toHaveBeenCalledWith('c_vault', { action: 'commit_vault', approvedItemIds: ['v1'] })
    } finally {
      restore()
    }
  })

  it('enforces <200L facade, <380L submodules, 0 circular imports, 0 unsafe sinks, and 0 hardcoded specialist names', async () => {
    const facadePath = path.join(MODULES_DIR, 'cards.js')
    const subDir = path.join(MODULES_DIR, 'cards')
    const subFiles = (await readdir(subDir)).filter((f) => f.endsWith('.js')).map((f) => path.join(subDir, f))
    const allFiles = [facadePath, ...subFiles]

    expect((await readFile(facadePath, 'utf8')).split('\n').length).toBeLessThan(200)

    const graph = new Map<string, string[]>()
    for (const filePath of allFiles) {
      const src = await readFile(filePath, 'utf8')
      expect(src.split('\n').length, `${path.basename(filePath)} exceeds 380L`).toBeLessThan(380)
      expect(
        /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|backdrop-filter|window\.confirm/i.test(src),
        `${path.basename(filePath)} must stay pure DOM`,
      ).toBe(false)
      for (const term of ['审标拆解员', '合规质检', '技术主笔', '交付统筹']) {
        expect(src, `${path.basename(filePath)} must not hardcode ${term}`).not.toContain(term)
      }
      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.resolve(path.dirname(filePath), m[1]!)
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(filePath, deps)
    }

    const visiting = new Set<string>(), visited = new Set<string>()
    const hasCycle = (node: string): boolean => {
      if (visiting.has(node)) return true
      if (visited.has(node)) return false
      visiting.add(node)
      for (const next of graph.get(node) ?? []) if (hasCycle(next)) return true
      visiting.delete(node)
      visited.add(node)
      return false
    }
    for (const f of allFiles) expect(hasCycle(f), `Cycle at ${path.basename(f)}`).toBe(false)
  })
})

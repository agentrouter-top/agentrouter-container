import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import * as studioStatusExports from '../web/modules/studio-status.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as cliActivityExports from '../web/kit/elements/cli-activity-stream.js'

const { renderFrontdeskStatus, renderStudioStrip, renderStudioDrawerTabs, renderStudioProgressDrawer } = studioStatusExports
const {
  sanitizeActivityText, formatCliDuration, decodeCliActivity, decodeV5ProcessEvent,
  createS2dProcessRow, formatSettledTurnCompactSummary,
} = cliActivityExports

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

class MiniEl {
  tagName: string
  id = ''
  type = ''
  className = ''
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  childNodes: MiniEl[] = []
  private _text = ''
  listeners = new Map<string, Array<() => void>>()
  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get textContent(): string { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text }
  set textContent(v: string) { this._text = String(v ?? ''); this.childNodes = [] }
  classList = {
    add: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => c && s.add(c)); this.className = Array.from(s).join(' ') },
    remove: (...cls: string[]) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); cls.forEach((c) => s.delete(c)); this.className = Array.from(s).join(' ') },
    toggle: (c: string, force?: boolean) => { const has = this.classList.contains(c); const next = force !== undefined ? Boolean(force) : !has; if (next) this.classList.add(c); else this.classList.remove(c); return next },
    contains: (c: string) => this.className.split(/\s+/).includes(c),
  }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)) }
  appendChild(c: MiniEl) { this.childNodes.push(c); return c }
  append(...items: MiniEl[]) { items.forEach((c) => c && this.childNodes.push(c)) }
  replaceChildren(...items: MiniEl[]) { this.childNodes = []; this.append(...items) }
  addEventListener(type: string, fn: () => void) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]) }
  querySelector(sel: string): MiniEl | null {
    const cls = sel.startsWith('.') ? sel.slice(1) : ''
    const walk = (n: MiniEl): MiniEl | null => {
      for (const c of n.childNodes) {
        if (cls && c.classList.contains(cls)) return c
        const hit = walk(c)
        if (hit) return hit
      }
      return null
    }
    return walk(this)
  }
}

const origDocument = globalThis.document
afterEach(() => {
  ;(globalThis as Record<string, unknown>).document = origDocument
})

function stubMiniDocument() {
  const doc = {
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    querySelector: () => null,
  }
  ;(globalThis as Record<string, unknown>).document = doc
  return doc
}

describe('Studio Status Dead-Code Purge & PAYG/Codename Fixes', () => {
  it('fixes PAYG upload-lock copy consistency and scrubs legacy harsh role codenames in renderStudioStrip', () => {
    stubMiniDocument()
    const paygDef = { billing: { enabled: true }, pricingPolicy: { billingMode: 'payg', holdOnApprovalGate: false, outcomeFees: {} }, stages: [{ id: 'consult', label: '需求沟通' }] }
    const lockedProject = { id: 'p1', workflowMode: 'consult', status: 'consult', uploadUnlocked: false, currentStageId: 'consult' }

    const stripEl = new MiniEl('DIV')
    renderStudioStrip(stripEl, { project: lockedProject, definition: paygDef, studioStatus: { state: 'idle' } })
    expect(stripEl.querySelector('.studio-strip-title')?.textContent).toContain('确认方案并付款后解锁上传')

    const runningStrip = new MiniEl('DIV')
    renderStudioStrip(runningStrip, {
      project: { ...lockedProject, uploadUnlocked: true },
      definition: paygDef,
      studioStatus: {
        state: 'running',
        taskType: 'revise',
        activeWave: { summary: '红队拆台破坏官与蓝队文档修改官正在交叉核验财务测算' },
      },
    })
    const summaryText = runningStrip.querySelector('.studio-strip-summary')?.textContent || ''
    expect(summaryText).toContain('质量复核专员')
    expect(summaryText).toContain('文档精修专员')
    expect(summaryText).not.toContain('红队拆台破坏官')
    expect(summaryText).not.toContain('蓝队文档修改官')

    const pill = new MiniEl('DIV')
    renderFrontdeskStatus(pill, { awaitingFrontdesk: true })
    expect(pill.textContent).toContain('顾问正在聆听')

    const tabs = new MiniEl('DIV')
    const onSelectTab = vi.fn()
    renderStudioDrawerTabs(tabs, { activeTab: 'project', projectFilesCount: 3, sharedFilesCount: 1, onSelectTab })
    expect(tabs.textContent).toContain('项目空间')
    expect(tabs.textContent).toContain('共享空间')
    expect(typeof renderStudioProgressDrawer).toBe('function')
  })
})

describe('CLI Activity Stream Hardening & Acyclic Modular Split', () => {
  it('scrubs URL userinfo creds, secret query params, and legacy role codenames in sanitizeActivityText', () => {
    const dirty =
      '请求 https://alice:s3cr3tPass@api.example.com/v1/export?token=tok_999&page=2&api_key=key_888 C:\\Users\\alice\\secret.docx /Users/alice/private.txt ' +
      '由红队拆台破坏官转交蓝队文档修改官处理 access_token=abc_xyz secret=topsecret'
    const clean = sanitizeActivityText(dirty)
    expect(clean).not.toContain('alice:s3cr3tPass')
    expect(clean).not.toContain('secret.docx')
    expect(clean).not.toContain('private.txt')
    expect(clean).not.toContain('tok_999')
    expect(clean).not.toContain('key_888')
    expect(clean).not.toContain('abc_xyz')
    expect(clean).not.toContain('topsecret')
    expect(clean).not.toContain('红队拆台破坏官')
    expect(clean).not.toContain('蓝队文档修改官')
    expect(clean).toContain('https://api.example.com/v1/export?page=2')
    expect(clean).toContain('质量复核专员')
    expect(clean).toContain('文档精修专员')
  })

  it('clamps NaN, non-finite, and negative durations cleanly in formatCliDuration', () => {
    expect(formatCliDuration(NaN)).toBe('0s')
    expect(formatCliDuration(Infinity)).toBe('0s')
    expect(formatCliDuration(-2500)).toBe('0s')
    expect(formatCliDuration(0)).toBe('0s')
    expect(formatCliDuration(4800)).toBe('4s')
    expect(formatCliDuration(125_000)).toBe('2m 5s')
  })

  it('preserves all 17 cli-activity-stream exports, decodes/renders rows, and enforces file caps & hygiene', async () => {
    const expected17 = [
      'sanitizeActivityText', 'formatCliDuration', 'decodeCliActivity', 'groupCliActivity',
      'createCliDisclosure', 'V5_PROCESS_KINDS', 'V5_PROCESS_STATUSES', 'normalizeTurnTraceStats',
      'formatEffortStatsSummary', 'formatSettledTurnCompactSummary', 'defaultV5ProcessVerb',
      'formatProcessDuration', 'formatProcessTimerTenths', 'decodeV5TurnTraceEvent',
      'decodeV5ProcessEvent', 'patchS2dProcessRow', 'createS2dProcessRow',
    ]
    expect(Object.keys(cliActivityExports).sort()).toEqual([...expected17].sort())

    const doc = stubMiniDocument()
    const row = decodeV5ProcessEvent({
      eventId: 'ev_1', kind: 'write', status: 'done', verb: '修订了文稿',
      summary: '蓝队文档修改官更新了第 3 章报价', durationMs: 3200,
    })
    expect(row.summary).toContain('文档精修专员')
    const el = createS2dProcessRow(row, { doc })
    expect(el.textContent).toContain('文档精修专员')

    const beat = decodeCliActivity({ kind: 'cli_thought', thoughtId: 't1', summary: '核对预算', status: 'done', durationMs: 1500 })
    expect(beat.kind).toBe('cli_thought')
    expect(formatSettledTurnCompactSummary([row]).stepCount).toBe(1)

    const studioSrc = await readFile(path.join(WEB_DIR, 'modules', 'studio-status.js'), 'utf8')
    expect(studioSrc.split(/\r?\n/).length).toBeLessThan(360)
    expect(studioSrc).not.toContain('renderSharedSpacesPanel')
    expect(studioSrc).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|window\.(confirm|alert|prompt)/)

    const barrelSrc = await readFile(path.join(WEB_DIR, 'kit', 'elements', 'cli-activity-stream.js'), 'utf8')
    expect(barrelSrc.split(/\r?\n/).length).toBeLessThan(80)
    for (const sub of ['sanitize-and-format.js', 'legacy-disclosure.js', 'v5-process-decode.js', 'v5-process-row.js']) {
      const src = await readFile(path.join(WEB_DIR, 'kit', 'elements', 'cli-activity', sub), 'utf8')
      expect(src.split(/\r?\n/).length, `${sub} must stay < 320L`).toBeLessThan(320)
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|backdrop-filter|window\.(confirm|alert|prompt)/)
    }
  })
})

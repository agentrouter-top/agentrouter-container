import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// @ts-expect-error Untyped browser ESM module tested in Node
import { getRegisteredCommerceAdapters } from '../web/kit/commerce-kit.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as teamOps from '../web/modules/team-ops.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MODULES_DIR = path.resolve(__dirname, '..', 'web', 'modules')

class FakeClassList {
  private set = new Set<string>()
  add(...names: string[]) { for (const n of names) if (n) this.set.add(n) }
  remove(...names: string[]) { for (const n of names) this.set.delete(n) }
  contains(name: string) { return this.set.has(name) }
}

class FakeElement {
  tagName: string
  id = ''
  type = ''
  title = ''
  className = ''
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs: Record<string, string> = {}
  classList = new FakeClassList()
  children: FakeElement[] = []
  listeners: Record<string, Array<() => void>> = {}
  private _text = ''

  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get childNodes() { return this.children }
  get textContent(): string { return this._text || this.children.map((c) => c.textContent).join(' ') }
  set textContent(v: string) {
    this._text = String(v ?? '')
    if (this._text === '') this.children = []
  }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v) }
  appendChild(child: FakeElement) { this.children.push(child); return child }
  append(...nodes: FakeElement[]) { for (const n of nodes) this.children.push(n) }
  addEventListener(ev: string, fn: () => void) { (this.listeners[ev] ||= []).push(fn) }
  click() { for (const fn of this.listeners.click || []) fn() }
  findAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = []
    if (pred(this)) out.push(this)
    for (const c of this.children) out.push(...c.findAll(pred))
    return out
  }
}

function withFakeDom<T>(fn: () => T): T {
  const prev = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = { createElement: (t: string) => new FakeElement(t) }
  try { return fn() } finally {
    if (prev === undefined) delete (globalThis as { document?: unknown }).document
    else (globalThis as { document?: unknown }).document = prev
  }
}

describe('team-ops modular facade parity, codename scrubbing & hygiene', () => {
  it('preserves 100% of public exports and registers commerce adapters on load', () => {
    expect(teamOps.COORDINATOR_STAGES).toHaveLength(4)
    expect(teamOps.SPECIALIST_STATE_LABELS.reviewing).toBe('合规复核中')
    expect(teamOps.CANVAS_ACTION_LABELS.diff_ready).toBe('新版可对比')
    expect(teamOps.CHALLENGE_OUTCOME_LABELS.verified).toBe('复核通过')
    expect(teamOps.escapeHtml(`<a href="'x'">&</a>`)).toBe('&lt;a href=&quot;&#39;x&#39;&quot;&gt;&amp;&lt;/a&gt;')
    expect(teamOps.formatElapsedCompact('2026-01-01T00:00:00Z', Date.parse('2026-01-01T00:01:15Z'))).toBe(
      '已耗时 1 分 15 秒',
    )

    const adapters = getRegisteredCommerceAdapters()
    expect(adapters.deriveTeamState).toBe(teamOps.deriveTeamState)
    expect(adapters.renderCoordinatorReceiptCard).toBe(teamOps.renderCoordinatorReceiptCard)
    expect(adapters.renderLiveTeamBar).toBe(teamOps.renderLiveTeamBar)
    expect(adapters.renderLiveOpsFeed).toBe(teamOps.renderLiveOpsFeed)
  })

  it('scrubs legacy harsh codenames across sanitizeCustomerText, deriveTeamState, subagent_tree, and DOM views', () => {
    const cleaned = teamOps.sanitizeCustomerText(
      '红队拆台破坏官 (`red_team_saboteur`) 复核后交由 蓝队文档修改官 (`blue_team_fixer`) 修订，见 [报告](/api/container/v1/projects/prj_1/files/fil_9/download)',
    )
    expect(cleaned).not.toMatch(/红队|拆台|破坏官|蓝队文档修改官|red_team_saboteur|blue_team_fixer/)
    expect(cleaned).toContain('质量复核专员')
    expect(cleaned).toContain('文档精修专员')
    expect(cleaned).toContain('(/api/container/v1/projects/prj_1/files/fil_9/download)')

    const derived = teamOps.deriveTeamState({
      definition: { agentProfile: { cliStreamProfile: { tier: 'L2', includeSubagentTree: true } } },
      studioStatus: {
        state: 'running',
        specialists: [{
          role: 'red_team_saboteur', label: '红队拆台破坏官', state: 'reviewing',
          targetFileId: 'fil_doc1', targetSection: '第3章',
        }],
      },
      events: [
        { seq: 1, createdAt: '2026-01-01T00:00:00Z', actor: { role: 'customer' }, payload: { kind: 'text', body: '核对' } },
        {
          seq: 2, createdAt: '2026-01-01T00:00:05Z',
          actor: { role: 'agent', agentRole: 'red_team_saboteur', agentLabel: '红队拆台破坏官' },
          payload: {
            kind: 'agent_challenge', challengerRole: 'red_team_saboteur', challengerLabel: '红队拆台破坏官',
            targetRole: 'blue_team_fixer', targetLabel: '蓝队文档修改官', outcome: 'rewrite_requested',
            issueSummary: '红队拆台破坏官发现预算口径不一致', rewriteInstruction: '请蓝队文档修改官统一表格金额',
            targetFileId: 'fil_doc1',
          },
        },
        {
          seq: 3, createdAt: '2026-01-01T00:00:10Z', actor: { role: 'agent' },
          payload: {
            kind: 'subagent_tree',
            summary: '<think>secret</think>红队拆台破坏官与蓝队文档修改官核对 /home/user/tmp.md',
            nodes: [{
              conversationId: 'c1', role: '红队拆台破坏官', status: 'running', depth: 9,
              stepCount: 2, toolNames: ['container_publish', '表格核验'],
            }],
          },
        },
      ],
    })

    expect(derived.specialists.map((s: { label: string }) => s.label)).not.toContain('红队拆台破坏官')
    expect(derived.specialists.map((s: { label: string }) => s.label)).toContain('质量复核专员')
    expect(derived.opsFeed[0].challengerLabel).toBe('质量复核专员')
    expect(derived.opsFeed[0].targetLabel).toBe('文档精修专员')
    expect(derived.subagentTree?.summary).not.toMatch(/secret|红队|蓝队|\/home\//)
    expect(derived.subagentTree?.nodes[0].role).toBe('质量复核专员')
    expect(derived.subagentTree?.nodes[0].toolNames).toEqual(['表格核验'])

    withFakeDom(() => {
      const jumped: string[] = []
      let toggled = 0
      const receiptEl = teamOps.renderCoordinatorReceiptCard({
        receipt: derived.coordinatorReceipt,
        onJumpToFile: (id: string) => jumped.push(`receipt:${id}`),
      }) as FakeElement | null
      expect(receiptEl?.id).toBe('coordinator-receipt-card')
      receiptEl?.findAll((el) => el.className.includes('l1-status-jump'))[0]?.click()

      const barEl = new FakeElement('div')
      const barRes = teamOps.renderLiveTeamBar(barEl, {
        specialists: derived.specialists, studioStatus: { state: 'running' },
        opsFeed: derived.opsFeed, subagentTree: derived.subagentTree, opsExpanded: false,
        onToggleOps: () => { toggled += 1 }, onJumpToFile: (id: string) => jumped.push(`bar:${id}`),
      })
      expect(barRes.shouldHide).toBe(false)
      expect(barEl.textContent).not.toMatch(/红队|拆台|破坏官|蓝队文档修改官/)
      barEl.findAll((el) => el.id === 'btn-toggle-live-ops')[0]?.click()

      const feedEl = new FakeElement('div')
      teamOps.renderLiveOpsFeed(feedEl, {
        opsFeed: derived.opsFeed, subagentTree: derived.subagentTree, expanded: true,
        onToggleExpand: () => { toggled += 1 }, onJumpToFile: (id: string) => jumped.push(`feed:${id}`),
      })
      expect(feedEl.textContent).toContain('质量复核专员 → 文档精修专员')
      expect(feedEl.textContent).not.toMatch(/红队|拆台|破坏官|蓝队文档修改官/)
      feedEl.findAll((el) => el.className.includes('live-ops-jump-btn'))[0]?.click()
      expect(jumped).toEqual(['receipt:fil_doc1', 'feed:fil_doc1'])
      expect(toggled).toBe(1)
    })
  })

  it('enforces <160L facade, <360L submodules, 0 cycles, 0 unsafe sinks, and 0 hardcoded domain terms', async () => {
    const subFiles = (await readdir(path.join(MODULES_DIR, 'team-ops')))
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => `team-ops/${f}`)
    const allFiles = ['team-ops.js', ...subFiles]
    expect(subFiles.length).toBeGreaterThanOrEqual(6)

    const graph = new Map<string, string[]>()
    for (const rel of allFiles) {
      const src = await readFile(path.join(MODULES_DIR, rel), 'utf8')
      const lineCount = src.split('\n').length
      if (rel === 'team-ops.js') expect(lineCount, `${rel} facade must be <160L`).toBeLessThan(160)
      else expect(lineCount, `${rel} submodule must be <360L`).toBeLessThan(360)

      expect(src, `${rel} unsafe HTML sink`).not.toMatch(
        /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write/,
      )
      expect(src, `${rel} forbidden visual/timer`).not.toMatch(
        /backdrop-filter|::-webkit-scrollbar|scrollbar-width|scrollbar-color|\bsetInterval\b|\bsetTimeout\b/,
      )
      for (const domainRole of ['审标拆解员', '合规质检', '技术主笔', '交付统筹']) {
        expect(src, `${rel} hardcoded domain role ${domainRole}`).not.toContain(domainRole)
      }

      const deps: string[] = []
      for (const m of src.matchAll(/(?:import|export)\s+[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
        const spec = m[1]
        if (spec && (spec.startsWith('./') || spec.startsWith('../'))) {
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
          if (allFiles.includes(resolved)) deps.push(resolved)
        }
      }
      graph.set(rel, deps)
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (node: string) => {
      expect(visiting.has(node), `Circular import at ${node}`).toBe(false)
      if (visited.has(node)) return
      visiting.add(node)
      for (const dep of graph.get(node) || []) dfs(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const f of allFiles) dfs(f)
  })
})

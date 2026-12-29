import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as tbKit from '../web/kit/team-board-kit.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const KIT_DIR = path.resolve(__dirname, '..', 'web', 'kit')
const ORIG_DOC = (globalThis as { document?: unknown }).document
const ORIG_ADD = globalThis.addEventListener
const ORIG_REM = globalThis.removeEventListener

afterEach(() => {
  ;(globalThis as { document?: unknown }).document = ORIG_DOC
  ;(globalThis as { addEventListener?: unknown }).addEventListener = ORIG_ADD
  ;(globalThis as { removeEventListener?: unknown }).removeEventListener = ORIG_REM
  vi.useRealTimers()
})

class MiniEl {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  title = ''
  disabled = false
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniEl | { nodeType: 3; textContent: string }> = []
  private classes = new Set<string>()
  classList = {
    add: (...t: string[]) => t.forEach((x) => x && this.classes.add(x)),
    remove: (...t: string[]) => t.forEach((x) => this.classes.delete(x)),
    contains: (t: string) => this.classes.has(t),
  }
  constructor(tag: string) { this.tagName = tag.toUpperCase() }
  get className() { return Array.from(this.classes).join(' ') }
  set className(v: string) { this.classes = new Set(String(v || '').split(/\s+/).filter(Boolean)) }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.childNodes = v ? [{ nodeType: 3, textContent: String(v) }] : [] }
  appendChild<T>(n: T): T { this.childNodes.push(n as MiniEl); return n }
  append(...ns: Array<MiniEl | string>) { for (const n of ns) if (n) this.childNodes.push(typeof n === 'string' ? { nodeType: 3, textContent: n } : n) }
  replaceChildren(...ns: Array<MiniEl | string>) { this.childNodes = []; this.append(...ns) }
  setAttribute(k: string, v: string) { this.attributes.set(k.toLowerCase(), String(v)) }
  getAttribute(k: string) { return this.attributes.get(k.toLowerCase()) ?? null }
  addEventListener() {}
  querySelectorAll() { return [] }
}

describe('Team Board Kit Decomposition, Legacy Codename Scrubbing & Lifecycle Hygiene', () => {
  it('preserves 100% of public exports and immutable tag/roster metadata', () => {
    for (const fn of [
      'deriveTeamBoardModel', 'renderTeamBoardTicker', 'renderTeamBoardDrawer',
      'renderLiveActivityTrace', 'renderCollaborationModePill', 'createTeamBoardKit',
      'sanitizeTeamBoardText', 'createV5SwarmHybridBoard', 'deriveHybridSwarmModel',
      'extractDocReferences', 'formatActivityDuration', 'mountV5SwarmHybridBoard',
      'normalizeActivityTraceInput', 'renderV5SwarmHybridBoard', 'tokenizeSwarmText',
    ]) {
      expect(typeof (tbKit as Record<string, unknown>)[fn], `missing ${fn}`).toBe('function')
    }
    expect(tbKit.DEFAULT_STALE_WARN_MS).toBeGreaterThan(0)
    expect(tbKit.TEAM_BOARD_TAG_META.challenge.label).toBe('挑刺打回')
    expect(tbKit.TEAM_BOARD_TAG_META.verified.label).toBe('验收通过')
    expect(tbKit.TEAM_BOARD_ROSTER_STATE_META.working.label).toBe('干活中')
    expect(tbKit.TEAM_BOARD_ROSTER_STATE_META.done.label).toBe('已完工')
  })

  it('normalizes historical DB harsh internal codenames across posts, roster, challenges, and goal titles', () => {
    expect(tbKit.sanitizeTeamBoardText('红队拆台破坏官 复核了 蓝队文档修改官 的交付章节')).toBe(
      '质量复核专员 复核了 文档精修专员 的交付章节',
    )
    expect(tbKit.sanitizeTeamBoardText('red_team_saboteur -> blue_team_fixer')).toBe(
      '质量复核专员 -> 文档精修专员',
    )

    const model = tbKit.deriveTeamBoardModel({
      events: [
        {
          seq: 1,
          createdAt: '2026-12-29T06:00:00Z',
          payload: {
            kind: 'agent_challenge',
            challengerRole: 'red_team_saboteur',
            challengerLabel: '红队拆台破坏官',
            targetRole: 'blue_team_fixer',
            targetLabel: '蓝队文档修改官',
            outcome: 'open',
            issueSummary: '红队拆台破坏官 发现预算表缺少税率口径，请 蓝队文档修改官 补齐',
          },
        },
        {
          seq: 2,
          createdAt: '2026-12-29T06:01:00Z',
          payload: {
            kind: 'swarm_board_snapshot',
            snapshot: {
              mode: 'swarm',
              goalTitle: '红队拆台破坏官 终审闭环',
              rosterSnapshot: [
                { name: 'red_team_saboteur', label: '红队拆台破坏官', state: 'working', role: '红队拆台破坏官' },
                { name: 'blue_team_fixer', label: '蓝队文档修改官', state: 'working', role: '蓝队文档修改官' },
              ],
            },
          },
        },
      ],
    })

    expect(model.goalTitle).toBe('质量复核专员 终审闭环')
    expect(model.posts[0]?.fromLabel).toBe('质量复核专员')
    expect(model.posts[0]?.toLabels).toEqual(['文档精修专员'])
    expect(model.posts[0]?.summary).not.toContain('红队拆台破坏官')
    expect(model.posts[0]?.summary).not.toContain('蓝队文档修改官')
    expect(model.roster.map((m: { label: string }) => m.label).sort()).toEqual(['文档精修专员', '质量复核专员'])
  })

  it('pauses liveness interval on hidden tab, cleans up keydown + visibilitychange listeners on destroy(), and ignores post-destroy mutations', () => {
    vi.useFakeTimers()
    const winListeners = new Map<string, Set<(...a: unknown[]) => void>>()
    const docListeners = new Map<string, Set<(...a: unknown[]) => void>>()
    let hidden = false

    ;(globalThis as { addEventListener: unknown }).addEventListener = (t: string, fn: (...a: unknown[]) => void) => {
      const s = winListeners.get(t) ?? new Set(); s.add(fn); winListeners.set(t, s)
    }
    ;(globalThis as { removeEventListener: unknown }).removeEventListener = (t: string, fn: (...a: unknown[]) => void) => {
      winListeners.get(t)?.delete(fn)
    }
    ;(globalThis as { document: unknown }).document = {
      get hidden() { return hidden },
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
      getElementById: () => null,
      addEventListener: (t: string, fn: (...a: unknown[]) => void) => {
        const s = docListeners.get(t) ?? new Set(); s.add(fn); docListeners.set(t, s)
      },
      removeEventListener: (t: string, fn: (...a: unknown[]) => void) => {
        docListeners.get(t)?.delete(fn)
      },
    }

    const tickerEl = new MiniEl('DIV')
    const drawerHostEl = new MiniEl('DIV')
    const activityTraceEl = new MiniEl('DIV')
    const kit = tbKit.createTeamBoardKit({ tickerEl, drawerHostEl, activityTraceEl })

    expect(winListeners.get('keydown')?.size).toBe(1)
    expect(docListeners.get('visibilitychange')?.size).toBe(1)

    kit.sync({
      events: [{
        seq: 1,
        createdAt: new Date().toISOString(),
        payload: { kind: 'tool_activity', stepKey: 's1', label: '检索交付条款', status: 'running' },
      }],
      studioStatus: { state: 'running', updatedAt: new Date().toISOString() },
    })
    expect(vi.getTimerCount()).toBe(1)

    // Tab hidden -> pauses 1s interval
    hidden = true
    for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    expect(vi.getTimerCount()).toBe(0)

    // Tab visible -> resumes 1s interval
    hidden = false
    for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    expect(vi.getTimerCount()).toBe(1)

    // Destroy -> stops interval, removes BOTH listeners, suppresses post-destroy sync/openDrawer
    kit.destroy()
    expect(vi.getTimerCount()).toBe(0)
    expect(winListeners.get('keydown')?.size).toBe(0)
    expect(docListeners.get('visibilitychange')?.size).toBe(0)

    kit.openDrawer()
    kit.sync({
      events: [{
        seq: 2,
        createdAt: new Date().toISOString(),
        payload: { kind: 'tool_activity', stepKey: 's2', label: '不应重建定时器', status: 'running' },
      }],
      studioStatus: { state: 'running' },
    })
    expect(kit.isDrawerOpen()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('enforces <180L facade, <380L submodules, 0 cycles, 0 unsafe sinks, 0 hardcoded plan names, and 0 forbidden terms', async () => {
    const facadePath = path.join(KIT_DIR, 'team-board-kit.js')
    const subDir = path.join(KIT_DIR, 'team-board')
    const subFiles = (await readdir(subDir)).filter((f) => f.endsWith('.js')).map((f) => path.join(subDir, f))
    const allFiles = [facadePath, ...subFiles]

    expect((await readFile(facadePath, 'utf8')).split('\n').length).toBeLessThan(180)

    const graph = new Map<string, string[]>()
    for (const filePath of allFiles) {
      const src = await readFile(filePath, 'utf8')
      expect(src.split('\n').length, `${path.basename(filePath)} must be <380L`).toBeLessThan(380)
      expect(src).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|backdrop-filter|window\.confirm/i)
      expect(src).not.toMatch(/旗舰版|尊享版|专业版|企业版|Pro\s*Plan|Enterprise\s*Plan/i)
      for (const forbidden of ['应用项目', '中控台', '应用存储资源', '可选执行沙箱', '执行沙箱', '沙箱', '本单文件']) {
        expect(src, `${path.basename(filePath)} contains ${forbidden}`).not.toContain(forbidden)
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

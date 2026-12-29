import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

// @ts-expect-error ESM web runtime module (no .d.ts)
import { extractWorkModeIdFromEvent, getWorkModeCostMeta, getWorkModePolicyLabel, resolveDefaultWorkModeId, resolveEffectiveWorkMode, resolveRecipeWorkModes } from '../web/modules/work-modes/model.js'
// @ts-expect-error ESM web runtime module (no .d.ts)
import { createWorkModeSwitcherController, renderWorkModeSelectorCards } from '../web/modules/work-modes/ui.js'
// @ts-expect-error ESM web runtime module (no .d.ts)
import { renderEmptyWorkspaceSheet } from '../web/features/v5-shell/empty-workspace-view.js'
// @ts-expect-error ESM web runtime module (no .d.ts)
import { createC3Composer } from '../web/features/v5-stream/c3-composer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(__dirname, '../web')

const DESK_MODES = [
  { id: 'skeleton-blueprint', title: '搭建骨架', subtitle: '边聊边出各模块设计稿并落盘，建立清晰职责边界与共享契约，为并行交付打好底盘', skillName: 'skeleton-blueprint', defaultCollabMode: 'teamwork', costTier: 'standard', policyHint: 'default', isDefault: true },
  { id: 'multi-draft-batch', title: '多方案赛马', subtitle: '2–3 套差异化方案并行起草对比，适合高价值标书比选', skillName: 'multi-draft-batch', defaultCollabMode: 'swarm', costTier: 'intensive', policyHint: 'default' },
  { id: 'red-blue-review', title: '红蓝对抗审稿', subtitle: '独立评委视角逐项挑刺打分与红蓝迭代修订', skillName: 'red-blue-review', defaultCollabMode: 'teamwork', costTier: 'standard', policyHint: 'default' },
  { id: 'swarm-delivery', title: '蜂群模式', subtitle: '多专员自主并行拆解、互审互检与持续交付，适合大型标书与复杂全案', skillName: 'swarm-delivery', defaultCollabMode: 'swarm', costTier: 'intensive', policyHint: 'default' },
]

const DEVOPS_MODES = [
  { id: 'align-iterate', title: '对齐迭代', subtitle: '先定模块设计蓝图与职责边界，小步验证持续交付', skillName: 'align-iterate', defaultCollabMode: 'teamwork', costTier: 'light', policyHint: 'default', isDefault: true },
  { id: 'multi-prototype-race', title: '多原型视觉赛马', subtitle: '多套前端风格并行出原型，选中后再深度完善', skillName: 'multi-prototype-race', defaultCollabMode: 'swarm', costTier: 'intensive', policyHint: 'default' },
  { id: 'red-blue-release-audit', title: '红蓝上线审计', subtitle: '安全、权限、性能与边界用例红蓝攻防排查', skillName: 'red-blue-release-audit', defaultCollabMode: 'teamwork', costTier: 'standard', policyHint: 'default' },
  { id: 'readonly-ops-diagnose', title: '只读诊断与审批运维', subtitle: '默认只读巡检定位根因，任何变更须先经人工审批放行', skillName: 'readonly-ops-diagnose', defaultCollabMode: 'teamwork', costTier: 'light', policyHint: 'readonly_first' },
]

class FakeClassList {
  private set = new Set<string>()
  reset(s: string) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)) }
  add(...ns: string[]) { for (const n of ns) if (n) this.set.add(n) }
  remove(...ns: string[]) { for (const n of ns) this.set.delete(n) }
  toggle(n: string, force?: boolean) {
    const next = force === undefined ? !this.set.has(n) : Boolean(force)
    if (next) this.set.add(n); else this.set.delete(n)
    return next
  }
  contains(n: string) { return this.set.has(n) }
  toString() { return Array.from(this.set).join(' ') }
}

class FakeNode {
  tagName: string
  id = ''
  type = ''
  title = ''
  disabled = false
  hidden = false
  multiple = false
  rows = 1
  value = ''
  placeholder = ''
  autocomplete = ''
  scrollTop = 0
  scrollHeight = 24
  textContent = ''
  focused = false
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeNode[] = []
  parentNode: FakeNode | null = null
  listeners = new Map<string, Set<(ev: any) => void>>()
  classList = new FakeClassList()

  constructor(tag: string) { this.tagName = String(tag || 'div').toUpperCase() }
  get className(): string { return this.classList.toString() }
  set className(val: string) { this.classList.reset(val) }
  get firstChild(): FakeNode | null { return this.children[0] || null }
  setAttribute(k: string, v: string) {
    const s = String(v)
    this.attrs.set(k, s)
    if (k === 'id') this.id = s
    if (k === 'class') this.className = s
    if (k.startsWith('data-')) {
      this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] = s
    }
  }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null }
  appendChild(child: FakeNode): FakeNode {
    if (!child) return child
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.children.push(child)
    return child
  }
  append(...nodes: FakeNode[]) { for (const n of nodes) if (n) this.appendChild(n) }
  removeChild(child: FakeNode): FakeNode {
    const i = this.children.indexOf(child)
    if (i >= 0) { this.children.splice(i, 1); child.parentNode = null }
    return child
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  replaceChildren(...nodes: FakeNode[]) {
    for (const c of this.children) c.parentNode = null
    this.children = []
    for (const n of nodes) if (n) this.appendChild(n)
  }
  addEventListener(type: string, fn: (ev: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(fn)
  }
  removeEventListener(type: string, fn: (ev: any) => void) { this.listeners.get(type)?.delete(fn) }
  dispatch(type: string, ev: any = {}) {
    const p = { target: this, preventDefault() {}, stopPropagation() {}, ...ev }
    for (const fn of Array.from(this.listeners.get(type) || [])) fn(p)
  }
  click() { if (!this.disabled) this.dispatch('click') }
  focus() { this.focused = true }
  contains(target: any): boolean { return target === this || this.children.some((c) => c.contains(target)) }
  findAll(pred: (n: FakeNode) => boolean, acc: FakeNode[] = []): FakeNode[] {
    for (const c of this.children) { if (pred(c)) acc.push(c); c.findAll(pred, acc) }
    return acc
  }
  findOne(pred: (n: FakeNode) => boolean): FakeNode | null { return this.findAll(pred)[0] || null }
  allText(): string {
    return [this.textContent, ...this.children.map((c) => c.allText())].filter(Boolean).join(' ')
  }
}

function createFakeDoc() {
  const listeners = new Map<string, Set<(ev: any) => void>>()
  const body = new FakeNode('body')
  return {
    body,
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => Object.assign(new FakeNode('#text'), { textContent: String(text) }),
    getElementById: (id: string) => body.findOne((n) => n.id === id),
    addEventListener: (type: string, fn: (ev: any) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: (ev: any) => void) => listeners.get(type)?.delete(fn),
    dispatchDocEvent: (type: string, ev: any = {}) => {
      const p = { preventDefault() {}, stopPropagation() {}, ...ev }
      for (const fn of Array.from(listeners.get(type) || [])) fn(p)
    },
  }
}

describe('Recipe Work Modes — Data-Driven Model (PR 1 #1677 / #1680 / #1681 Contract)', () => {
  it('resolves workModes purely from definition or me without hardcoded defaults', () => {
    expect(resolveRecipeWorkModes(null, null)).toEqual([])
    expect(resolveRecipeWorkModes({ id: 'legacy-site' }, { authenticated: true })).toEqual([])

    const fromDef = resolveRecipeWorkModes({ workModes: DESK_MODES }, null)
    expect(fromDef.map((m: any) => m.id)).toEqual([
      'skeleton-blueprint',
      'multi-draft-batch',
      'red-blue-review',
      'swarm-delivery',
    ])
    expect(fromDef[3].defaultCollabMode).toBe('swarm')
    expect(fromDef[3].costTier).toBe('intensive')

    const fromMe = resolveRecipeWorkModes({}, { workModes: DEVOPS_MODES, defaultWorkModeId: 'readonly-ops-diagnose' })
    expect(fromMe).toHaveLength(4)
    expect(resolveDefaultWorkModeId(fromMe, { defaultWorkModeId: 'readonly-ops-diagnose' })).toBe('readonly-ops-diagnose')
    expect(resolveDefaultWorkModeId(fromDef, null)).toBe('skeleton-blueprint')
  })

  it('resolves effective mode priority (activeProject > selectedWorkModeId > default) and extracts PR 1 switch event', () => {
    expect(
      resolveEffectiveWorkMode(DESK_MODES, {
        activeProject: { activeWorkMode: 'swarm-delivery' },
        selectedWorkModeId: 'red-blue-review',
      })?.id,
    ).toBe('swarm-delivery')

    expect(
      resolveEffectiveWorkMode(DESK_MODES, { activeProject: null, selectedWorkModeId: 'multi-draft-batch' })?.id,
    ).toBe('multi-draft-batch')

    expect(getWorkModeCostMeta('light').label).toBe('轻消耗')
    expect(getWorkModeCostMeta('standard').label).toBe('标准')
    expect(getWorkModeCostMeta('intensive').label).toBe('高并发·推荐月卡')
    expect(getWorkModePolicyLabel('readonly_first')).toBe('只读优先')
    expect(getWorkModePolicyLabel('approval_gated')).toBe('需审批确认')
    expect(getWorkModePolicyLabel('default')).toBe('')

    const pr1MilestoneEvent = {
      seq: 12,
      actor: { role: 'system', id: 'work-mode' },
      payload: {
        kind: 'milestone',
        stageId: 'work_mode.switched',
        label: '已切换工作模式：蜂群模式',
        status: 'completed',
        lane: 'system',
        meta: {
          eventType: 'mode_switched',
          workModeId: 'swarm-delivery',
          previousWorkModeId: 'skeleton-blueprint',
          skillName: 'swarm-delivery',
          costTier: 'intensive',
          policyHint: 'default',
        },
      },
    }
    expect(extractWorkModeIdFromEvent(pr1MilestoneEvent)).toBe('swarm-delivery')
    expect(extractWorkModeIdFromEvent({ payload: { kind: 'milestone', stageId: 'other' } })).toBeNull()
  })
})

describe('Recipe Work Modes — Selector Cards (Welcome & V5 Empty Workspace)', () => {
  it('renders bid-delivery-v1 (搭建骨架 + 蜂群模式) and miniprogram-devops-v1 (只读优先) purely from data', () => {
    const doc = createFakeDoc()
    const host = doc.createElement('div')
    const picked: string[] = []

    renderWorkModeSelectorCards(host, {
      doc,
      modes: DESK_MODES,
      selectedId: 'skeleton-blueprint',
      onSelect: (m: any) => picked.push(m.id),
    })

    expect(host.classList.contains('hidden')).toBe(false)
    const cards = host.findAll((n) => Boolean(n.dataset.testid?.startsWith('work-mode-card-')))
    expect(cards).toHaveLength(4)
    expect(cards[0]!.getAttribute('aria-checked')).toBe('true')
    expect(cards[0]!.allText()).toContain('搭建骨架')
    expect(cards[3]!.allText()).toContain('蜂群模式')
    expect(cards[3]!.allText()).toContain('高并发·推荐月卡')

    cards[3]!.click()
    expect(picked).toEqual(['swarm-delivery'])

    renderWorkModeSelectorCards(host, {
      doc,
      modes: DEVOPS_MODES,
      selectedId: 'readonly-ops-diagnose',
      onSelect: (m: any) => picked.push(m.id),
    })
    const opsCards = host.findAll((n) => Boolean(n.dataset.testid?.startsWith('work-mode-card-')))
    expect(opsCards).toHaveLength(4)
    expect(opsCards[3]!.allText()).toContain('只读诊断与审批运维')
    expect(opsCards[3]!.allText()).toContain('只读优先')
    expect(opsCards[3]!.allText()).toContain('轻消耗')

    renderWorkModeSelectorCards(host, { doc, modes: [] })
    expect(host.classList.contains('hidden')).toBe(true)
    expect(host.children).toHaveLength(0)
  })

  it('mounts #v5-empty-work-mode-host inside V5 empty workspace sheet only when modes exist', () => {
    const doc = createFakeDoc()
    const target = doc.createElement('div')
    renderEmptyWorkspaceSheet(target, { doc, workModes: DESK_MODES, selectedWorkModeId: 'swarm-delivery' })
    const wmHost = target.findOne((n) => n.id === 'v5-empty-work-mode-host')
    expect(wmHost).not.toBeNull()
    expect(wmHost!.allText()).toContain('蜂群模式')

    const emptyTarget = doc.createElement('div')
    renderEmptyWorkspaceSheet(emptyTarget, { doc, workModes: [] })
    expect(emptyTarget.findOne((n) => n.id === 'v5-empty-work-mode-host')).toBeNull()
  })
})

describe('Recipe Work Modes — Mid-Chat Switcher Pill & Popover', () => {
  it('opens upward popover, switches mode mid-chat, handles Escape & outside click, and exposes V5 C3 slot', async () => {
    const doc = createFakeDoc()
    const host = doc.createElement('div')
    let activeId = 'align-iterate'
    const onSelect = vi.fn(async (mode: any) => { activeId = mode.id })

    const ctrl = createWorkModeSwitcherController({
      hostEl: host,
      doc,
      win: {} as any,
      idPrefix: 'composer',
      getModes: () => DEVOPS_MODES,
      getActiveModeId: () => activeId,
      onSelectMode: onSelect,
    })

    const pill = host.findOne((n) => n.dataset.testid === 'work-mode-switcher-pill')!
    expect(pill).not.toBeNull()
    expect(pill.allText()).toContain('对齐迭代')
    expect(pill.getAttribute('aria-expanded')).toBe('false')

    pill.click()
    expect(ctrl.isOpen()).toBe(true)
    expect(host.findOne((n) => n.dataset.testid === 'work-mode-popover')!.allText()).toContain('只读诊断与审批运维')

    doc.dispatchDocEvent('keydown', { key: 'Escape' })
    expect(ctrl.isOpen()).toBe(false)
    const pillAfterEsc = host.findOne((n) => n.dataset.testid === 'work-mode-switcher-pill')!
    expect(pillAfterEsc.focused).toBe(true)

    pillAfterEsc.click()
    host.findOne((n) => n.dataset.testid === 'work-mode-option-readonly-ops-diagnose')!.click()
    await Promise.resolve()
    await Promise.resolve()

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0]?.[0]?.id).toBe('readonly-ops-diagnose')
    const updatedPill = host.findOne((n) => n.dataset.testid === 'work-mode-switcher-pill')!
    expect(updatedPill.allText()).toContain('只读诊断与审批运维')
    expect(updatedPill.allText()).toContain('只读优先')

    updatedPill.click()
    expect(ctrl.isOpen()).toBe(true)
    doc.dispatchDocEvent('pointerdown', { target: doc.body })
    expect(ctrl.isOpen()).toBe(false)

    const c3Mount = doc.createElement('div')
    const c3 = createC3Composer({ mountEl: c3Mount, doc: doc as any, win: {} as any })
    expect(c3?.workModeBarSlotEl?.classList.contains('v5-c3-work-mode-slot')).toBe(true)

    ctrl.destroy()
    c3?.destroy()
  })
})

describe('Recipe Work Modes — Craft, Zero-Hardcoding & Mobile 390px Hygiene Guard', () => {
  it('enforces zero XSS sinks, zero backdrop-filter, zero hardcoded recipe IDs, and mobile stacking CSS', () => {
    const modelSrc = fs.readFileSync(path.join(WEB_ROOT, 'modules/work-modes/model.js'), 'utf8')
    const uiSrc = fs.readFileSync(path.join(WEB_ROOT, 'modules/work-modes/ui.js'), 'utf8')
    const cssSrc = fs.readFileSync(path.join(WEB_ROOT, 'styles/features/workroom/work-modes.css'), 'utf8')
    const apiProjectsSrc = fs.readFileSync(path.join(WEB_ROOT, 'modules/api/projects-chat.js'), 'utf8')
    const apiReposSrc = fs.readFileSync(path.join(WEB_ROOT, 'modules/api/repos-feedback.js'), 'utf8')

    for (const src of [modelSrc, uiSrc]) {
      expect(src).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML/)
      expect(src).not.toMatch(/window\.(confirm|alert|prompt)\b/)
      expect(src).not.toMatch(/bid-delivery-v1|miniprogram-devops-v1|ops-incident-v1/)
    }

    expect(cssSrc).not.toMatch(/backdrop-filter/i)
    expect(cssSrc).not.toMatch(/::-webkit-scrollbar/)
    expect(cssSrc).toMatch(/@media\s*\(max-width:\s*640px\)/)
    expect(cssSrc).toMatch(/\.composer-main-row\s+\.composer-work-mode-host/)
    expect(cssSrc).toMatch(/flex:\s*1\s+0\s+100%/)

    expect(apiProjectsSrc).toContain('export async function updateProjectWorkMode(')
    expect(apiProjectsSrc).toContain('/work-mode')
    expect(apiReposSrc).toContain('workModeId')
  })
})

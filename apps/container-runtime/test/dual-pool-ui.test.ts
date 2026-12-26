import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { WEB_DIR } from './helpers/read-web-css.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { buildDualPoolCardNode, buildProjectCsvWithLanes, buildProjectLaneSplitNode, formatDualPoolInlineBreakdown } from '../web/features/v5-extras/dual-pool-meter.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createPlansViewController, hydrateEntitlementConfigFromApi } from '../web/features/v5-extras/plans-view.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createQuotaGuardController, deriveQuotaGuardStatus } from '../web/features/v5-extras/quota-guard.js'

class MiniText {
  nodeType = 3
  textContent: string
  parentNode: MiniEl | null = null
  constructor(t: string) { this.textContent = String(t) }
}
class MiniClassList {
  set = new Set<string>()
  sync(s: string) { this.set = new Set(String(s || '').split(/\s+/).filter(Boolean)) }
  add(...ts: string[]) { for (const t of ts) if (t) this.set.add(t) }
  remove(...ts: string[]) { for (const t of ts) this.set.delete(t) }
  contains(t: string) { return this.set.has(t) }
  toString() { return [...this.set].join(' ') }
}
class MiniEl {
  nodeType = 1
  tagName: string
  id = ''
  type = ''
  title = ''
  disabled = false
  scrollTop = 0
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  childNodes: Array<MiniEl | MiniText> = []
  parentNode: MiniEl | null = null
  classList = new MiniClassList()
  listeners = new Map<string, Array<(e?: unknown) => void>>()
  constructor(tag = 'DIV') { this.tagName = tag.toUpperCase() }
  get className() { return this.classList.toString() }
  set className(v: string) { this.classList.sync(v) }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v: string) { this.childNodes = v ? [new MiniText(String(v))] : [] }
  appendChild<T extends MiniEl | MiniText>(n: T): T { n.parentNode = this; this.childNodes.push(n); return n }
  setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); if (k === 'id') this.id = String(v) }
  getAttribute(k: string) { return this.attributes.get(k) ?? null }
  addEventListener(t: string, fn: (e?: unknown) => void) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn]) }
  removeEventListener() {}
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this); this.parentNode = null }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ target: this, stopPropagation() {}, preventDefault() {} }) }
  querySelector(sel: string): MiniEl | null {
    const match = (el: MiniEl): boolean => {
      if (sel.startsWith('#')) return el.id === sel.slice(1)
      if (sel.startsWith('.')) return el.classList.contains(sel.slice(1))
      return false
    }
    const walk = (root: MiniEl): MiniEl | null => {
      for (const c of root.childNodes) {
        if (c.nodeType === 1) {
          const el = c as MiniEl
          if (match(el)) return el
          const found = walk(el)
          if (found) return found
        }
      }
      return null
    }
    return walk(this)
  }
}

function createMiniDoc() {
  const body = new MiniEl('BODY')
  return {
    body,
    createElement: (tag: string) => new MiniEl(tag),
    createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
    createTextNode: (t: string) => new MiniText(t),
    addEventListener() {},
    removeEventListener() {},
  }
}

describe('Dual-Pool U1 Modal UI, Truthful ¥100.00 Balance, Lane Split & Non-Blocking Whisper (RT-13)', () => {
  const sampleBilling = {
    billingMode: 'payg',
    creditsPerYuan: 100,
    currency: 'CNY',
    frontdeskReserveCredits: 1000,
    protectedFrontdeskFloor: 1000,
    workerSpendableCredits: 9000,
    workerQuotaState: 'available',
    laneQuota: {
      enabled: true,
      totalBalanceCredits: 10_000,
      targetReserveCredits: 1000,
      protectedFloorCredits: 1000,
      workerSpendableCredits: 9000,
      workerQuotaState: 'available',
      activeWorkerLeases: 0,
      activeLeasedCredits: 0,
      passReserveTargetTokens: 150_000,
      policyMeta: {
        source: 'platform_default',
        reserveMode: 'fixed',
        protectedLanes: ['frontdesk'],
        gatedLanes: ['worker'],
        messages: {
          workerReserveProtected:
            '当前专才推进额度已触及主顾问预留保护线，无法新启动后台批量成稿；您仍可随时与我对话咨询或查看现有文件，补充额度后即可继续推进全量生成。',
          inlineBalanceBreakdownTemplate:
            '专才推进可用 ¥{workerSpendableYuan} · 主顾问常驻保护 ¥{protectedFloorYuan}（防后台任务用尽余额导致无法对话）',
        },
      },
    },
    activeAccount: { id: 'bac_p_1', balanceCredits: 10_000, heldCredits: 0, frontdeskReserveCredits: 1000, workerSpendableCredits: 9000 },
    projectUsage: [
      {
        projectId: 'prj_dp_ui_1',
        title: '=HYPERLINK("evil")市政标书',
        status: 'in_progress',
        turnCount: 14,
        inputTokens: 42_000,
        cacheReadTokens: 180_000,
        outputTokens: 28_000,
        billableTokens: 88_000,
        chargedCredits: 900,
        frontdeskBillableTokens: 18_000,
        workerBillableTokens: 70_000,
        frontdeskCreditsCharged: 200,
        workerCreditsCharged: 700,
        workerArrearsCredits: 0,
        workerQuotaState: 'available',
        usageByLane: {
          frontdesk: { billableTokens: 18_000, creditsCharged: 200, arrearsCredits: 0 },
          worker: { billableTokens: 70_000, creditsCharged: 700, arrearsCredits: 0 },
        },
        updatedAt: '2026-12-26T15:30:00.000Z',
      },
    ],
  }

  it('displays truthful total balance ¥ 100.00 + exact founder inline breakdown + per-project lane split + CSV formula safety', () => {
    const doc = createMiniDoc()
    const host = new MiniEl('DIV')
    const cfg = hydrateEntitlementConfigFromApi({ billing: sampleBilling })
    expect(cfg.usage.sharedBalanceCny).toBe('100.00')
    expect(formatDualPoolInlineBreakdown(cfg.laneQuota, 100)).toBe(
      '专才推进可用 ¥90.00 · 主顾问常驻保护 ¥10.00（防后台任务用尽余额导致无法对话）',
    )

    const ctrl = createPlansViewController({ initialConfig: cfg, doc })
    ctrl.render(host)

    // Truthful Total Balance is ALWAYS ¥ 100.00 (NEVER ¥90.00!)
    expect(host.querySelector('#v5x-qr-shared-balance')?.textContent).toBe('¥ 100.00')
    expect(host.querySelector('#v5x-dp-total-balance')?.textContent).toBe('¥100.00')
    expect(host.querySelector('#v5x-dual-pool-breakdown')?.textContent).toBe(
      '专才推进可用 ¥90.00 · 主顾问常驻保护 ¥10.00（防后台任务用尽余额导致无法对话）',
    )

    // Expand project row -> renders Frontdesk vs Worker split!
    host.querySelector('#v5x-btn-expand-all')?.click()
    const splitEl = host.querySelector('.v5x-lane-split')
    expect(splitEl).not.toBeNull()
    expect(splitEl!.textContent).toContain('主顾问对话')
    expect(splitEl!.textContent).toContain('专才推进')
    expect(splitEl!.textContent).toContain('¥2.00')
    expect(splitEl!.textContent).toContain('¥7.00')

    // Hide dual-pool card cleanly when laneQuota.enabled === false
    expect(buildDualPoolCardNode(doc, { laneQuota: { enabled: false } })).toBeNull()

    // Extra 3rd lane renders automatically
    const threeLaneEl = buildProjectLaneSplitNode(
      doc,
      {
        projectId: 'p3',
        frontdeskBillableTokens: 1000,
        workerBillableTokens: 2000,
        usageByLane: {
          frontdesk: { billableTokens: 1000, creditsCharged: 10 },
          worker: { billableTokens: 2000, creditsCharged: 20 },
          deep_researcher: { billableTokens: 5000, creditsCharged: 50 },
        },
      },
      100,
    )
    expect(threeLaneEl?.textContent).toContain('deep_researcher')

    // CSV includes 4 lane columns & sanitizes leading '=' formula injection!
    const csv = buildProjectCsvWithLanes(
      cfg.projectUsage[0],
      100,
      '协作中',
      (v: unknown) => {
        const s = String(v ?? '')
        return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
      },
    )
    expect(csv).toContain('"主顾问Tokens","专才Tokens","主顾问费用(元)","专才费用(元)"')
    expect(csv).toContain(`"'=HYPERLINK(""evil"")市政标书"`)
    expect(csv).toContain('"18000","70000","2.00","7.00"')
  })

  it('renders ONLY non-blocking slim whisper in reserve_only (NEVER mounting S2-D pause row or composer lock)', () => {
    const doc = createMiniDoc()
    const whisperHost = new MiniEl('DIV')
    const pauseHost = new MiniEl('DIV')
    const resumeHost = new MiniEl('DIV')

    const status = deriveQuotaGuardStatus(
      { autoBalanceFallback: true, usage: { used: 0, limit: 6000, sharedBalanceCny: '10.00' } },
      { blocked: false, quotaStatus: 'metered_overage', laneQuota: { enabled: true, workerQuotaState: 'reserve_only' } },
    )
    expect(status.state).toBe('reserve_only')

    const guard = createQuotaGuardController({
      whisperHostEl: whisperHost,
      pauseRowHostEl: pauseHost,
      resumeSlotHostEl: resumeHost,
      doc,
    })
    guard.setStatus(status)

    expect(whisperHost.classList.contains('is-hidden')).toBe(false)
    expect(whisperHost.textContent).toContain('专才推进额度已触及主顾问守护线 · 主顾问对话持续可用')
    expect(whisperHost.textContent).toContain('补充额度')
    expect(whisperHost.textContent).toContain('查看账单')
    // Strictly NEVER mounts chat pause or composer lock in reserve_only!
    expect(pauseHost.classList.contains('is-hidden')).toBe(true)
    expect(pauseHost.childNodes).toHaveLength(0)
    expect(resumeHost.classList.contains('is-hidden')).toBe(true)
    expect(resumeHost.childNodes).toHaveLength(0)
  })

  it('P1-4 regression: plans-view emits reserve_only (NOT exhausted) & calm amber alert when Monthly Pass is 0% while wallet floor is active', () => {
    const doc = createMiniDoc()
    const dispatched: Array<{ type: string; detail: Record<string, unknown> }> = []
    const win = {
      CustomEvent: class {
        type: string
        detail: unknown
        constructor(t: string, o?: { detail?: unknown }) {
          this.type = t
          this.detail = o?.detail
        }
      },
      dispatchEvent: (ev: { type: string; detail: Record<string, unknown> }) => {
        dispatched.push(ev)
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const host = new MiniEl('DIV')
    const cfg = hydrateEntitlementConfigFromApi({
      billing: {
        creditsPerYuan: 100,
        activeAccount: {
          balanceCredits: 800,
          activeSubscription: { monthlyTokensTotal: 100_000, monthlyTokensUsed: 100_000 },
        },
        laneQuota: {
          enabled: true,
          totalBalanceCredits: 800,
          protectedFloorCredits: 800,
          workerSpendableCredits: 0,
          workerQuotaState: 'reserve_only',
          policyMeta: {
            messages: { workerReserveProtected: '专才推进已暂停，主顾问对话持续可用。' },
          },
        },
      },
    })
    expect(cfg.usage.used).toBe(100_000)
    expect(cfg.usage.limit).toBe(100_000)

    const ctrl = createPlansViewController({ initialConfig: cfg, doc, win })
    ctrl.render(host)
    ctrl.setConfig({})

    const lastStatus = dispatched.filter((e) => e.type === 'xuzhang:quota-status').at(-1)
    expect(lastStatus?.detail?.state).toBe('reserve_only')
    const findById = (node: MiniEl, id: string): MiniEl | null => {
      if (node.id === id) return node
      for (const ch of node.childNodes) {
        if (ch instanceof MiniEl) {
          const hit = findById(ch, id)
          if (hit) return hit
        }
      }
      return null
    }
    const alertEl = findById(host, 'v5x-bm-quota-alert')
    expect(alertEl).not.toBeNull()
    expect(alertEl!.classList.contains('is-low')).toBe(true)
    expect(alertEl!.classList.contains('is-zero')).toBe(false)
    expect(alertEl!.textContent).toContain('主顾问保底保护生效')
  })

  it('enforces <= 800 lines, 0 backdrop-filter, 0 innerHTML and 0 window.confirm across dual-pool UI files', async () => {
    const meterSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-extras', 'dual-pool-meter.js'), 'utf8')
    const plansSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-extras', 'plans-view.js'), 'utf8')
    const guardSrc = await readFile(path.join(WEB_DIR, 'features', 'v5-extras', 'quota-guard.js'), 'utf8')
    const cssSrc = await readFile(path.join(WEB_DIR, 'styles', 'features', 'v5-extras', 'index.css'), 'utf8')

    for (const src of [meterSrc, plansSrc, guardSrc, cssSrc]) {
      expect(src.split('\n').length).toBeLessThanOrEqual(800)
      expect(src).not.toMatch(/backdrop-filter/i)
      expect(src).not.toMatch(/\.innerHTML\s*=/)
      expect(src).not.toMatch(/window\.confirm/)
    }
    expect(cssSrc).toContain('width: min(880px, 92vw); height: min(640px, 84vh);')
  })
})

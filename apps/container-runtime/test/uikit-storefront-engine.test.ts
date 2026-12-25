import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  FINANCE_COPILOT_RECIPE_V1,
  SUPPLY_OPS_RECIPE_V1,
} from '@agentrouter-top/container-protocol'

import {
  attachFileDropzone,
  createStorefrontEngine,
  createStorefrontPresetRegistry,
  isSafeAssetUrl,
  normalizeStorefrontManifest,
  resolveStorefrontPreset,
  selectReturningUserState,
  selectStorefrontViewModel,
  truncateProjectTitle,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/kit/storefront-engine.js'
import {
  BID_DELIVERY_STOREFRONT_MANIFEST,
  createStorefrontController,
  selectReturningUserState as selectReturningUserStateCompat,
  truncateProjectTitle as truncateProjectTitleCompat,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/storefront.js'
import {
  FINANCE_STOREFRONT_MANIFEST,
  createFinanceStorefrontAdapter,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/finance-storefront.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

// ---- Lightweight Zero-Dependency DOM Harness (matches repo convention) --------------------------------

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
    const has = this.set.has(token)
    const next = force !== undefined ? Boolean(force) : !has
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
  src = ''
  alt = ''
  href = ''
  title = ''
  accept = ''
  placeholder = ''
  loading = ''
  decoding = ''
  value = ''
  multiple = false
  hidden = false
  disabled = false
  tabIndex = 0
  isConnected = true
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, unknown> & { props: Record<string, string>; setProperty: (k: string, v: string) => void } = {
    props: {},
    setProperty(k: string, v: string) {
      this.props[k] = v
    },
  }
  childNodes: Array<MiniElement | MiniTextNode> = []
  parentNode: MiniElement | null = null
  classList = new MiniClassList()
  private listeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>()
  focused = false
  clicked = false

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get className() {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.syncFromString(val)
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(val: string) {
    this.childNodes = []
    if (val !== undefined && val !== null && String(val) !== '') {
      const tn = new MiniTextNode(String(val))
      tn.parentNode = this
      this.childNodes.push(tn)
    }
  }

  setAttribute(name: string, value: string) {
    const v = String(value)
    this.attributes.set(name, v)
    if (name === 'id') this.id = v
    if (name === 'class') this.className = v
    if (name.startsWith('data-')) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = v
    }
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    return this.attributes.get(name) ?? null
  }

  appendChild(node: MiniElement | MiniTextNode) {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node)
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1)
    }
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }

  append(...nodes: Array<MiniElement | MiniTextNode | string>) {
    for (const n of nodes) {
      this.appendChild(typeof n === 'string' ? new MiniTextNode(n) : n)
    }
  }

  insertBefore(newNode: MiniElement | MiniTextNode, refNode: MiniElement | MiniTextNode | null) {
    if (!refNode) return this.appendChild(newNode)
    const idx = this.childNodes.indexOf(refNode)
    if (idx < 0) return this.appendChild(newNode)
    newNode.parentNode = this
    this.childNodes.splice(idx, 0, newNode)
    return newNode
  }

  after(node: MiniElement | MiniTextNode) {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx < 0) return
    node.parentNode = this.parentNode
    this.parentNode.childNodes.splice(idx + 1, 0, node)
  }

  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>) {
    this.childNodes = []
    this.append(...nodes)
  }

  contains(target: unknown): boolean {
    if (target === this) return true
    for (const c of this.childNodes) {
      if (c === target) return true
      if (c instanceof MiniElement && c.contains(target)) return true
    }
    return false
  }

  focus() {
    this.focused = true
  }

  click() {
    this.clicked = true
    this.dispatchEvent({ type: 'click', target: this })
  }

  addEventListener(type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type) ?? []
    list.push({ fn, capture })
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: (e: unknown) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type)
    if (!list) return
    this.listeners.set(
      type,
      list.filter((entry) => entry.fn !== fn || entry.capture !== capture),
    )
  }

  dispatchEvent(evt: Record<string, unknown>) {
    let stoppedImmediate = false
    const eventObj = {
      ...evt,
      target: evt.target ?? this,
      preventDefault() {
        eventObj.defaultPrevented = true
      },
      stopPropagation() {
        eventObj.propagationStopped = true
      },
      stopImmediatePropagation() {
        stoppedImmediate = true
        eventObj.propagationStopped = true
      },
      defaultPrevented: false,
      propagationStopped: false,
    }
    const list = this.listeners.get(String(evt.type)) ?? []
    const ordered = [...list.filter((l) => l.capture), ...list.filter((l) => !l.capture)]
    for (const entry of ordered) {
      entry.fn(eventObj)
      if (stoppedImmediate) break
    }
    return eventObj
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => matchesSimpleSelector(this, part))
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentNode
    }
    return null
  }

  querySelectorAll(selector: string): MiniElement[] {
    const results: MiniElement[] = []
    const branches = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const walk = (node: MiniElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (branches.some((b) => matchesCompoundChain(child, b, this))) {
            results.push(child)
          }
          walk(child)
        }
      }
    }
    walk(this)
    return results
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function matchesSimpleSelector(el: MiniElement, sel: string): boolean {
  let rem = sel.trim()
  if (!rem) return false

  const pseudoLast = rem.endsWith(':last-child')
  if (pseudoLast) {
    rem = rem.slice(0, -':last-child'.length)
    const siblings = el.parentNode?.childNodes.filter((c) => c instanceof MiniElement) ?? []
    if (siblings[siblings.length - 1] !== el) return false
  }

  const attrMatches = [...rem.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)]
  rem = rem.replace(/\[[^\]]+\]/g, '')
  for (const m of attrMatches) {
    const attrName = m[1]!
    const attrVal = m[2]
    const actual =
      attrName.startsWith('data-')
        ? el.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())] ??
          el.attributes.get(attrName)
        : el.getAttribute(attrName)
    if (attrVal === undefined) {
      if (actual === undefined || actual === null) return false
    } else if (actual !== attrVal) {
      return false
    }
  }

  const idMatch = rem.match(/#([a-zA-Z0-9_-]+)/)
  if (idMatch) {
    if (el.id !== idMatch[1]) return false
    rem = rem.replace(idMatch[0], '')
  }

  const classes = [...rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]!)
  rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, '')
  for (const cls of classes) {
    if (!el.classList.contains(cls)) return false
  }

  const tag = rem.trim()
  if (tag && el.tagName !== tag.toUpperCase()) return false
  return true
}

function matchesCompoundChain(el: MiniElement, chain: string, root: MiniElement): boolean {
  const parts = chain.split(/\s+/).filter(Boolean)
  if (parts.length === 0) return false
  if (!matchesSimpleSelector(el, parts[parts.length - 1]!)) return false
  let cur: MiniElement | null = el.parentNode
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    const part = parts[i]!
    let found = false
    while (cur && cur !== root.parentNode) {
      if (matchesSimpleSelector(cur, part)) {
        found = true
        cur = cur.parentNode
        break
      }
      cur = cur.parentNode
    }
    if (!found) return false
  }
  return true
}

class MiniDocument {
  documentElement = new MiniElement('html')
  body = new MiniElement('body')
  activeElement: MiniElement | null = null
  private docListeners = new Map<string, Array<(e: unknown) => void>>()

  constructor() {
    this.documentElement.appendChild(this.body)
  }

  createElement(tag: string) {
    return new MiniElement(tag)
  }

  createTextNode(text: string) {
    return new MiniTextNode(text)
  }

  getElementById(id: string): MiniElement | null {
    return this.documentElement.querySelector(`#${id}`)
  }

  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector)
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector)
  }

  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.docListeners.get(type) ?? []
    list.push(fn)
    this.docListeners.set(type, list)
  }

  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.docListeners.get(type)
    if (!list) return
    this.docListeners.set(
      type,
      list.filter((entry) => entry !== fn),
    )
  }

  dispatchEvent(evt: Record<string, unknown>) {
    for (const fn of this.docListeners.get(String(evt.type)) ?? []) {
      fn(evt)
    }
  }
}

function buildHostShellDom() {
  const doc = new MiniDocument()
  const head = doc.createElement('head')
  const metaDesc = doc.createElement('meta')
  metaDesc.setAttribute('name', 'description')
  metaDesc.setAttribute('content', 'initial')
  head.appendChild(metaDesc)
  doc.documentElement.appendChild(head)

  const layer = doc.createElement('div')
  layer.id = 'layer-storefront'
  layer.className = 'storefront-layer'

  const nav = doc.createElement('header')
  nav.className = 'sf-nav'
  const brand = doc.createElement('a')
  brand.className = 'sf-brand'
  const brandName = doc.createElement('span')
  brandName.className = 'sf-brand-name'
  brandName.textContent = '序章'
  const brandWordmark = doc.createElement('span')
  brandWordmark.className = 'sf-brand-wordmark'
  brandWordmark.textContent = '标书智能交付空间'
  brand.append(brandName, brandWordmark)

  const navLink = doc.createElement('a')
  navLink.className = 'sf-nav-link'
  navLink.textContent = '交付案例'
  const navNewBtn = doc.createElement('button')
  navNewBtn.id = 'btn-nav-new-project'
  navNewBtn.className = 'sf-nav-secondary hidden'
  const navWorkroomBtn = doc.createElement('button')
  navWorkroomBtn.id = 'btn-nav-workroom'
  navWorkroomBtn.className = 'sf-nav-cta'
  navWorkroomBtn.textContent = '进入工作间'
  nav.append(brand, navLink, navNewBtn, navWorkroomBtn)

  const heroHeader = doc.createElement('div')
  heroHeader.className = 'sf-hero-header'
  const eyebrow = doc.createElement('span')
  eyebrow.className = 'sf-eyebrow-copy'
  const heroTitle = doc.createElement('h1')
  heroTitle.id = 'sf-hero-title'
  const heroActions = doc.createElement('div')
  heroActions.className = 'sf-hero-actions'
  const heroStart = doc.createElement('button')
  heroStart.id = 'btn-hero-start'
  heroStart.className = 'sf-btn-primary'
  heroStart.textContent = '发起项目需求'
  const heroNew = doc.createElement('button')
  heroNew.id = 'btn-hero-new-project'
  heroNew.className = 'sf-btn-secondary hidden'
  const heroCases = doc.createElement('a')
  heroCases.id = 'btn-hero-cases'
  heroCases.className = 'sf-btn-secondary'
  heroCases.textContent = '浏览真实交付案例 ↓'
  heroActions.append(heroStart, heroNew, heroCases)
  heroHeader.append(eyebrow, heroTitle, heroActions)

  const stage = doc.createElement('div')
  stage.id = 'hero-teamwork-stage'
  stage.dataset.beat = '0'
  const pill = doc.createElement('div')
  pill.className = 'h3d-studio-pill'
  pill.append(doc.createElement('span'), doc.createElement('span'))
  const bubbleTag = doc.createElement('div')
  bubbleTag.className = 'h3d-bubble-tag'
  const bubbleText = doc.createElement('div')
  bubbleText.className = 'h3d-bubble-text'
  const sr = doc.createElement('span')
  sr.className = 'h3d-sr'
  stage.append(pill, bubbleTag, bubbleText, sr)
  for (let i = 0; i < 4; i += 1) {
    const rt = doc.createElement('span')
    rt.className = 'h3d-role-tag'
    stage.appendChild(rt)
  }
  const stepsNav = doc.createElement('nav')
  stepsNav.id = 'tw-steps'
  for (let i = 0; i < 4; i += 1) {
    const lbl = doc.createElement('span')
    lbl.className = 'h3d-step-label'
    stepsNav.appendChild(lbl)
  }
  stage.appendChild(stepsNav)

  const resumeSection = doc.createElement('section')
  resumeSection.id = 'sf-resume-section'
  resumeSection.className = 'sf-resume-section hidden'
  const resumeGrid = doc.createElement('div')
  resumeGrid.id = 'sf-resume-grid'
  resumeSection.appendChild(resumeGrid)

  const cosmosSection = doc.createElement('section')
  cosmosSection.id = 'cosmos-gallery'
  const cosmosKicker = doc.createElement('span')
  cosmosKicker.className = 'cosmos-kicker'
  const cosmosTitle = doc.createElement('h2')
  cosmosTitle.id = 'cosmos-title'
  const cosmosSubtitle = doc.createElement('p')
  cosmosSubtitle.className = 'cosmos-subtitle'
  const cosmosFilters = doc.createElement('nav')
  cosmosFilters.id = 'cosmos-filters'
  const filterAll = doc.createElement('button')
  filterAll.className = 'cosmos-filter-tab is-active'
  filterAll.dataset.category = 'all'
  const filterGov = doc.createElement('button')
  filterGov.className = 'cosmos-filter-tab'
  filterGov.dataset.category = 'gov'
  cosmosFilters.append(filterAll, filterGov)
  const cosmosGrid = doc.createElement('div')
  cosmosGrid.id = 'cosmos-grid'
  cosmosSection.append(cosmosKicker, cosmosTitle, cosmosSubtitle, cosmosFilters, cosmosGrid)

  const footer = doc.createElement('footer')
  const footerNote = doc.createElement('span')
  footerNote.className = 'sf-footer-note'
  const footerLegal = doc.createElement('div')
  footerLegal.className = 'sf-footer-legal'
  const footerCta = doc.createElement('button')
  footerCta.className = 'sf-footer-cta'
  footer.append(footerNote, footerLegal, footerCta)

  const modal = doc.createElement('div')
  modal.id = 'case-modal'
  modal.className = 'case-modal hidden'
  const closeBtn = doc.createElement('button')
  closeBtn.id = 'btn-close-case-modal'
  const modalCover = doc.createElement('img')
  modalCover.id = 'case-modal-cover'
  const modalCat = doc.createElement('span')
  modalCat.id = 'case-modal-category'
  const modalTitle = doc.createElement('h2')
  modalTitle.id = 'case-modal-title'
  const modalStats = doc.createElement('div')
  modalStats.id = 'case-modal-stats'
  const modalOutline = doc.createElement('div')
  modalOutline.id = 'case-modal-outline'
  const modalExcerpt = doc.createElement('div')
  modalExcerpt.id = 'case-modal-excerpt'
  const modalTrail = doc.createElement('div')
  modalTrail.id = 'case-modal-trail'
  const modalFiles = doc.createElement('div')
  modalFiles.id = 'case-modal-files'
  const modalNote = doc.createElement('p')
  modalNote.id = 'case-modal-footer-note'
  const modalUse = doc.createElement('button')
  modalUse.id = 'btn-case-use-template'
  modal.append(
    closeBtn,
    modalCover,
    modalCat,
    modalTitle,
    modalStats,
    modalOutline,
    modalExcerpt,
    modalTrail,
    modalFiles,
    modalNote,
    modalUse,
  )

  layer.append(nav, heroHeader, stage, resumeSection, cosmosSection, footer, modal)

  const app = doc.createElement('div')
  app.id = 'app'
  app.className = 'studio-shell hidden'

  const backBtn = doc.createElement('button')
  backBtn.id = 'btn-back-storefront'
  const backLbl = doc.createElement('span')
  backLbl.className = 'back-storefront-label'
  backBtn.appendChild(backLbl)

  const openCanvasBtn = doc.createElement('button')
  openCanvasBtn.id = 'btn-open-canvas'
  const fullLbl = doc.createElement('span')
  fullLbl.className = 'pill-label-full'
  const compactLbl = doc.createElement('span')
  compactLbl.className = 'pill-label-compact'
  openCanvasBtn.append(fullLbl, compactLbl)

  const welcome = doc.createElement('div')
  welcome.id = 'view-welcome'
  const wtg = doc.createElement('div')
  wtg.className = 'welcome-template-gallery'
  const wtgKicker = doc.createElement('div')
  wtgKicker.className = 'wtg-kicker'
  wtgKicker.append(doc.createElement('span'), doc.createElement('span'))
  const wtgHeading = doc.createElement('h2')
  wtgHeading.className = 'wtg-heading'
  const welcomeCopy = doc.createElement('p')
  welcomeCopy.id = 'welcome-copy'
  const wtgFilters = doc.createElement('div')
  wtgFilters.id = 'wtg-filters'
  const wtgGrid = doc.createElement('div')
  wtgGrid.id = 'wtg-grid'
  const welcomeBlank = doc.createElement('button')
  welcomeBlank.id = 'btn-welcome-blank'
  wtg.append(wtgKicker, wtgHeading, welcomeCopy, wtgFilters, wtgGrid, welcomeBlank)
  const emptyQueue = doc.createElement('div')
  emptyQueue.id = 'welcome-empty-queue'
  welcome.append(wtg, emptyQueue)

  const phaseText = doc.createElement('span')
  phaseText.id = 'workroom-phase-text'
  phaseText.textContent = '成稿待验收'
  const statusStrip = doc.createElement('div')
  statusStrip.id = 'studio-status-strip'
  const stripTitle = doc.createElement('span')
  stripTitle.className = 'studio-strip-title'
  stripTitle.textContent = '已完成交付'
  const stripBtn = doc.createElement('button')
  stripBtn.id = 'btn-open-studio-drawer'
  statusStrip.append(stripTitle, stripBtn)

  const drawerBody = doc.createElement('div')
  drawerBody.id = 'studio-drawer-body'
  for (const folderId of ['deliverables', 'inputs', 'working']) {
    const grp = doc.createElement('div')
    grp.className = 'drawer-folder-group'
    grp.dataset.folderId = folderId
    const lbl = doc.createElement('span')
    lbl.className = 'drawer-folder-label'
    lbl.textContent = folderId
    grp.appendChild(lbl)
    drawerBody.appendChild(grp)
  }
  const finderRow = doc.createElement('div')
  finderRow.className = 'drawer-finder-row'
  const nameLine = doc.createElement('div')
  nameLine.className = 'drawer-finder-name-line'
  const fnameEl = doc.createElement('span')
  fnameEl.className = 'drawer-finder-name'
  fnameEl.textContent = 'bank-ledger.xlsx'
  nameLine.appendChild(fnameEl)
  const badgeEl = doc.createElement('span')
  badgeEl.className = 'space-file-type-tag'
  badgeEl.textContent = 'TBL'
  finderRow.append(nameLine, badgeEl)
  const stageDetails = doc.createElement('div')
  stageDetails.className = 'drawer-stage-details'
  drawerBody.append(finderRow, stageDetails)

  const quotaSection = doc.createElement('div')
  quotaSection.id = 'studio-quota-section'
  const qTitle = doc.createElement('span')
  qTitle.className = 'quota-meter-title'
  qTitle.textContent = '项目算力用量'
  const qVal = doc.createElement('span')
  qVal.className = 'quota-meter-value'
  qVal.textContent = '12,000 算力'
  const qCap = doc.createElement('span')
  qCap.className = 'quota-meter-caption'
  qCap.textContent = '包含算力充裕'
  quotaSection.append(qTitle, qVal, qCap)

  app.append(backBtn, openCanvasBtn, welcome, phaseText, statusStrip, drawerBody, quotaSection)
  doc.body.append(layer, app)
  return doc
}

function buildMockWin(desktop = true) {
  return {
    matchMedia: (q: string) => ({
      matches: q.includes('1024') ? desktop : true,
      addEventListener() {},
      removeEventListener() {},
    }),
    scrollTo: vi.fn(),
    requestAnimationFrame: (cb: () => void) => cb(),
  }
}

// ---- Synthetic 4th Vertical Recipe (Pure Declarative JSON Manifest — Zero Engine Edits) ---------------

const LEGAL_CONTRACT_RECIPE_V1 = {
  id: 'legal-contract-v1',
  version: '1.0.0',
  name: '企业法务合同审查空间',
  description: '声明式合同红线审查、条款偏离对比与签署前法务风险复核工作台。',
  branding: {
    title: '企业法务合同审查空间',
    subtitle: '4 位专业法务审校专员协同 · 红线条款标注 · 逐条风险评级',
    accentColor: '#1e3a8a',
    locale: 'zh-CN',
    welcomeCopy: '上传 MSA、NDA 或采购协议，立即获得条款风险清单与修订建议。',
  },
  canvasPluginId: 'doc-canvas',
  canvasPolicy: { storefrontEnabled: true },
  primitives: [{ id: 'billing_credits', enabled: true }],
  stages: [
    { id: 'intake', label: '合同接入', description: '导入待审合同与法务基准模板' },
    { id: 'redline', label: '红线扫描', description: '识别违约责任、知识产权与管辖风险' },
    { id: 'negotiate', label: '修订博弈', description: '生成替代条款与谈判底线说明' },
    { id: 'signoff', label: '法务定稿', description: '输出修订对比稿与签署审批单' },
  ],
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    tiers: [
      { id: 'legal_standard', label: '单份商事合同精审', credits: 19900, summary: '含风险评级、红线标注与替代条款（¥199）' },
      { id: 'legal_enterprise', label: '法务团队月度无限审', credits: 49900, summary: '含企业法务条款库与多方审批留痕（¥499/月）' },
    ],
  },
  metadata: {
    recipeFamily: 'legal_contract_review',
    storefront: {
      id: 'legal-contract-v1',
      themeVariant: {
        id: 'legal-slate',
        accentColor: '#1e3a8a',
        bodyClass: 'recipe-legal',
        surfaceStyle: 'counsel',
      },
      brand: {
        name: '法盾',
        wordmark: '企业法务合同审查空间',
        navAnchorLabel: '合同范本库',
        backLabel: '法务审查台',
      },
      hero: {
        eyebrow: '4 位法务专员实时协同 · 红线条款标注 · 签署前风控',
        titleLines: ['每一份商事合同，', '逐条排雷，底线清晰'],
        subtitle: '上传 Word 或 PDF 合同，自动对照企业法务红线库生成修订建议与风险清单。',
      },
      valueProps: [
        {
          id: 'legal-vp-1',
          badge: '红线风控',
          title: '38 项高频法律陷阱自动标红',
          description: '覆盖无限连带责任、单方解约权、隐蔽排他条款与管辖地陷阱。',
          metric: '平均 3 分钟完成初审',
        },
        {
          id: 'legal-vp-2',
          badge: '条款改写',
          title: '一键生成三档谈判替代表述',
          description: '针对每一处高风险条款输出强势、平衡与兜底三档可直接替换措辞。',
          metric: '支持 Word 修订批注导出',
        },
      ],
      workflowSteps: {
        ariaLabel: '合同智能审查流程',
        beats: [
          { role: '条款拆解专员', tag: '条款拆解专员', text: '已识别 24 条核心义务与 5 处高风险违约责任条款', tone: 'indigo' },
          { role: '合规风控律师', tag: '合规风控律师 · 拦截红线', text: '第 8.3 条约定无上限赔偿，违反公司法务红线政策', tone: 'reject' },
          { role: '商事起草律师', tag: '商事起草律师 · 条款修订', text: '已起草赔偿上限为合同总额 100% 的平衡版替代条款…', tone: 'writing' },
          { role: '总法律顾问', tag: '总法律顾问 · 签署就绪', text: '修订对比稿与风险备忘录已核验归档 ✓', tone: 'verified' },
        ],
      },
      showcaseCards: {
        mode: 'gallery',
        kicker: 'Contract Playbooks · 2026',
        title: '高频商事合同审查范本',
        subtitle: '纯声明式 JSON 驱动的合同审查场景矩阵，零引擎代码改动即可上线。',
        categories: [
          { key: 'all', label: '全部合同' },
          { key: 'saas', label: 'SaaS 与技术' },
          { key: 'procurement', label: '供应链采购' },
        ],
        items: [
          {
            id: 'legal-msa-saas',
            title: '企业级 SaaS 主服务协议（MSA）审查',
            category: 'SaaS 与技术',
            categoryKey: 'saas',
            badge: 'SaaS 协议',
            description: '重点核验 SLA 违约金封顶、数据跨境合规与知识产权归属边界。',
            metrics: '38 项红线规则 · 4 档风险分级',
            filename: 'SaaS_MSA_审查范本.md',
            versionLabel: 'v0.1',
          },
          {
            id: 'legal-supply-framework',
            title: '年度框架采购与质量保证协议',
            category: '供应链采购',
            categoryKey: 'procurement',
            badge: '采购框架',
            description: '核查交付验收周期、质保金退还节点及不可抗力免责范围。',
            metrics: '29 项履约条款 · 双向违约平衡',
            filename: '框架采购协议_审查范本.md',
            versionLabel: 'v0.1',
          },
        ],
      },
      pricingPreview: {
        enabled: true,
        headline: '按份精审或团队订阅',
        subtitle: '透明定价，无隐藏咨询费',
      },
      ctaActions: {
        heroStart: '发起合同审查',
        heroCases: '浏览审查范本 ↓',
        footerBrand: '法盾',
        footerNote: '企业法务合同审查空间 · 声明式驱动',
        footerCta: '上传新合同开始审查 →',
      },
      entryModes: {
        storefrontEnabled: true,
        allowBlankProject: true,
        dropzone: {
          id: 'legal-sf-dropzone',
          inputId: 'legal-sf-file-input',
          buttonId: 'btn-legal-sf-upload',
          title: '拖入待审合同开始红线扫描',
          subtitle: '支持 .docx / .pdf 商事合同，自动识别风险条款',
          buttonLabel: '选择合同文件',
          acceptExtensions: ['.docx', '.pdf'],
          invalidFileToast: '仅支持 .docx 或 .pdf 合同文件',
        },
        welcomePanel: {
          id: 'legal-welcome-panel',
          kicker: '法务审查台 · 红线扫描',
          heading: '载入 SaaS 合同样例，或拖入待审协议',
          subtitle: '几分钟内定位违约责任、数据合规与知识产权风险。',
          blankButtonLabel: '新建空白合同审查任务',
          starterCard: {
            kicker: '样例协议 · MSA 2026',
            title: '企业级 SaaS 主服务协议标准审查样例',
            description: '内置 6 处典型法律红线与替代条款修订示范。',
            buttonId: 'btn-legal-welcome-starter',
            buttonLabel: '载入合同审查样例',
          },
        },
      },
    },
  },
}

// ---- Test Suites --------------------------------------------------------------------------------------

describe('Wave U2 — Unified Declarative JSON-Driven Storefront Engine', () => {
  it('enforces 100% recipe-agnostic core and strict XSS hygiene in web/kit/storefront-engine.js', async () => {
    const engineSource = await readFile(path.join(WEB_DIR, 'kit', 'storefront-engine.js'), 'utf8')

    // Zero recipe-specific hardcoding or vertical copy in engine core
    const forbiddenCoreTokens = [
      'bid-delivery',
      'finance-copilot',
      'supply-ops',
      'legal-contract',
      '标书',
      '对账',
      '财务',
      '供给运维',
      '华东运营中心',
      '序章',
      'canvasPluginId ===',
      'recipe ===',
      '.innerHTML',
      '.outerHTML',
      'insertAdjacentHTML',
    ]
    for (const token of forbiddenCoreTokens) {
      expect(engineSource, `engine core must not contain "${token}"`).not.toContain(token)
    }

    // URL sanitizer blocks javascript:/data:text/html/quote injection while allowing safe asset paths
    expect(isSafeAssetUrl('/assets/covers/hush-05.webp')).toBe(true)
    expect(isSafeAssetUrl('./cover.png')).toBe(true)
    expect(isSafeAssetUrl('https://cdn.example.com/img.webp')).toBe(true)
    expect(isSafeAssetUrl('data:image/png;base64,AAAA')).toBe(true)
    expect(isSafeAssetUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeAssetUrl('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isSafeAssetUrl('//evil.example.com/x.png')).toBe(false)
    expect(isSafeAssetUrl('/ok.png" onclick="alert(1)')).toBe(false)
  })

  it('renders all 3 built-in recipes AND synthetic 4th recipe (legal-contract-v1) purely from declarative JSON with zero engine edits', () => {
    // 1. bid-delivery-v1
    const bidResolved = resolveStorefrontPreset({ definition: BID_DELIVERY_RECIPE_V1 })
    expect(bidResolved.presetId).toBe('doc-editorial-storefront')
    expect(bidResolved.manifest.id).toBe('bid-delivery-v1')
    expect(bidResolved.manifest.entryModes.storefrontEnabled).toBe(true)
    expect(bidResolved.manifest.showcaseCards.mode).toBe('gallery')
    expect(bidResolved.manifest.showcaseCards.items.length).toBeGreaterThanOrEqual(6)
    expect(bidResolved.manifest.pricingPreview.enabled).toBe(true)
    expect(bidResolved.manifest.pricingPreview.plans.map((p: { priceLabel: string }) => p.priceLabel)).toEqual([
      '¥299',
      '¥599',
    ])

    const doc = new MiniDocument()
    const mountBid = doc.createElement('div')
    const bidEngine = createStorefrontEngine({
      doc,
      win: buildMockWin(true),
      definition: BID_DELIVERY_RECIPE_V1,
      bindShellEvents: false,
    })
    const bidVm = bidEngine.renderInto(mountBid)
    expect(bidVm.enabled).toBe(true)
    expect(mountBid.querySelector('[data-section="hero"]')?.textContent).toContain('为你完成文书工作')
    expect(mountBid.querySelectorAll('.sf-engine-vp-card')).toHaveLength(3)
    expect(mountBid.querySelectorAll('.sf-engine-step')).toHaveLength(4)
    expect(mountBid.querySelectorAll('.sf-engine-pricing-card')).toHaveLength(2)
    bidEngine.destroy()

    // 2. finance-copilot-v1
    const finResolved = resolveStorefrontPreset({ definition: FINANCE_COPILOT_RECIPE_V1 })
    expect(finResolved.presetId).toBe('sheet-reconciliation-storefront')
    expect(finResolved.manifest.id).toBe('finance-copilot-v1')
    expect(finResolved.manifest.themeVariant.bodyClass).toBe('recipe-sheet')
    expect(finResolved.manifest.showcaseCards.mode).toBe('matrix')
    expect(finResolved.manifest.entryModes.primaryHeroMode).toBe('starter')
    expect(finResolved.manifest.pricingPreview.enabled).toBe(true)
    expect(finResolved.manifest.pricingPreview.plans.map((p: { priceLabel: string }) => p.priceLabel)).toEqual([
      '¥99/月',
      '¥399/月',
    ])

    const mountFin = doc.createElement('div')
    const finEngine = createStorefrontEngine({
      doc,
      win: buildMockWin(true),
      definition: FINANCE_COPILOT_RECIPE_V1,
      bindShellEvents: false,
    })
    finEngine.renderInto(mountFin)
    expect(mountFin.querySelector('[data-recipe-id="finance-copilot-v1"]')).toBeTruthy()
    expect(mountFin.querySelector('#finance-sf-dropzone')).toBeTruthy()
    expect(mountFin.querySelectorAll('.sf-engine-showcase-card')).toHaveLength(3)
    expect(mountFin.querySelector('[data-section="hero"]')?.textContent).toContain('载入月度对账样例')
    finEngine.destroy()

    // 3. supply-ops-v1 (storefront disabled + billing disabled, derived purely from ContainerDefinition)
    const opsResolved = resolveStorefrontPreset({ definition: SUPPLY_OPS_RECIPE_V1 })
    expect(opsResolved.source).toBe('definition-derived')
    expect(opsResolved.manifest.entryModes.storefrontEnabled).toBe(false)
    expect(opsResolved.manifest.pricingPreview.enabled).toBe(false)
    expect(opsResolved.manifest.pricingPreview.plans).toEqual([])
    expect(opsResolved.manifest.workflowSteps.steps).toHaveLength(4)
    expect(opsResolved.manifest.workflowSteps.beats).toHaveLength(4)

    const opsVm = selectStorefrontViewModel({
      manifest: opsResolved.manifest,
      definition: SUPPLY_OPS_RECIPE_V1,
    })
    expect(opsVm.enabled).toBe(false)
    expect(opsVm.layer).toBe('workroom')

    const mountOps = doc.createElement('div')
    const opsEngine = createStorefrontEngine({
      doc,
      win: buildMockWin(true),
      definition: SUPPLY_OPS_RECIPE_V1,
      bindShellEvents: false,
    })
    opsEngine.renderInto(mountOps)
    expect(mountOps.querySelector('[data-section="disabled-storefront"]')).toBeTruthy()
    expect(mountOps.querySelector('[data-section="pricingPreview"]')).toBeNull()
    expect(mountOps.textContent).toContain('供给运维审批台')
    opsEngine.destroy()

    // 4. Synthetic 4th recipe (`legal-contract-v1`) — zero engine code edits!
    const onSelectFilter = vi.fn()
    const onUploadFiles = vi.fn()
    const onShowToast = vi.fn()
    const legalResolved = resolveStorefrontPreset({ definition: LEGAL_CONTRACT_RECIPE_V1 })
    expect(legalResolved.source).toBe('definition-embedded')
    expect(legalResolved.manifest.themeVariant.id).toBe('legal-slate')
    expect(legalResolved.manifest.themeVariant.accentColor).toBe('#1e3a8a')
    expect(legalResolved.manifest.valueProps).toHaveLength(2)
    expect(legalResolved.manifest.pricingPreview.plans).toHaveLength(2)

    const mountLegal = doc.createElement('div')
    const legalEngine = createStorefrontEngine({
      doc,
      win: buildMockWin(true),
      definition: LEGAL_CONTRACT_RECIPE_V1,
      bindShellEvents: false,
      callbacks: { onSelectFilter, onUploadFiles, onShowToast },
    })
    legalEngine.renderInto(mountLegal)

    const legalRoot = mountLegal.querySelector('[data-recipe-id="legal-contract-v1"]')
    expect(legalRoot).toBeTruthy()
    expect(legalRoot?.dataset.themeVariant).toBe('legal-slate')
    expect(legalRoot?.classList.contains('recipe-legal')).toBe(true)
    expect(legalRoot?.style.props['--sf-accent-color']).toBe('#1e3a8a')
    expect(mountLegal.querySelector('[data-section="hero"]')?.textContent).toContain('每一份商事合同')
    expect(mountLegal.querySelectorAll('.sf-engine-vp-card')).toHaveLength(2)
    expect(mountLegal.querySelectorAll('.sf-engine-step')).toHaveLength(4)
    expect(mountLegal.querySelectorAll('.sf-engine-beat')).toHaveLength(4)
    expect(mountLegal.querySelectorAll('.sf-engine-showcase-card')).toHaveLength(2)
    expect(mountLegal.querySelectorAll('.sf-engine-pricing-card')).toHaveLength(2)

    // Interactive category filter on synthetic 4th recipe
    const saasFilterBtn = mountLegal.querySelector('.sf-engine-filter-btn[data-category="saas"]')
    expect(saasFilterBtn).toBeTruthy()
    saasFilterBtn?.click()
    expect(onSelectFilter).toHaveBeenCalledWith('saas')
    expect(mountLegal.querySelectorAll('.sf-engine-showcase-card')).toHaveLength(1)
    expect(mountLegal.querySelector('.sf-engine-showcase-card')?.dataset.caseId).toBe('legal-msa-saas')

    // Interactive dropzone validation on synthetic 4th recipe (.docx accepted, .exe rejected)
    const legalZone = mountLegal.querySelector('#legal-sf-dropzone')
    expect(legalZone).toBeTruthy()
    legalZone?.dispatchEvent({
      type: 'drop',
      dataTransfer: { files: [{ name: 'malware.exe' }] },
    })
    expect(onShowToast).toHaveBeenCalledWith('仅支持 .docx 或 .pdf 合同文件', 'warn')
    expect(onUploadFiles).not.toHaveBeenCalled()

    legalZone?.dispatchEvent({
      type: 'drop',
      dataTransfer: { files: [{ name: 'vendor-msa.docx' }] },
    })
    expect(onUploadFiles).toHaveBeenCalledTimes(1)
    expect(onUploadFiles.mock.calls[0]?.[0]).toEqual([{ name: 'vendor-msa.docx' }])
    legalEngine.destroy()
  })

  it('escapes untrusted manifest strings safely without XSS injection', () => {
    const doc = new MiniDocument()
    const mount = doc.createElement('div')
    const xssPayload = '<img src=x onerror=alert(1)><script>window.__xss=1</script>'
    const manifest = normalizeStorefrontManifest({
      id: 'untrusted-v1',
      hero: {
        title: xssPayload,
        eyebrow: xssPayload,
      },
      showcaseCards: {
        mode: 'gallery',
        items: [
          {
            id: 'xss-item',
            title: xssPayload,
            category: xssPayload,
            cover: 'javascript:alert(1)',
          },
        ],
      },
    })

    const engine = createStorefrontEngine({
      doc,
      win: buildMockWin(true),
      manifest,
      bindShellEvents: false,
    })
    engine.renderInto(mount)

    // No <script> or <img> elements were injected via innerHTML
    expect(mount.querySelectorAll('script')).toHaveLength(0)
    expect(mount.querySelectorAll('img')).toHaveLength(0)
    expect(mount.querySelector('h1')?.textContent).toBe(xssPayload)
    engine.destroy()
  })

  it('preserves 100% backward-compatible finance-storefront adapter DOM IDs, starter interception, welcome panel, chrome & drawer adaptation', async () => {
    const doc = buildHostShellDom()
    const origDocument = globalThis.document
    const origWindow = globalThis.window
    // @ts-expect-error test DOM injection
    globalThis.document = doc
    // @ts-expect-error test window injection
    globalThis.window = buildMockWin(true)

    try {
      const onStartProject = vi.fn()
      const onLoadStarter = vi.fn(async () => {})
      const onUploadFiles = vi.fn(async () => {})
      const onShowToast = vi.fn()
      const onResumeProject = vi.fn()

      // Mount both controllers in the exact order web/app.js mounts them
      const storefront = createStorefrontController({
        onStartProject,
        onResumeProject,
      })
      const financeAdapter = createFinanceStorefrontAdapter({
        onLoadStarter,
        onUploadFiles,
        onShowToast,
      })

      expect(financeAdapter.isActive()).toBe(false)

      // Apply finance definition
      financeAdapter.applyDefinition(FINANCE_COPILOT_RECIPE_V1)
      expect(financeAdapter.isActive()).toBe(true)
      expect(doc.body.classList.contains('recipe-sheet')).toBe(true)
      expect(doc.querySelector('.sf-brand-wordmark')?.textContent).toBe('企业财务对账空间')
      expect(doc.getElementById('finance-sf-dropzone')).toBeTruthy()
      expect(doc.querySelectorAll('.finance-sf-case-card')).toHaveLength(3)

      // New user -> #btn-hero-start triggers finance starter load instead of default onStartProject
      const newInfo = storefront.updateReturningUserView({
        me: { authenticated: false },
        projects: [],
        definition: FINANCE_COPILOT_RECIPE_V1,
      })
      financeAdapter.syncReturningView(newInfo)
      const heroBtn = doc.getElementById('btn-hero-start')!
      expect(heroBtn.textContent).toBe('载入月度对账样例')
      expect(heroBtn.dataset.financeStarter).toBe('true')
      heroBtn.click()
      expect(onLoadStarter).toHaveBeenCalledTimes(1)
      expect(onStartProject).not.toHaveBeenCalled()

      // Returning user -> #btn-hero-start resumes latest project, #btn-finance-starter shown as secondary
      const retInfo = storefront.updateReturningUserView({
        me: { authenticated: true },
        projects: [
          {
            id: 'prj_fin_1',
            title: '2026年12月华东运营中心对账',
            status: 'in_progress',
            updatedAt: '2026-12-25T10:00:00Z',
          },
        ],
        definition: FINANCE_COPILOT_RECIPE_V1,
      })
      financeAdapter.syncReturningView(retInfo)
      expect(heroBtn.dataset.financeStarter).toBeUndefined()
      expect(heroBtn.textContent).toContain('继续上次项目：')
      const secondaryStarter = doc.getElementById('btn-finance-starter')
      expect(secondaryStarter).toBeTruthy()
      expect(secondaryStarter?.classList.contains('hidden')).toBe(false)
      heroBtn.click()
      expect(onResumeProject).toHaveBeenCalledWith('prj_fin_1')

      // Welcome panel swaps out template gallery for finance panel
      expect(financeAdapter.renderWelcomeView()).toBe(true)
      expect(doc.getElementById('finance-welcome-panel')).toBeTruthy()
      expect(doc.getElementById('wtg-grid')?.classList.contains('hidden')).toBe(true)

      // Workroom chrome & drawer DOM adaptation
      financeAdapter.adaptWorkroomChrome({
        project: { id: 'prj_fin_1' },
        studioStatus: { state: 'running' },
      })
      expect(doc.getElementById('workroom-phase-text')?.textContent).toBe('待复核')
      expect(doc.querySelector('#studio-status-strip .studio-strip-title')?.textContent).toBe('已归档')
      expect(doc.getElementById('btn-open-studio-drawer')?.textContent).toBe('项目空间 · 共享空间')

      financeAdapter.adaptDrawerDom({
        project: { id: 'prj_fin_1', status: 'in_progress' },
        studioStatus: { state: 'idle' },
        usageSummary: { effectiveIncludedTokens: 800_000, billableTokens: 100_000 },
      })
      expect(
        doc.querySelector('.drawer-folder-group[data-folder-id="deliverables"] .drawer-folder-label')?.textContent,
      ).toBe('对账结果')
      expect(doc.querySelector('.space-file-type-tag')?.textContent).toBe('XLSX')
      expect(doc.querySelector('.space-explorer-file-tag')?.textContent).toBe('v1')
      expect(doc.querySelector('.drawer-stage-details')?.classList.contains('hidden')).toBe(true)
      expect(doc.querySelector('.quota-meter-title')?.textContent).toBe('本月额度使用情况')
      expect(doc.querySelector('.quota-meter-value')?.textContent).toBe('已用 12,000 额度')
      expect(doc.querySelector('.quota-meter-caption')?.textContent).toBe('额度充足，剩余 70 万 额度。')

      // Dropzone filters non-sheet files & forwards valid CSV/XLSX
      const dropzone = doc.getElementById('finance-sf-dropzone')!
      dropzone.dispatchEvent({
        type: 'drop',
        dataTransfer: { files: [{ name: 'notes.txt' }] },
      })
      expect(onShowToast).toHaveBeenCalledWith('仅支持 .csv、.xlsx 或 .xls 格式的流水或报销表格', 'warn')
      dropzone.dispatchEvent({
        type: 'drop',
        dataTransfer: { files: [{ name: 'bank.csv' }, { name: 'readme.md' }] },
      })
      expect(onShowToast).toHaveBeenCalledWith('已自动忽略非表格文件，仅上传 .csv / .xlsx / .xls 表格', 'warn')
      expect(onUploadFiles).toHaveBeenCalledWith([{ name: 'bank.csv' }], expect.any(Object))

      // Switching away to bid-delivery deactivates finance adapter cleanly
      financeAdapter.applyDefinition(BID_DELIVERY_RECIPE_V1)
      expect(financeAdapter.isActive()).toBe(false)
      expect(doc.body.classList.contains('recipe-sheet')).toBe(false)

      // Case modal & layer toggles on createStorefrontController
      expect(storefront.openCaseModal('case-smart-park')).toBe(true)
      expect(doc.getElementById('case-modal')?.classList.contains('hidden')).toBe(false)
      expect(doc.getElementById('case-modal-title')?.textContent).toBe('智慧园区千万级运维技术标')
      storefront.closeCaseModal()
      expect(doc.getElementById('case-modal')?.classList.contains('hidden')).toBe(true)

      storefront.showWorkroom()
      expect(doc.getElementById('layer-storefront')?.classList.contains('hidden')).toBe(true)
      expect(doc.getElementById('app')?.classList.contains('hidden')).toBe(false)
      expect(doc.body.classList.contains('is-workroom-mode')).toBe(true)

      storefront.showStorefront({ preserveScroll: true })
      expect(doc.getElementById('layer-storefront')?.classList.contains('hidden')).toBe(false)
      expect(doc.getElementById('app')?.classList.contains('hidden')).toBe(true)
      expect(doc.body.classList.contains('is-workroom-mode')).toBe(false)

      financeAdapter.destroy()
      storefront.destroy()
    } finally {
      globalThis.document = origDocument
      globalThis.window = origWindow
    }
  })

  it('preserves returning-user selection, case modal, custom preset registry, and compat exports', () => {
    // Headless returning-user selector parity between kit & compat module
    const input = {
      me: { authenticated: true },
      projects: [
        { id: 'p_closed', title: 'Done', status: 'completed', updatedAt: '2026-12-25T12:00:00Z' },
        { id: 'p_open_old', title: 'Older Open', status: 'in_progress', updatedAt: '2026-12-24T08:00:00Z' },
        { id: 'p_open_new', title: 'Newest Open', status: 'in_progress', updatedAt: '2026-12-25T09:00:00Z' },
      ],
      rememberedProjectId: 'p_open_old',
    }
    const coreRes = selectReturningUserState(input)
    const compatRes = selectReturningUserStateCompat(input)
    expect(compatRes).toEqual(coreRes)
    expect(coreRes.latestProject?.id).toBe('p_open_old')
    expect(coreRes.totalCount).toBe(3)

    expect(truncateProjectTitle('', 16, '最近项目')).toBe('最近项目')
    expect(truncateProjectTitleCompat('', 16)).toBe('最近项目')

    // Isolated custom preset registry resolves priority-ordered custom presets
    const customRegistry = createStorefrontPresetRegistry()
    customRegistry.register('custom-low', {
      priority: 1,
      match: { recipeFamilies: ['custom_vertical'] },
      manifest: { id: 'custom-low', hero: { title: 'Low Priority' } },
    })
    customRegistry.register('custom-high', {
      priority: 10,
      match: { recipeFamilies: ['custom_vertical'] },
      manifest: { id: 'custom-high', hero: { title: 'High Priority' } },
    })
    const picked = resolveStorefrontPreset({
      definition: { id: 'x-1', metadata: { recipeFamily: 'custom_vertical' } },
      registry: customRegistry,
    })
    expect(picked.presetId).toBe('custom-high')
    expect(picked.manifest.hero.title).toBe('High Priority')

    // Reusable dropzone helper attaches cleanly & unbinds on cleanup
    const doc = new MiniDocument()
    const zone = doc.createElement('div')
    const fileInput = doc.createElement('input')
    const received = vi.fn()
    const unbind = attachFileDropzone(zone, fileInput, {
      acceptExtensions: ['.pdf'],
      onFiles: received,
    })
    zone.dispatchEvent({ type: 'drop', dataTransfer: { files: [{ name: 'contract.pdf' }] } })
    expect(received).toHaveBeenCalledTimes(1)
    unbind()
    zone.dispatchEvent({ type: 'drop', dataTransfer: { files: [{ name: 'contract2.pdf' }] } })
    expect(received).toHaveBeenCalledTimes(1)

    // Bid & Finance manifests are exported cleanly as declarative JSON objects (zero hardcoded recipe IDs)
    expect(BID_DELIVERY_STOREFRONT_MANIFEST.id).toBe('doc-editorial-storefront')
    expect(FINANCE_STOREFRONT_MANIFEST.id).toBe('sheet-reconciliation-storefront')
  })
})

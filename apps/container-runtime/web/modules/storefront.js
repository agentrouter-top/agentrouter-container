// Thin recipe preset & backward-compatibility adapter delegating to `web/kit/storefront-engine.js`.
// Preserves 100% of existing exports (`createStorefrontController`, `selectReturningUserState`, `truncateProjectTitle`)
// and DOM selectors for document-canvas storefront hosts.

import {
  createStorefrontEngine,
  registerStorefrontPreset,
  selectReturningUserState as selectReturningUserStateCore,
  truncateProjectTitle as truncateProjectTitleCore,
} from '../kit/storefront-engine.js'
import {
  deriveProjectStatusLabel,
  deriveStageDisplayLabel,
  formatFullTime,
  isProjectClosed,
  state,
} from './state.js'
import { STARTER_TEMPLATE_CATALOG } from './templates/catalog.js'

function createLazyHero3DController(stageEl, opts) {
  let instance = null
  let loadPromise = null
  let destroyed = false
  let paused = true
  let pendingBeat = null

  function ensureLoaded() {
    if (destroyed || instance || loadPromise) return loadPromise
    loadPromise = import('./hero-3d-studio.js')
      .then((mod) => {
        if (destroyed) return null
        const factory = mod?.createHero3DStudio || mod?.default
        if (typeof factory !== 'function') return null
        instance = factory(stageEl, opts)
        if (pendingBeat !== null) {
          instance?.setBeat?.(pendingBeat.index, pendingBeat.opts)
          pendingBeat = null
        }
        if (paused) {
          instance?.pause?.()
        } else {
          instance?.resume?.()
        }
        return instance
      })
      .catch((err) => {
        loadPromise = null
        console.warn('3D studio lazy load failed:', err)
        return null
      })
    return loadPromise
  }

  return {
    setBeat(index, beatOpts) {
      if (instance) instance.setBeat?.(index, beatOpts)
      else pendingBeat = { index, opts: beatOpts }
    },
    getBeat: () => instance?.getBeat?.() ?? 0,
    pause() {
      paused = true
      instance?.pause?.()
    },
    resume() {
      if (destroyed) return
      paused = false
      if (instance) {
        instance.resume?.()
      } else {
        void ensureLoaded()
      }
    },
    resize() {
      instance?.resize?.()
    },
    destroy() {
      destroyed = true
      paused = true
      instance?.destroy?.()
      instance = null
    },
    setDebugPose(...args) {
      instance?.setDebugPose?.(...args)
    },
    getState: () =>
      instance?.getState?.() ?? {
        beat: 0,
        localT: 0,
        paused,
        webglOk: false,
        rendererInfo: null,
        bubbles: [],
      },
  }
}

export const BID_DELIVERY_STOREFRONT_MANIFEST = {
  id: 'doc-editorial-storefront',
  version: '1.0.0',
  themeVariant: {
    id: 'editorial-indigo',
    accentColor: '#9E472A',
    surfaceStyle: 'editorial',
  },
  brand: {
    name: '序章',
    wordmark: '智能协作交付空间',
    ariaLabel: '序章 · 智能协作交付空间 首页',
    navAnchorLabel: '交付案例',
    backLabel: '案例展厅',
  },
  hero: {
    eyebrow: '最高 12 个专业 Agent 实时协同 · 专属独立工作环境 · 按成果交付',
    titleLines: ['让专业的 Agent 团队，', '为你完成文书工作'],
    stageAriaLabel: '序章 · 智能协作交付空间，四位专业 Agent 实时协同',
    stagePill: '专属专业工作环境 · 多 Agent 实时协同',
    fallbackTitle: '专属智能协作交付空间',
    fallbackDescription: '审标拆解、合规复检、专业修订与成稿交付，协同有序。',
    enable3DStage: true,
    beatDurationMs: 4800,
  },
  valueProps: [
    {
      id: 'vp-decomp',
      badge: '审标拆解',
      title: '评分点与废标项逐条映射',
      description: '零整理投料自动归类，精准拆解商务与技术实质性条款及资质缺口。',
      metric: '100% 评分项覆盖追踪',
    },
    {
      id: 'vp-qa',
      badge: '合规质检',
      title: '多专才交叉核验与打回重写',
      description: '合规质检独立审查参数偏离、响应冲突与驻场承诺，拦截废标风险。',
      metric: '双层质检放行机制',
    },
    {
      id: 'vp-delivery',
      badge: '按成果交付',
      title: '出版级 Word 与版本演进归档',
      description: '从 v0.1 范本到定稿全流程留痕，支持批注定向精修与一键导出交付包。',
      metric: '支持 .docx / .xlsx 导出',
    },
  ],
  workflowSteps: {
    ariaLabel: '标书智能交付流程',
    steps: [
      { id: 'analyze', index: '01', label: '审标拆解', description: '识别废标条款、评分权重与资质缺口' },
      { id: 'qa', index: '02', label: '退回重写', description: '质检核验参数一致性并定向打回' },
      { id: 'draft', index: '03', label: '并行修订', description: '多专才并行编制技术标与响应矩阵' },
      { id: 'deliver', index: '04', label: '成稿交付', description: '全稿合稿定稿并发布可下载成稿包' },
    ],
    beats: [
      { role: '审标拆解员', tag: '审标拆解员', text: '第 14 页评分项 4.2 缺 15 人驻场承诺', tone: 'indigo' },
      { role: '合规质检', tag: '合规质检 · 拦截偏离', text: '检测到响应时限与招标要求不一致，已定向打回修订', tone: 'reject' },
      { role: '技术主笔', tag: '技术主笔 · 并行修订', text: '正在补齐 SLA 响应矩阵、驻场人员配置与偏离表…', tone: 'writing' },
      { role: '交付统筹', tag: '交付统筹 · 成稿就绪', text: '全套技术标与评分响应索引已合稿通过复检 ✓', tone: 'verified' },
    ],
  },
  showcaseCards: {
    mode: 'gallery',
    kicker: 'Selected Deliverables · 2026',
    title: '真实交付案例',
    subtitle: '精选多行业复杂标书与咨询文书成稿，点击浏览目录、节选与多 Agent 协作实录。',
    hideFilters: false,
    categories: [
      { key: 'all', label: '全部案例' },
      { key: 'gov', label: '政企技术标' },
      { key: 'medical', label: '医疗与信创' },
      { key: 'consult', label: '咨询与治理' },
      { key: 'industry', label: '工程与制造' },
    ],
    items: STARTER_TEMPLATE_CATALOG,
    labels: {
      viewHint: '查看案例 ↗',
      quickStart: '以此范本开始 →',
      quickStartAriaPrefix: '直接以「',
      quickStartAriaSuffix: '」范本开始定制',
      itemAriaPrefix: '查看案例：',
      imageAltSuffix: ' 成稿封面',
      modalUseCta: '以此范本开始定制',
      modalFooterTemplate:
        '点击后右侧立即展开《{filename}》（{versionLabel}），专属顾问直接引导你补齐信息并逐章替换为正式稿。',
      modalStatLabels: [
        ['agents', '协同规模'],
        ['caught', '质检拦截'],
        ['cycle', '交付周期'],
        ['volume', '成稿体量'],
      ],
      cardMetaFormatter: (item) => {
        const shortVol = String(item.stats?.volume || '').split(' · ')[0]
        const agents = String(item.stats?.agents || '').replace('专业 Agent ', '专员')
        return [item.category, agents, shortVol].filter(Boolean).join(' · ')
      },
    },
  },
  ctaActions: {
    navWorkroomNew: '进入工作间',
    navWorkroomReturning: '进入工作台',
    navNewProject: '新建项目',
    heroStart: '发起项目需求',
    heroResumePrefix: '继续上次项目：',
    heroNewProject: '新建项目',
    heroCases: '浏览真实交付案例 ↓',
    resumeCardLatestBadge: '最近工作',
    resumeCardTitlePrefix: '继续项目：',
    resumeCardCta: '继续 →',
    resumeFallbackTitle: '最近项目',
    footerBrand: '序章',
    footerNote: '智能协作交付空间 · 专属独立工作环境 · 按成果交付',
    footerLegal: '© 2026 序章 · 所有案例均已脱敏处理，仅用于展示交付标准',
    footerCta: '发起新的项目委托 →',
  },
  entryModes: {
    storefrontEnabled: true,
    allowBlankProject: true,
    primaryHeroMode: 'new_project',
  },
}

registerStorefrontPreset('doc-editorial-storefront', {
  priority: 10,
  match: {
    canvasPluginIds: ['doc-canvas'],
    recipeFamilies: ['document_delivery'],
  },
  manifest: BID_DELIVERY_STOREFRONT_MANIFEST,
})

export function truncateProjectTitle(title, maxChars = 16) {
  return truncateProjectTitleCore(title, maxChars, '最近项目')
}

export function selectReturningUserState({
  me = null,
  projects = [],
  rememberedProjectId = null,
  maxRecent = 4,
} = {}) {
  return selectReturningUserStateCore({
    me,
    projects,
    rememberedProjectId,
    maxRecent,
    isClosed: isProjectClosed,
  })
}

export function createStorefrontController({
  onStartProject,
  onEnterWorkroom,
  onResumeProject,
  onUseCaseTemplate,
  onOpenIdentityDialog,
} = {}) {
  function openLandingIdentityDialog(mode = 'login') {
    if (typeof onOpenIdentityDialog === 'function') {
      onOpenIdentityDialog(mode)
      return true
    }
    const v5Shell = typeof window !== 'undefined' ? window.__v5Shell : null
    if (v5Shell && typeof v5Shell.openIdentityDialog === 'function') {
      v5Shell.openIdentityDialog(mode)
      return true
    }
    return false
  }

  function ensureLandingLoginButton(me = state.me) {
    if (typeof document === 'undefined') return null
    const navLinks = document.querySelector('#layer-storefront .sf-nav-links')
    const workroomBtn = document.getElementById('btn-nav-workroom')
    if (!navLinks || !workroomBtn) return null

    let loginBtn = document.getElementById('btn-landing-login')
    if (!loginBtn) {
      loginBtn = document.createElement('button')
      loginBtn.id = 'btn-landing-login'
      loginBtn.type = 'button'
      loginBtn.className = 'sf-nav-login-btn'
      loginBtn.textContent = '登录'
      loginBtn.addEventListener('click', () => {
        if (!openLandingIdentityDialog('login')) {
          onEnterWorkroom?.()
        }
      })
      navLinks.insertBefore(loginBtn, workroomBtn)
    }

    const isSignedInAccount = Boolean(me?.authenticated && !me?.isGuest)
    loginBtn.classList.toggle('hidden', isSignedInAccount)
    return loginBtn
  }

  function handleEnterWorkroomWithAuth() {
    if (!state.me?.authenticated && openLandingIdentityDialog('login')) {
      return
    }
    onEnterWorkroom?.()
  }

  const engine = createStorefrontEngine({
    manifest: BID_DELIVERY_STOREFRONT_MANIFEST,
    heroStageFactory: (stageEl, opts) =>
      typeof HTMLElement !== 'undefined' && stageEl instanceof HTMLElement
        ? createLazyHero3DController(stageEl, opts)
        : null,
    bindShellEvents: true,
    formatters: {
      deriveStageLabel: deriveStageDisplayLabel,
      deriveStatusLabel: deriveProjectStatusLabel,
      formatTime: formatFullTime,
      isProjectClosed,
    },
    callbacks: {
      onStartProject,
      onEnterWorkroom: handleEnterWorkroomWithAuth,
      onResumeProject,
      onUseCaseTemplate,
    },
  })

  ensureLandingLoginButton(state.me)

  return {
    showStorefront: (showOpts) => {
      ensureLandingLoginButton(state.me)
      return engine.showStorefront(showOpts)
    },
    showWorkroom: engine.showWorkroom,
    openCaseModal: engine.openCaseModal,
    closeCaseModal: engine.closeCaseModal,
    updateReturningUserView: (viewArgs = {}) => {
      ensureLandingLoginButton(viewArgs?.me || state.me)
      return engine.updateReturningUserView(viewArgs)
    },
    openIdentityDialog: openLandingIdentityDialog,
    renderWelcomeView: engine.renderWelcomeView,
    getViewModel: engine.getViewModel,
    applyDefinition: engine.applyDefinition,
    hero3d: engine.hero3d,
    destroy: engine.destroy,
  }
}

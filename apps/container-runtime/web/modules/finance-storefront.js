// Recipe-scoped Storefront & Layer 2 Welcome Adapter for `canvasPluginId === 'sheet'`.
// Keeps sibling workspace recipes completely untouched.

import { getFileExtension } from './workspace-canvas.js'

const SHEET_UPLOAD_EXTS = new Set(['.csv', '.xlsx', '.xls'])

const FINANCE_BEATS = [
  {
    role: '对账主控',
    tag: '对账主控',
    text: '已接入 18 笔银行流水与 17 笔发票台账，12 笔已自动平账',
  },
  {
    role: '票据合规审校',
    tag: '票据合规审校 · 拦截异常',
    text: '第 13 笔无票支出 ¥18,500.00 待补充专票，另检出重复报销 ¥3,240.00',
  },
  {
    role: '资金流水核验',
    tag: '资金流水核验 · 差额追踪',
    text: '正在核验银行实付 ¥11,800 与发票 ¥11,200 间 +¥600.00 差额及跨期笔数…',
  },
  {
    role: '财务报告编审',
    tag: '财务报告编审 · 归档就绪',
    text: '调账分录与 4 表审计级工作簿已生成，可随时导出 .xlsx ✓',
  },
]

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

function filterSheetFiles(fileList) {
  return Array.from(fileList || []).filter((f) => SHEET_UPLOAD_EXTS.has(getFileExtension(f?.name)))
}

function attachDropzoneHandlers(zoneEl, inputEl, onFiles) {
  if (!zoneEl || zoneEl.dataset.financeBound === 'true') return
  zoneEl.dataset.financeBound = 'true'

  zoneEl.addEventListener('dragenter', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault()
    zoneEl.classList.add('is-drag-over')
  })
  zoneEl.addEventListener('dragover', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    zoneEl.classList.add('is-drag-over')
  })
  zoneEl.addEventListener('dragleave', (e) => {
    if (!zoneEl.contains(e.relatedTarget)) {
      zoneEl.classList.remove('is-drag-over')
    }
  })
  zoneEl.addEventListener('drop', (e) => {
    zoneEl.classList.remove('is-drag-over')
    const rawFiles = Array.from(e.dataTransfer?.files || [])
    if (rawFiles.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    void onFiles?.(rawFiles)
  })

  if (inputEl) {
    inputEl.addEventListener('change', (e) => {
      const rawFiles = Array.from(e.target.files || [])
      e.target.value = ''
      if (rawFiles.length > 0) {
        void onFiles?.(rawFiles)
      }
    })
  }
}

export function createFinanceStorefrontAdapter({
  onLoadStarter,
  onUploadFiles,
  onShowToast,
} = {}) {
  let active = false
  let launching = false
  let lastReturningInfo = null
  let gridObserver = null
  let stageObserver = null

  async function triggerStarterLoad() {
    if (launching) return
    launching = true
    syncStarterButtonsBusy(true)
    try {
      await onLoadStarter?.()
    } finally {
      launching = false
      syncStarterButtonsBusy(false)
    }
  }

  async function triggerFilesUpload(files) {
    const allFiles = Array.from(files || []).filter(Boolean)
    if (allFiles.length === 0) return
    const valid = filterSheetFiles(allFiles)
    if (valid.length === 0) {
      onShowToast?.('仅支持 .csv、.xlsx 或 .xls 格式的流水或报销表格', 'warn')
      return
    }
    if (valid.length < allFiles.length) {
      onShowToast?.('已自动忽略非表格文件，仅上传 .csv / .xlsx / .xls 表格', 'warn')
    }
    await onUploadFiles?.(valid)
  }

  function syncStarterButtonsBusy(busy) {
    const btns = [
      document.getElementById('btn-finance-starter'),
      document.getElementById('btn-finance-welcome-starter'),
    ]
    for (const btn of btns) {
      if (btn) btn.disabled = busy
    }
    const heroBtn = document.getElementById('btn-hero-start')
    if (heroBtn && heroBtn.dataset.financeStarter === 'true') {
      heroBtn.disabled = busy
      heroBtn.textContent = busy ? '正在载入对账样例…' : '载入月度对账样例'
    }
  }

  function renderFinanceShowcase() {
    if (!active) return
    const cosmosTitle = document.getElementById('cosmos-title')
    const cosmosSubtitle = document.querySelector('.cosmos-subtitle')
    const cosmosKicker = document.querySelector('.cosmos-kicker')
    const cosmosFilters = document.getElementById('cosmos-filters')
    const cosmosGrid = document.getElementById('cosmos-grid')

    if (cosmosKicker) cosmosKicker.textContent = 'Reconciliation Capabilities · 2026'
    if (cosmosTitle) cosmosTitle.textContent = '企业财务对账能力矩阵'
    if (cosmosSubtitle) {
      cosmosSubtitle.textContent =
        '从原始银行流水、报销发票台账到异常清单与调账交付，全流程以分位整数精确核算。'
    }
    cosmosFilters?.classList.add('hidden')

    if (cosmosGrid && !cosmosGrid.querySelector('.finance-sf-showcase-grid')) {
      const wrap = makeEl('div', 'finance-sf-showcase-grid')
      const cases = [
        {
          badge: '多表自动勾稽',
          title: '2026年12月华东运营中心月度对账',
          desc: '自动识别银行流水与报销发票双语表头，完成三轮流水—票据配对，实时汇总借贷差额。',
          metrics: '18 笔流水 · 17 笔发票 · ¥156,191.30',
        },
        {
          badge: '五类规则审校',
          title: '重复报销、税率与无票支出核验',
          desc: '自动拦截重复发票号、6%/13% 税率异常、流水发票金额差额、缺失凭证与跨期整笔风险。',
          metrics: '6 项异常精准标红 · 0 误差分位核算',
        },
        {
          badge: '精装修暂存联动',
          title: '表格行级标核与审计级工作簿导出',
          desc: '勾选异常行静默暂存至工作台，不消耗对话次数；随时一键导出 4 表 .xlsx 与安全 .csv。',
          metrics: '4 表 OpenXML .xlsx · UTF-8 BOM .csv',
        },
      ]
      for (const c of cases) {
        const card = makeEl('article', 'finance-sf-case-card')
        card.append(
          makeEl('span', 'finance-sf-case-badge', c.badge),
          makeEl('h3', 'finance-sf-case-title', c.title),
          makeEl('p', 'finance-sf-case-desc', c.desc),
          makeEl('div', 'finance-sf-case-metrics', c.metrics),
        )
        wrap.appendChild(card)
      }
      cosmosGrid.replaceChildren(wrap)
    }
  }

  function ensureLayer1Dropzone() {
    const heroHeader = document.querySelector('#layer-storefront .sf-hero-header')
    if (!heroHeader) return
    if (document.getElementById('finance-sf-dropzone')) return

    const zone = makeEl('div', 'finance-sf-dropzone')
    zone.id = 'finance-sf-dropzone'

    const copy = makeEl('div', 'finance-sf-drop-copy')
    copy.append(
      makeEl('span', 'finance-sf-drop-title', '选择银行流水或报销表开始对账'),
      makeEl(
        'span',
        'finance-sf-drop-sub',
        '支持拖入或选择 .xlsx / .xls / .csv（UTF-8 与 GBK 自动识别），自动建单并展开对账工作表',
      ),
    )

    const fileInput = document.createElement('input')
    fileInput.type = 'file'
    fileInput.id = 'finance-sf-file-input'
    fileInput.accept = '.csv,.xlsx,.xls'
    fileInput.multiple = true
    fileInput.hidden = true

    const uploadBtn = makeEl('button', 'finance-sf-upload-btn', '选择本地表格')
    uploadBtn.type = 'button'
    uploadBtn.id = 'btn-finance-sf-upload'
    uploadBtn.addEventListener('click', () => fileInput.click())

    zone.append(copy, fileInput, uploadBtn)
    heroHeader.appendChild(zone)
    attachDropzoneHandlers(zone, fileInput, triggerFilesUpload)
  }

  function ensureLayer1StarterControls(info) {
    const actions = document.querySelector('#layer-storefront .sf-hero-actions')
    const heroBtn = document.getElementById('btn-hero-start')
    if (!actions || !heroBtn) return

    if (heroBtn.dataset.financeClickBound !== 'true') {
      heroBtn.dataset.financeClickBound = 'true'
      heroBtn.addEventListener(
        'click',
        (e) => {
          if (!active) return
          if (heroBtn.dataset.financeStarter === 'true') {
            e.preventDefault()
            e.stopImmediatePropagation()
            void triggerStarterLoad()
          }
        },
        true,
      )
    }

    let secondaryStarterBtn = document.getElementById('btn-finance-starter')
    const isReturning = Boolean(info?.isReturningUser && info?.latestProject)

    if (!isReturning) {
      heroBtn.textContent = launching ? '正在载入对账样例…' : '载入月度对账样例'
      heroBtn.dataset.financeStarter = 'true'
      heroBtn.dataset.entryMode = 'finance_starter'
      delete heroBtn.dataset.resumeProjectId
      if (secondaryStarterBtn) {
        secondaryStarterBtn.classList.add('hidden')
      }
    } else {
      delete heroBtn.dataset.financeStarter
      if (!secondaryStarterBtn) {
        secondaryStarterBtn = makeEl('button', 'sf-btn-secondary', '载入月度对账样例')
        secondaryStarterBtn.type = 'button'
        secondaryStarterBtn.id = 'btn-finance-starter'
        secondaryStarterBtn.addEventListener('click', () => void triggerStarterLoad())
        const casesBtn = document.getElementById('btn-hero-cases')
        if (casesBtn && casesBtn.parentNode === actions) {
          actions.insertBefore(secondaryStarterBtn, casesBtn)
        } else {
          actions.appendChild(secondaryStarterBtn)
        }
      }
      secondaryStarterBtn.classList.remove('hidden')
      secondaryStarterBtn.textContent = launching ? '正在载入对账样例…' : '载入月度对账样例'
    }
  }

  function applyLayer1Copy() {
    if (!active) return

    const brandEl = document.querySelector('a.sf-brand')
    const brandName = document.querySelector('.sf-brand-name')
    const brandWordmark = document.querySelector('.sf-brand-wordmark')
    const navLink = document.querySelector('.sf-nav-link')
    if (brandEl) brandEl.setAttribute('aria-label', '序章 · 企业财务对账空间 首页')
    if (brandName) brandName.textContent = '序章'
    if (brandWordmark) brandWordmark.textContent = '企业财务对账空间'
    if (navLink) navLink.textContent = '对账能力'

    const metaDesc = document.querySelector('meta[name="description"]')
    if (metaDesc) {
      metaDesc.setAttribute(
        'content',
        '序章 · 企业财务对账空间：4 位专业财务 Agent 实时协同，完成银行流水与报销发票逐分核对、异常规则审校与审计级工作簿归档。',
      )
    }

    const eyebrow = document.querySelector('.sf-eyebrow-copy')
    if (eyebrow) {
      eyebrow.textContent = '4 位专业财务顾问实时协同 · 逐分核对 · 审计级调账'
    }

    const heroTitle = document.getElementById('sf-hero-title')
    if (heroTitle) {
      heroTitle.replaceChildren(
        document.createTextNode('银行流水与报销发票，'),
        document.createElement('br'),
        document.createTextNode('逐分核对，一眼看清差异'),
      )
    }

    const casesBtn = document.getElementById('btn-hero-cases')
    if (casesBtn) {
      casesBtn.textContent = '查看对账能力说明 ↓'
    }

    const stageEl = document.getElementById('hero-teamwork-stage')
    if (stageEl) {
      stageEl.setAttribute('aria-label', '序章 · 企业财务对账空间，四位专业财务 Agent 实时协同')
    }

    const stagePill = document.querySelector('.h3d-studio-pill span:last-child')
    if (stagePill) stagePill.textContent = '专属财务对账环境 · 多专员实时协同'

    const roleLabels = FINANCE_BEATS.map((b) => b.role)
    document.querySelectorAll('.h3d-role-tag').forEach((node, idx) => {
      if (roleLabels[idx]) node.textContent = roleLabels[idx]
    })
    document.querySelectorAll('.h3d-fallback-agents span').forEach((node, idx) => {
      if (roleLabels[idx]) node.textContent = roleLabels[idx]
    })

    const stepsNav = document.getElementById('tw-steps')
    if (stepsNav) stepsNav.setAttribute('aria-label', '企业财务对账流程')

    const stepLabels = ['流水接入', '自动勾稽', '异常核验', '调账归档']
    document.querySelectorAll('#tw-steps .h3d-step-label').forEach((node, idx) => {
      if (stepLabels[idx]) node.textContent = stepLabels[idx]
    })

    const fallbackStrong = document.querySelector('.h3d-fallback strong')
    const fallbackP = document.querySelector('.h3d-fallback p')
    if (fallbackStrong) fallbackStrong.textContent = '专属企业财务与报销对账空间'
    if (fallbackP) fallbackP.textContent = '流水勾稽、异常复核、调账分录与工作簿导出，协同有序。'

    const syncStageBeatCopy = () => {
      if (!active || !stageEl) return
      const beatIdx = Math.max(0, Math.min(FINANCE_BEATS.length - 1, Number(stageEl.dataset.beat || 0) || 0))
      const data = FINANCE_BEATS[beatIdx]
      const bTag = stageEl.querySelector('.h3d-bubble-tag')
      const bText = stageEl.querySelector('.h3d-bubble-text')
      const sr = stageEl.querySelector('.h3d-sr')
      if (bTag && bTag.textContent !== data.tag) bTag.textContent = data.tag
      if (bText && bText.textContent !== data.text) bText.textContent = data.text
      const srExpected = `${data.tag}：${data.text}`
      if (sr && sr.textContent !== srExpected) sr.textContent = srExpected
    }

    syncStageBeatCopy()
    if (stageEl && !stageObserver && typeof MutationObserver === 'function') {
      stageObserver = new MutationObserver(() => {
        syncStageBeatCopy()
      })
      stageObserver.observe(stageEl, {
        attributes: true,
        attributeFilter: ['data-beat'],
        childList: true,
        subtree: true,
        characterData: true,
      })
    }

    const backBtn = document.getElementById('btn-back-storefront')
    if (backBtn) {
      backBtn.setAttribute('aria-label', '返回对账工作台')
      backBtn.title = '返回对账工作台'
      const lbl = backBtn.querySelector('.back-storefront-label')
      if (lbl) lbl.textContent = '对账工作台'
    }

    const openCanvasBtn = document.getElementById('btn-open-canvas')
    if (openCanvasBtn) {
      openCanvasBtn.setAttribute('aria-label', '对账工作台')
      openCanvasBtn.title = '对账工作台'
      const fullLbl = openCanvasBtn.querySelector('.pill-label-full')
      const compactLbl = openCanvasBtn.querySelector('.pill-label-compact')
      if (fullLbl) fullLbl.textContent = '对账工作台'
      if (compactLbl) compactLbl.textContent = '对账工作台'
    }

    const quickSub = document.querySelector('#view-quick-upload .quick-upload-head p')
    const quickTitleInput = document.getElementById('quick-title-input')
    const quickNotesInput = document.getElementById('quick-notes-input')
    const quickFilesPreview = document.getElementById('quick-files-preview')
    if (quickSub) {
      quickSub.textContent = '上传银行流水与报销发票台账（.xlsx / .csv）后，系统将立即建单并展开对账工作台。'
    }
    if (quickTitleInput) {
      quickTitleInput.placeholder = '例如：2026年12月华东运营中心月度对账'
    }
    if (quickNotesInput) {
      quickNotesInput.placeholder = '例如：重点核查无票支出、6%/13% 税率异常与跨期付款'
    }
    if (quickFilesPreview) {
      quickFilesPreview.textContent = '支持 .xlsx、.xls、.csv、PDF 等常见财务格式'
    }

    const footerNote = document.querySelector('.sf-footer-note')
    const footerLegal = document.querySelector('.sf-footer-legal')
    const footerCta = document.querySelector('.sf-footer-cta')
    if (footerNote) footerNote.textContent = '企业财务对账空间 · 专属独立工作环境 · 逐分精确核算'
    if (footerLegal) footerLegal.textContent = '© 2026 序章 · 样例数据已脱敏处理，仅用于演示对账工作台能力'
    if (footerCta) footerCta.textContent = '开始新的月度对账 →'

    ensureLayer1Dropzone()
    renderFinanceShowcase()

    const cosmosGrid = document.getElementById('cosmos-grid')
    if (cosmosGrid && !gridObserver && typeof MutationObserver === 'function') {
      gridObserver = new MutationObserver(() => {
        if (active && !cosmosGrid.querySelector('.finance-sf-showcase-grid')) {
          renderFinanceShowcase()
        }
      })
      gridObserver.observe(cosmosGrid, { childList: true })
    }
  }

  function applyDefinition(definition) {
    active = definition?.canvasPluginId === 'sheet'
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('recipe-sheet', active)
    }
    if (!active) return
    applyLayer1Copy()
    ensureLayer1StarterControls(lastReturningInfo)
  }

  function adaptWorkroomChrome({ project, studioStatus } = {}) {
    if (!active) return
    const mapStageText = (text) =>
      String(text || '')
        .replace(/成稿待验收/g, '待复核')
        .replace(/已完成交付/g, '已归档')
        .replace(/待完善/g, '待核对')
    const phaseEl = document.getElementById('workroom-phase-text')
    if (phaseEl && phaseEl.textContent) {
      phaseEl.textContent = mapStageText(phaseEl.textContent)
    }
    const stripTitle = document.querySelector('#studio-status-strip .studio-strip-title')
    if (stripTitle && stripTitle.textContent) {
      stripTitle.textContent = mapStageText(stripTitle.textContent)
    }
    const stripBtn = document.getElementById('btn-open-studio-drawer')
    if (stripBtn && project && studioStatus?.state === 'running') {
      stripBtn.textContent = '项目空间 · 共享空间'
    }
    const quotaBanner = document.getElementById('quota-banner')
    if (quotaBanner && quotaBanner.dataset.state === 'blocked') {
      const qText = quotaBanner.querySelector('.quota-banner-text')
      if (qText && qText.textContent?.includes('个人月限额已达上限')) {
        const titleEl = qText.querySelector('.quota-banner-title')
        const titleCopy = titleEl ? titleEl.textContent : '个人月限额已达上限'
        const newTitle = document.createElement('span')
        newTitle.className = 'quota-banner-title'
        newTitle.textContent = titleCopy
        qText.replaceChildren(
          newTitle,
          document.createTextNode('已暂停 AI 处理（不影响同事，结果导出仍可用），可联系管理员申请提额。'),
        )
      }
    }
  }

  function adaptDrawerDom({ project, studioStatus, usageSummary } = {}) {
    if (!active) return
    const drawerBody = document.getElementById('studio-drawer-body')
    if (drawerBody) {
      const folderMap = {
        deliverables: '对账结果',
        inputs: '来源文件',
        working: '核对草稿',
      }
      for (const [folderId, label] of Object.entries(folderMap)) {
        const lblEl = drawerBody.querySelector(
          `.drawer-folder-group[data-folder-id="${folderId}"] .drawer-folder-label`,
        )
        if (lblEl) lblEl.textContent = label
      }

      drawerBody.querySelectorAll('.drawer-finder-row').forEach((row) => {
        const fname = row.querySelector('.drawer-finder-name')?.textContent?.trim().toLowerCase() || ''
        const badge = row.querySelector('.space-file-type-tag')
        if (badge && badge.textContent === 'TBL') {
          if (fname.endsWith('.xlsx') || fname.endsWith('.xls')) {
            badge.textContent = 'XLSX'
          } else if (fname.endsWith('.csv')) {
            badge.textContent = 'CSV'
          }
        }
        const nameLine = row.querySelector('.drawer-finder-name-line')
        if (nameLine && !nameLine.querySelector('.space-explorer-file-tag') && !row.classList.contains('is-uploading')) {
          const verTag = document.createElement('span')
          verTag.className = 'space-explorer-file-tag'
          verTag.textContent = 'v1'
          nameLine.appendChild(verTag)
        }
      })

      const stageDetails = drawerBody.querySelector('.drawer-stage-details')
      if (stageDetails) {
        const isRunning = studioStatus?.state === 'running'
        const isDone = project?.status === 'completed'
        if (!isRunning && !isDone) {
          stageDetails.classList.add('hidden')
        } else {
          stageDetails.classList.remove('hidden')
        }
      }
    }

    const quotaSection = document.getElementById('studio-quota-section')
    if (quotaSection) {
      const meterTitle = quotaSection.querySelector('.quota-meter-title')
      if (meterTitle && (meterTitle.textContent === '项目算力用量' || meterTitle.textContent?.includes('算力'))) {
        meterTitle.textContent = meterTitle.textContent === '项目算力用量'
          ? '本月额度使用情况'
          : meterTitle.textContent.replace(/算力/g, '额度')
      }
      const meterVal = quotaSection.querySelector('.quota-meter-value')
      if (meterVal && meterVal.textContent) {
        const cleaned = meterVal.textContent.replace(/\s*算力/g, ' 额度')
        meterVal.textContent = cleaned.startsWith('已用') ? cleaned : `已用 ${cleaned}`
      }
      const meterCaption = quotaSection.querySelector('.quota-meter-caption')
      if (meterCaption && meterCaption.textContent) {
        if (
          meterCaption.textContent.includes('包含算力充裕') &&
          usageSummary &&
          Number(usageSummary.effectiveIncludedTokens || usageSummary.includedTokens || 0) > 0
        ) {
          const inc = Number(usageSummary.effectiveIncludedTokens || usageSummary.includedTokens || 0)
          const used = Number(usageSummary.billableTokens || 0)
          const rem = Math.max(0, inc - used)
          const fmt = (n) => (n >= 10_000 ? `${Math.round(n / 10_000)} 万` : `${n.toLocaleString('zh-CN')}`)
          meterCaption.textContent = `额度充足，剩余 ${fmt(rem)} 额度。`
        } else {
          meterCaption.textContent = meterCaption.textContent
            .replace(/包含算力充裕/g, '额度充足')
            .replace(/算力/g, '额度')
        }
      }
    }
  }

  function syncReturningView(info) {
    lastReturningInfo = info || null
    if (!active) return
    applyLayer1Copy()
    ensureLayer1StarterControls(info)
  }

  function renderWelcomeView() {
    if (!active) return false

    const gallery = document.querySelector('#view-welcome .welcome-template-gallery')
    const emptyQueueEl = document.getElementById('welcome-empty-queue')
    const filtersEl = document.getElementById('wtg-filters')
    const gridEl = document.getElementById('wtg-grid')
    if (!gallery) return false

    gallery.classList.remove('hidden')
    emptyQueueEl?.classList.add('hidden')
    if (filtersEl) {
      filtersEl.classList.add('hidden')
      filtersEl.replaceChildren()
    }
    if (gridEl) {
      gridEl.classList.add('hidden')
      gridEl.replaceChildren()
    }

    const kickerSpan = gallery.querySelector('.wtg-kicker span:last-child')
    const heading = gallery.querySelector('.wtg-heading')
    const subtitle = document.getElementById('welcome-copy')
    if (kickerSpan) kickerSpan.textContent = '财务对账工作台 · 即时核验'
    if (heading) heading.textContent = '载入月度对账样例，或拖入财务表格'
    if (subtitle) {
      subtitle.textContent =
        '右侧立即展开多表对账画布与 5 项资金汇总指标，零对话消耗勾选异常行标核后再一并交由团队处理。'
    }

    let panel = document.getElementById('finance-welcome-panel')
    if (!panel) {
      panel = makeEl('div', 'finance-welcome-panel')
      panel.id = 'finance-welcome-panel'

      const starterCard = makeEl('div', 'finance-welcome-starter-card')
      starterCard.append(
        makeEl('span', 'finance-welcome-starter-kicker', '月度对账样例 · 华东运营中心 2026-12'),
        makeEl('h3', 'finance-welcome-starter-title', '2026年12月华东运营中心月度资金与报销对账'),
        makeEl(
          'p',
          'finance-welcome-starter-desc',
          '包含 18 笔银行支出流水与 17 笔报销发票记录（12 笔已平账 + 重复发票、6%/13% 税率异常、金额差额、缺失凭证与跨期整笔等 6 项异常），打开即核对。',
        ),
      )

      const starterActions = makeEl('div', 'finance-welcome-starter-actions')
      const starterBtn = makeEl('button', 'btn btn-primary btn-touch', '载入月度对账样例')
      starterBtn.type = 'button'
      starterBtn.id = 'btn-finance-welcome-starter'
      starterBtn.addEventListener('click', () => void triggerStarterLoad())
      starterActions.appendChild(starterBtn)
      starterCard.appendChild(starterActions)

      const dropzone = makeEl('div', 'finance-welcome-dropzone')
      dropzone.id = 'finance-welcome-dropzone'

      const dropCopy = makeEl('div', 'finance-sf-drop-copy')
      dropCopy.append(
        makeEl('span', 'finance-sf-drop-title', '拖入银行流水 / 报销表开始对账'),
        makeEl('span', 'finance-sf-drop-sub', '支持 .xlsx / .xls / .csv，支持同时拖入银行流水与发票台账配对'),
      )

      const fileInput = document.createElement('input')
      fileInput.type = 'file'
      fileInput.id = 'finance-welcome-file-input'
      fileInput.accept = '.csv,.xlsx,.xls'
      fileInput.multiple = true
      fileInput.hidden = true

      const pickBtn = makeEl('button', 'finance-sf-upload-btn', '选择 .csv / .xlsx 文件')
      pickBtn.type = 'button'
      pickBtn.id = 'btn-finance-welcome-upload'
      pickBtn.addEventListener('click', () => fileInput.click())

      dropzone.append(dropCopy, fileInput, pickBtn)
      attachDropzoneHandlers(dropzone, fileInput, triggerFilesUpload)

      panel.append(starterCard, dropzone)
      if (gridEl && gridEl.parentNode === gallery) {
        gridEl.after(panel)
      } else {
        gallery.appendChild(panel)
      }
    }

    const blankBtn = document.getElementById('btn-welcome-blank')
    if (blankBtn) {
      blankBtn.textContent = '直接在下方输入对账说明，从零开始'
    }

    return true
  }

  function destroy() {
    gridObserver?.disconnect()
    gridObserver = null
    stageObserver?.disconnect()
    stageObserver = null
  }

  return {
    isActive: () => active,
    applyDefinition,
    syncReturningView,
    renderWelcomeView,
    adaptWorkroomChrome,
    adaptDrawerDom,
    destroy,
  }
}

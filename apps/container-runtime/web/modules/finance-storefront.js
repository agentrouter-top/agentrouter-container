// Recipe-scoped declarative Storefront & Layer 2 Welcome Preset for `finance-copilot-v1` (`canvasPluginId === 'sheet'`).
// Pure declarative manifest + thin compatibility adapter delegating 100% of rendering & state to `web/kit/storefront-engine.js`.

import {
  createStorefrontEngine,
  matchesStorefrontPreset,
  registerStorefrontPreset,
} from '../kit/storefront-engine.js'

export const FINANCE_STOREFRONT_MANIFEST = {
  id: 'finance-copilot-v1',
  version: '1.0.0',
  themeVariant: {
    id: 'ledger-teal',
    accentColor: '#0f766e',
    bodyClass: 'recipe-sheet',
    surfaceStyle: 'ledger',
  },
  brand: {
    name: '序章',
    wordmark: '企业财务对账空间',
    ariaLabel: '序章 · 企业财务对账空间 首页',
    metaDescription:
      '序章 · 企业财务对账空间：4 位专业财务 Agent 实时协同，完成银行流水与报销发票逐分核对、异常规则审校与审计级工作簿归档。',
    navAnchorLabel: '对账能力',
    backLabel: '对账工作台',
    openCanvasLabel: '对账工作台',
  },
  hero: {
    eyebrow: '4 位专业财务顾问实时协同 · 逐分核对 · 审计级调账',
    titleLines: ['银行流水与报销发票，', '逐分核对，一眼看清差异'],
    stageAriaLabel: '序章 · 企业财务对账空间，四位专业财务 Agent 实时协同',
    stagePill: '专属财务对账环境 · 多专员实时协同',
    fallbackTitle: '专属企业财务与报销对账空间',
    fallbackDescription: '流水勾稽、异常复核、调账分录与工作簿导出，协同有序。',
    enable3DStage: false,
  },
  valueProps: [
    {
      id: 'finance-vp-match',
      badge: '多表自动勾稽',
      title: '银行流水与发票三轮自动配对',
      description: '自动识别银行流水与报销发票双语表头，以分位整数精确核算借贷差额。',
      metric: '0 误差分位整数核算',
    },
    {
      id: 'finance-vp-rules',
      badge: '五类规则审校',
      title: '重复报销、税率与无票支出自动拦截',
      description: '精准标红重复发票号、6%/13% 税率异常、金额差额、缺失凭证与跨期风险。',
      metric: '5 类审计规则全自动覆盖',
    },
    {
      id: 'finance-vp-export',
      badge: '审计级归档',
      title: '表格行级标核与 4 表工作簿导出',
      description: '静默勾选异常行暂存至工作台，零对话消耗；一键导出 OpenXML .xlsx 与安全 .csv。',
      metric: '4 表 .xlsx · UTF-8 BOM .csv',
    },
  ],
  workflowSteps: {
    ariaLabel: '企业财务对账流程',
    steps: [
      { id: 'ingest', index: '01', label: '流水接入', description: '接入银行流水与报销发票台账' },
      { id: 'reconcile', index: '02', label: '自动勾稽', description: '三轮分位精度流水票据自动配对' },
      { id: 'verify', index: '03', label: '异常核验', description: '核查重复报销、税率异常与无票支出' },
      { id: 'archive', index: '04', label: '调账归档', description: '生成调账分录与审计级工作簿导出' },
    ],
    beats: [
      {
        role: '对账主控',
        tag: '对账主控',
        text: '已接入 18 笔银行流水与 17 笔发票台账，12 笔已自动平账',
        tone: 'verified',
      },
      {
        role: '票据合规审校',
        tag: '票据合规审校 · 拦截异常',
        text: '第 13 笔无票支出 ¥18,500.00 待补充专票，另检出重复报销 ¥3,240.00',
        tone: 'reject',
      },
      {
        role: '资金流水核验',
        tag: '资金流水核验 · 差额追踪',
        text: '正在核验银行实付 ¥11,800 与发票 ¥11,200 间 +¥600.00 差额及跨期笔数…',
        tone: 'indigo',
      },
      {
        role: '财务报告编审',
        tag: '财务报告编审 · 归档就绪',
        text: '调账分录与 4 表审计级工作簿已生成，可随时导出 .xlsx ✓',
        tone: 'writing',
      },
    ],
  },
  showcaseCards: {
    mode: 'matrix',
    kicker: 'Reconciliation Capabilities · 2026',
    title: '企业财务对账能力矩阵',
    subtitle: '从原始银行流水、报销发票台账到异常清单与调账交付，全流程以分位整数精确核算。',
    hideFilters: true,
    preserveOnGridMutation: true,
    matrixGridClass: 'finance-sf-showcase-grid',
    matrixCardClass: 'finance-sf-case-card',
    matrixBadgeClass: 'finance-sf-case-badge',
    matrixTitleClass: 'finance-sf-case-title',
    matrixDescClass: 'finance-sf-case-desc',
    matrixMetricsClass: 'finance-sf-case-metrics',
    items: [
      {
        id: 'finance-cap-match',
        badge: '多表自动勾稽',
        title: '2026年12月华东运营中心月度对账',
        description:
          '自动识别银行流水与报销发票双语表头，完成三轮流水—票据配对，实时汇总借贷差额。',
        metrics: '18 笔流水 · 17 笔发票 · ¥156,191.30',
      },
      {
        id: 'finance-cap-rules',
        badge: '五类规则审校',
        title: '重复报销、税率与无票支出核验',
        description:
          '自动拦截重复发票号、6%/13% 税率异常、流水发票金额差额、缺失凭证与跨期整笔风险。',
        metrics: '6 项异常精准标红 · 0 误差分位核算',
      },
      {
        id: 'finance-cap-export',
        badge: '精装修暂存联动',
        title: '表格行级标核与审计级工作簿导出',
        description:
          '勾选异常行静默暂存至工作台，不消耗对话次数；随时一键导出 4 表 .xlsx 与安全 .csv。',
        metrics: '4 表 OpenXML .xlsx · UTF-8 BOM .csv',
      },
    ],
  },
  ctaActions: {
    heroStart: '载入月度对账样例',
    heroStartBusy: '正在载入对账样例…',
    heroCases: '查看对账能力说明 ↓',
    footerBrand: '序章',
    footerNote: '企业财务对账空间 · 专属独立工作环境 · 逐分精确核算',
    footerLegal: '© 2026 序章 · 样例数据已脱敏处理，仅用于演示对账工作台能力',
    footerCta: '开始新的月度对账 →',
  },
  entryModes: {
    storefrontEnabled: true,
    allowBlankProject: false,
    primaryHeroMode: 'starter',
    starter: {
      buttonId: 'btn-finance-starter',
      buttonLabel: '载入月度对账样例',
      buttonBusyLabel: '正在载入对账样例…',
      entryMode: 'finance_starter',
      heroDatasetFlag: 'financeStarter',
      clickBoundDatasetFlag: 'financeClickBound',
    },
    dropzone: {
      id: 'finance-sf-dropzone',
      inputId: 'finance-sf-file-input',
      buttonId: 'btn-finance-sf-upload',
      className: 'finance-sf-dropzone',
      copyClassName: 'finance-sf-drop-copy',
      titleClassName: 'finance-sf-drop-title',
      subClassName: 'finance-sf-drop-sub',
      buttonClassName: 'finance-sf-upload-btn',
      title: '选择银行流水或报销表开始对账',
      subtitle: '支持拖入或选择 .xlsx / .xls / .csv（UTF-8 与 GBK 自动识别），自动建单并展开对账工作表',
      buttonLabel: '选择本地表格',
      acceptExtensions: ['.csv', '.xlsx', '.xls'],
      multiple: true,
      invalidFileToast: '仅支持 .csv、.xlsx 或 .xls 格式的流水或报销表格',
      partialIgnoredToast: '已自动忽略非表格文件，仅上传 .csv / .xlsx / .xls 表格',
      boundDatasetKey: 'financeBound',
    },
    welcomePanel: {
      id: 'finance-welcome-panel',
      className: 'finance-welcome-panel',
      kicker: '财务对账工作台 · 即时核验',
      heading: '载入月度对账样例，或拖入财务表格',
      subtitle:
        '右侧立即展开多表对账画布与 5 项资金汇总指标，零对话消耗勾选异常行标核后再一并交由团队处理。',
      blankButtonLabel: '直接在下方输入对账说明，从零开始',
      starterCard: {
        className: 'finance-welcome-starter-card',
        kickerClassName: 'finance-welcome-starter-kicker',
        titleClassName: 'finance-welcome-starter-title',
        descClassName: 'finance-welcome-starter-desc',
        actionsClassName: 'finance-welcome-starter-actions',
        kicker: '月度对账样例 · 华东运营中心 2026-12',
        title: '2026年12月华东运营中心月度资金与报销对账',
        description:
          '包含 18 笔银行支出流水与 17 笔报销发票记录（12 笔已平账 + 重复发票、6%/13% 税率异常、金额差额、缺失凭证与跨期整笔等 6 项异常），打开即核对。',
        buttonId: 'btn-finance-welcome-starter',
        buttonLabel: '载入月度对账样例',
        buttonClassName: 'btn btn-primary btn-touch',
      },
      dropzone: {
        id: 'finance-welcome-dropzone',
        inputId: 'finance-welcome-file-input',
        buttonId: 'btn-finance-welcome-upload',
        className: 'finance-welcome-dropzone',
        copyClassName: 'finance-sf-drop-copy',
        titleClassName: 'finance-sf-drop-title',
        subClassName: 'finance-sf-drop-sub',
        buttonClassName: 'finance-sf-upload-btn',
        title: '拖入银行流水 / 报销表开始对账',
        subtitle: '支持 .xlsx / .xls / .csv，支持同时拖入银行流水与发票台账配对',
        buttonLabel: '选择 .csv / .xlsx 文件',
        acceptExtensions: ['.csv', '.xlsx', '.xls'],
        multiple: true,
        invalidFileToast: '仅支持 .csv、.xlsx 或 .xls 格式的流水或报销表格',
        partialIgnoredToast: '已自动忽略非表格文件，仅上传 .csv / .xlsx / .xls 表格',
        boundDatasetKey: 'financeBound',
      },
    },
    quickUpload: {
      subtitle: '上传银行流水与报销发票台账（.xlsx / .csv）后，系统将立即建单并展开对账工作台。',
      titlePlaceholder: '例如：2026年12月华东运营中心月度对账',
      notesPlaceholder: '例如：重点核查无票支出、6%/13% 税率异常与跨期付款',
      filesPreview: '支持 .xlsx、.xls、.csv、PDF 等常见财务格式',
    },
    workroomChrome: {
      stageTextReplacements: [
        { pattern: /成稿待验收/g, replacement: '待复核' },
        { pattern: /已完成交付/g, replacement: '已归档' },
        { pattern: /待完善/g, replacement: '待核对' },
      ],
      runningDrawerButtonLabel: '项目空间 · 共享空间',
      blockedQuota: {
        matchSubstring: '个人月限额已达上限',
        defaultTitle: '个人月限额已达上限',
        message: '已暂停 AI 处理（不影响同事，结果导出仍可用），可联系管理员申请提额。',
      },
    },
    drawer: {
      folderLabels: {
        deliverables: '对账结果',
        inputs: '来源文件',
        working: '核对草稿',
      },
      fileBadgeOverrides: [
        { fromBadge: 'TBL', extensions: ['.xlsx', '.xls'], toBadge: 'XLSX' },
        { fromBadge: 'TBL', extensions: ['.csv'], toBadge: 'CSV' },
      ],
      defaultVersionTag: 'v1',
      hideStageDetailsWhenIdle: true,
      quotaTerms: {
        projectTitleFrom: '项目算力用量',
        projectTitleTo: '本月额度使用情况',
        termFrom: '算力',
        termTo: '额度',
        valuePrefix: '已用',
        abundantFrom: '包含算力充裕',
        abundantTo: '额度充足',
        remainingTemplate: '额度充足，剩余 {remaining} 额度。',
      },
    },
  },
}

const FINANCE_PRESET_DESCRIPTOR = registerStorefrontPreset('finance-copilot-v1', {
  priority: 20,
  match: {
    recipeIds: ['finance-copilot-v1'],
    canvasPluginIds: ['sheet'],
    recipeFamilies: ['finance_reconciliation'],
  },
  manifest: FINANCE_STOREFRONT_MANIFEST,
})

export function createFinanceStorefrontAdapter({
  onLoadStarter,
  onUploadFiles,
  onShowToast,
} = {}) {
  const engine = createStorefrontEngine({
    manifest: FINANCE_STOREFRONT_MANIFEST,
    bindShellEvents: false,
    callbacks: {
      onLoadStarter,
      onUploadFiles,
      onShowToast,
    },
  })

  // Start inactive until `applyDefinition` matches a sheet-based definition
  engine.applyDefinition(null, { presetMatcher: () => false })

  function applyDefinition(definition) {
    engine.applyDefinition(definition, {
      presetMatcher: (def) => matchesStorefrontPreset(FINANCE_PRESET_DESCRIPTOR, def) && def?.canvasPluginId === 'sheet',
      manifestOverride: FINANCE_STOREFRONT_MANIFEST,
    })
  }

  return {
    isActive: () => engine.isActive(),
    applyDefinition,
    syncReturningView: (info) => engine.syncReturningView(info),
    renderWelcomeView: () => engine.renderWelcomeView(),
    adaptWorkroomChrome: (args) => engine.adaptWorkroomChrome(args),
    adaptDrawerDom: (args) => engine.adaptDrawerDom(args),
    destroy: () => engine.destroy(),
  }
}

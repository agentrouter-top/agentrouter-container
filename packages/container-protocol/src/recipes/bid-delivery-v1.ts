// Example Consumer App Manifest #1 (Product 2: 文书工作外包站 — 标书交付配方).
// Lives strictly outside Product 1 (Platform Base: 业务容器资源站) core schemas.
// Pure declarative ContainerDefinition data — zero domain logic exists inside container-protocol core.
// Notice `model_compute` is intentionally disabled so a local BYO Agent pays 0 credits for cloud inference.
import { ContainerDefinitionSchema, type ContainerDefinition } from '../catalog.ts'

export const BID_DELIVERY_RECIPE_V1: ContainerDefinition = ContainerDefinitionSchema.parse({
  id: 'bid-delivery-v1',
  version: '1.0.0',
  name: '标书智能交付空间',
  description:
    '以声明式业务容器驱动的招投标文件解析、澄清确认、大纲锁价、成稿交付与企业资质知识库沉淀工作台。',
  branding: {
    title: '标书智能交付空间',
    subtitle: '上传招标文件，自动拆解评分点与废标项，按节点确认交付',
    accentColor: '#9E472A',
    locale: 'zh-CN',
    welcomeCopy: '上传招标文件并挂载您的企业资质库，AI 专员将在几分钟内输出评分结构与风险清单。',
  },
  primitives: [
    {
      id: 'frontdoor',
      enabled: true,
      tier: 'starter',
      config: {
        locale: 'zh-CN',
        allowSelfSignup: true,
      },
    },
    {
      id: 'sandbox_storage',
      enabled: true,
      tier: 'standard',
      config: {
        maxFileBytes: 104_857_600,
        vaultEnabled: true,
      },
    },
    {
      id: 'collab_channel',
      enabled: true,
      tier: 'standard',
      config: {
        defaultLeaseTtlSeconds: 300,
      },
    },
    {
      id: 'billing_credits',
      enabled: true,
      tier: 'standard',
      config: {
        holdOnApprovalGate: true,
        settleOnDeliverablePublish: true,
      },
    },
    {
      id: 'model_compute',
      enabled: false,
      tier: 'payg',
      config: {},
    },
  ],
  intake: {
    fields: [
      {
        id: 'project_code',
        label: '招标项目编号',
        type: 'text',
        required: false,
        placeholder: '例如：ZFCG-2026-0812',
      },
      {
        id: 'bid_deadline',
        label: '开标 / 截标时间',
        type: 'date',
        required: true,
      },
      {
        id: 'bid_category',
        label: '项目类型',
        type: 'select',
        required: true,
        options: [
          { value: 'software', label: '软件与信息化系统' },
          { value: 'engineering', label: '工程建设与集成' },
          { value: 'service', label: '咨询与运营服务' },
          { value: 'procurement', label: '货物与设备采购' },
        ],
      },
      {
        id: 'budget_band',
        label: '项目预算区间',
        type: 'select',
        required: false,
        options: [
          { value: 'under_500k', label: '50万以下' },
          { value: '500k_3m', label: '50万 - 300万' },
          { value: '3m_10m', label: '300万 - 1000万' },
          { value: 'over_10m', label: '1000万以上' },
        ],
      },
      {
        id: 'special_notes',
        label: '重点关注与补充说明',
        type: 'textarea',
        required: false,
        placeholder: '例如：联合体投标要求、重点竞品优势、偏离项说明等',
      },
      {
        id: 'tender_files',
        label: '招标文件与附件',
        type: 'file_upload',
        required: true,
        acceptExtensions: ['.pdf', '.docx', '.doc', '.xlsx', '.zip'],
        maxFiles: 20,
      },
    ],
    vaultMount: {
      enabled: true,
      profileType: 'company_bid_vault',
      label: '企业资质与业绩库',
      required: false,
    },
  },
  stages: [
    { id: 'intake', label: '文件接收', description: '接收招标文件并挂载企业资质库' },
    { id: 'analysis', label: '标书拆解', description: '识别废标条款、评分权重与资质缺口' },
    { id: 'clarification', label: '信息澄清', description: '收集补充报价策略与缺失材料' },
    { id: 'outline_approval', label: '大纲与积分确认', description: '确认目录大纲与积分预冻结' },
    { id: 'drafting', label: '全稿编制', description: '编制商务标、技术标与偏离响应表' },
    { id: 'delivery', label: '成稿交付', description: '发布可下载成稿包并完成积分结算' },
    { id: 'vault_capture', label: '知识库沉淀', description: '将新整理业绩与资质一键回写企业库' },
  ],
  annotationPresets: [
    { id: 'rewrite', label: '需重写', intent: 'revise', tone: 'accent', requiresComment: false },
    { id: 'verify_fact', label: '数据待核', intent: 'verify', tone: 'warn', requiresComment: false },
    { id: 'risk_flag', label: '废标/偏离风险', intent: 'flag_risk', tone: 'danger', requiresComment: false },
    { id: 'need_evidence', label: '补佐证材料', intent: 'clarify', tone: 'neutral', requiresComment: false },
    { id: 'confirm_ok', label: '确认无误', intent: 'approve', tone: 'success', requiresComment: false },
  ],
  vaultSchema: {
    profileType: 'company_bid_vault',
    profileLabel: '企业投标资料库',
    categories: [
      {
        id: 'company_profile',
        label: '企业基础信息',
        description: '营业执照、法定代表人、开户行、财务摘要等',
        hasExpiration: false,
        suggestedFields: ['legalName', 'creditCode', 'registeredCapital', 'address'],
      },
      {
        id: 'qualification',
        label: '资质证书',
        description: 'ISO、CMMI、安防/施工/等保等认证证书',
        hasExpiration: true,
        suggestedFields: ['certName', 'certNo', 'issuer', 'validUntil'],
      },
      {
        id: 'case_study',
        label: '同类业绩案例',
        description: '历史中标合同金额、客户行业、验收证明',
        hasExpiration: false,
        suggestedFields: ['projectName', 'client', 'contractAmountCny', 'signedDate'],
      },
      {
        id: 'key_personnel',
        label: '核心项目人员',
        description: '项目经理、技术负责人简历、社保证明与职称证书',
        hasExpiration: true,
        suggestedFields: ['name', 'role', 'certifications', 'yearsExperience'],
      },
    ],
  },
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    holdOnApprovalGate: true,
    settleOnDeliverablePublish: true,
    starterGrantCredits: 5000,
    outcomeFees: {
      analysisCredits: 0,
      initialDraftCredits: 29900,
      includedFreeRevisions: 2,
      revisionRequestCredits: 5000,
      finalAcceptanceCredits: 0,
      currency: 'CNY',
      creditsPerYuan: 100,
    },
    usageQuota: {
      enabled: true,
      includedTokensPerProject: 800_000,
      warnAtPercent: 80,
      overageMode: 'metered_overage',
      hardCapTokensPerProject: 3_000_000,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      minCreditsToContinue: 100,
      cacheReadWeightBps: 1000,
      outputWeightBps: 10_000,
      waiveFlatRevisionFeeInOverage: true,
    },
    tiers: [
      {
        id: 'standard_bid',
        label: '标准技术标 + 商务响应包',
        credits: 29900,
        summary: '含评分点逐条响应表、技术方案成稿与偏离自检清单（¥299）',
      },
      {
        id: 'complex_bid',
        label: '大型复杂项目全套标书',
        credits: 59900,
        summary: '含多子系统架构图、实施方案、SLA 与全量评分响应矩阵（¥599）',
      },
    ],
  },
  bridgePolicy: {
    leaseTtlSeconds: 300,
    heartbeatIntervalSeconds: 60,
    maxFileBytes: 104_857_600,
    allowedFileExtensions: ['.pdf', '.docx', '.doc', '.xlsx', '.pptx', '.md', '.txt', '.zip', '.png', '.jpg'],
  },
  metadata: {
    recipeFamily: 'document_delivery',
    recipeIndex: 1,
  },
})

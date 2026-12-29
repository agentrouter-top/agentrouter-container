// Consumer App Manifest #4 (小工坊 — Multi-Target DevOps Studio: Web/H5 + WeChat Mini-Program + WeChat Mini-Game + Customer-Server Ops).
// Pure declarative five-tuple ContainerDefinition data: Event + Space + Canvas + Gate + Executor.
// Preserves `id: 'miniprogram-devops-v1'` & `metadata.recipeFamily: 'miniprogram_devops'` for 100% live compatibility.
// Zero platform ICP/hosting: customer brings AppID, domain & server; read-only inspect anytime,
// mutating release/server ops strictly require human approval gate + explicit rollback plan.
import { ContainerDefinitionSchema, type ContainerDefinition } from '../catalog.ts'

const MINIPROGRAM_DEVOPS_ALLOWED_EXTS = [
  '.html',
  '.css',
  '.wxml',
  '.wxss',
  '.js',
  '.ts',
  '.vue',
  '.tsx',
  '.json',
  '.md',
  '.txt',
  '.png',
  '.jpg',
  '.svg',
  '.yml',
  '.yaml',
  '.sh',
  '.conf',
  '.log',
]

export const MINIPROGRAM_DEVOPS_RECIPE_V1: ContainerDefinition = ContainerDefinitionSchema.parse({
  id: 'miniprogram-devops-v1',
  version: '1.1.0',
  name: '小工坊 · 应用研发与运维工作台',
  description:
    '面向网页/H5、微信小程序、微信小游戏研发与客户自有服务器运维的 AI 协同工作台：支持单项目多端需求渐进对齐、代码编写、多端实时预览（Web/H5 链接与体验版二维码）、只读健康巡检与人工审批放行的受控发布回滚。',
  branding: {
    title: '小工坊 · 应用研发与运维工作台',
    subtitle: '网页 · 小程序 · 小游戏 AI 协同研发 · 多端实时预览 · 审批放行服务器运维',
    accentColor: '#0f766e',
    locale: 'zh-CN',
    welcomeCopy:
      '欢迎来到小工坊。本工作台提供网页/H5、微信小程序、微信小游戏 AI 协同研发与受控运维辅助（不代办备案与主机托管，由您自有 AppID、域名与服务器承接）。只读巡检随时可用，代码上传与服务器变更均须人工确认放行；如遇工具或界面缺口，助手会通过内置反馈通道直接同步研发团队迭代。',
  },
  eventCatalog: {
    intakeEnabled: true,
    acceptedPatterns: ['miniprogram.*', 'web.preview.*', 'server.ops.*', 'user.feedback'],
    coalesceByDedupeKey: true,
    cooldownSeconds: 300,
    defaultOwnerSubject: 'customer',
    defaultWorkflowMode: 'direct',
    autoOpenPrimaryArtifact: true,
    signalEventTypes: [
      'miniprogram.preview.ready.v1',
      'web.preview.ready.v1',
      'server.ops.health.v1',
      'user.feedback',
    ],
  },
  spacePolicy: {
    workspaceAccess: 'subject_only',
    enabledAreas: ['inputs', 'working', 'deliverables'],
    sharedSpaceEnabled: true,
    defaultDrawerTab: 'project',
    probeEvidenceArea: 'inputs',
    decisionArtifactArea: 'deliverables',
    maxFileBytes: 104_857_600,
    allowedFileExtensions: MINIPROGRAM_DEVOPS_ALLOWED_EXTS,
  },
  canvasPluginId: 'ops-canvas',
  canvasPolicy: {
    storefrontEnabled: false,
    autoOpenOnDesktop: true,
    defaultViewMode: 'split',
    primaryArtifactExtensions: ['.ops.json', '.json', '.png', '.md'],
    primaryArtifactFilenames: ['ops-decision.json', 'ops-status.ops.json'],
  },
  gatePolicy: {
    delegationLevel: 'approval_always',
    allowedDelegationLevels: ['approval_always'],
    requireHumanApproval: true,
    requireReasonOnReject: false,
    zeroSecretIsolation: true,
    callbackProtocol: 'none',
    whitelistedRules: [],
  },
  agentProfile: {
    coordinatorLabel: '小工坊总控',
    teamHeadline: '小工坊专属研发与运维团队 · 多端架构、全栈研发、服务器只读巡检、发布安全把关',
    qaLoopEnabled: true,
    cliStreamProfile: { tier: 'L1' },
    specialists: [
      {
        id: 'mp_architect',
        label: '全端应用架构师',
        shortRole: '架构',
        description:
          '负责需求渐进对齐，确定目标形态组合（网页/H5、微信小程序、微信小游戏、后端/API，支持单项目多端共存）与工程骨架设计。',
        tone: 'verified',
        responsibilities: ['多端目标形态渐进对齐与范围确认', 'Web/小程序/小游戏与接口目录架构设计', '多端预览与运维总览看板更新'],
        canChallenge: false,
      },
      {
        id: 'mp_frontend_dev',
        label: '多端研发工程师',
        shortRole: '研发',
        description:
          '编写网页/H5（HTML/Vite/Next）、微信小程序（原生 WXML/uni-app/Taro）与微信小游戏代码，输出 Web 预览链接与体验版二维码。',
        tone: 'writing',
        responsibilities: ['多端页面、交互与玩法逻辑开发', '构建打包、Web 预览链接与二维码生成', '根据验真反馈快速迭代'],
        canChallenge: false,
      },
      {
        id: 'server_ops_inspector',
        label: '服务器巡检工程师',
        shortRole: '巡检',
        description:
          '对客户自有 Web 静态/反代与后端 API 服务器执行只读健康巡检与日志排查，核查磁盘、内存、容器、TLS 证书与接口健康。',
        tone: 'indigo',
        responsibilities: ['只读主机、反代与服务状态巡检', '脱敏日志排查与根因定位', '刷新服务器健康卡片状态'],
        canChallenge: false,
      },
      {
        id: 'release_safety_reviewer',
        label: '发布安全把关官',
        shortRole: '把关',
        description:
          '审查 Web 发布、小程序/小游戏提审上传、变更影响面、密钥隔离与强制回滚方案，缺回滚预案或密钥泄露风险一律打回。',
        tone: 'reject',
        responsibilities: ['变更影响面与回滚方案审核', '密钥零落盘合规核验', '高风险发布拦截打回'],
        canChallenge: true,
      },
    ],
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
        holdOnApprovalGate: false,
        settleOnDeliverablePublish: false,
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
        id: 'app_name',
        label: '项目名称',
        type: 'text',
        required: false,
        placeholder: '例如：江南文旅官网 + 导览小程序 / 互动小游戏',
      },
      {
        id: 'target_mix',
        label: '目标形态组合',
        type: 'text',
        required: false,
        placeholder: '网页/H5、微信小程序、微信小游戏、后端/API（支持单项目多端共存）',
      },
      {
        id: 'framework',
        label: '技术栈与框架偏好',
        type: 'text',
        required: false,
        placeholder: 'Vite/React/Vue · 原生 WXML/uni-app/Taro · 微信小游戏（可先留空对齐）',
      },
      {
        id: 'server_note',
        label: '服务器与域名概况（勿填密码或密钥）',
        type: 'textarea',
        required: false,
        placeholder: '例如：自有 ECS + Nginx/Docker 部署静态站点与后端接口，仅说明服务名即可',
      },
    ],
    vaultMount: {
      enabled: true,
      profileType: 'miniprogram_ops_vault',
      label: '小工坊规范与运维手册库',
      required: false,
    },
  },
  stages: [
    { id: 'align', label: '需求对齐', description: '渐进明确目标形态组合（网页/H5、小程序、小游戏、后端/API）与上线范围' },
    { id: 'develop', label: '代码研发', description: '编写多端应用页面、互动逻辑、后端接口与构建脚本' },
    { id: 'preview', label: '多端预览', description: '生成 Web/H5 预览链接与小程序/小游戏体验版二维码并在画布实时查看' },
    { id: 'inspect', label: '只读巡检', description: '只读核查客户服务器资源、反代、容器、证书与健康接口' },
    { id: 'release', label: '审批发布', description: '人工确认版本与回滚预案后受控执行并留存审计回执' },
  ],
  annotationPresets: [
    { id: 'verify_ui', label: '预览待复核', intent: 'verify', tone: 'warn', requiresComment: false },
    { id: 'flag_risk', label: '发布风险', intent: 'flag_risk', tone: 'danger', requiresComment: false },
    { id: 'revise_code', label: '需调整交互', intent: 'revise', tone: 'accent', requiresComment: false },
    { id: 'need_logs', label: '补巡检日志', intent: 'clarify', tone: 'neutral', requiresComment: false },
    { id: 'approve_release', label: '核验可放行', intent: 'approve', tone: 'success', requiresComment: false },
  ],
  vaultSchema: {
    profileType: 'miniprogram_ops_vault',
    profileLabel: '小工坊应用与运维规范库',
    categories: [
      {
        id: 'brand_and_ui',
        label: '品牌视觉与多端交互规范',
        description: '配色口径、导航结构、网页/小程序/小游戏交互规范与文案标准',
        hasExpiration: false,
        suggestedFields: ['brandName', 'primaryColor', 'targetMix', 'framework'],
      },
      {
        id: 'server_topology',
        label: '服务器拓扑（仅非敏感元数据）',
        description: '主机别名、静态站点/反代与后端服务单元名、健康检查路径与维护窗口（严禁记录密码与私钥）',
        hasExpiration: false,
        suggestedFields: ['hostAlias', 'serviceName', 'healthUrl', 'maintenanceWindow'],
      },
      {
        id: 'release_rollback',
        label: '发布与回滚手册',
        description: '多端发布前检查清单、灰度步骤与一键回滚核验要点',
        hasExpiration: false,
        suggestedFields: ['versionRule', 'preCheck', 'rollbackStep', 'approvalOwner'],
      },
    ],
  },
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    billingMode: 'payg',
    holdOnApprovalGate: false,
    settleOnDeliverablePublish: false,
    starterGrantCredits: 5000,
    allowOrganizationBilling: true,
    tiers: [],
  },
  bridgePolicy: {
    leaseTtlSeconds: 300,
    heartbeatIntervalSeconds: 60,
    maxFileBytes: 104_857_600,
    allowedFileExtensions: MINIPROGRAM_DEVOPS_ALLOWED_EXTS,
  },
  workModes: [
    { id: 'align-iterate', title: '对齐迭代', subtitle: '边聊边定架构蓝图与模块边界，小步验证持续交付', skillName: 'align-iterate', defaultCollabMode: 'teamwork', costTier: 'standard', isDefault: true },
    { id: 'multi-prototype-race', title: '多原型视觉赛马', subtitle: '先并行产出多版可交互视觉原型，选定后再接后端', skillName: 'multi-prototype-race', defaultCollabMode: 'swarm', costTier: 'intensive' },
    { id: 'red-blue-release-audit', title: '红蓝上线审计', subtitle: '独立安全/黑盒审计 + 修复清零 P0/P1 + 上线审批', skillName: 'red-blue-release-audit', defaultCollabMode: 'swarm', costTier: 'intensive' },
    { id: 'readonly-ops-diagnose', title: '只读诊断与审批运维', subtitle: '先只读排查定位根因，任何变更/重启前发审批卡', skillName: 'readonly-ops-diagnose', defaultCollabMode: 'teamwork', costTier: 'light', policyHint: 'readonly_first' },
  ],
  metadata: {
    recipeFamily: 'miniprogram_devops',
    brandName: '小工坊',
    targetModes: ['web', 'miniProgram', 'miniGame', 'server_ops'],
    recipeIndex: 4,
  },
})

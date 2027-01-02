// Universal Chinese Personal & Team AI Workspace Recipe (`general-workspace-v1`).
// Pure declarative ContainerDefinition data — zero bidding/tender framing, configurable brand title,
// and strictly retaining a compatible superset of `bid-delivery-v1` annotationPresets so legacy
// projects continue accepting annotations with zero 400 regressions.
import { ContainerDefinitionSchema, type ContainerDefinition } from '../catalog.ts'

export const GENERAL_WORKSPACE_ALLOWED_EXTS = [
  '.md',
  '.txt',
  '.pdf',
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.csv',
  '.pptx',
  '.json',
  '.yaml',
  '.yml',
  '.html',
  '.css',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.zip',
] as const

export interface GeneralWorkspaceBrandOverrides {
  title?: string
  subtitle?: string
  accentColor?: string
  welcomeCopy?: string
  name?: string
}

export function createGeneralWorkspaceRecipe(
  overrides: GeneralWorkspaceBrandOverrides = {},
): ContainerDefinition {
  const brandTitle = overrides.title?.trim() || 'AgentStudio'
  const brandSubtitle =
    overrides.subtitle?.trim() ||
    '你的全能 AI 协同工作空间 · 原型应用、效率工具、深度分析与专业方案一站落地'
  const accentColor = overrides.accentColor?.trim() || '#2563eb'
  const welcomeCopy =
    overrides.welcomeCopy?.trim() ||
    '说说你想做的事，或直接拖入参考资料。无论是互动小游戏、Web 应用、数据处理工具，还是研究方案与高管汇报，AI 团队都能与你协作交付。'
  const containerName = overrides.name?.trim() || `${brandTitle} · 通用 AI 协同工作空间`

  return ContainerDefinitionSchema.parse({
    id: 'general-workspace-v1',
    version: '1.0.0',
    name: containerName,
    description:
      '面向个人创作者与团队的通用 AI 协同工作空间：支持互动原型与小游戏开发、Web 应用与效率工具构建、多维数据分析、结构化文档与高管汇报交付，以及可复用个人知识资产沉淀。',
    branding: {
      title: brandTitle,
      subtitle: brandSubtitle,
      accentColor,
      locale: 'zh-CN',
      welcomeCopy,
    },
    eventCatalog: {
      intakeEnabled: false,
      acceptedPatterns: [],
      coalesceByDedupeKey: true,
      cooldownSeconds: 300,
      defaultOwnerSubject: 'customer',
      defaultWorkflowMode: 'direct',
      autoOpenPrimaryArtifact: true,
      signalEventTypes: [],
    },
    spacePolicy: {
      workspaceAccess: 'subject_only',
      enabledAreas: ['inputs', 'working', 'deliverables'],
      sharedSpaceEnabled: true,
      defaultDrawerTab: 'project',
      probeEvidenceArea: 'inputs',
      decisionArtifactArea: 'deliverables',
      maxFileBytes: 104_857_600,
      allowedFileExtensions: [...GENERAL_WORKSPACE_ALLOWED_EXTS],
    },
    canvasPluginId: 'doc-canvas',
    canvasPolicy: {
      storefrontEnabled: true,
      autoOpenOnDesktop: true,
      defaultViewMode: 'split',
      primaryArtifactExtensions: ['.md', '.html', '.docx', '.xlsx', '.pptx', '.pdf', '.json'],
      primaryArtifactFilenames: [],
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
      coordinatorLabel: '总控顾问',
      teamHeadline: '全能多专才 AI 协同团队 · 需求架构、创作与研发、独立质检、成果统筹交付',
      qaLoopEnabled: true,
      cliStreamProfile: { tier: 'L1' },
      specialists: [
        {
          id: 'planner',
          label: '需求与架构师',
          shortRole: '架构',
          description:
            '梳理杂乱输入资料与核心目标，拆解结构化需求、交互蓝图或分析框架，识别关键约束与可复用知识资产。',
          tone: 'indigo',
          responsibilities: [
            '零整理投料自动归类与清单梳理',
            '目标拆解与模块化结构设计',
            '约束边界、数据口径与关键风险识别',
            '可复用样式、模板与素材提炼',
          ],
          canChallenge: false,
        },
        {
          id: 'builder',
          label: '创作与研发专才',
          shortRole: '制作',
          description:
            '负责互动原型与 Web 应用实现、数据清洗工具、结构化方案文档、图表与汇报材料的编制及批注精修。',
          tone: 'writing',
          responsibilities: [
            '原型应用、脚本与小游戏研发',
            '深度报告、演示文稿与数据表编制',
            '批注定向精修与质检问题修复',
          ],
          canChallenge: false,
        },
        {
          id: 'reviewer',
          label: '独立质检官',
          shortRole: '质检',
          description:
            '对照原始目标与事实数据独立审查功能、逻辑与口径一致性，发现实质缺陷时明确打回并复检放行。',
          tone: 'reject',
          responsibilities: [
            '事实与数值口径一致性核验',
            '交互边界、兼容性与安全检查',
            '实质缺陷打回与复检放行',
          ],
          canChallenge: true,
        },
        {
          id: 'delivery_lead',
          label: '交付统筹',
          shortRole: '统筹',
          description:
            '统筹多专才并行波次、冲突裁决与全量合稿定稿，交付清晰可用的成果包并沉淀团队知识资产。',
          tone: 'verified',
          responsibilities: [
            '需求分诊与多专才并行协同',
            '跨模块成果合稿与一致性收敛',
            '版本发布、验收整理与资产沉淀',
          ],
          canChallenge: false,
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
          id: 'goal',
          label: '任务目标',
          type: 'textarea',
          required: false,
          placeholder: '简述你想完成的作品、应用、工具或方案主题',
        },
        {
          id: 'target_audience',
          label: '使用对象 / 受众',
          type: 'text',
          required: false,
          placeholder: '例如：个人玩家、产品团队、管理层汇报或外部客户',
        },
        {
          id: 'deadline',
          label: '期望完成时间',
          type: 'date',
          required: false,
        },
        {
          id: 'reference_files',
          label: '参考资料与素材',
          type: 'file_upload',
          required: false,
          acceptExtensions: ['.md', '.txt', '.pdf', '.docx', '.xlsx', '.csv', '.pptx', '.json', '.zip', '.png', '.jpg'],
          maxFiles: 20,
        },
      ],
      vaultMount: {
        enabled: true,
        profileType: 'personal_workspace_vault',
        label: '个人与团队知识资产库',
        required: false,
      },
    },
    stages: [
      { id: 'intake', label: '需求与资料整理', description: '梳理核心目标、参考资料与关键约束条件' },
      { id: 'plan', label: '结构与方向确认', description: '明确架构蓝图、视觉或内容方向并达成共识' },
      { id: 'build', label: '协作制作与迭代', description: '并行推进原型研发、工具编写或内容成稿' },
      { id: 'review', label: '独立质检复核', description: '核验数据口径、交互体验与关键边界条件' },
      { id: 'deliver', label: '成果交付与沉淀', description: '发布可用成品并将高频资产沉淀至知识库' },
    ],
    // Compatible superset of `bid-delivery-v1` preset IDs (`rewrite`, `verify_fact`, `risk_flag`,
    // `need_evidence`, `confirm_ok`) + universal presets (`revise`, `clarify`) with clean non-bidding labels.
    annotationPresets: [
      { id: 'rewrite', label: '需重写', intent: 'revise', tone: 'accent', requiresComment: false },
      { id: 'revise', label: '建议优化', intent: 'revise', tone: 'accent', requiresComment: false },
      { id: 'verify_fact', label: '数据待核', intent: 'verify', tone: 'warn', requiresComment: false },
      { id: 'risk_flag', label: '风险提示', intent: 'flag_risk', tone: 'danger', requiresComment: false },
      { id: 'need_evidence', label: '补充依据', intent: 'clarify', tone: 'neutral', requiresComment: false },
      { id: 'clarify', label: '待澄清', intent: 'clarify', tone: 'neutral', requiresComment: false },
      { id: 'confirm_ok', label: '确认无误', intent: 'approve', tone: 'success', requiresComment: false },
    ],
    vaultSchema: {
      profileType: 'personal_workspace_vault',
      profileLabel: '个人与团队知识资产库',
      categories: [
        {
          id: 'brand_identity',
          label: '品牌与视觉规范',
          description: '品牌口径、配色体系、视觉风格与常用文案标准',
          hasExpiration: false,
          suggestedFields: ['brandName', 'tone', 'primaryColor', 'audience'],
        },
        {
          id: 'reference_materials',
          label: '参考案例与领域资料',
          description: '历史项目案例、产品介绍、指标定义与常用背景材料',
          hasExpiration: false,
          suggestedFields: ['title', 'domain', 'highlights', 'source'],
        },
        {
          id: 'reusable_templates',
          label: '可复用模板与脚手架',
          description: '高频文档骨架、页面组件风格、图表脚本与分析模板',
          hasExpiration: false,
          suggestedFields: ['templateName', 'useCase', 'format', 'notes'],
        },
        {
          id: 'data_and_facts',
          label: '核心事实与数据口径',
          description: '组织简介、团队履历、关键数据与经核验的事实条目',
          hasExpiration: true,
          suggestedFields: ['factTitle', 'metricValue', 'owner', 'validUntil'],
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
      tiers: [],
    },
    bridgePolicy: {
      leaseTtlSeconds: 300,
      heartbeatIntervalSeconds: 60,
      maxFileBytes: 104_857_600,
      allowedFileExtensions: [...GENERAL_WORKSPACE_ALLOWED_EXTS],
    },
    metadata: {
      recipeFamily: 'general_workspace',
      brandName: brandTitle,
      recipeIndex: 5,
      compatibleAnnotationRecipes: ['bid-delivery-v1'],
      agentPulse: {
        enabled: true,
        presetPacks: [
          {
            packId: 'general-workspace-v1-pack',
            version: '1.0.0',
            enabled: true,
            description: 'Declarative post-delivery check-in and project deadline situational cues',
            cueRules: [
              {
                ruleId: 'workspace_post_delivery_24h',
                enabled: true,
                matchTopic: 'project.milestone.delivered',
                cueKind: 'workspace.post_delivery_checkin',
                delayMinutes: 1440,
                wakeupPolicy: 'when_idle',
                respectQuietHours: true,
                onQuotaGate: 'downgrade_passive',
                skipIfProjectTerminal: true,
                note: 'Deliverable {{version}} was published 24h ago; check if follow-up iteration is helpful.',
                factAllowlist: ['version', 'revisionNumber', 'fileCount'],
              },
            ],
            scheduledRules: [
              {
                ruleId: 'workspace_deadline_intake_cue',
                enabled: true,
                kind: 'intake_deadline',
                cueKind: 'workspace.deadline_approaching',
                timeOfDay: '09:00',
                timezone: 'Asia/Shanghai',
                leadHours: [48, 24],
                intakeDateFields: ['deadline', 'bid_deadline', 'submissionDeadline'],
                wakeupPolicy: 'when_idle',
                respectQuietHours: true,
                onQuotaGate: 'downgrade_passive',
                targetSelector: 'all_active_projects',
                note: 'Project target deadline {{deadlineIso}} is {{hoursRemaining}}h away.',
              },
            ],
          },
        ],
      },
    },
  })
}

export const GENERAL_WORKSPACE_RECIPE_V1: ContainerDefinition = createGeneralWorkspaceRecipe()

// Example Consumer App Manifest #2 (内部供给运维审批台 — Supply Ops Approval Workbench).
// Pure declarative five-tuple ContainerDefinition data: Event + Space + Canvas + Gate + Executor.
// Zero domain logic in container-protocol/container-runtime core; `billing_credits` & `model_compute` disabled.
import { ContainerDefinitionSchema, type ContainerDefinition } from '../catalog.ts'

export const SUPPLY_OPS_RECIPE_V1: ContainerDefinition = ContainerDefinitionSchema.parse({
  id: 'supply-ops-v1',
  version: '1.0.0',
  name: '内部供给运维审批台',
  description:
    '以声明式五元组业务容器驱动的异常探针信号合单、候选商家实测对比、路由 Diff 审查与人类审批门禁工作台。',
  branding: {
    title: '供给运维审批台',
    subtitle: '异常探针信号合单取证 · 候选商家实测对比 · 审批常开安全执行',
    accentColor: '#2563eb',
    locale: 'zh-CN',
    welcomeCopy: '外部探针信号将自动验签并按 dedupe_key 合单建单，多专才完成取证验真后由人工审批门禁放行。',
  },
  eventCatalog: {
    intakeEnabled: true,
    acceptedPatterns: [
      'supply.channel.*',
      'billing.zero_cache_spike.v1',
      'project.telemetry.*',
      'operator.webhook_test.v1',
    ],
    coalesceByDedupeKey: true,
    cooldownSeconds: 300,
    defaultOwnerSubject: 'ops_operator',
    defaultWorkflowMode: 'direct',
    autoOpenPrimaryArtifact: true,
    signalEventTypes: [
      'supply.channel.degraded.v1',
      'supply.channel.recovered.v1',
      'billing.zero_cache_spike.v1',
    ],
  },
  spacePolicy: {
    workspaceAccess: 'operator_shared',
    enabledAreas: ['inputs', 'working', 'deliverables'],
    sharedSpaceEnabled: true,
    defaultDrawerTab: 'project',
    probeEvidenceArea: 'inputs',
    decisionArtifactArea: 'deliverables',
    maxFileBytes: 52_428_800,
    allowedFileExtensions: ['.json', '.md', '.csv', '.txt', '.log', '.png'],
  },
  canvasPluginId: 'ops-canvas',
  canvasPolicy: {
    storefrontEnabled: false,
    autoOpenOnDesktop: true,
    defaultViewMode: 'split',
    primaryArtifactExtensions: ['.ops.json', '.json', '.md'],
    primaryArtifactFilenames: ['ops-decision.json'],
  },
  gatePolicy: {
    delegationLevel: 'approval_always',
    allowedDelegationLevels: ['shadow', 'approval_always', 'single_rule_whitelist'],
    requireHumanApproval: true,
    requireReasonOnReject: false,
    zeroSecretIsolation: true,
    callbackProtocol: 'store_operator',
    whitelistedRules: [],
  },
  agentProfile: {
    coordinatorLabel: '运维交付总控',
    teamHeadline: '供给运维多专才协同工作室 · 日志取证、商家探针验真、成本风险核算、运维交付总控',
    qaLoopEnabled: true,
    cliStreamProfile: { tier: 'L2' },
    specialists: [
      {
        id: 'log_forensics',
        label: '日志取证员',
        shortRole: '取证',
        description: '解析上游探针日志、归因尾帧缺失/假流式/系统提示词丢失/缓存骤降证据与时间线。',
        tone: 'indigo',
        responsibilities: ['探针信号取证', '合单时间线归纳', '异常根因定位'],
        canChallenge: false,
      },
      {
        id: 'probe_verifier',
        label: '商家探针验真员',
        shortRole: '验真',
        description: '对候选供给渠道执行两轮实测探针，核验真缓存率、首字与吐字速度、提示词与尾帧完整性。',
        tone: 'writing',
        responsibilities: ['两轮实测真缓存%核验', '尾帧与提示词完整性验真', '候选渠道横向对比'],
        canChallenge: false,
      },
      {
        id: 'cost_risk_auditor',
        label: '成本与风险核算员',
        shortRole: '核算',
        description: '核算进价、高峰与闲时毛利及切换影响面，发现毛利倒挂或风险缺口时打回重算。',
        tone: 'reject',
        responsibilities: ['高峰/闲时毛利核算', '切换影响面与回滚核验', '风险质检打回'],
        canChallenge: true,
      },
      {
        id: 'ops_delivery_lead',
        label: '运维交付总控',
        shortRole: '总控',
        description: '汇总多专才证据与候选对比矩阵，生成路由 Diff、回滚预案及待人工确认的审批门禁卡。',
        tone: 'verified',
        responsibilities: ['工单分诊派单', '生成路由 Diff 与回滚方案', '提交审批门禁并跟踪回执'],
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
        allowSelfSignup: false,
      },
    },
    {
      id: 'sandbox_storage',
      enabled: true,
      tier: 'standard',
      config: {
        maxFileBytes: 52_428_800,
        vaultEnabled: false,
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
      enabled: false,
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
    fields: [],
    vaultMount: {
      enabled: false,
      profileType: 'ops_runbook',
      label: '运维知识库',
      required: false,
    },
  },
  stages: [
    { id: 'signal_intake', label: '信号合单', description: '外部探针事件验签接入与同源合单建单' },
    { id: 'forensics_verify', label: '取证验真', description: '日志取证、候选商家探针实测与毛利风险核算' },
    { id: 'human_approval', label: '审批门禁', description: '人类审核对比表、路由 Diff 与回滚预案后放行' },
    { id: 'callback_receipt', label: '回执审计', description: '零密钥安全回调受审计执行端并回写回执状态' },
  ],
  annotationPresets: [
    { id: 'reprobe', label: '需复测探针', intent: 'verify', tone: 'warn', requiresComment: false },
    { id: 'risk_flag', label: '毛利/风险存疑', intent: 'flag_risk', tone: 'danger', requiresComment: false },
    { id: 'need_evidence', label: '补原始日志', intent: 'clarify', tone: 'neutral', requiresComment: false },
    { id: 'revise_diff', label: '调整路由 Diff', intent: 'revise', tone: 'accent', requiresComment: false },
    { id: 'confirm_ok', label: '核验无误', intent: 'approve', tone: 'success', requiresComment: false },
  ],
  bridgePolicy: {
    leaseTtlSeconds: 300,
    heartbeatIntervalSeconds: 60,
    maxFileBytes: 52_428_800,
    allowedFileExtensions: ['.json', '.md', '.csv', '.txt', '.log', '.png'],
  },
  metadata: {
    recipeFamily: 'supply_ops',
    recipeIndex: 2,
  },
})

import type { Pool, PoolClient } from 'pg'
import type {
  EntitlementDefinition,
  EntitlementMap,
  FeatureUpgradeTarget,
  MonthlyPlanDefinition,
  PlanCatalogEntry,
  PlanEntitlementValue,
  PlanKind,
  PlanLaneQuotaPolicyPatch,
  PlanScope,
  PlanSnapshot,
  PoolResetPolicy,
  ResolvedEntitlements,
  SubjectEntitlementOverrides,
} from '@agentrouter-top/container-protocol'
import type { PlanOverlayMetadata } from '../plan-catalog-repo.ts'

export type RawMonthlyPlanOverlay = PlanOverlayMetadata

export interface NormalizedMonthlyPlan extends MonthlyPlanDefinition {
  entitlements: EntitlementMap
  featureHighlights: string[]
  tierOrder?: number
  scope?: PlanScope
  planKind?: PlanKind
  resetPolicy?: PoolResetPolicy
  poolPoints?: number
  workerPoolCapPoints?: number | null
  billingCycleDays?: number | null
  priceFen?: number | null
  laneQuotaPolicy?: PlanLaneQuotaPolicyPatch
  visibleOnPricingPage?: boolean
}

export interface RuntimeEntitlementsConfig {
  plans: NormalizedMonthlyPlan[]
  planCatalog: PlanCatalogEntry[]
  definitions: EntitlementDefinition[]
  defaultEntitlements: EntitlementMap
  envOverrides: EntitlementMap
  /** Server-private per-subject overrides (VIP / trial). NEVER exposed in public endpoints. */
  subjectOverrides: SubjectEntitlementOverrides
}

export interface ResolvedAccountEntitlementsSnapshot extends ResolvedEntitlements {
  /** Additive ergonomic alias for `upgradePathByFeature` used by HTTP & UI consumers. */
  upgradeTargets: Record<string, FeatureUpgradeTarget>
}

export interface ActivePlanOverrideInput {
  planId: string
  planLabel: string
  tierOrder?: number
  entitlementsSnapshot?: EntitlementMap | null
}

export interface ActivePlanRecord {
  planId: string
  planLabel: string
  planSnapshot: PlanSnapshot | null
}

export type ActivePlanResolver = (input: {
  subject: string
  isGuest?: boolean
  isExplicitOperator?: boolean
  billingAccountId?: string | null
  queryable?: Pool | PoolClient
}) => Promise<ActivePlanOverrideInput | null | undefined>

export interface DeclarativeRecipeEntitlementPreset {
  definitions: EntitlementDefinition[]
  defaultEntitlements: EntitlementMap
}

export const BASELINE_ENTITLEMENT_DEFINITIONS: readonly EntitlementDefinition[] = [
  {
    key: 'maxActiveProjects',
    kind: 'limit',
    label: '并行活跃工程数',
    description: '同一账号同时保持活跃状态的工程上限（0 表示不限）',
    defaultValue: 0,
    unit: '个',
  },
  {
    key: 'collaborationModes',
    kind: 'enum_set',
    label: 'AI 协作模式',
    description: '可用的多专才协作编排模式',
    defaultValue: ['teamwork'],
    valueLabels: {
      single: '单顾问对话',
      teamwork: '标准协同',
      swarm: '专家团作战',
    },
  },
  {
    key: 'liveTeamBoard',
    kind: 'boolean',
    label: '实时团队看板',
    description: '实时查看专才间交接、质检与协作动态',
    defaultValue: false,
  },
  {
    key: 'meetingCaptureEnabled',
    kind: 'boolean',
    label: '会议录音与转写',
    description: '启用现场会议分段录音与音频导入转写能力',
    defaultValue: true,
  },
  {
    key: 'meetingCaptureMaxMinutes',
    kind: 'limit',
    label: '单场会议转写时长上限',
    description: '单场会议允许录音与转写的最大时长（分钟，0 表示不限）',
    defaultValue: 0,
    unit: '分钟',
  },
  {
    key: 'wechatChannelsLimit',
    kind: 'limit',
    label: '微信助手渠道数',
    description: '同一账号可同时绑定的微信助手渠道上限（0 表示不限）',
    defaultValue: 0,
    unit: '个',
  },
  {
    key: 'peerAgentContactsLimit',
    kind: 'limit',
    label: '跨项目协同联系人上限',
    description: '同一账号可建立的跨项目 Agent 协作连线数量上限（0 表示不限）',
    defaultValue: 0,
    unit: '条',
  },
]

export const BASELINE_DEFAULT_ENTITLEMENTS: EntitlementMap = {
  maxActiveProjects: 0,
  collaborationModes: ['teamwork'],
  liveTeamBoard: false,
  meetingCaptureEnabled: true,
  meetingCaptureMaxMinutes: 0,
  wechatChannelsLimit: 0,
  peerAgentContactsLimit: 0,
}

/**
 * Optional declarative per-recipe entitlement presets extending baseline defaults.
 * Keeps recipe capabilities strictly as declarative data rather than engine hardcoding.
 * Developers can override any key or add brand-new custom keys via env/plan JSON config.
 */
export const RECIPE_ENTITLEMENT_PRESETS: Readonly<
  Record<string, DeclarativeRecipeEntitlementPreset>
> = {
  'bid-delivery-v1': {
    definitions: [...BASELINE_ENTITLEMENT_DEFINITIONS],
    defaultEntitlements: {
      ...BASELINE_DEFAULT_ENTITLEMENTS,
    },
  },
}

export function cloneValue(value: PlanEntitlementValue): PlanEntitlementValue {
  return Array.isArray(value) ? [...value] : value
}

export function cloneMap(map: EntitlementMap): EntitlementMap {
  const out: EntitlementMap = {}
  for (const [key, value] of Object.entries(map)) {
    out[key] = cloneValue(value)
  }
  return out
}

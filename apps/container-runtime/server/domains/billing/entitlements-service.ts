// Server Runtime Plan Entitlements & Feature-Gate Service.
// Composes the generic `@agentrouter-top/container-protocol` entitlements engine with
// runtime env configuration, active billing account / subscription lookup, operator exemption,
// and server-private per-subject overrides (VIP / trial accounts).
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  EntitlementDefinitionSchema,
  EntitlementMapSchema,
  RuntimeEntitlementsSummarySchema,
  SubjectEntitlementOverridesSchema,
  evaluateEntitlement,
  normalizePlanEntitlements,
  resolveAccountEntitlements,
  type ContainerDefinition,
  type EntitlementDefinition,
  type EntitlementEvaluationDecision,
  type EntitlementMap,
  type FeatureUpgradeTarget,
  type LaneQuotaPolicy,
  type MonthlyPlanDefinition,
  type PlanCatalogEntry,
  type PlanEntitlementValue,
  type PlanKind,
  type PlanLaneQuotaPolicyPatch,
  type PlanScope,
  type PlanSnapshot,
  type PoolResetPolicy,
  type ResolvedEntitlements,
  type RuntimeEntitlementsSummary,
  type SubjectEntitlementOverrides,
} from '@agentrouter-top/container-protocol'
import {
  extractRawPlanEntitlementOverlays,
  loadDeclarativePlanCatalog,
  parseStoredPlanSnapshot,
  type PlanOverlayMetadata,
} from './plan-catalog-repo.ts'

export { extractRawPlanEntitlementOverlays }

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

interface DeclarativeRecipeEntitlementPreset {
  definitions: EntitlementDefinition[]
  defaultEntitlements: EntitlementMap
}

const BASELINE_ENTITLEMENT_DEFINITIONS: readonly EntitlementDefinition[] = [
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

const BASELINE_DEFAULT_ENTITLEMENTS: EntitlementMap = {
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
const RECIPE_ENTITLEMENT_PRESETS: Readonly<Record<string, DeclarativeRecipeEntitlementPreset>> = {
  'bid-delivery-v1': {
    definitions: [...BASELINE_ENTITLEMENT_DEFINITIONS],
    defaultEntitlements: {
      ...BASELINE_DEFAULT_ENTITLEMENTS,
    },
  },
}

// Non-enumerable WeakMap keeps `RuntimeEntitlementsConfig` (including private `subjectOverrides`)
// attached to a `ContainerDefinition` instance without EVER leaking into `JSON.stringify(container)`.
const attachedConfigByContainer = new WeakMap<ContainerDefinition, RuntimeEntitlementsConfig>()

export function attachRuntimeEntitlementsConfig(
  container: ContainerDefinition,
  config: RuntimeEntitlementsConfig,
): void {
  attachedConfigByContainer.set(container, config)
}

export function getAttachedRuntimeEntitlementsConfig(
  container: ContainerDefinition,
): RuntimeEntitlementsConfig | null {
  return attachedConfigByContainer.get(container) ?? null
}

function cloneValue(value: PlanEntitlementValue): PlanEntitlementValue {
  return Array.isArray(value) ? [...value] : value
}

function cloneMap(map: EntitlementMap): EntitlementMap {
  const out: EntitlementMap = {}
  for (const [key, value] of Object.entries(map)) {
    out[key] = cloneValue(value)
  }
  return out
}

function parseJsonEnv<T>(
  env: Record<string, string | undefined>,
  envKey: string,
  schema: z.ZodType<T>,
): T | undefined {
  const raw = env[envKey]?.trim()
  if (!raw) return undefined
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Invalid ${envKey}: ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    return schema.parse(parsedJson)
  } catch (err) {
    throw new Error(`Invalid ${envKey}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export type RawMonthlyPlanOverlay = PlanOverlayMetadata

function mergeDefinitions(
  lists: Array<readonly EntitlementDefinition[] | undefined>,
): EntitlementDefinition[] {
  const byKey = new Map<string, EntitlementDefinition>()
  for (const list of lists) {
    if (!list) continue
    for (const def of list) {
      byKey.set(def.key, {
        ...def,
        defaultValue: cloneValue(def.defaultValue),
        ...(def.valueLabels ? { valueLabels: { ...def.valueLabels } } : {}),
      })
    }
  }
  return [...byKey.values()]
}

export function buildRuntimeEntitlementsConfig(options: {
  container: ContainerDefinition
  env?: Record<string, string | undefined>
  planOverlaysById?: ReadonlyMap<string, RawMonthlyPlanOverlay>
  rawDefinitionEntitlementDefinitions?: unknown
  rawDefinitionDefaultEntitlements?: unknown
  maxActiveProjectsPerAccount?: number
}): RuntimeEntitlementsConfig {
  const env = options.env ?? {}
  const preset = RECIPE_ENTITLEMENT_PRESETS[options.container.id]

  const defFromRawContainer =
    options.rawDefinitionEntitlementDefinitions !== undefined
      ? z.array(EntitlementDefinitionSchema).parse(options.rawDefinitionEntitlementDefinitions)
      : undefined
  const defaultsFromRawContainer =
    options.rawDefinitionDefaultEntitlements !== undefined
      ? EntitlementMapSchema.parse(options.rawDefinitionDefaultEntitlements)
      : undefined

  const envDefinitions = parseJsonEnv(
    env,
    'ENTITLEMENT_DEFINITIONS_JSON',
    z.array(EntitlementDefinitionSchema),
  )
  const envDefaultEntitlements = parseJsonEnv(
    env,
    'DEFAULT_ENTITLEMENTS_JSON',
    EntitlementMapSchema,
  )
  const envOverrides =
    parseJsonEnv(env, 'ENV_ENTITLEMENTS_OVERRIDES_JSON', EntitlementMapSchema) ?? {}
  const subjectOverrides =
    parseJsonEnv(env, 'PLAN_ENTITLEMENTS_OVERRIDES_JSON', SubjectEntitlementOverridesSchema) ?? {}

  const plans: NormalizedMonthlyPlan[] = (options.container.pricingPolicy?.monthlyPlans ?? []).map(
    (plan) => {
      const overlay = options.planOverlaysById?.get(plan.id)
      const normalizedEntitlements = normalizePlanEntitlements({
        ...plan,
        ...(overlay?.entitlements ? { entitlements: overlay.entitlements } : {}),
        ...(overlay?.tierOrder !== undefined ? { tierOrder: overlay.tierOrder } : {}),
      })
      return {
        ...plan,
        entitlements: normalizedEntitlements,
        featureHighlights: overlay?.featureHighlights ? [...overlay.featureHighlights] : [],
        ...(overlay?.tierOrder !== undefined ? { tierOrder: overlay.tierOrder } : {}),
        ...(overlay?.scope ? { scope: overlay.scope } : {}),
        ...(overlay?.planKind ? { planKind: overlay.planKind } : {}),
        ...(overlay?.resetPolicy ? { resetPolicy: overlay.resetPolicy } : {}),
        ...(overlay?.poolPoints !== undefined ? { poolPoints: overlay.poolPoints } : {}),
        ...(overlay?.workerPoolCapPoints !== undefined
          ? { workerPoolCapPoints: overlay.workerPoolCapPoints }
          : {}),
        ...(overlay?.billingCycleDays !== undefined
          ? { billingCycleDays: overlay.billingCycleDays }
          : {}),
        ...(overlay?.laneQuotaPolicy ? { laneQuotaPolicy: overlay.laneQuotaPolicy } : {}),
        ...(overlay?.visibleOnPricingPage !== undefined
          ? { visibleOnPricingPage: overlay.visibleOnPricingPage }
          : {}),
      }
    },
  )

  const planCatalog = loadDeclarativePlanCatalog({
    env,
    legacyPlans: options.container.pricingPolicy?.monthlyPlans ?? [],
    overlaysByPlanId: options.planOverlaysById,
  })

  const envMaxActiveProjects = Math.max(0, Math.floor(options.maxActiveProjectsPerAccount ?? 0))

  const definitions = mergeDefinitions([
    BASELINE_ENTITLEMENT_DEFINITIONS,
    preset?.definitions,
    defFromRawContainer,
    envDefinitions,
  ])

  const defaultEntitlements: EntitlementMap = cloneMap(BASELINE_DEFAULT_ENTITLEMENTS)
  for (const def of definitions) {
    defaultEntitlements[def.key] = cloneValue(def.defaultValue)
  }
  if (preset?.defaultEntitlements) {
    Object.assign(defaultEntitlements, cloneMap(preset.defaultEntitlements))
  }
  if (defaultsFromRawContainer) {
    Object.assign(defaultEntitlements, cloneMap(defaultsFromRawContainer))
  }
  if (envMaxActiveProjects > 0) {
    defaultEntitlements.maxActiveProjects = envMaxActiveProjects
  }
  if (envDefaultEntitlements) {
    Object.assign(defaultEntitlements, cloneMap(envDefaultEntitlements))
  }

  return {
    plans,
    planCatalog,
    definitions,
    defaultEntitlements,
    envOverrides,
    subjectOverrides,
  }
}

export class EntitlementsService {
  private readonly pool: Pool
  private readonly config: RuntimeEntitlementsConfig
  private readonly operatorSubjects: readonly string[]
  private readonly maxActiveProjectsPerAccount: number

  constructor(options: {
    pool: Pool
    container: ContainerDefinition
    entitlementsConfig?: RuntimeEntitlementsConfig | null
    operatorSubjects?: readonly string[]
    maxActiveProjectsPerAccount?: number
  }) {
    this.pool = options.pool
    this.operatorSubjects = [...(options.operatorSubjects ?? [])]
    this.maxActiveProjectsPerAccount = Math.max(
      0,
      Math.floor(options.maxActiveProjectsPerAccount ?? 0),
    )

    const resolvedConfig =
      options.entitlementsConfig ??
      getAttachedRuntimeEntitlementsConfig(options.container) ??
      buildRuntimeEntitlementsConfig({
        container: options.container,
        maxActiveProjectsPerAccount: this.maxActiveProjectsPerAccount,
      })

    // Ensure direct `new ContainerStore({ maxActiveProjectsPerAccount })` callers inherit the cap
    if (
      this.maxActiveProjectsPerAccount > 0 &&
      (resolvedConfig.defaultEntitlements.maxActiveProjects === undefined ||
        resolvedConfig.defaultEntitlements.maxActiveProjects === 0)
    ) {
      this.config = {
        ...resolvedConfig,
        defaultEntitlements: {
          ...cloneMap(resolvedConfig.defaultEntitlements),
          maxActiveProjects: this.maxActiveProjectsPerAccount,
        },
      }
    } else {
      this.config = resolvedConfig
    }
  }

  getPublicPlans(): NormalizedMonthlyPlan[] {
    return this.config.plans.map((p) => ({
      ...p,
      entitlements: cloneMap(p.entitlements),
      featureHighlights: [...p.featureHighlights],
    }))
  }

  getPlanCatalog(): PlanCatalogEntry[] {
    return this.config.planCatalog.map((e) => ({
      ...e,
      entitlements: cloneMap(e.entitlements),
      featureHighlights: [...e.featureHighlights],
    }))
  }

  getDefinitions(): EntitlementDefinition[] {
    return this.config.definitions.map((d) => ({
      ...d,
      defaultValue: cloneValue(d.defaultValue),
      ...(d.valueLabels ? { valueLabels: { ...d.valueLabels } } : {}),
    }))
  }

  getDefaultEntitlements(): EntitlementMap {
    return cloneMap(this.config.defaultEntitlements)
  }

  private activePlanResolver: ((input: { subject: string; isGuest?: boolean; isExplicitOperator?: boolean; billingAccountId?: string | null; queryable?: Pool | PoolClient }) => Promise<{ planId: string; planLabel: string; tierOrder?: number; entitlementsSnapshot?: EntitlementMap | null } | null | undefined>) | null = null
  setActivePlanResolver(resolver: EntitlementsService['activePlanResolver']): void { this.activePlanResolver = resolver }

  private isSubjectOperator(
    subject: string | null,
    isGuest?: boolean,
    isExplicitOperator?: boolean,
  ): boolean {
    if (!subject || isGuest || subject.startsWith('gst_')) return false
    return Boolean(isExplicitOperator || this.operatorSubjects.includes(subject))
  }

  private getSubjectOverride(subject: string | null): EntitlementMap | null {
    if (!subject) return null
    if (!Object.prototype.hasOwnProperty.call(this.config.subjectOverrides, subject)) {
      return null
    }
    return this.config.subjectOverrides[subject] ?? null
  }

  private async findActivePlanRecord(
    queryable: Pool | PoolClient,
    subject: string,
    billingAccountIdOverride?: string | null,
  ): Promise<{
    planId: string
    planLabel: string
    planSnapshot: PlanSnapshot | null
  } | null> {
    let billingAccountId: string | null = null

    if (billingAccountIdOverride) {
      const verifiedOverride = await queryable.query(
        `SELECT a.id
         FROM billing_accounts a
         LEFT JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $2
         WHERE a.id = $1
           AND (
             (a.type = 'personal' AND a.wallet_subject = $2)
             OR (a.type = 'organization' AND m.status = 'active')
           )
         LIMIT 1`,
        [billingAccountIdOverride, subject],
      )
      if (verifiedOverride.rows[0]?.id) {
        billingAccountId = String(verifiedOverride.rows[0].id)
      }
    }

    if (!billingAccountId) {
      const ctxRes = await queryable.query(
        `SELECT a.id
         FROM user_billing_context u
         INNER JOIN billing_accounts a ON a.id = u.active_billing_account_id
         LEFT JOIN billing_account_members m
           ON m.billing_account_id = a.id AND m.subject = $1
         WHERE u.subject = $1
           AND (
             (a.type = 'personal' AND a.wallet_subject = $1)
             OR (a.type = 'organization' AND m.status = 'active')
           )
         LIMIT 1`,
        [subject],
      )
      if (ctxRes.rows[0]?.id) {
        billingAccountId = String(ctxRes.rows[0].id)
      } else {
        const personalRes = await queryable.query(
          `SELECT id FROM billing_accounts
           WHERE type = 'personal' AND (wallet_subject = $1 OR store_account_id = $1)
           ORDER BY CASE WHEN wallet_subject = $1 THEN 0 ELSE 1 END
           LIMIT 1`,
          [subject],
        )
        if (personalRes.rows[0]?.id) {
          billingAccountId = String(personalRes.rows[0].id)
        }
      }
    }
    if (!billingAccountId) return null

    // Prefer non-trial paid plans over trial plans when multiple active pools coexist;
    // also tolerate older schemas that do not yet have plan_snapshot / plan_kind columns.
    try {
      const subRes = await queryable.query(
        `SELECT plan_id, plan_label, plan_snapshot
         FROM billing_subscriptions
         WHERE billing_account_id = $1
           AND status = 'active'
           AND period_end > NOW()
         ORDER BY
           CASE
             WHEN COALESCE(plan_kind, 'monthly_pool') IN ('trial_welcome', 'referral_trial') THEN 2
             WHEN COALESCE(plan_kind, 'monthly_pool') = 'project_pack' THEN 1
             ELSE 0
           END ASC,
           period_end DESC
         LIMIT 1`,
        [billingAccountId],
      )
      if (!subRes.rows[0]?.plan_id) return null
      return {
        planId: String(subRes.rows[0].plan_id),
        planLabel: String(subRes.rows[0].plan_label ?? subRes.rows[0].plan_id),
        planSnapshot: parseStoredPlanSnapshot(subRes.rows[0].plan_snapshot),
      }
    } catch {
      const fallbackRes = await queryable.query(
        `SELECT plan_id, plan_label
         FROM billing_subscriptions
         WHERE billing_account_id = $1
           AND status = 'active'
           AND period_end > NOW()
         ORDER BY period_end DESC
         LIMIT 1`,
        [billingAccountId],
      )
      if (!fallbackRes.rows[0]?.plan_id) return null
      return {
        planId: String(fallbackRes.rows[0].plan_id),
        planLabel: String(fallbackRes.rows[0].plan_label ?? fallbackRes.rows[0].plan_id),
        planSnapshot: null,
      }
    }
  }

  async resolveForSubject(input: {
    subject: string | null
    isGuest?: boolean
    isExplicitOperator?: boolean
    billingAccountId?: string | null
    queryable?: Pool | PoolClient
    activePlanOverride?: { planId: string; planLabel: string; tierOrder?: number; entitlementsSnapshot?: EntitlementMap | null } | null
  }): Promise<ResolvedAccountEntitlementsSnapshot> {
    const queryable = input.queryable ?? this.pool
    const isOperator = this.isSubjectOperator(input.subject, input.isGuest, input.isExplicitOperator)
    const ov = input.activePlanOverride !== undefined
      ? input.activePlanOverride
      : input.subject && this.activePlanResolver
        ? await this.activePlanResolver({ subject: input.subject, isGuest: input.isGuest, isExplicitOperator: input.isExplicitOperator, billingAccountId: input.billingAccountId, queryable })
        : undefined
    const activePlanRec = ov
      ? {
          planId: ov.planId,
          planLabel: ov.planLabel,
          planSnapshot: ov.entitlementsSnapshot && Object.keys(ov.entitlementsSnapshot).length > 0
            ? ({ schemaVersion: '1.0', planId: ov.planId, revision: 'r1', label: ov.planLabel, scope: 'platform_universal', planKind: 'monthly_pool', resetPolicy: 'monthly_cycle', tierOrder: ov.tierOrder ?? 0, priceFen: null, priceCredits: 0, poolPoints: 0, monthlyTokens: 0, workerPoolCapPoints: null, windowSeconds: null, windowCapPoints: null, carryOverUnusedOnRenew: false, walletOverflow: true, allowedApps: '*', dailyCapByApp: {}, appBurnMultiplier: {}, entitlements: ov.entitlementsSnapshot, laneQuotaPolicy: null, capturedAt: new Date().toISOString() } satisfies PlanSnapshot)
            : null,
        }
      : input.subject ? await this.findActivePlanRecord(queryable, input.subject, input.billingAccountId) : null
    let subjectOverrides = this.getSubjectOverride(input.subject)

    // Tier 1 hot override from `tenant_operator_overrides.max_active_projects` (zero pod restart)
    if (input.subject) {
      try {
        const ovRes = await queryable.query(
          `SELECT max_active_projects FROM tenant_operator_overrides WHERE subject = $1`,
          [input.subject],
        )
        const rawMax = ovRes.rows[0]?.max_active_projects
        if (rawMax !== null && rawMax !== undefined) {
          const parsedMax = Number(rawMax)
          if (Number.isInteger(parsedMax) && parsedMax >= 0) {
            subjectOverrides = {
              ...(subjectOverrides ?? {}),
              maxActiveProjects: parsedMax,
            }
          }
        }
      } catch {
        // Fail-open on minimal mock queryables without tenant_operator_overrides
      }
    }

    // Buy-time immutable snapshot resolution (Layer 3):
    // When the active subscription carries `plan_snapshot.entitlements`, freeze its exact entitlements
    // for the subscriber even if live catalog plans were later modified or removed!
    const snapshotEnt = activePlanRec?.planSnapshot?.entitlements
    const hasSnapshotEnt = Boolean(snapshotEnt && Object.keys(snapshotEnt).length > 0)
    const upgradePlans = this.config.plans.filter((p) => p.visibleOnPricingPage !== false)
    const effectivePlansForResolve = hasSnapshotEnt && activePlanRec
      ? [
          ...upgradePlans.filter((p) => p.id !== activePlanRec.planId),
          {
            id: activePlanRec.planId,
            label: activePlanRec.planSnapshot?.label ?? activePlanRec.planLabel,
            priceCredits: activePlanRec.planSnapshot?.priceCredits ?? 0,
            tierOrder: activePlanRec.planSnapshot?.tierOrder ?? 0,
            entitlements: cloneMap(snapshotEnt!),
          },
        ]
      : upgradePlans

    const resolved = resolveAccountEntitlements({
      plans: effectivePlansForResolve,
      activePlanId: activePlanRec?.planId ?? null,
      defaultEntitlements: this.config.defaultEntitlements,
      envOverrides: this.config.envOverrides,
      subjectOverrides,
      definitions: this.config.definitions,
      isOperator,
    })

    // Recompute upgrade targets strictly against live visible pricing plans so buy-time snapshots
    // never distort upgrade recommendations for higher tiers.
    const liveUpgradeRef =
      hasSnapshotEnt && upgradePlans.length > 0 && !isOperator
        ? resolveAccountEntitlements({
            plans: upgradePlans,
            activePlanId: null,
            defaultEntitlements: resolved.values,
            definitions: this.config.definitions,
            isOperator: false,
          }).upgradePathByFeature
        : resolved.upgradePathByFeature

    return {
      ...resolved,
      planId: activePlanRec?.planId ?? resolved.planId,
      planName: activePlanRec?.planSnapshot?.label ?? activePlanRec?.planLabel ?? resolved.planName,
      upgradePathByFeature: liveUpgradeRef,
      upgradeTargets: liveUpgradeRef,
    }
  }

  buildRuntimeEntitlementsSummary(
    resolved: ResolvedAccountEntitlementsSnapshot,
    laneQuotaPolicy?: Pick<LaneQuotaPolicy, 'reserveEffortLevel' | 'reserveEffortApplyStrategy'> | null,
  ): RuntimeEntitlementsSummary {
    const rawModes = Array.isArray(resolved.values.collaborationModes)
      ? resolved.values.collaborationModes.map((m) => String(m))
      : ['teamwork']
    const modeSet = new Set<string>(['single', ...rawModes])
    if (resolved.isOperator) {
      modeSet.add('teamwork')
      modeSet.add('swarm')
    }
    const swarmTarget = resolved.upgradeTargets.collaborationModes
    const swarmUpgradePlanName =
      swarmTarget?.byValue?.swarm?.planName ?? swarmTarget?.planName ?? null

    const asNonNeg = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined

    return RuntimeEntitlementsSummarySchema.parse({
      planId: resolved.planId,
      planName: resolved.planName,
      collaborationModes: [...modeSet],
      liveTeamBoard: resolved.isOperator ? true : resolved.values.liveTeamBoard === true,
      swarmUpgradePlanName: modeSet.has('swarm') ? null : swarmUpgradePlanName,
      reserveEffortLevel:
        laneQuotaPolicy?.reserveEffortLevel !== undefined
          ? laneQuotaPolicy.reserveEffortLevel
          : 'medium',
      reserveEffortApplyStrategy:
        laneQuotaPolicy?.reserveEffortApplyStrategy ?? 'prompt_only_no_respawn',
      ...(asNonNeg(resolved.values.maxActiveProjects) !== undefined
        ? { maxActiveProjects: resolved.isOperator ? 0 : asNonNeg(resolved.values.maxActiveProjects) }
        : {}),
      ...(typeof resolved.values.meetingCaptureEnabled === 'boolean'
        ? { meetingCaptureEnabled: resolved.isOperator ? true : resolved.values.meetingCaptureEnabled }
        : {}),
      ...(asNonNeg(resolved.values.meetingCaptureMaxMinutes) !== undefined
        ? {
            meetingCaptureMaxMinutes: resolved.isOperator
              ? 0
              : asNonNeg(resolved.values.meetingCaptureMaxMinutes),
          }
        : {}),
      ...(asNonNeg(resolved.values.wechatChannelsLimit) !== undefined
        ? { wechatChannelsLimit: resolved.isOperator ? 0 : asNonNeg(resolved.values.wechatChannelsLimit) }
        : {}),
      ...(asNonNeg(resolved.values.peerAgentContactsLimit) !== undefined
        ? {
            peerAgentContactsLimit: resolved.isOperator
              ? 0
              : asNonNeg(resolved.values.peerAgentContactsLimit),
          }
        : {}),
    })
  }

  async attachRuntimeEntitlementsToProjects<
    T extends {
      subject: string
      billingAccountId?: string | null
      usageSummary?: {
        laneQuota?: {
          policyMeta?: Pick<LaneQuotaPolicy, 'reserveEffortLevel' | 'reserveEffortApplyStrategy'>
        } | null
      } | null
    },
  >(
    projects: T[],
    fallbackPolicy: Pick<LaneQuotaPolicy, 'reserveEffortLevel' | 'reserveEffortApplyStrategy'>,
    queryable: Pool | PoolClient = this.pool,
    activePlanOverridesByKey?: ReadonlyMap<
      string,
      { planId: string; planLabel: string; tierOrder?: number; entitlementsSnapshot?: EntitlementMap | null } | null
    >,
  ): Promise<Array<T & { runtimeEntitlements: RuntimeEntitlementsSummary }>> {
    if (projects.length === 0) return []
    const cache = new Map<string, RuntimeEntitlementsSummary>()
    const out: Array<T & { runtimeEntitlements: RuntimeEntitlementsSummary }> = []
    for (const p of projects) {
      const pm = p.usageSummary?.laneQuota?.policyMeta
      const effKey = pm ? `${pm.reserveEffortLevel ?? 'null'}:${pm.reserveEffortApplyStrategy}` : 'fb'
      const subKey = `${p.subject}::${p.billingAccountId ?? ''}`
      const key = `${subKey}::${effKey}`
      let rt = cache.get(key)
      if (!rt) {
        const activePlanOverride = activePlanOverridesByKey?.get(subKey) ?? undefined
        const resolved = await this.resolveForSubject({
          subject: p.subject,
          isGuest: p.subject.startsWith('gst_'),
          isExplicitOperator: this.operatorSubjects.includes(p.subject),
          billingAccountId: p.billingAccountId ?? null,
          queryable,
          ...(activePlanOverride !== undefined ? { activePlanOverride } : {}),
        })
        rt = this.buildRuntimeEntitlementsSummary(resolved, pm ?? fallbackPolicy)
        cache.set(key, rt)
      }
      out.push({ ...p, runtimeEntitlements: rt })
    }
    return out
  }

  async evaluateForSubject(input: {
    subject: string | null
    isGuest?: boolean
    isExplicitOperator?: boolean
    billingAccountId?: string | null
    queryable?: Pool | PoolClient
    activePlanOverride?: { planId: string; planLabel: string; tierOrder?: number; entitlementsSnapshot?: EntitlementMap | null } | null
    key: string
    requestedValue?: PlanEntitlementValue
    currentUsage?: number
  }): Promise<{
    resolved: ResolvedAccountEntitlementsSnapshot
    decision: EntitlementEvaluationDecision
  }> {
    const resolved = await this.resolveForSubject({
      subject: input.subject,
      isGuest: input.isGuest,
      isExplicitOperator: input.isExplicitOperator,
      billingAccountId: input.billingAccountId,
      queryable: input.queryable,
      ...(input.activePlanOverride !== undefined ? { activePlanOverride: input.activePlanOverride } : {}),
    })

    const decision = evaluateEntitlement(resolved, {
      key: input.key,
      requestedValue: input.requestedValue,
      currentUsage: input.currentUsage,
      plans: this.config.plans,
      defaultEntitlements: this.config.defaultEntitlements,
      definitions: this.config.definitions,
    })

    return { resolved, decision }
  }

  formatBlockedMessage(decision: EntitlementEvaluationDecision): string {
    const def = this.config.definitions.find((d) => d.key === decision.key)
    const featureLabel = def?.label ?? decision.key
    const reqValueStr =
      typeof decision.requiredValue === 'string'
        ? (def?.valueLabels?.[decision.requiredValue] ?? decision.requiredValue)
        : null

    const subjectPhrase = reqValueStr ? `「${reqValueStr}」（${featureLabel}）` : `「${featureLabel}」`

    if (decision.reason === 'limit_reached') {
      const cap = typeof decision.currentValue === 'number' ? decision.currentValue : 0
      const unit = def?.unit ?? ''
      return decision.requiredPlanName
        ? `${featureLabel}已达当前套餐上限（${cap}${unit}），升级至「${decision.requiredPlanName}」即可解锁更高额度。`
        : `${featureLabel}已达当前套餐上限（${cap}${unit}）。`
    }

    if (decision.requiredPlanName) {
      return `当前套餐暂未包含${subjectPhrase}，升级至「${decision.requiredPlanName}」即可立即解锁。`
    }
    return `当前套餐暂未包含${subjectPhrase}，暂无法使用该能力。`
  }
}

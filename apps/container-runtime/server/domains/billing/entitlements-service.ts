// Server Runtime Plan Entitlements & Feature-Gate Service.
// Composes the generic `@agentrouter-top/container-protocol` entitlements engine with
// runtime env configuration, active billing account / subscription lookup, operator exemption,
// and server-private per-subject overrides (VIP / trial accounts).
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import {
  EntitlementDefinitionSchema,
  EntitlementMapSchema,
  EntitlementPlanInputSchema,
  SubjectEntitlementOverridesSchema,
  evaluateEntitlement,
  normalizePlanEntitlements,
  resolveAccountEntitlements,
  type ContainerDefinition,
  type EntitlementDefinition,
  type EntitlementEvaluationDecision,
  type EntitlementMap,
  type FeatureUpgradeTarget,
  type MonthlyPlanDefinition,
  type PlanEntitlementValue,
  type ResolvedEntitlements,
  type SubjectEntitlementOverrides,
} from '@agentrouter-top/container-protocol'

export interface NormalizedMonthlyPlan extends MonthlyPlanDefinition {
  entitlements: EntitlementMap
  featureHighlights: string[]
  tierOrder?: number
}

export interface RuntimeEntitlementsConfig {
  plans: NormalizedMonthlyPlan[]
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
]

const BASELINE_DEFAULT_ENTITLEMENTS: EntitlementMap = {
  maxActiveProjects: 0,
  collaborationModes: ['teamwork'],
  liveTeamBoard: false,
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
      maxActiveProjects: 0,
      collaborationModes: ['teamwork'],
      liveTeamBoard: false,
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

export interface RawMonthlyPlanOverlay {
  entitlements?: EntitlementMap
  featureHighlights?: string[]
  tierOrder?: number
}

/**
 * Extract optional developer-supplied entitlement metadata (`entitlements`, `featureHighlights`, `tierOrder`)
 * from raw monthly plan JSON before `MonthlyPlanDefinitionSchema` strips unknown properties.
 * Also mirrors `entitlements.maxActiveProjects` onto `maxActiveProjects` when the legacy field is omitted.
 */
export function extractRawPlanEntitlementOverlays(rawPlans: unknown): {
  plansForSchema: unknown[]
  overlaysByPlanId: Map<string, RawMonthlyPlanOverlay>
} {
  if (!Array.isArray(rawPlans)) {
    return { plansForSchema: [], overlaysByPlanId: new Map() }
  }
  const overlaysByPlanId = new Map<string, RawMonthlyPlanOverlay>()
  const plansForSchema = rawPlans.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry
    }
    const obj = entry as Record<string, unknown>
    const parsedExtra = EntitlementPlanInputSchema.partial({ label: true }).parse({
      id: obj.id,
      label: typeof obj.label === 'string' && obj.label.trim() ? obj.label : String(obj.id ?? 'plan'),
      priceCredits: obj.priceCredits,
      monthlyTokens: obj.monthlyTokens,
      waiveOutcomeFee: obj.waiveOutcomeFee,
      allowImmediateUpload: obj.allowImmediateUpload,
      maxActiveProjects: obj.maxActiveProjects,
      tierOrder: obj.tierOrder,
      summary: obj.summary,
      entitlements: obj.entitlements,
      featureHighlights: obj.featureHighlights,
    })

    const overlay: RawMonthlyPlanOverlay = {}
    if (parsedExtra.entitlements) overlay.entitlements = parsedExtra.entitlements
    if (parsedExtra.featureHighlights) overlay.featureHighlights = parsedExtra.featureHighlights
    if (parsedExtra.tierOrder !== undefined) overlay.tierOrder = parsedExtra.tierOrder
    if (typeof parsedExtra.id === 'string' && parsedExtra.id) {
      overlaysByPlanId.set(parsedExtra.id, overlay)
    }

    const entMax = parsedExtra.entitlements?.maxActiveProjects
    if (
      obj.maxActiveProjects === undefined &&
      typeof entMax === 'number' &&
      Number.isInteger(entMax) &&
      entMax >= 0
    ) {
      return { ...obj, maxActiveProjects: entMax }
    }
    return obj
  })
  return { plansForSchema, overlaysByPlanId }
}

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
      }
    },
  )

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

  private async findActivePlanId(
    queryable: Pool | PoolClient,
    subject: string,
    billingAccountIdOverride?: string | null,
  ): Promise<string | null> {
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
          `SELECT id FROM billing_accounts WHERE type = 'personal' AND wallet_subject = $1 LIMIT 1`,
          [subject],
        )
        if (personalRes.rows[0]?.id) {
          billingAccountId = String(personalRes.rows[0].id)
        }
      }
    }
    if (!billingAccountId) return null

    const subRes = await queryable.query(
      `SELECT plan_id
       FROM billing_subscriptions
       WHERE billing_account_id = $1
         AND status = 'active'
         AND period_end > NOW()
       ORDER BY period_end DESC
       LIMIT 1`,
      [billingAccountId],
    )
    return subRes.rows[0]?.plan_id ? String(subRes.rows[0].plan_id) : null
  }

  async resolveForSubject(input: {
    subject: string | null
    isGuest?: boolean
    isExplicitOperator?: boolean
    billingAccountId?: string | null
    queryable?: Pool | PoolClient
  }): Promise<ResolvedAccountEntitlementsSnapshot> {
    const queryable = input.queryable ?? this.pool
    const isOperator = this.isSubjectOperator(
      input.subject,
      input.isGuest,
      input.isExplicitOperator,
    )

    const activePlanId = input.subject
      ? await this.findActivePlanId(queryable, input.subject, input.billingAccountId)
      : null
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

    const resolved = resolveAccountEntitlements({
      plans: this.config.plans,
      activePlanId,
      defaultEntitlements: this.config.defaultEntitlements,
      envOverrides: this.config.envOverrides,
      subjectOverrides,
      definitions: this.config.definitions,
      isOperator,
    })

    return {
      ...resolved,
      upgradeTargets: resolved.upgradePathByFeature,
    }
  }

  async evaluateForSubject(input: {
    subject: string | null
    isGuest?: boolean
    isExplicitOperator?: boolean
    billingAccountId?: string | null
    queryable?: Pool | PoolClient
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

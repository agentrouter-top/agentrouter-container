// Server Runtime Plan Entitlements & Feature-Gate Service.
// Composes `@agentrouter-top/container-protocol` entitlements with runtime env configuration,
// active subscription lookup, operator exemption, and server-private per-subject overrides.
import type { Pool, PoolClient } from 'pg'
import {
  evaluateEntitlement,
  resolveAccountEntitlements,
  type ContainerDefinition,
  type EntitlementDefinition,
  type EntitlementEvaluationDecision,
  type EntitlementMap,
  type LaneQuotaPolicy,
  type PlanCatalogEntry,
  type PlanEntitlementValue,
  type RuntimeEntitlementsSummary,
} from '@agentrouter-top/container-protocol'
import { extractRawPlanEntitlementOverlays } from './plan-catalog-repo.ts'
import {
  buildActivePlanRecordFromOverride,
  findActivePlanRecord,
  findTenantOperatorMaxActiveProjects,
  selectEffectivePlansForResolution,
} from './entitlements/active-plan-lookup.ts'
import {
  attachRuntimeEntitlementsConfig,
  buildRuntimeEntitlementsConfig,
  getAttachedRuntimeEntitlementsConfig,
} from './entitlements/config-builder.ts'
import {
  attachRuntimeEntitlementsToProjectList,
  buildRuntimeEntitlementsSummary,
  formatBlockedEntitlementMessage,
  type ProjectWithEntitlementInput,
} from './entitlements/summary-and-messages.ts'
import {
  cloneMap,
  cloneValue,
  type ActivePlanOverrideInput,
  type ActivePlanResolver,
  type NormalizedMonthlyPlan,
  type RawMonthlyPlanOverlay,
  type ResolvedAccountEntitlementsSnapshot,
  type RuntimeEntitlementsConfig,
} from './entitlements/types-and-presets.ts'

export {
  attachRuntimeEntitlementsConfig,
  buildRuntimeEntitlementsConfig,
  extractRawPlanEntitlementOverlays,
  getAttachedRuntimeEntitlementsConfig,
}
export type {
  ActivePlanOverrideInput,
  ActivePlanResolver,
  NormalizedMonthlyPlan,
  RawMonthlyPlanOverlay,
  ResolvedAccountEntitlementsSnapshot,
  RuntimeEntitlementsConfig,
}

export class EntitlementsService {
  private readonly pool: Pool
  private readonly config: RuntimeEntitlementsConfig
  private readonly operatorSubjects: readonly string[]
  private readonly maxActiveProjectsPerAccount: number
  private activePlanResolver: ActivePlanResolver | null = null

  constructor(options: {
    pool: Pool
    container: ContainerDefinition
    entitlementsConfig?: RuntimeEntitlementsConfig | null
    operatorSubjects?: readonly string[]
    maxActiveProjectsPerAccount?: number
  }) {
    this.pool = options.pool
    this.operatorSubjects = [...(options.operatorSubjects ?? [])]
    this.maxActiveProjectsPerAccount = Math.max(0, Math.floor(options.maxActiveProjectsPerAccount ?? 0))

    const resolvedConfig =
      options.entitlementsConfig ??
      getAttachedRuntimeEntitlementsConfig(options.container) ??
      buildRuntimeEntitlementsConfig({
        container: options.container,
        maxActiveProjectsPerAccount: this.maxActiveProjectsPerAccount,
      })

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

  setActivePlanResolver(resolver: ActivePlanResolver | null): void {
    this.activePlanResolver = resolver
  }

  private isSubjectOperator(subject: string | null, isGuest?: boolean, isExplicitOperator?: boolean): boolean {
    if (!subject || isGuest || subject.startsWith('gst_')) return false
    return Boolean(isExplicitOperator || this.operatorSubjects.includes(subject))
  }

  private getSubjectOverride(subject: string | null): EntitlementMap | null {
    if (!subject || !Object.prototype.hasOwnProperty.call(this.config.subjectOverrides, subject)) {
      return null
    }
    return this.config.subjectOverrides[subject] ?? null
  }

  async resolveForSubject(input: {
    subject: string | null
    isGuest?: boolean
    isExplicitOperator?: boolean
    billingAccountId?: string | null
    queryable?: Pool | PoolClient
    activePlanOverride?: ActivePlanOverrideInput | null
  }): Promise<ResolvedAccountEntitlementsSnapshot> {
    const queryable = input.queryable ?? this.pool
    const isOperator = this.isSubjectOperator(input.subject, input.isGuest, input.isExplicitOperator)
    const [activePlanRec, hotMaxProjects] = await Promise.all([
      (async () => {
        const ov =
          input.activePlanOverride !== undefined
            ? input.activePlanOverride
            : input.subject && this.activePlanResolver
              ? await this.activePlanResolver({
                  subject: input.subject,
                  isGuest: input.isGuest,
                  isExplicitOperator: input.isExplicitOperator,
                  billingAccountId: input.billingAccountId,
                  queryable,
                })
              : undefined
        return ov !== undefined
          ? ov
            ? buildActivePlanRecordFromOverride(ov)
            : null
          : input.subject
            ? await findActivePlanRecord(queryable, input.subject, input.billingAccountId)
            : null
      })(),
      input.subject ? findTenantOperatorMaxActiveProjects(queryable, input.subject) : Promise.resolve(null),
    ])

    let subjectOverrides = this.getSubjectOverride(input.subject)
    if (hotMaxProjects !== null) {
      subjectOverrides = { ...(subjectOverrides ?? {}), maxActiveProjects: hotMaxProjects }
    }

    const { upgradePlans, effectivePlansForResolve, recomputeUpgradePathsAgainstVisible } =
      selectEffectivePlansForResolution(this.config.plans, activePlanRec)

    const resolved = resolveAccountEntitlements({
      plans: effectivePlansForResolve,
      activePlanId: activePlanRec?.planId ?? null,
      defaultEntitlements: this.config.defaultEntitlements,
      envOverrides: this.config.envOverrides,
      subjectOverrides,
      definitions: this.config.definitions,
      isOperator,
    })

    const liveUpgradeRef =
      recomputeUpgradePathsAgainstVisible && !isOperator
        ? upgradePlans.length > 0
          ? resolveAccountEntitlements({
              plans: upgradePlans,
              activePlanId: null,
              defaultEntitlements: resolved.values,
              definitions: this.config.definitions,
              isOperator: false,
            }).upgradePathByFeature
          : {}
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
    return buildRuntimeEntitlementsSummary(resolved, laneQuotaPolicy)
  }

  async attachRuntimeEntitlementsToProjects<T extends ProjectWithEntitlementInput>(
    projects: T[],
    fallbackPolicy: Pick<LaneQuotaPolicy, 'reserveEffortLevel' | 'reserveEffortApplyStrategy'>,
    queryable: Pool | PoolClient = this.pool,
    activePlanOverridesByKey?: ReadonlyMap<string, ActivePlanOverrideInput | null>,
  ): Promise<Array<T & { runtimeEntitlements: RuntimeEntitlementsSummary }>> {
    return attachRuntimeEntitlementsToProjectList(
      projects,
      fallbackPolicy,
      ({ subject, billingAccountId, hasOverride, activePlanOverride }) =>
        this.resolveForSubject({
          subject,
          isGuest: subject.startsWith('gst_'),
          isExplicitOperator: this.operatorSubjects.includes(subject),
          billingAccountId,
          queryable,
          ...(hasOverride ? { activePlanOverride } : {}),
        }),
      activePlanOverridesByKey,
    )
  }

  async evaluateForSubject(input: {
    subject: string | null
    isGuest?: boolean
    isExplicitOperator?: boolean
    billingAccountId?: string | null
    queryable?: Pool | PoolClient
    activePlanOverride?: ActivePlanOverrideInput | null
    key: string
    requestedValue?: PlanEntitlementValue
    currentUsage?: number
  }): Promise<{ resolved: ResolvedAccountEntitlementsSnapshot; decision: EntitlementEvaluationDecision }> {
    const resolved = await this.resolveForSubject({
      subject: input.subject,
      isGuest: input.isGuest,
      isExplicitOperator: input.isExplicitOperator,
      billingAccountId: input.billingAccountId,
      queryable: input.queryable,
      ...(input.activePlanOverride !== undefined ? { activePlanOverride: input.activePlanOverride } : {}),
    })

    const visiblePlans = this.config.plans.filter((p) => p.visibleOnPricingPage !== false)
    const decision = evaluateEntitlement(resolved, {
      key: input.key,
      requestedValue: input.requestedValue,
      currentUsage: input.currentUsage,
      plans: visiblePlans,
      defaultEntitlements: this.config.defaultEntitlements,
      definitions: this.config.definitions,
    })

    return { resolved, decision }
  }

  formatBlockedMessage(decision: EntitlementEvaluationDecision): string {
    return formatBlockedEntitlementMessage(this.config.definitions, decision)
  }
}

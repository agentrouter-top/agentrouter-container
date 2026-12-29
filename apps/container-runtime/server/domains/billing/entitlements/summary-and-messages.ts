import {
  RuntimeEntitlementsSummarySchema,
  type EntitlementDefinition,
  type EntitlementEvaluationDecision,
  type LaneQuotaPolicy,
  type RuntimeEntitlementsSummary,
} from '@agentrouter-top/container-protocol'
import type { ResolvedAccountEntitlementsSnapshot } from './types-and-presets.ts'

export function buildRuntimeEntitlementsSummary(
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
      ? {
          meetingCaptureEnabled: resolved.isOperator
            ? true
            : resolved.values.meetingCaptureEnabled,
        }
      : {}),
    ...(asNonNeg(resolved.values.meetingCaptureMaxMinutes) !== undefined
      ? {
          meetingCaptureMaxMinutes: resolved.isOperator
            ? 0
            : asNonNeg(resolved.values.meetingCaptureMaxMinutes),
        }
      : {}),
    ...(asNonNeg(resolved.values.wechatChannelsLimit) !== undefined
      ? {
          wechatChannelsLimit: resolved.isOperator
            ? 0
            : asNonNeg(resolved.values.wechatChannelsLimit),
        }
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

export function formatBlockedEntitlementMessage(
  definitions: readonly EntitlementDefinition[],
  decision: EntitlementEvaluationDecision,
): string {
  const def = definitions.find((d) => d.key === decision.key)
  const featureLabel = def?.label ?? decision.key
  const reqValueStr =
    typeof decision.requiredValue === 'string'
      ? (def?.valueLabels?.[decision.requiredValue] ?? decision.requiredValue)
      : null

  const subjectPhrase = reqValueStr
    ? `「${reqValueStr}」（${featureLabel}）`
    : `「${featureLabel}」`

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

export interface ProjectWithEntitlementInput {
  subject: string
  billingAccountId?: string | null
  usageSummary?: {
    laneQuota?: {
      policyMeta?: Pick<LaneQuotaPolicy, 'reserveEffortLevel' | 'reserveEffortApplyStrategy'>
    } | null
  } | null
}

export async function attachRuntimeEntitlementsToProjectList<
  T extends ProjectWithEntitlementInput,
>(
  projects: T[],
  fallbackPolicy: Pick<LaneQuotaPolicy, 'reserveEffortLevel' | 'reserveEffortApplyStrategy'>,
  resolveSubject: (input: {
    subject: string
    billingAccountId: string | null
    hasOverride: boolean
    activePlanOverride: import('./types-and-presets.ts').ActivePlanOverrideInput | null | undefined
  }) => Promise<ResolvedAccountEntitlementsSnapshot>,
  activePlanOverridesByKey?: ReadonlyMap<
    string,
    import('./types-and-presets.ts').ActivePlanOverrideInput | null
  >,
): Promise<Array<T & { runtimeEntitlements: RuntimeEntitlementsSummary }>> {
  if (projects.length === 0) return []
  const cache = new Map<string, RuntimeEntitlementsSummary>()
  const out: Array<T & { runtimeEntitlements: RuntimeEntitlementsSummary }> = []
  for (const p of projects) {
    const pm = p.usageSummary?.laneQuota?.policyMeta
    const effKey = pm
      ? `${pm.reserveEffortLevel ?? 'null'}:${pm.reserveEffortApplyStrategy}`
      : 'fb'
    const subKey = `${p.subject}::${p.billingAccountId ?? ''}`
    const key = `${subKey}::${effKey}`
    let rt = cache.get(key)
    if (!rt) {
      const hasOverride = Boolean(activePlanOverridesByKey?.has(subKey))
      const activePlanOverride = hasOverride ? activePlanOverridesByKey!.get(subKey) : undefined
      const resolved = await resolveSubject({
        subject: p.subject,
        billingAccountId: p.billingAccountId ?? null,
        hasOverride,
        activePlanOverride,
      })
      rt = buildRuntimeEntitlementsSummary(resolved, pm ?? fallbackPolicy)
      cache.set(key, rt)
    }
    out.push({ ...p, runtimeEntitlements: rt })
  }
  return out
}

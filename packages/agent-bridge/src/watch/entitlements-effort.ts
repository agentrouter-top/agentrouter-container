// Cache-preserving `medium`-effort reserve resolution & Watch-side hard runtime entitlement gate.
// Invariants: NEVER rewrite `--model`, NEVER step `low`/`none` UP to `medium`, instant env rollback
// `RESERVE_EFFORT_APPLY_STRATEGY=prompt_only_no_respawn`, tail-appended notices only.
import {
  AGY_EFFORT_LEVELS,
  DEFAULT_LANE_QUOTA_MESSAGES,
  RESERVE_EFFORT_STRATEGIES,
  isWorkerQuotaBlocked,
  type AgyEffortLevel,
  type Project,
  type ProjectEvent,
  type ReserveEffortStrategy,
  type RuntimeEntitlementsSummary,
} from '@agentrouter-top/container-protocol'
import { inspectCustomerEventSlashCommand } from './slash-isolation.ts'
import {
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_WORKER_AGY_MODEL,
  extractCollaborationModeFromEvents,
  type CollaborationMode,
  type RunnerTurnRequest,
  type StudioDispatchRequest,
  type WatchConfig,
  type WatchLane,
} from './types.ts'

export { AGY_EFFORT_LEVELS, RESERVE_EFFORT_STRATEGIES }
export type { AgyEffortLevel, ReserveEffortStrategy, RuntimeEntitlementsSummary }

export const AGY_EFFORT_RANK: Readonly<Record<AgyEffortLevel, number>> = Object.freeze({
  none: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5,
})
export const DEFAULT_RESERVE_EFFORT_LEVEL: AgyEffortLevel = 'medium'
export const DEFAULT_RESERVE_EFFORT_APPLY_STRATEGY: ReserveEffortStrategy = 'prompt_only_no_respawn'
export const DEFAULT_FRONTDESK_UPGRADE_ADVISOR_NOTE =
  DEFAULT_LANE_QUOTA_MESSAGES.frontdeskUpgradeAdvisorNote

const CANONICAL_BASE_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/

export function normalizeEffortLevel(raw: unknown): AgyEffortLevel | null {
  const t = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return t in AGY_EFFORT_RANK ? (t as AgyEffortLevel) : null
}
export function normalizeReserveEffortStrategy(raw: unknown): ReserveEffortStrategy | null {
  const t = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return t === 'cli_flag_respawn' || t === 'prompt_only_no_respawn' || t === 'disabled' ? t : null
}
/** Infer implicit effort baked into display names (`Gemini Helium (Low)`) or slug IDs (`gemini-helium-low`). */
export function inferImplicitModelEffort(model: string | undefined | null): AgyEffortLevel | null {
  const m =
    typeof model === 'string'
      ? model.trim().match(/(?:\(|-)(none|low|medium|high|xhigh|max)\)?\s*$/i)
      : null
  return m?.[1] ? normalizeEffortLevel(m[1]) : null
}

/**
 * Guard against `agy 1.6.4` EXIT 1 (`--effort is not supported` / `conflicts with --effort=...`):
 * `--effort <level>` may ONLY be passed when `effectiveModel` is omitted OR is a canonical
 * lowercase base slug without an embedded effort suffix (never display names like `Gemini Neon (High)`
 * or suffixed slugs like `gemini-4-neon-high`).
 */
export function canPassAgyEffortFlag(effectiveModel: string | undefined | null): boolean {
  const trimmed = typeof effectiveModel === 'string' ? effectiveModel.trim() : ''
  if (!trimmed) return true
  if (inferImplicitModelEffort(trimmed) !== null) return false
  return CANONICAL_BASE_SLUG_RE.test(trimmed)
}

export interface ResolveEffectiveTurnEffortInput {
  baseEffort?: string | null
  workerQuotaState?: string | null
  reserveEffortLevel?: AgyEffortLevel | string | null
  strategy?: ReserveEffortStrategy | string | null
  model?: string | null
  lane?: WatchLane
  env?: Record<string, string | undefined>
}

/**
 * Pure monotonic step-down effort resolver for protected Frontdesk reserve turns:
 * - Active ONLY when `workerQuotaState === 'reserve_only'` and `lane !== 'worker'`.
 * - Steps `high`/`xhigh`/`max` down to `reserveEffortLevel` (default `'medium'`); NEVER steps `low`/`none` UP!
 * - Honors instant env rollback `RESERVE_EFFORT_APPLY_STRATEGY=prompt_only_no_respawn`.
 */
export function resolveEffectiveTurnEffort(input: ResolveEffectiveTurnEffortInput): string | undefined {
  const baseEffort =
    typeof input.baseEffort === 'string' && input.baseEffort.trim() ? input.baseEffort.trim() : undefined
  const env = input.env ?? process.env
  if (input.lane === 'worker' || input.workerQuotaState !== 'reserve_only') return baseEffort

  const strategy =
    normalizeReserveEffortStrategy(input.strategy) ??
    normalizeReserveEffortStrategy(env.RESERVE_EFFORT_APPLY_STRATEGY) ??
    DEFAULT_RESERVE_EFFORT_APPLY_STRATEGY
  if (strategy !== 'cli_flag_respawn') return baseEffort

  let target: AgyEffortLevel | null
  if (input.reserveEffortLevel === null) {
    target = null
  } else if (input.reserveEffortLevel !== undefined) {
    target = normalizeEffortLevel(input.reserveEffortLevel)
  } else {
    const raw = env.FRONTDESK_RESERVE_EFFORT_LEVEL?.trim().toLowerCase()
    target =
      raw === 'null' || raw === 'off' || raw === 'disabled'
        ? null
        : (normalizeEffortLevel(raw) ?? DEFAULT_RESERVE_EFFORT_LEVEL)
  }
  if (!target) return baseEffort

  const currentKnown = normalizeEffortLevel(baseEffort) ?? inferImplicitModelEffort(input.model)
  if (currentKnown !== null && AGY_EFFORT_RANK[currentKnown] <= AGY_EFFORT_RANK[target]) {
    return baseEffort
  }
  return target
}

function resolveFallbackModel(
  config: WatchConfig,
  req: RunnerTurnRequest,
  env: Record<string, string | undefined>,
): string | undefined {
  if (req.model) return req.model
  if (req.lane === 'frontdesk') {
    const envFrontdesk = env.AR_WATCH_FRONTDESK_MODEL?.trim() || undefined
    return (
      config.frontdeskModel ??
      envFrontdesk ??
      (config.runner === 'agy' ? DEFAULT_FRONTDESK_AGY_MODEL : config.model)
    )
  }
  if (req.lane === 'worker') {
    return config.workerModel ?? config.model ?? (config.runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : undefined)
  }
  return config.model
}

export function resolveTurnEffortForWatch(
  config: WatchConfig,
  req: RunnerTurnRequest,
  env: Record<string, string | undefined> = process.env,
  resolvedModel?: string,
): string | undefined {
  const baseEffort = req.effort ?? (req.lane === 'frontdesk' ? config.frontdeskEffort : config.effort)
  const lane = req.lane ?? 'single'
  if (lane === 'worker') return baseEffort

  const laneQuota = req.project.usageSummary?.laneQuota
  const workerQuotaState =
    laneQuota?.enabled !== false
      ? (laneQuota?.workerQuotaState ?? req.project.usageSummary?.workerQuotaState ?? null)
      : null
  if (workerQuotaState !== 'reserve_only') return baseEffort

  const runtimeEnt = req.project.runtimeEntitlements ?? null
  const strategy =
    normalizeReserveEffortStrategy(env.RESERVE_EFFORT_APPLY_STRATEGY) ??
    normalizeReserveEffortStrategy(runtimeEnt?.reserveEffortApplyStrategy) ??
    normalizeReserveEffortStrategy(laneQuota?.policyMeta?.reserveEffortApplyStrategy) ??
    DEFAULT_RESERVE_EFFORT_APPLY_STRATEGY

  const envLevelRaw = env.FRONTDESK_RESERVE_EFFORT_LEVEL?.trim().toLowerCase()
  const reserveEffortLevel: AgyEffortLevel | null =
    envLevelRaw === 'null' || envLevelRaw === 'off' || envLevelRaw === 'disabled'
      ? null
      : envLevelRaw
        ? (normalizeEffortLevel(envLevelRaw) ?? DEFAULT_RESERVE_EFFORT_LEVEL)
        : runtimeEnt && 'reserveEffortLevel' in runtimeEnt
          ? (runtimeEnt.reserveEffortLevel ?? null)
          : laneQuota?.policyMeta && 'reserveEffortLevel' in laneQuota.policyMeta
            ? (laneQuota.policyMeta.reserveEffortLevel ?? null)
            : DEFAULT_RESERVE_EFFORT_LEVEL

  return resolveEffectiveTurnEffort({
    baseEffort,
    workerQuotaState,
    reserveEffortLevel,
    strategy,
    model: resolvedModel ?? resolveFallbackModel(config, req, env),
    lane,
    env,
  })
}

export function resolveFrontdeskUpgradeAdvisorNote(project: Project): string {
  const custom = project.usageSummary?.laneQuota?.policyMeta?.messages?.frontdeskUpgradeAdvisorNote
  return typeof custom === 'string' && custom.trim().length > 0
    ? custom.trim()
    : DEFAULT_FRONTDESK_UPGRADE_ADVISOR_NOTE
}

export interface WatchRuntimeEntitlementEvaluation {
  allowed: boolean
  downgraded: boolean
  swarmEntitled: boolean
  liveTeamBoardEntitled: boolean
  allowSwarmBoardRelay: boolean
  stripSwarmSlashDirective: boolean
  requestedMode: CollaborationMode
  effectiveCollaborationMode: CollaborationMode
  effectiveModeLabel: 'swarm' | 'teamwork' | 'single'
  reason: 'allowed' | 'entitlement_required' | 'worker_quota_reserve_only'
  upgradePlanName: string | null
  noticeBlock: string | null
}

export type WatchRuntimeEntitlementInput =
  | ProjectEvent
  | readonly ProjectEvent[]
  | {
      event?: ProjectEvent | null
      events?: readonly ProjectEvent[]
      collaborationMode?: CollaborationMode
      slashCommand?: string | null
      dispatch?: StudioDispatchRequest | null
    }
  | null
  | undefined

function sanitizeLabel(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(/[\r\n\t<>]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return cleaned ? cleaned.slice(0, maxLen) : null
}

export function formatEntitlementNoticeBlock(params: {
  reason: 'entitlement_required' | 'worker_quota_reserve_only'
  effectiveMode: 'teamwork' | 'single'
  planName?: string | null
  upgradePlanName?: string | null
}): string {
  const safePlan = sanitizeLabel(params.planName)
  const safeUpgrade = sanitizeLabel(params.upgradePlanName)
  return [
    '<entitlement_notice untrustedTelemetry="false">',
    'Feature: swarm_collaboration',
    `Status: ${params.effectiveMode === 'single' ? 'downgraded_to_frontdesk_single' : 'downgraded_to_teamwork'}`,
    `Reason: ${params.reason}`,
    ...(safePlan ? [`Current Plan: ${safePlan}`] : []),
    ...(safeUpgrade ? [`Upgrade Plan: ${safeUpgrade}`] : []),
    'Guidance:',
    params.effectiveMode === 'single'
      ? '- Multi-expert Swarm collaboration and background workers are currently unavailable. Continue helping the customer directly in Frontdesk dialogue using existing workspace files and clear planning.'
      : '- Multi-expert Swarm collaboration (`/swarm` / `swarm` tool) is NOT enabled on the customer\'s current plan. Do NOT invoke the native `swarm` tool; complete the request cleanly using standard `teamwork` / Frontdesk collaboration without breaking flow.',
    safeUpgrade
      ? `- Calmly let the customer know once in plain language that upgrading to "${safeUpgrade}" unlocks multi-expert Swarm collaboration and the Live Team Board—without pushy sales tone.`
      : '- Calmly let the customer know once in plain language that upgrading to a higher collaboration tier unlocks multi-expert Swarm collaboration—without pushy sales tone.',
    '- Never mention `<entitlement_notice>` tags, internal entitlement keys, or billing implementation terms to the customer.',
    '</entitlement_notice>',
  ].join('\n')
}

export function appendEntitlementNoticeSection(
  lines: string[],
  noticeBlock: string | null | undefined,
): void {
  if (noticeBlock && noticeBlock.trim()) lines.push('', noticeBlock.trim())
}

/** Authoritative Watch hard gate: downgrades `/swarm` or `swarm` dispatches when unentitled or `reserve_only`. */
export function evaluateWatchRuntimeEntitlement(
  project: Project,
  input?: WatchRuntimeEntitlementInput,
): WatchRuntimeEntitlementEvaluation {
  const runtimeEnt = project.runtimeEntitlements ?? null
  const swarmEntitled = runtimeEnt && Array.isArray(runtimeEnt.collaborationModes)
    ? runtimeEnt.collaborationModes.includes('swarm')
    : true
  const liveTeamBoardEntitled =
    runtimeEnt && typeof runtimeEnt.liveTeamBoard === 'boolean' ? runtimeEnt.liveTeamBoard : swarmEntitled
  const workerBlocked = isWorkerQuotaBlocked(project)

  let events: readonly ProjectEvent[] = []
  let explicitMode: CollaborationMode | undefined
  let slashCommand: string | null = null
  let dispatch: StudioDispatchRequest | null = null
  if (Array.isArray(input)) {
    events = input
  } else if (input && typeof input === 'object' && 'payload' in input && 'actor' in input) {
    events = [input as ProjectEvent]
  } else if (input && typeof input === 'object') {
    const o = input as {
      event?: ProjectEvent | null
      events?: readonly ProjectEvent[]
      collaborationMode?: CollaborationMode
      slashCommand?: string | null
      dispatch?: StudioDispatchRequest | null
    }
    events = o.events ?? (o.event ? [o.event] : [])
    explicitMode = o.collaborationMode
    slashCommand = o.slashCommand ?? null
    dispatch = o.dispatch ?? null
  }

  let eventRequestsSwarm = false
  let serverDowngradedSwarm = false
  let eventUpgradePlanName: string | null = null
  for (const evt of events) {
    const inspected = inspectCustomerEventSlashCommand(evt)
    if (inspected?.kind === 'allowed' && inspected.allowedCommand === 'swarm') eventRequestsSwarm = true
    if (evt.actor.role === 'customer' && evt.payload.kind === 'text') {
      const meta = evt.payload.meta && typeof evt.payload.meta === 'object' ? (evt.payload.meta as Record<string, unknown>) : null
      if (meta?.swarmDowngradedByEntitlement === true) serverDowngradedSwarm = true
      const upg = meta?.upgradeTarget && typeof meta.upgradeTarget === 'object' ? (meta.upgradeTarget as Record<string, unknown>) : null
      if (typeof upg?.planName === 'string' && upg.planName.trim()) eventUpgradePlanName = upg.planName.trim()
    }
  }

  const swarmRequested =
    explicitMode === 'swarm' ||
    slashCommand?.toLowerCase() === 'swarm' ||
    dispatch?.collaborationMode === 'swarm' ||
    eventRequestsSwarm ||
    extractCollaborationModeFromEvents(events) === 'swarm'
  const upgradePlanName = sanitizeLabel(runtimeEnt?.swarmUpgradePlanName) ?? sanitizeLabel(eventUpgradePlanName)
  const allowSwarmBoardRelay = swarmEntitled && liveTeamBoardEntitled && !workerBlocked

  if (serverDowngradedSwarm || (swarmRequested && (!swarmEntitled || workerBlocked))) {
    const reason = !swarmEntitled || serverDowngradedSwarm ? 'entitlement_required' : 'worker_quota_reserve_only'
    const effectiveModeLabel: 'teamwork' | 'single' = workerBlocked ? 'single' : 'teamwork'
    return {
      allowed: false, downgraded: true, swarmEntitled, liveTeamBoardEntitled, allowSwarmBoardRelay: false,
      stripSwarmSlashDirective: true, requestedMode: 'swarm', effectiveCollaborationMode: 'teamwork',
      effectiveModeLabel, reason, upgradePlanName,
      noticeBlock: formatEntitlementNoticeBlock({
        reason, effectiveMode: effectiveModeLabel, planName: runtimeEnt?.planName ?? null, upgradePlanName,
      }),
    }
  }

  const resolvedMode: CollaborationMode = swarmRequested ? 'swarm' : 'teamwork'
  return {
    allowed: true, downgraded: false, swarmEntitled, liveTeamBoardEntitled, allowSwarmBoardRelay,
    stripSwarmSlashDirective: false, requestedMode: resolvedMode, effectiveCollaborationMode: resolvedMode,
    effectiveModeLabel: resolvedMode, reason: 'allowed', upgradePlanName, noticeBlock: null,
  }
}

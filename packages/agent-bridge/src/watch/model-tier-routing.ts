// Agent-driven Fast/Heavy model-tier routing for Watch workers.
// Watch NEVER guesses tiers from `taskType` — model selection stays 100% in the Agent's hands:
// only explicit Agent-chosen `dispatch.modelTier === 'fast'` downshifts to `AR_WATCH_FAST_MODEL`
// (default Gemini Helium, ZERO Claude fallback), while explicit `req.model` always takes precedence.
import {
  AGY_EFFORT_RANK,
  canPassAgyEffortFlag,
  normalizeEffortLevel,
  resolveTurnEffortForWatch,
  type AgyEffortLevel,
} from './entitlements-effort.ts'
import {
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_WORKER_AGY_MODEL,
  type RunnerTurnRequest,
  type StudioDispatchModelTier,
  type WatchConfig,
} from './types.ts'

export const DEFAULT_FAST_WORKER_AGY_MODEL = 'Gemini Helium (High)'
export const DEFAULT_FAST_WORKER_AGY_EFFORT: AgyEffortLevel = 'medium'

const LEGACY_FRONTDESK_AGY_MODELS = new Set([
  'gemini helium (low)',
  'gemini-helium-low',
])

const FAST_TIER_DISABLED_VALUES = new Set(['off', 'disabled', 'none', 'inherit'])
const FORBIDDEN_CLAUDE_MODEL_RE =
  /(?:^|[^a-z])(claude|anthropic|sonnet|haiku|opus)(?:$|[^a-z])/i

export function isLegacyFrontdeskProfileModel(
  model: string | undefined | null,
  runner: WatchConfig['runner'] = 'agy',
): boolean {
  if (runner !== 'agy') return false
  const normalized = typeof model === 'string' ? model.trim().toLowerCase() : ''
  return normalized.length > 0 && LEGACY_FRONTDESK_AGY_MODELS.has(normalized)
}

export function normalizeDispatchModelTier(raw: unknown): StudioDispatchModelTier | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  return lower === 'fast' || lower === 'heavy' ? lower : undefined
}

export function isForbiddenFastTierModel(model: string | undefined | null): boolean {
  const trimmed = typeof model === 'string' ? model.trim() : ''
  return trimmed.length > 0 && FORBIDDEN_CLAUDE_MODEL_RE.test(trimmed)
}

export function resolveFastWorkerModel(
  config: Pick<WatchConfig, 'runner'>,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const rawOverride = env.AR_WATCH_FAST_MODEL?.trim()
  if (rawOverride) {
    if (FAST_TIER_DISABLED_VALUES.has(rawOverride.toLowerCase())) return undefined
    if (!isForbiddenFastTierModel(rawOverride)) return rawOverride
  }
  return config.runner === 'agy' ? DEFAULT_FAST_WORKER_AGY_MODEL : undefined
}

export function resolveFastWorkerEffort(
  baseEffort: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const rawOverride = env.AR_WATCH_FAST_EFFORT?.trim().toLowerCase()
  if (rawOverride === 'off' || rawOverride === 'disabled' || rawOverride === 'inherit') {
    return baseEffort
  }
  const explicitTarget = rawOverride ? normalizeEffortLevel(rawOverride) : null
  if (explicitTarget) return explicitTarget
  const target = DEFAULT_FAST_WORKER_AGY_EFFORT
  const current = normalizeEffortLevel(baseEffort)
  if (current !== null && AGY_EFFORT_RANK[current] <= AGY_EFFORT_RANK[target]) {
    return baseEffort
  }
  return target
}

export function resolveWatchLaneModel(
  config: WatchConfig,
  req: RunnerTurnRequest,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const explicitModel = req.model?.trim()
  if (explicitModel) return explicitModel
  if (req.lane === 'frontdesk') {
    const envFrontdesk = env.AR_WATCH_FRONTDESK_MODEL?.trim() || undefined
    return (
      config.frontdeskModel ??
      envFrontdesk ??
      (config.runner === 'agy' ? DEFAULT_FRONTDESK_AGY_MODEL : config.model)
    )
  }
  if (req.lane === 'worker') {
    if (normalizeDispatchModelTier(req.dispatch?.modelTier) === 'fast') {
      const fastModel = resolveFastWorkerModel(config, env)
      if (fastModel) return fastModel
    }
    return (
      config.workerModel ??
      config.model ??
      (config.runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : undefined)
    )
  }
  return config.model
}

export function resolveWatchLaneEffort(
  config: WatchConfig,
  req: RunnerTurnRequest,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const effectiveModel = resolveWatchLaneModel(config, req, env)
  if (config.runner === 'agy' && !canPassAgyEffortFlag(effectiveModel)) {
    return undefined
  }
  if (
    req.lane === 'worker' &&
    !req.model?.trim() &&
    !req.effort?.trim() &&
    normalizeDispatchModelTier(req.dispatch?.modelTier) === 'fast' &&
    resolveFastWorkerModel(config, env) !== undefined
  ) {
    return resolveFastWorkerEffort(config.effort, env)
  }
  return resolveTurnEffortForWatch(config, req, env, effectiveModel)
}

// Bucket 4 PR 1: Lightweight non-blocking Watch Worker Quota Headroom Probe.
// Priority order:
//   1. Reactive `429 -> cooldown` circuit breaker (highest priority while cooldownUntil > now)
//   2. Cached `agy usage --json` CLI probe (refreshed every 60s, short 5s timeout, fail-open)
//   3. Local rolling 5-hour token burn estimator (`soft_5h`) fallback
//   4. Safe default (`quotaHeadroomPct = 100`, `quotaSource = 'unknown'`)
import { spawn } from 'node:child_process'
import type {
  WatchWorkerQuotaSource,
  WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'

export const DEFAULT_QUOTA_PROBE_INTERVAL_MS = 60_000
export const DEFAULT_QUOTA_PROBE_TIMEOUT_MS = 5_000
export const DEFAULT_COOLDOWN_DURATION_MS = 10 * 60_000
export const DEFAULT_SOFT_5H_TOKEN_BUDGET = 10_000_000
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000

export type WorkerQuotaTelemetrySource =
  | 'rate_limit_429'
  | 'env_override'
  | 'custom_probe'
  | 'agy_usage'
  | 'soft_5h'
  | 'unknown'

export interface WorkerQuotaSnapshot {
  status: Extract<WatchWorkerStatus, 'online' | 'cooldown'>
  quotaHeadroomPct: number
  quota5hUsedPct: number | null
  quotaSource: WatchWorkerQuotaSource
  quotaTelemetrySource: WorkerQuotaTelemetrySource
  quotaResetAt: string | null
  cooldownUntil: string | null
}

export interface ParsedAgyUsageResult {
  quotaHeadroomPct: number
  quota5hUsedPct: number | null
  quotaResetAt: string | null
}

export type CustomQuotaProbeFn = () =>
  | Promise<ParsedAgyUsageResult | number | null | undefined>
  | ParsedAgyUsageResult
  | number
  | null
  | undefined

export type AgyUsageExecFn = (
  agyBin: string,
  args: string[],
  timeoutMs: number,
) => Promise<string>

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 100
  return Math.max(0, Math.min(100, Math.round(value)))
}

function asIsoOrNull(val: unknown): string | null {
  if (typeof val !== 'string' || !val.trim()) return null
  const ms = Date.parse(val.trim())
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * Parse output from `agy usage --json` (or plain-text `agy usage` fallback) into a bounded
 * `[0..100]` headroom percentage. Returns null if output is unrecognized so callers fall back cleanly.
 */
export function parseAgyUsageOutput(raw: string): ParsedAgyUsageResult | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const w5h =
        parsed.window5h && typeof parsed.window5h === 'object'
          ? (parsed.window5h as Record<string, unknown>)
          : parsed.quota && typeof parsed.quota === 'object'
            ? (parsed.quota as Record<string, unknown>)
            : null

      const remainingCandidate =
        typeof parsed.quotaHeadroomPct === 'number'
          ? parsed.quotaHeadroomPct
          : typeof parsed.headroomPct === 'number'
            ? parsed.headroomPct
            : typeof parsed.remainingPct === 'number'
              ? parsed.remainingPct
              : typeof parsed.remainingPercent === 'number'
                ? parsed.remainingPercent
                : typeof w5h?.remainingPct === 'number'
                  ? w5h.remainingPct
                  : typeof w5h?.remainingPercent === 'number'
                    ? w5h.remainingPercent
                    : null

      const usedCandidate =
        typeof parsed.quota5hUsedPct === 'number'
          ? parsed.quota5hUsedPct
          : typeof parsed.usedPct === 'number'
            ? parsed.usedPct
            : typeof parsed.usedPercent === 'number'
              ? parsed.usedPercent
              : typeof w5h?.usedPct === 'number'
                ? w5h.usedPct
                : typeof w5h?.usedPercent === 'number'
                  ? w5h.usedPercent
                  : null

      const resetAt =
        asIsoOrNull(parsed.quotaResetAt) ??
        asIsoOrNull(parsed.resetAt) ??
        asIsoOrNull(w5h?.resetAt)

      if (remainingCandidate !== null) {
        const headroom = clampPct(remainingCandidate)
        const used = usedCandidate !== null ? clampPct(usedCandidate) : 100 - headroom
        return { quotaHeadroomPct: headroom, quota5hUsedPct: used, quotaResetAt: resetAt }
      }
      if (usedCandidate !== null) {
        const used = clampPct(usedCandidate)
        return { quotaHeadroomPct: 100 - used, quota5hUsedPct: used, quotaResetAt: resetAt }
      }
    }
  } catch {
    // Fall through to plain-text parsing
  }

  const remainingMatch = trimmed.match(/(?:remaining|headroom)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*%/i)
  if (remainingMatch?.[1]) {
    const headroom = clampPct(Number(remainingMatch[1]))
    return { quotaHeadroomPct: headroom, quota5hUsedPct: 100 - headroom, quotaResetAt: null }
  }
  const usedMatch = trimmed.match(/(?:5h\s*usage|used|utilization)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*%/i)
  if (usedMatch?.[1]) {
    const used = clampPct(Number(usedMatch[1]))
    return { quotaHeadroomPct: 100 - used, quota5hUsedPct: used, quotaResetAt: null }
  }

  return null
}

/**
 * Detect upstream HTTP 429 / quota exhaustion signals from runner error or stderr text.
 */
export function detectRateLimit429InText(
  text: string | null | undefined,
): { is429: boolean; retryAfterMs?: number } {
  if (!text) return { is429: false }
  const is429 =
    /\b429\b/.test(text) ||
    /resource[_\s-]?exhausted/i.test(text) ||
    /rate[\s_-]*limit(?:ed|\s+exceeded)?/i.test(text) ||
    /quota[\s_-]*exceeded/i.test(text) ||
    /too\s+many\s+requests/i.test(text)
  if (!is429) return { is429: false }

  const retrySecMatch = text.match(/retry[-_\s]?after\s*[:=]?\s*(\d+)\s*(s|sec|seconds?)?/i)
  if (retrySecMatch?.[1]) {
    const sec = Number(retrySecMatch[1])
    if (Number.isFinite(sec) && sec > 0 && sec <= 86_400) {
      return { is429: true, retryAfterMs: sec * 1000 }
    }
  }
  return { is429: true }
}

function defaultExecAgyUsage(
  agyBin: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(agyBin, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let stdout = ''
    let settled = false
    const finish = (err: Error | null, output?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(output ?? '')
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(new Error(`agy usage probe timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 64 * 1024) {
        stdout += chunk.toString('utf8')
      }
    })
    child.once('error', (err) => finish(err))
    child.once('close', (code) => {
      if (code === 0) finish(null, stdout)
      else finish(new Error(`agy usage exited with code ${code ?? 'null'}`))
    })
  })
}

function defaultExecShellQuotaProbe(command: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      shell: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    let stdout = ''
    let settled = false
    const finish = (err: Error | null, output?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(output ?? '')
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(new Error(`custom quota probe timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 64 * 1024) {
        stdout += chunk.toString('utf8')
      }
    })
    child.once('error', (err) => finish(err))
    child.once('close', (code) => {
      if (code === 0) finish(null, stdout)
      else finish(new Error(`custom quota probe exited with code ${code ?? 'null'}`))
    })
  })
}

export function parseQuotaPctOverride(raw: string | number | undefined | null): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim().replace(/%$/, ''))
  if (!Number.isFinite(num)) return null
  return clampPct(num)
}

export interface WorkerQuotaProbeOptions {
  runner: string
  agyBin?: string
  enableCliProbe?: boolean
  probeIntervalMs?: number
  probeTimeoutMs?: number
  defaultCooldownMs?: number
  soft5hTokenBudget?: number
  /** Static/env quota headroom override (0..100, e.g. AGENTROUTER_WORKER_QUOTA_PCT). */
  quotaPctOverride?: number | null
  /** Optional dynamic env reader for AGENTROUTER_WORKER_QUOTA_PCT / AR_WATCH_QUOTA_PCT. */
  env?: Record<string, string | undefined>
  /** Pluggable local quota probe callback returning 0..100 headroom or parsed usage result. */
  customProbe?: CustomQuotaProbeFn
  /** Optional local shell probe command (AGENTROUTER_WORKER_QUOTA_PROBE_CMD) outputting JSON or "%". */
  quotaProbeCmd?: string
  execProbe?: AgyUsageExecFn
  execShellProbe?: (command: string, timeoutMs: number) => Promise<string>
  nowFn?: () => number
}

export class WorkerQuotaProbe {
  private readonly runner: string
  private readonly agyBin: string
  private readonly enableCliProbe: boolean
  private readonly probeIntervalMs: number
  private readonly probeTimeoutMs: number
  private readonly defaultCooldownMs: number
  private readonly soft5hTokenBudget: number
  private readonly staticQuotaPctOverride: number | null
  private readonly envRef?: Record<string, string | undefined>
  private readonly customProbe?: CustomQuotaProbeFn
  private readonly quotaProbeCmd?: string
  private readonly execProbe: AgyUsageExecFn
  private readonly execShellProbe: (command: string, timeoutMs: number) => Promise<string>
  private readonly nowFn: () => number

  private cachedCliUsage:
    | (ParsedAgyUsageResult & { fetchedAtMs: number; telemetrySource: 'custom_probe' | 'agy_usage' })
    | null = null
  private lastProbeAttemptAtMs = 0
  private probeInFlight: Promise<void> | null = null
  private cooldownUntilMs: number | null = null
  private readonly burnBuckets: Array<{ ts: number; tokens: number }> = []

  constructor(options: WorkerQuotaProbeOptions) {
    this.runner = options.runner
    this.agyBin = options.agyBin?.trim() || 'agy'
    this.enableCliProbe = options.enableCliProbe ?? options.runner === 'agy'
    this.probeIntervalMs = Math.max(1_000, options.probeIntervalMs ?? DEFAULT_QUOTA_PROBE_INTERVAL_MS)
    this.probeTimeoutMs = Math.max(250, options.probeTimeoutMs ?? DEFAULT_QUOTA_PROBE_TIMEOUT_MS)
    this.defaultCooldownMs = Math.max(1_000, options.defaultCooldownMs ?? DEFAULT_COOLDOWN_DURATION_MS)
    this.soft5hTokenBudget = Math.max(
      100_000,
      options.soft5hTokenBudget ??
        (Number(process.env.AR_WATCH_SOFT_5H_TOKEN_BUDGET) || DEFAULT_SOFT_5H_TOKEN_BUDGET),
    )
    this.staticQuotaPctOverride = parseQuotaPctOverride(options.quotaPctOverride)
    this.envRef = options.env
    this.customProbe = options.customProbe
    this.quotaProbeCmd = options.quotaProbeCmd?.trim() || undefined
    this.execProbe = options.execProbe ?? defaultExecAgyUsage
    this.execShellProbe = options.execShellProbe ?? defaultExecShellQuotaProbe
    this.nowFn = options.nowFn ?? (() => Date.now())
  }

  private resolveEnvQuotaPctOverride(): number | null {
    if (this.staticQuotaPctOverride !== null) {
      return this.staticQuotaPctOverride
    }
    const sourceEnv = this.envRef ?? process.env
    return parseQuotaPctOverride(
      sourceEnv.AGENTROUTER_WORKER_QUOTA_PCT ?? sourceEnv.AR_WATCH_QUOTA_PCT,
    )
  }

  recordTokenBurn(tokens: number, nowMs = this.nowFn()): void {
    const safe = Math.max(0, Math.floor(tokens))
    if (safe <= 0) return
    this.burnBuckets.push({ ts: nowMs, tokens: safe })
    this.pruneBurnBuckets(nowMs)
  }

  recordRateLimit429(retryAfterMs?: number, nowMs = this.nowFn()): string {
    const duration =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(24 * 60 * 60 * 1000, Math.max(1_000, Math.ceil(retryAfterMs)))
        : this.defaultCooldownMs
    const until = nowMs + duration
    if (this.cooldownUntilMs === null || until > this.cooldownUntilMs) {
      this.cooldownUntilMs = until
    }
    return new Date(this.cooldownUntilMs).toISOString()
  }

  clearCooldown(): void {
    this.cooldownUntilMs = null
  }

  isInCooldown(nowMs = this.nowFn()): boolean {
    if (this.cooldownUntilMs === null) return false
    if (nowMs >= this.cooldownUntilMs) {
      this.cooldownUntilMs = null
      return false
    }
    return true
  }

  async refreshIfStale(force = false): Promise<WorkerQuotaSnapshot> {
    const nowMs = this.nowFn()
    const hasProbeSource =
      Boolean(this.customProbe) ||
      Boolean(this.quotaProbeCmd) ||
      (this.enableCliProbe && this.runner === 'agy')
    if (
      hasProbeSource &&
      (force ||
        this.lastProbeAttemptAtMs === 0 ||
        nowMs - this.lastProbeAttemptAtMs >= this.probeIntervalMs)
    ) {
      if (!this.probeInFlight) {
        this.lastProbeAttemptAtMs = nowMs
        this.probeInFlight = this.runCliProbe(nowMs).finally(() => {
          this.probeInFlight = null
        })
      }
      await this.probeInFlight
    }
    return this.getSnapshot(this.nowFn())
  }

  private async runCliProbe(nowMs: number): Promise<void> {
    if (this.customProbe) {
      try {
        const res = await this.customProbe()
        if (typeof res === 'number' && Number.isFinite(res)) {
          const headroom = clampPct(res)
          this.cachedCliUsage = {
            quotaHeadroomPct: headroom,
            quota5hUsedPct: 100 - headroom,
            quotaResetAt: null,
            fetchedAtMs: nowMs,
            telemetrySource: 'custom_probe',
          }
          return
        }
        if (res && typeof res === 'object') {
          this.cachedCliUsage = {
            quotaHeadroomPct: clampPct(res.quotaHeadroomPct),
            quota5hUsedPct: res.quota5hUsedPct !== null ? clampPct(res.quota5hUsedPct) : null,
            quotaResetAt: res.quotaResetAt,
            fetchedAtMs: nowMs,
            telemetrySource: 'custom_probe',
          }
          return
        }
      } catch {
        // Fall through to shell/CLI probe or soft_5h fallback
      }
    }

    if (this.quotaProbeCmd) {
      try {
        const stdout = await this.execShellProbe(this.quotaProbeCmd, this.probeTimeoutMs)
        const trimmed = stdout.trim()
        const parsed =
          parseAgyUsageOutput(trimmed) ??
          (() => {
            const numeric = parseQuotaPctOverride(trimmed)
            return numeric !== null
              ? { quotaHeadroomPct: numeric, quota5hUsedPct: 100 - numeric, quotaResetAt: null }
              : null
          })()
        if (parsed) {
          this.cachedCliUsage = {
            ...parsed,
            fetchedAtMs: nowMs,
            telemetrySource: 'custom_probe',
          }
          return
        }
      } catch {
        // Fall through cleanly
      }
    }

    if (this.enableCliProbe && this.runner === 'agy') {
      try {
        const stdout = await this.execProbe(this.agyBin, ['usage', '--json'], this.probeTimeoutMs)
        const parsed = parseAgyUsageOutput(stdout)
        if (parsed) {
          this.cachedCliUsage = { ...parsed, fetchedAtMs: nowMs, telemetrySource: 'agy_usage' }
        }
      } catch {
        // Fail-open: `agy usage` may not exist or may time out; soft_5h/unknown fallback takes over
      }
    }
  }

  private pruneBurnBuckets(nowMs: number): void {
    const cutoff = nowMs - FIVE_HOURS_MS
    while (this.burnBuckets.length > 0 && this.burnBuckets[0]!.ts < cutoff) {
      this.burnBuckets.shift()
    }
  }

  getSnapshot(nowMs = this.nowFn()): WorkerQuotaSnapshot {
    if (this.isInCooldown(nowMs) && this.cooldownUntilMs !== null) {
      return {
        status: 'cooldown',
        quotaHeadroomPct: 0,
        quota5hUsedPct: 100,
        quotaSource: 'rate_limit_429',
        quotaTelemetrySource: 'rate_limit_429',
        quotaResetAt: new Date(this.cooldownUntilMs).toISOString(),
        cooldownUntil: new Date(this.cooldownUntilMs).toISOString(),
      }
    }

    const envOverridePct = this.resolveEnvQuotaPctOverride()
    if (envOverridePct !== null) {
      return {
        status: 'online',
        quotaHeadroomPct: envOverridePct,
        quota5hUsedPct: 100 - envOverridePct,
        quotaSource: 'agy_usage',
        quotaTelemetrySource: 'env_override',
        quotaResetAt: null,
        cooldownUntil: null,
      }
    }

    if (
      this.cachedCliUsage &&
      nowMs - this.cachedCliUsage.fetchedAtMs <= this.probeIntervalMs * 5
    ) {
      return {
        status: 'online',
        quotaHeadroomPct: this.cachedCliUsage.quotaHeadroomPct,
        quota5hUsedPct: this.cachedCliUsage.quota5hUsedPct,
        quotaSource: 'agy_usage',
        quotaTelemetrySource: this.cachedCliUsage.telemetrySource,
        quotaResetAt: this.cachedCliUsage.quotaResetAt,
        cooldownUntil: null,
      }
    }

    this.pruneBurnBuckets(nowMs)
    if (this.burnBuckets.length > 0) {
      let totalTokens = 0
      for (const b of this.burnBuckets) totalTokens += b.tokens
      const usedPct = clampPct((totalTokens / this.soft5hTokenBudget) * 100)
      return {
        status: 'online',
        quotaHeadroomPct: Math.max(0, 100 - usedPct),
        quota5hUsedPct: usedPct,
        quotaSource: 'soft_5h',
        quotaTelemetrySource: 'soft_5h',
        quotaResetAt: null,
        cooldownUntil: null,
      }
    }

    return {
      status: 'online',
      quotaHeadroomPct: 100,
      quota5hUsedPct: null,
      quotaSource: 'unknown',
      quotaTelemetrySource: 'unknown',
      quotaResetAt: null,
      cooldownUntil: null,
    }
  }
}

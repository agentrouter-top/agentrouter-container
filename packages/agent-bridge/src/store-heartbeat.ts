// Optional, fail-open executor heartbeat reporter for AgentRouter Store Project Control Plane.
// Contract: POST /api/agentrouter/v1/projects/{projectId}/executors/heartbeat
// Active ONLY when AR_STORE_API_URL + AR_STORE_PROJECT_ID + AR_STORE_TELEMETRY_TOKEN are all configured.
import os from 'node:os'

export const DEFAULT_STORE_HEARTBEAT_INTERVAL_MS = 30_000
export const DEFAULT_STORE_HEARTBEAT_JITTER_MS = 3_000
export const DEFAULT_STORE_HEARTBEAT_TIMEOUT_MS = 10_000
export const STORE_HEARTBEAT_BRIDGE_VERSION = '0.1.0'

const EXECUTOR_NODE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SENSITIVE_META_KEY_REGEX =
  /(?:secret|token|password|passwd|authorization|credential|api_?key|private_?key|cookie)/i
const MAX_META_DEPTH = 4
const MAX_META_BYTES = 4096
const MAX_LAST_ERROR_CHARS = 500

export interface StoreExecutorHeartbeatConfig {
  apiUrl: string
  projectId: string
  telemetryToken: string
  appId?: string
  nodeId?: string
  displayName?: string
  intervalMs?: number
  jitterMs?: number
  requestTimeoutMs?: number
}

export interface StoreExecutorHeartbeatResolution {
  config: StoreExecutorHeartbeatConfig | null
  missing: string[]
}

export interface StoreExecutorHeartbeatSnapshot {
  runner: string
  profileRecipe?: string | null
  profileVersion?: string | null
  mcpToolCount?: number
  maxConcurrency: number
  activeJobs: number
  queuedJobs: number
  lastLatencyMs?: number | null
  lastError?: string | null
  meta?: Record<string, unknown>
}

export interface StoreExecutorHeartbeatPayload {
  nodeId: string
  appId?: string
  executorKind: 'local_device'
  displayName: string
  hostOs: string
  runner: string
  profileRecipe: string | null
  profileVersion: string | null
  mcpToolCount: number
  maxConcurrency: number
  activeJobs: number
  queuedJobs: number
  lastLatencyMs: number | null
  lastError: string | null
  meta: Record<string, unknown>
}

export interface StoreExecutorHeartbeatReporterOptions {
  config: StoreExecutorHeartbeatConfig
  getSnapshot: () => StoreExecutorHeartbeatSnapshot | Promise<StoreExecutorHeartbeatSnapshot>
  defaultNodeId?: string
  defaultDisplayName?: string
  hostOs?: string
  fetchImpl?: typeof fetch
  secretsToRedact?: readonly string[]
  randomFn?: () => number
  onLog?: (
    level: 'INFO' | 'WARN' | 'ERROR',
    event: string,
    fields: Record<string, string | number | boolean | null | undefined>,
  ) => void
}

function trimNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  return Math.max(min, Math.min(max, floored))
}

function stripControlChars(text: string): string {
  // Remove ASCII control characters except standard space (contract zero-secret & hygiene rule)
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ')
}

export function scrubHeartbeatSecrets(text: string, secrets: readonly string[] = []): string {
  let out = stripControlChars(text)
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue
    out = out.split(secret).join('[REDACTED]')
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]')
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  out = out.replace(/\b(?:ar_brg|art|nap|whsec)_[A-Za-z0-9._-]+\b/g, '[REDACTED]')
  out = out.replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]')
  out = out.replace(/(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, '$1[REDACTED]@')
  out = out.replace(
    /((?:AR_BRIDGE_TOKEN|AR_STORE_TELEMETRY_TOKEN)\s*[:=]\s*)([^\s"',;]+)/gi,
    '$1[REDACTED]',
  )
  return out
}

export function sanitizeExecutorNodeId(
  raw: string | undefined,
  fallback = 'local-executor',
): string {
  const candidate = trimNonEmpty(raw)
  if (candidate && EXECUTOR_NODE_ID_REGEX.test(candidate)) {
    return candidate
  }
  const normalized = (candidate ?? '')
    .replace(/[^A-Za-z0-9._:-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128)
  if (normalized && EXECUTOR_NODE_ID_REGEX.test(normalized)) {
    return normalized
  }
  return EXECUTOR_NODE_ID_REGEX.test(fallback) ? fallback : 'local-executor'
}

export function detectHostOs(info?: {
  platform?: string
  release?: string
  version?: string
}): string {
  const platform = info?.platform ?? os.platform()
  const release = info?.release ?? os.release()
  const version = info?.version ?? (typeof os.version === 'function' ? os.version() : '')

  if (platform === 'win32') {
    if (/Windows\s+11\b/i.test(version)) return 'Windows 11'
    const parts = release.split('.')
    const build = Number.parseInt(parts[2] ?? '', 10)
    if (parts[0] === '10' && Number.isFinite(build) && build >= 22_000) {
      return 'Windows 11'
    }
    const winMatch = version.match(/^(Windows(?:\s+Server)?\s+[0-9.]+)/i)
    if (winMatch?.[1]) {
      return winMatch[1].trim().slice(0, 64)
    }
    if (parts[0] === '10') return 'Windows 10'
    return 'Windows'
  }

  if (platform === 'darwin') {
    const major = Number.parseInt(release.split('.')[0] ?? '', 10)
    if (Number.isFinite(major) && major >= 20) {
      return `macOS ${major - 9}`
    }
    return 'macOS'
  }

  if (platform === 'linux') {
    return 'Linux'
  }

  const combined = `${platform} ${release}`.trim().slice(0, 64)
  return combined || 'Unknown'
}

export function sanitizeHeartbeatError(
  raw: string | null | undefined,
  secrets: readonly string[] = [],
): string | null {
  if (typeof raw !== 'string') return null
  const scrubbed = scrubHeartbeatSecrets(raw, secrets).replace(/\s+/g, ' ').trim()
  if (!scrubbed) return null
  return scrubbed.slice(0, MAX_LAST_ERROR_CHARS)
}

function sanitizeMetaValue(
  value: unknown,
  secrets: readonly string[],
  depth: number,
): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return scrubHeartbeatSecrets(value, secrets).slice(0, 256)
  if (depth >= MAX_META_DEPTH) return undefined
  if (Array.isArray(value)) {
    const arr: unknown[] = []
    for (const item of value.slice(0, 25)) {
      const cleaned = sanitizeMetaValue(item, secrets, depth + 1)
      if (cleaned !== undefined) arr.push(cleaned)
    }
    return arr
  }
  if (typeof value === 'object') {
    const obj: Record<string, unknown> = {}
    for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_META_KEY_REGEX.test(key)) {
        obj[key] = '[redacted]'
        continue
      }
      const cleaned = sanitizeMetaValue(entryVal, secrets, depth + 1)
      if (cleaned !== undefined) {
        obj[key] = cleaned
      }
    }
    return obj
  }
  return undefined
}

export function sanitizeHeartbeatMeta(
  meta: Record<string, unknown> | undefined,
  secrets: readonly string[] = [],
): Record<string, unknown> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {}
  const cleaned = sanitizeMetaValue(meta, secrets, 0)
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return {}
  const record = cleaned as Record<string, unknown>
  try {
    const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8')
    if (bytes <= MAX_META_BYTES) {
      return record
    }
  } catch {
    return {}
  }
  // Drop entries until payload fits safely inside the 4096-byte contract cap
  const trimmed: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(record)) {
    const candidate = { ...trimmed, [k]: v }
    try {
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_META_BYTES) {
        trimmed[k] = v
      }
    } catch {
      // skip unserializable entry
    }
  }
  return trimmed
}

export function resolveStoreHeartbeatConfig(input: {
  apiUrl?: string
  projectId?: string
  telemetryToken?: string
  appId?: string
  nodeId?: string
  displayName?: string
  intervalMs?: number
  jitterMs?: number
  requestTimeoutMs?: number
}): StoreExecutorHeartbeatResolution {
  const apiUrl = trimNonEmpty(input.apiUrl)?.replace(/\/+$/, '')
  const projectId = trimNonEmpty(input.projectId)
  const telemetryToken = trimNonEmpty(input.telemetryToken)

  const missing: string[] = []
  if (!apiUrl) missing.push('AR_STORE_API_URL')
  if (!projectId) missing.push('AR_STORE_PROJECT_ID')
  if (!telemetryToken) missing.push('AR_STORE_TELEMETRY_TOKEN')

  if (missing.length === 3) {
    return { config: null, missing: [] }
  }
  if (missing.length > 0) {
    return { config: null, missing }
  }

  return {
    config: {
      apiUrl: apiUrl!,
      projectId: projectId!,
      telemetryToken: telemetryToken!,
      appId: trimNonEmpty(input.appId),
      nodeId: trimNonEmpty(input.nodeId),
      displayName: trimNonEmpty(input.displayName),
      intervalMs: input.intervalMs,
      jitterMs: input.jitterMs,
      requestTimeoutMs: input.requestTimeoutMs,
    },
    missing: [],
  }
}

export function buildExecutorHeartbeatPayload(params: {
  config: StoreExecutorHeartbeatConfig
  snapshot: StoreExecutorHeartbeatSnapshot
  defaultNodeId?: string
  defaultDisplayName?: string
  hostOs?: string
  secretsToRedact?: readonly string[]
}): StoreExecutorHeartbeatPayload {
  const secrets = [params.config.telemetryToken, ...(params.secretsToRedact ?? [])].filter(Boolean)
  const nodeId = sanitizeExecutorNodeId(
    params.config.nodeId ?? params.defaultNodeId ?? os.hostname(),
  )
  const displayName = (
    trimNonEmpty(params.config.displayName) ??
    trimNonEmpty(params.defaultDisplayName) ??
    trimNonEmpty(os.hostname()) ??
    nodeId
  ).slice(0, 120)
  const hostOs = (trimNonEmpty(params.hostOs) ?? detectHostOs()).slice(0, 64)
  const runner = (trimNonEmpty(params.snapshot.runner) ?? 'custom').slice(0, 64)
  const appId = trimNonEmpty(params.config.appId)?.slice(0, 128)
  const profileRecipe = trimNonEmpty(params.snapshot.profileRecipe ?? undefined)?.slice(0, 120) ?? null
  const profileVersion =
    trimNonEmpty(params.snapshot.profileVersion ?? undefined)?.slice(0, 64) ?? null
  const lastLatencyMs =
    typeof params.snapshot.lastLatencyMs === 'number' &&
    Number.isFinite(params.snapshot.lastLatencyMs)
      ? clampInt(params.snapshot.lastLatencyMs, 0, 0, 3_600_000)
      : null

  const payload: StoreExecutorHeartbeatPayload = {
    nodeId,
    ...(appId ? { appId } : {}),
    executorKind: 'local_device',
    displayName,
    hostOs,
    runner,
    profileRecipe,
    profileVersion,
    mcpToolCount: clampInt(params.snapshot.mcpToolCount, 0, 0, 10_000),
    maxConcurrency: clampInt(params.snapshot.maxConcurrency, 1, 1, 64),
    activeJobs: clampInt(params.snapshot.activeJobs, 0, 0, 10_000),
    queuedJobs: clampInt(params.snapshot.queuedJobs, 0, 0, 100_000),
    lastLatencyMs,
    lastError: sanitizeHeartbeatError(params.snapshot.lastError, secrets),
    meta: sanitizeHeartbeatMeta(params.snapshot.meta, secrets),
  }

  return payload
}

export class StoreExecutorHeartbeatReporter {
  private readonly config: StoreExecutorHeartbeatConfig
  private readonly getSnapshot: () =>
    | StoreExecutorHeartbeatSnapshot
    | Promise<StoreExecutorHeartbeatSnapshot>
  private readonly defaultNodeId: string
  private readonly defaultDisplayName: string
  private readonly hostOs: string
  private readonly fetchImpl: typeof fetch
  private readonly secretsToRedact: string[]
  private readonly intervalMs: number
  private readonly jitterMs: number
  private readonly requestTimeoutMs: number
  private readonly randomFn: () => number
  private readonly onLog?: StoreExecutorHeartbeatReporterOptions['onLog']

  private timer: ReturnType<typeof setTimeout> | null = null
  private stopController: AbortController | null = null
  private running = false
  private stopped = false
  private archivedStopped = false
  private inFlight: Promise<boolean> | null = null
  private pendingReason: string | null = null
  private microtaskScheduled = false
  private consecutiveFailures = 0

  constructor(options: StoreExecutorHeartbeatReporterOptions) {
    this.config = {
      ...options.config,
      apiUrl: options.config.apiUrl.replace(/\/+$/, ''),
    }
    this.getSnapshot = options.getSnapshot
    this.defaultNodeId = options.defaultNodeId ?? os.hostname()
    this.defaultDisplayName = options.defaultDisplayName ?? os.hostname()
    this.hostOs = options.hostOs ?? detectHostOs()
    this.fetchImpl = options.fetchImpl ?? fetch
    this.secretsToRedact = [
      this.config.telemetryToken,
      ...(options.secretsToRedact ?? []),
    ].filter(Boolean)
    this.intervalMs = clampInt(
      options.config.intervalMs,
      DEFAULT_STORE_HEARTBEAT_INTERVAL_MS,
      50,
      75_000,
    )
    const defaultJitter = Math.min(
      DEFAULT_STORE_HEARTBEAT_JITTER_MS,
      Math.floor(this.intervalMs * 0.1),
    )
    this.jitterMs = clampInt(options.config.jitterMs, defaultJitter, 0, 10_000)
    this.requestTimeoutMs = clampInt(
      options.config.requestTimeoutMs,
      DEFAULT_STORE_HEARTBEAT_TIMEOUT_MS,
      250,
      30_000,
    )
    this.randomFn = options.randomFn ?? Math.random
    this.onLog = options.onLog
  }

  getEndpointUrl(): string {
    return `${this.config.apiUrl}/api/agentrouter/v1/projects/${encodeURIComponent(this.config.projectId)}/executors/heartbeat`
  }

  getNodeId(): string {
    return sanitizeExecutorNodeId(this.config.nodeId ?? this.defaultNodeId)
  }

  getDisplayName(): string {
    return (
      trimNonEmpty(this.config.displayName) ??
      trimNonEmpty(this.defaultDisplayName) ??
      this.getNodeId()
    ).slice(0, 120)
  }

  isRunning(): boolean {
    return this.running && !this.stopped && !this.archivedStopped
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.stopped = false
    this.archivedStopped = false
    this.stopController = new AbortController()
    this.scheduleNextTick()
    void this.sendNow('startup')
  }

  stop(): void {
    this.stopped = true
    this.running = false
    this.pendingReason = null
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.stopController?.abort()
    this.stopController = null
  }

  notifyTransition(reason = 'state_change'): void {
    if (!this.running || this.stopped || this.archivedStopped) return
    this.pendingReason = reason
    if (this.inFlight) return
    if (this.microtaskScheduled) return
    this.microtaskScheduled = true
    queueMicrotask(() => {
      this.microtaskScheduled = false
      if (!this.running || this.stopped || this.archivedStopped) {
        this.pendingReason = null
        return
      }
      const nextReason = this.pendingReason
      this.pendingReason = null
      if (nextReason) {
        void this.sendNow(nextReason)
      }
    })
  }

  async sendNow(reason = 'manual'): Promise<boolean> {
    if (this.stopped || this.archivedStopped) return false
    if (this.inFlight) {
      this.pendingReason = reason
      return this.inFlight
    }
    const run = this.executeSingleHeartbeat(reason).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = null
      }
      const followUp = this.pendingReason
      this.pendingReason = null
      if (followUp && this.running && !this.stopped && !this.archivedStopped) {
        void this.sendNow(followUp)
      }
    })
    this.inFlight = run
    return run
  }

  private computeNextDelayMs(): number {
    if (this.jitterMs <= 0) return this.intervalMs
    const delta = Math.round((this.randomFn() * 2 - 1) * this.jitterMs)
    return Math.max(50, this.intervalMs + delta)
  }

  private scheduleNextTick(): void {
    if (!this.running || this.stopped || this.archivedStopped) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const delayMs = this.computeNextDelayMs()
    this.timer = setTimeout(() => {
      this.timer = null
      if (!this.running || this.stopped || this.archivedStopped) return
      void this.sendNow('interval').finally(() => {
        if (this.running && !this.stopped && !this.archivedStopped) {
          this.scheduleNextTick()
        }
      })
    }, delayMs)
    this.timer.unref()
  }

  private async executeSingleHeartbeat(reason: string): Promise<boolean> {
    let payload: StoreExecutorHeartbeatPayload
    try {
      const snapshot = await this.getSnapshot()
      payload = buildExecutorHeartbeatPayload({
        config: this.config,
        snapshot,
        defaultNodeId: this.defaultNodeId,
        defaultDisplayName: this.defaultDisplayName,
        hostOs: this.hostOs,
        secretsToRedact: this.secretsToRedact,
      })
    } catch (err) {
      const msg = scrubHeartbeatSecrets(
        err instanceof Error ? err.message : String(err),
        this.secretsToRedact,
      ).slice(0, 240)
      this.onLog?.('WARN', 'store_heartbeat_snapshot_error', {
        projectId: this.config.projectId,
        nodeId: this.getNodeId(),
        reason,
        error: msg,
      })
      return false
    }

    const endpoint = this.getEndpointUrl()
    const timeoutController = new AbortController()
    const timeoutHandle = setTimeout(() => {
      timeoutController.abort()
    }, this.requestTimeoutMs)
    timeoutHandle.unref()

    const signal = this.stopController
      ? AbortSignal.any([this.stopController.signal, timeoutController.signal])
      : timeoutController.signal

    const startedAt = Date.now()
    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${this.config.telemetryToken}`,
        },
        body: JSON.stringify(payload),
        signal,
      })
      const latencyMs = Math.max(0, Date.now() - startedAt)

      if (response.ok) {
        this.consecutiveFailures = 0
        this.onLog?.('INFO', 'store_heartbeat_ok', {
          status: response.status,
          projectId: this.config.projectId,
          nodeId: payload.nodeId,
          activeJobs: payload.activeJobs,
          queuedJobs: payload.queuedJobs,
          maxConcurrency: payload.maxConcurrency,
          latencyMs,
          reason,
        })
        return true
      }

      this.consecutiveFailures += 1
      let errorCode = `HTTP_${response.status}`
      let detail = response.statusText || `HTTP ${response.status}`
      try {
        const text = await response.text()
        if (text) {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>
            if (typeof parsed.error === 'string' && parsed.error.trim()) {
              errorCode = parsed.error.trim()
            }
            if (typeof parsed.error_description === 'string' && parsed.error_description.trim()) {
              detail = parsed.error_description.trim()
            } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
              detail = parsed.message.trim()
            }
          } catch {
            detail = text
          }
        }
      } catch {
        // ignore body read error
      }

      const safeDetail = scrubHeartbeatSecrets(detail, this.secretsToRedact)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240)

      this.onLog?.('WARN', 'store_heartbeat_failed', {
        status: response.status,
        code: errorCode,
        projectId: this.config.projectId,
        nodeId: payload.nodeId,
        consecutiveFailures: this.consecutiveFailures,
        reason,
        error: safeDetail,
      })

      if (response.status === 409 && errorCode === 'PROJECT_ARCHIVED') {
        this.archivedStopped = true
        if (this.timer) {
          clearTimeout(this.timer)
          this.timer = null
        }
        this.onLog?.('WARN', 'store_heartbeat_stopped_archived', {
          projectId: this.config.projectId,
          nodeId: payload.nodeId,
        })
      }

      return false
    } catch (err) {
      if (this.stopped) return false
      this.consecutiveFailures += 1
      const rawMsg =
        timeoutController.signal.aborted && !this.stopped
          ? `Request timed out after ${this.requestTimeoutMs}ms`
          : err instanceof Error
            ? err.message
            : String(err)
      const safeMsg = scrubHeartbeatSecrets(rawMsg, this.secretsToRedact)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240)
      this.onLog?.('WARN', 'store_heartbeat_error', {
        projectId: this.config.projectId,
        nodeId: payload.nodeId,
        consecutiveFailures: this.consecutiveFailures,
        reason,
        error: safeMsg,
      })
      return false
    } finally {
      clearTimeout(timeoutHandle)
    }
  }
}

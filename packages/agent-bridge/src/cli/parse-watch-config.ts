// Watch daemon & watch --drain flag state, env defaults, and config validation.
import path from 'node:path'
import {
  DEFAULT_DRAIN_MAX_WAIT_MS,
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_FRONTDESK_IDLE_STALL_MS,
  DEFAULT_FRONTDESK_TIMEOUT_MS,
  DEFAULT_SESSION_AUTO_HANDOFF_ENABLED,
  DEFAULT_SESSION_COLD_CACHE_IDLE_MS,
  DEFAULT_SESSION_COLD_CACHE_MIN_TOKENS,
  DEFAULT_SESSION_MAX_BYTES_IN,
  DEFAULT_SESSION_MAX_CONTEXT_TOKENS,
  DEFAULT_SESSION_MAX_TRANSCRIPT_BYTES,
  DEFAULT_SESSION_MAX_TURNS,
  DEFAULT_SESSION_MAX_TURN_INPUT_BYTES,
  DEFAULT_WORKER_AGY_MODEL,
  isWatchMode,
  isWatchRunnerKind,
  isWatchWorkspaceMode,
  parseQuotaPctOverride,
  resolveSandboxdConfigFromEnv,
  type SandboxdNetworkMode,
  type WatchMode,
  type WatchRunnerKind,
  type WatchWorkspaceMode,
} from '../watch.ts'
import { parseBoolEnv, parseIntArg, type ParsedCliArgs } from './parse-shared.ts'

export interface WatchFlagState {
  watchModeRaw: string
  workspaceModeRaw: string
  runnerRaw: string
  model?: string
  frontdeskModel?: string
  workerModel?: string
  effort?: string
  frontdeskEffort?: string
  pollIntervalMs: number
  leaseTtlSeconds: number
  instructionsFile?: string
  customCmd?: string
  once: boolean
  logFile?: string
  maxConcurrentRuns: number
  maxConcurrentFrontdesk?: number
  maxConcurrentWorkers?: number
  maxConcurrentSpecialistsPerProject?: number
  isolationProfileId?: string
  strictIsolation: boolean
  explicitRunner: boolean
  explicitFrontdeskModel: boolean
  explicitWorkerModel: boolean
  explicitInstructionsFile: boolean
  explicitIsolationProfile: boolean
  explicitMaxSpecialists: boolean
  runTimeoutMs: number
  frontdeskTimeoutMs: number
  frontdeskIdleStallMs: number
  frontdeskWarmTtlMs: number
  agyBin?: string
  claudeBin?: string
  codexBin?: string
  agySkipPermissions: boolean
  agyNoServer: boolean
  useServer: boolean
  useSse: boolean
  smartStartupSeed: boolean
  emitCoordinatorReceipts: boolean
  storeApiUrl?: string
  storeProjectId?: string
  storeTelemetryToken?: string
  storeAppId?: string
  executorNodeId?: string
  workerId?: string
  machineLabel?: string
  workerTier?: string
  quotaPctOverride: number | null
  quotaProbeCmd?: string
  sandboxdBase: ReturnType<typeof resolveSandboxdConfigFromEnv>
  sandboxdEnabled: boolean
  sandboxdStrict: boolean
  sandboxdEndpoint: string
  sandboxdSocketPath?: string
  sandboxdNetworkMode: SandboxdNetworkMode
  authMode: 'keyring' | 'adc_payg' | 'api_key'
  workerHeartbeatIntervalMs?: number
  quotaProbeIntervalMs?: number
  executorDisplayName?: string
  storeHeartbeatIntervalMs?: number
  standbyGatePath?: string
  standbyTimeoutMs?: number
  sessionAutoHandoffEnabled: boolean
  sessionMaxTurns: number
  sessionMaxBytesIn: number
  sessionMaxTranscriptBytes: number
  sessionMaxTurnInputBytes: number
  sessionMaxContextTokens: number
  sessionColdCacheIdleMs: number
  sessionColdCacheMinTokens: number
  drain: boolean
  drainPid?: number | 'all'
  drainReason?: string
  drainWait: boolean
  drainTimeoutMs: number
  drainMaxWaitMs?: number
}

export function initWatchFlagState(env: Record<string, string | undefined>): WatchFlagState {
  const sandboxdBase = resolveSandboxdConfigFromEnv(env)
  const rawAuthMode = env.AR_WATCH_AUTH_MODE?.trim().toLowerCase()
  const authMode: 'keyring' | 'adc_payg' | 'api_key' =
    rawAuthMode === 'adc_payg' || rawAuthMode === 'api_key' || rawAuthMode === 'keyring'
      ? rawAuthMode
      : parseBoolEnv(env.AGY_ADC_AUTH, false)
        ? 'adc_payg'
        : 'keyring'

  return {
    watchModeRaw: env.AR_WATCH_MODE ?? 'dual',
    workspaceModeRaw: env.AR_WATCH_WORKSPACE_MODE ?? 'cloud_mcp',
    runnerRaw: env.AR_WATCH_RUNNER ?? 'agy',
    model: env.AR_WATCH_MODEL || undefined,
    frontdeskModel: env.AR_WATCH_FRONTDESK_MODEL || undefined,
    workerModel: env.AR_WATCH_WORKER_MODEL || undefined,
    effort: env.AR_WATCH_EFFORT || undefined,
    frontdeskEffort: env.AR_WATCH_FRONTDESK_EFFORT || undefined,
    pollIntervalMs: parseIntArg(env.AR_WATCH_POLL_MS, 3_000, 'AR_WATCH_POLL_MS'),
    leaseTtlSeconds: parseIntArg(env.AR_WATCH_LEASE_TTL, 300, 'AR_WATCH_LEASE_TTL'),
    instructionsFile: env.AR_WATCH_INSTRUCTIONS_FILE ? path.resolve(env.AR_WATCH_INSTRUCTIONS_FILE) : undefined,
    customCmd: env.AR_WATCH_CUSTOM_CMD || undefined,
    once: parseBoolEnv(env.AR_WATCH_ONCE, false),
    logFile: env.AR_WATCH_LOG_FILE ? path.resolve(env.AR_WATCH_LOG_FILE) : undefined,
    maxConcurrentRuns: parseIntArg(env.AR_WATCH_MAX_CONCURRENT, 3, 'AR_WATCH_MAX_CONCURRENT'),
    maxConcurrentFrontdesk: env.AR_WATCH_MAX_CONCURRENT_FRONTDESK
      ? parseIntArg(env.AR_WATCH_MAX_CONCURRENT_FRONTDESK, 6, 'AR_WATCH_MAX_CONCURRENT_FRONTDESK')
      : undefined,
    maxConcurrentWorkers: env.AR_WATCH_MAX_CONCURRENT_WORKERS
      ? parseIntArg(env.AR_WATCH_MAX_CONCURRENT_WORKERS, 4, 'AR_WATCH_MAX_CONCURRENT_WORKERS')
      : undefined,
    maxConcurrentSpecialistsPerProject: env.AR_WATCH_MAX_SPECIALISTS_PER_PROJECT
      ? parseIntArg(env.AR_WATCH_MAX_SPECIALISTS_PER_PROJECT, 3, 'AR_WATCH_MAX_SPECIALISTS_PER_PROJECT')
      : undefined,
    isolationProfileId: env.AR_WATCH_ISOLATION_PROFILE || undefined,
    strictIsolation: parseBoolEnv(env.AR_WATCH_STRICT_ISOLATION, false),
    explicitRunner: Boolean(env.AR_WATCH_RUNNER),
    explicitFrontdeskModel: Boolean(
      env.AR_WATCH_FRONTDESK_MODEL ||
        ((env.AR_WATCH_RUNNER ?? 'agy') !== 'agy' && env.AR_WATCH_MODEL),
    ),
    explicitWorkerModel: Boolean(env.AR_WATCH_WORKER_MODEL || env.AR_WATCH_MODEL),
    explicitInstructionsFile: Boolean(env.AR_WATCH_INSTRUCTIONS_FILE),
    explicitIsolationProfile: Boolean(env.AR_WATCH_ISOLATION_PROFILE),
    explicitMaxSpecialists: Boolean(env.AR_WATCH_MAX_SPECIALISTS_PER_PROJECT),
    runTimeoutMs: parseIntArg(env.AR_WATCH_RUN_TIMEOUT_MS, 1_800_000, 'AR_WATCH_RUN_TIMEOUT_MS'),
    frontdeskTimeoutMs: parseIntArg(env.AR_WATCH_FRONTDESK_TIMEOUT_MS, DEFAULT_FRONTDESK_TIMEOUT_MS, 'AR_WATCH_FRONTDESK_TIMEOUT_MS'),
    frontdeskIdleStallMs: parseIntArg(
      env.AR_FRONTDESK_IDLE_STALL_MS ?? env.AR_WATCH_FRONTDESK_IDLE_STALL_MS,
      DEFAULT_FRONTDESK_IDLE_STALL_MS,
      'AR_FRONTDESK_IDLE_STALL_MS',
    ),
    frontdeskWarmTtlMs: parseIntArg(env.AR_WATCH_FRONTDESK_WARM_TTL_MS, 900_000, 'AR_WATCH_FRONTDESK_WARM_TTL_MS'),
    agyBin: env.AR_WATCH_AGY_BIN || undefined,
    claudeBin: env.AR_WATCH_CLAUDE_BIN || undefined,
    codexBin: env.AR_WATCH_CODEX_BIN || undefined,
    agySkipPermissions: parseBoolEnv(env.AR_WATCH_AGY_SKIP_PERMISSIONS, true),
    agyNoServer: parseBoolEnv(env.AR_WATCH_AGY_NO_SERVER, true),
    useServer: parseBoolEnv(env.AR_WATCH_USE_SERVER, true),
    useSse: parseBoolEnv(env.AR_WATCH_USE_SSE, true),
    smartStartupSeed: !parseBoolEnv(env.AR_WATCH_NO_SEED, false),
    emitCoordinatorReceipts: parseBoolEnv(env.AR_WATCH_COORDINATOR_RECEIPTS, false),
    storeApiUrl: env.AR_STORE_API_URL?.trim() || undefined,
    storeProjectId: env.AR_STORE_PROJECT_ID?.trim() || undefined,
    storeTelemetryToken: env.AR_STORE_TELEMETRY_TOKEN?.trim() || undefined,
    storeAppId: env.AR_STORE_APP_ID?.trim() || undefined,
    executorNodeId: env.AR_EXECUTOR_NODE_ID?.trim() || undefined,
    workerId: env.AR_WATCH_WORKER_ID?.trim() || env.AGENTROUTER_WORKER_ID?.trim() || undefined,
    machineLabel: env.AR_WATCH_MACHINE_LABEL?.trim() || env.AGENTROUTER_WORKER_LABEL?.trim() || undefined,
    workerTier: env.AR_WATCH_WORKER_TIER?.trim() || env.AGENTROUTER_WORKER_TIER?.trim() || undefined,
    quotaPctOverride: parseQuotaPctOverride(env.AGENTROUTER_WORKER_QUOTA_PCT ?? env.AR_WATCH_QUOTA_PCT),
    quotaProbeCmd: env.AGENTROUTER_WORKER_QUOTA_PROBE_CMD?.trim() || env.AR_WATCH_QUOTA_PROBE_CMD?.trim() || undefined,
    sandboxdBase,
    sandboxdEnabled: sandboxdBase.enabled,
    sandboxdStrict: sandboxdBase.strict,
    sandboxdEndpoint: sandboxdBase.endpoint,
    sandboxdSocketPath: sandboxdBase.socketPath,
    sandboxdNetworkMode: sandboxdBase.networkMode,
    authMode,
    workerHeartbeatIntervalMs: env.AR_WATCH_WORKER_HEARTBEAT_MS
      ? parseIntArg(env.AR_WATCH_WORKER_HEARTBEAT_MS, 15_000, 'AR_WATCH_WORKER_HEARTBEAT_MS')
      : undefined,
    quotaProbeIntervalMs: env.AR_WATCH_QUOTA_PROBE_MS
      ? parseIntArg(env.AR_WATCH_QUOTA_PROBE_MS, 60_000, 'AR_WATCH_QUOTA_PROBE_MS')
      : undefined,
    executorDisplayName: env.AR_EXECUTOR_DISPLAY_NAME?.trim() || undefined,
    storeHeartbeatIntervalMs: env.AR_STORE_HEARTBEAT_INTERVAL_MS
      ? parseIntArg(env.AR_STORE_HEARTBEAT_INTERVAL_MS, 30_000, 'AR_STORE_HEARTBEAT_INTERVAL_MS')
      : undefined,
    standbyGatePath: env.AR_WATCH_STANDBY_GATE?.trim() ? path.resolve(env.AR_WATCH_STANDBY_GATE.trim()) : undefined,
    standbyTimeoutMs: env.AR_WATCH_STANDBY_TIMEOUT_MS
      ? parseIntArg(env.AR_WATCH_STANDBY_TIMEOUT_MS, 60_000, 'AR_WATCH_STANDBY_TIMEOUT_MS')
      : undefined,
    sessionAutoHandoffEnabled: parseBoolEnv(
      env.AR_WATCH_AUTO_HANDOFF,
      DEFAULT_SESSION_AUTO_HANDOFF_ENABLED,
    ),
    sessionMaxTurns: Math.max(
      0,
      parseIntArg(
        env.AR_WATCH_SESSION_MAX_TURNS,
        DEFAULT_SESSION_MAX_TURNS,
        'AR_WATCH_SESSION_MAX_TURNS',
      ),
    ),
    sessionMaxBytesIn: Math.max(
      0,
      parseIntArg(
        env.AR_WATCH_SESSION_MAX_BYTES_IN,
        DEFAULT_SESSION_MAX_BYTES_IN,
        'AR_WATCH_SESSION_MAX_BYTES_IN',
      ),
    ),
    sessionMaxTranscriptBytes: Math.max(
      0,
      parseIntArg(
        env.AR_WATCH_SESSION_MAX_TRANSCRIPT_BYTES,
        DEFAULT_SESSION_MAX_TRANSCRIPT_BYTES,
        'AR_WATCH_SESSION_MAX_TRANSCRIPT_BYTES',
      ),
    ),
    sessionMaxTurnInputBytes: Math.max(
      0,
      parseIntArg(
        env.AR_WATCH_SESSION_MAX_TURN_INPUT_BYTES,
        DEFAULT_SESSION_MAX_TURN_INPUT_BYTES,
        'AR_WATCH_SESSION_MAX_TURN_INPUT_BYTES',
      ),
    ),
    sessionMaxContextTokens: Math.max(
      0,
      parseIntArg(
        env.AR_WATCH_SESSION_MAX_CONTEXT_TOKENS,
        DEFAULT_SESSION_MAX_CONTEXT_TOKENS,
        'AR_WATCH_SESSION_MAX_CONTEXT_TOKENS',
      ),
    ),
    sessionColdCacheIdleMs: Math.max(
      0,
      parseIntArg(
        env.AR_WATCH_SESSION_COLD_CACHE_IDLE_MS,
        DEFAULT_SESSION_COLD_CACHE_IDLE_MS,
        'AR_WATCH_SESSION_COLD_CACHE_IDLE_MS',
      ),
    ),
    sessionColdCacheMinTokens: Math.max(
      0,
      parseIntArg(
        env.AR_WATCH_SESSION_COLD_CACHE_MIN_TOKENS,
        DEFAULT_SESSION_COLD_CACHE_MIN_TOKENS,
        'AR_WATCH_SESSION_COLD_CACHE_MIN_TOKENS',
      ),
    ),
    drain: false,
    drainWait: false,
    drainTimeoutMs: DEFAULT_DRAIN_MAX_WAIT_MS,
  }
}

export function finalizeWatchArgs(
  w: WatchFlagState,
  shared: { url: string; token: string; agentId: string; workDir: string },
): ParsedCliArgs {
  if (!isWatchRunnerKind(w.runnerRaw)) {
    throw new Error(`Unsupported AR_WATCH_RUNNER "${w.runnerRaw}". Expected one of: agy, claude, codex, custom.`)
  }
  if (!isWatchMode(w.watchModeRaw)) {
    throw new Error(`Unsupported AR_WATCH_MODE "${w.watchModeRaw}". Expected one of: dual, single.`)
  }
  if (!isWatchWorkspaceMode(w.workspaceModeRaw)) {
    throw new Error(`Unsupported AR_WATCH_WORKSPACE_MODE "${w.workspaceModeRaw}". Expected one of: cloud_mcp, legacy_sync.`)
  }
  const runner: WatchRunnerKind = w.runnerRaw
  const watchMode: WatchMode = w.watchModeRaw
  const workspaceMode: WatchWorkspaceMode = w.workspaceModeRaw
  if (runner === 'custom' && (!w.customCmd || !w.customCmd.trim())) {
    throw new Error('Runner "custom" requires AR_WATCH_CUSTOM_CMD (or --custom-cmd).')
  }
  const resolvedFrontdeskModel = w.frontdeskModel ?? (runner === 'agy' ? DEFAULT_FRONTDESK_AGY_MODEL : w.model)
  const resolvedWorkerModel = w.workerModel ?? w.model ?? (runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : undefined)

  return {
    mode: 'watch',
    config: {
      url: shared.url,
      token: shared.token,
      agentId: shared.agentId,
      workDir: shared.workDir,
      runner,
      mode: watchMode,
      workspaceMode,
      model: w.model,
      frontdeskModel: resolvedFrontdeskModel,
      workerModel: resolvedWorkerModel,
      effort: w.effort,
      frontdeskEffort: w.frontdeskEffort,
      pollIntervalMs: Math.max(250, w.pollIntervalMs),
      leaseTtlSeconds: Math.max(30, Math.min(3600, w.leaseTtlSeconds)),
      instructionsFile: w.instructionsFile,
      customCmd: w.customCmd,
      once: w.once,
      logFile: w.logFile,
      maxConcurrentRuns: Math.max(1, w.maxConcurrentRuns),
      maxConcurrentFrontdesk: w.maxConcurrentFrontdesk !== undefined ? Math.max(1, w.maxConcurrentFrontdesk) : undefined,
      maxConcurrentWorkers: w.maxConcurrentWorkers !== undefined ? Math.max(1, w.maxConcurrentWorkers) : undefined,
      maxConcurrentSpecialistsPerProject:
        w.maxConcurrentSpecialistsPerProject !== undefined ? Math.max(1, w.maxConcurrentSpecialistsPerProject) : undefined,
      isolationProfileId: w.isolationProfileId,
      strictIsolation: w.strictIsolation,
      explicitOverrides: {
        runner: w.explicitRunner,
        frontdeskModel: w.explicitFrontdeskModel,
        workerModel: w.explicitWorkerModel,
        instructionsFile: w.explicitInstructionsFile,
        isolationProfileId: w.explicitIsolationProfile,
        maxConcurrentSpecialists: w.explicitMaxSpecialists,
      },
      runTimeoutMs: Math.max(0, w.runTimeoutMs),
      frontdeskTimeoutMs: Math.max(0, w.frontdeskTimeoutMs),
      frontdeskIdleStallMs: Math.max(0, w.frontdeskIdleStallMs),
      frontdeskWarmTtlMs: Math.max(0, w.frontdeskWarmTtlMs),
      agyBin: w.agyBin,
      claudeBin: w.claudeBin,
      codexBin: w.codexBin,
      agySkipPermissions: w.agySkipPermissions,
      agyNoServer: w.agyNoServer,
      useServer: w.useServer,
      useSse: w.useSse,
      smartStartupSeed: w.smartStartupSeed,
      emitCoordinatorReceipts: w.emitCoordinatorReceipts,
      storeApiUrl: w.storeApiUrl,
      storeProjectId: w.storeProjectId,
      storeTelemetryToken: w.storeTelemetryToken,
      storeAppId: w.storeAppId,
      executorNodeId: w.executorNodeId,
      executorDisplayName: w.executorDisplayName,
      ...(w.workerId ? { workerId: w.workerId } : {}),
      ...(w.machineLabel ? { machineLabel: w.machineLabel } : {}),
      ...(w.workerTier ? { workerTier: w.workerTier } : {}),
      ...(w.quotaPctOverride !== null ? { quotaPctOverride: w.quotaPctOverride } : {}),
      ...(w.quotaProbeCmd ? { quotaProbeCmd: w.quotaProbeCmd } : {}),
      authMode: w.authMode,
      ...(w.workerHeartbeatIntervalMs !== undefined ? { workerHeartbeatIntervalMs: w.workerHeartbeatIntervalMs } : {}),
      ...(w.quotaProbeIntervalMs !== undefined ? { quotaProbeIntervalMs: w.quotaProbeIntervalMs } : {}),
      ...(w.sandboxdEnabled || w.sandboxdStrict
        ? {
            sandboxd: {
              ...w.sandboxdBase,
              enabled: w.sandboxdEnabled,
              strict: w.sandboxdStrict,
              endpoint: w.sandboxdEndpoint,
              ...(w.sandboxdSocketPath ? { socketPath: w.sandboxdSocketPath } : {}),
              networkMode: w.sandboxdNetworkMode,
            },
          }
        : {}),
      storeHeartbeatIntervalMs: w.storeHeartbeatIntervalMs,
      ...(w.standbyGatePath ? { standbyGatePath: w.standbyGatePath } : {}),
      ...(w.standbyTimeoutMs !== undefined ? { standbyTimeoutMs: Math.max(50, w.standbyTimeoutMs) } : {}),
      sessionAutoHandoffEnabled: w.sessionAutoHandoffEnabled,
      sessionMaxTurns: w.sessionMaxTurns,
      sessionMaxBytesIn: w.sessionMaxBytesIn,
      sessionMaxTranscriptBytes: w.sessionMaxTranscriptBytes,
      sessionMaxTurnInputBytes: w.sessionMaxTurnInputBytes,
      sessionMaxContextTokens: w.sessionMaxContextTokens,
      sessionColdCacheIdleMs: w.sessionColdCacheIdleMs,
      sessionColdCacheMinTokens: w.sessionColdCacheMinTokens,
    },
  }
}

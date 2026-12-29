// Watch daemon & watch --drain CLI flag consumer.
import path from 'node:path'
import {
  DEFAULT_DRAIN_MAX_WAIT_MS,
  DEFAULT_FRONTDESK_IDLE_STALL_MS,
  DEFAULT_FRONTDESK_TIMEOUT_MS,
  parseQuotaPctOverride,
} from '../watch.ts'
import { parseIntArg } from './parse-shared.ts'
import type { WatchFlagState } from './parse-watch-config.ts'

export { finalizeWatchArgs, initWatchFlagState, type WatchFlagState } from './parse-watch-config.ts'

/** Consume one watch/drain/store/sandboxd flag; returns updated index `>= i` if consumed, or `-1` if unmatched. */
export function tryConsumeWatchFlag(
  arg: string,
  argv: string[],
  i: number,
  w: WatchFlagState,
): number {
  if (arg === '--drain') { w.drain = true; return i }
  if (arg === '--pid' && argv[i + 1]) {
    const rawPid = argv[++i]!.trim()
    if (rawPid === 'all') { w.drainPid = 'all'; return i }
    const parsedPid = parseIntArg(rawPid, 0, '--pid')
    if (parsedPid <= 0) throw new Error(`Invalid positive PID for --pid: ${rawPid}`)
    w.drainPid = parsedPid
    return i
  }
  if (arg === '--reason' && argv[i + 1]) { w.drainReason = argv[++i]!.trim() || undefined; return i }
  if (arg === '--wait') { w.drainWait = true; return i }
  if (arg === '--max-wait-ms' && argv[i + 1]) {
    w.drainMaxWaitMs = Math.max(0, parseIntArg(argv[++i], DEFAULT_DRAIN_MAX_WAIT_MS, '--max-wait-ms'))
    return i
  }
  if (arg === '--frontdesk-timeout-ms' && argv[i + 1]) {
    w.frontdeskTimeoutMs = parseIntArg(argv[++i], DEFAULT_FRONTDESK_TIMEOUT_MS, '--frontdesk-timeout-ms')
    return i
  }
  if (arg === '--frontdesk-idle-stall-ms' && argv[i + 1]) {
    w.frontdeskIdleStallMs = parseIntArg(argv[++i], DEFAULT_FRONTDESK_IDLE_STALL_MS, '--frontdesk-idle-stall-ms')
    return i
  }
  if (arg === '--mode' && argv[i + 1]) { w.watchModeRaw = argv[++i]!; return i }
  if (arg === '--workspace-mode' && argv[i + 1]) { w.workspaceModeRaw = argv[++i]!; return i }
  if (arg === '--runner' && argv[i + 1]) { w.runnerRaw = argv[++i]!; w.explicitRunner = true; return i }
  if (arg === '--model' && argv[i + 1]) {
    w.model = argv[++i]!
    w.explicitFrontdeskModel = true
    w.explicitWorkerModel = true
    return i
  }
  if (arg === '--frontdesk-model' && argv[i + 1]) { w.frontdeskModel = argv[++i]!; w.explicitFrontdeskModel = true; return i }
  if (arg === '--worker-model' && argv[i + 1]) { w.workerModel = argv[++i]!; w.explicitWorkerModel = true; return i }
  if (arg === '--effort' && argv[i + 1]) { w.effort = argv[++i]!; return i }
  if (arg === '--poll-ms' && argv[i + 1]) { w.pollIntervalMs = parseIntArg(argv[++i], 3_000, '--poll-ms'); return i }
  if (arg === '--lease-ttl' && argv[i + 1]) { w.leaseTtlSeconds = parseIntArg(argv[++i], 300, '--lease-ttl'); return i }
  if (arg === '--instructions-file' && argv[i + 1]) { w.instructionsFile = path.resolve(argv[++i]!); w.explicitInstructionsFile = true; return i }
  if (arg === '--custom-cmd' && argv[i + 1]) { w.customCmd = argv[++i]!; return i }
  if (arg === '--log-file' && argv[i + 1]) { w.logFile = path.resolve(argv[++i]!); return i }
  if (arg === '--max-concurrent' && argv[i + 1]) { w.maxConcurrentRuns = parseIntArg(argv[++i], 3, '--max-concurrent'); return i }
  if (arg === '--max-workers' && argv[i + 1]) { w.maxConcurrentWorkers = parseIntArg(argv[++i], 4, '--max-workers'); return i }
  if (arg === '--max-specialists-per-project' && argv[i + 1]) {
    w.maxConcurrentSpecialistsPerProject = parseIntArg(argv[++i], 3, '--max-specialists-per-project')
    w.explicitMaxSpecialists = true
    return i
  }
  if (arg === '--isolation-profile' && argv[i + 1]) { w.isolationProfileId = argv[++i]!; w.explicitIsolationProfile = true; return i }
  if (arg === '--strict-isolation') { w.strictIsolation = true; return i }
  if (arg === '--run-timeout-ms' && argv[i + 1]) { w.runTimeoutMs = parseIntArg(argv[++i], 1_800_000, '--run-timeout-ms'); return i }
  if (arg === '--once') { w.once = true; return i }
  if (arg === '--no-seed') { w.smartStartupSeed = false; return i }
  if (arg === '--no-coordinator-receipts') { w.emitCoordinatorReceipts = false; return i }
  if (arg === '--no-sse') { w.useSse = false; return i }
  if (arg === '--no-use-server') { w.useServer = false; return i }
  if (arg === '--agy-shared-server') { w.agyNoServer = false; return i }
  if (arg === '--store-api-url' && argv[i + 1]) { w.storeApiUrl = argv[++i]!.trim() || undefined; return i }
  if (arg === '--store-project-id' && argv[i + 1]) { w.storeProjectId = argv[++i]!.trim() || undefined; return i }
  if (arg === '--store-telemetry-token' && argv[i + 1]) { w.storeTelemetryToken = argv[++i]!.trim() || undefined; return i }
  if (arg === '--store-app-id' && argv[i + 1]) { w.storeAppId = argv[++i]!.trim() || undefined; return i }
  if (arg === '--executor-node-id' && argv[i + 1]) { w.executorNodeId = argv[++i]!.trim() || undefined; return i }
  if (arg === '--worker-id' && argv[i + 1]) { w.workerId = argv[++i]!.trim() || undefined; return i }
  if (arg === '--machine-label' && argv[i + 1]) { w.machineLabel = argv[++i]!.trim() || undefined; return i }
  if (arg === '--worker-tier' && argv[i + 1]) { w.workerTier = argv[++i]!.trim() || undefined; return i }
  if (arg === '--quota-pct' && argv[i + 1]) {
    const rawPct = argv[++i]!
    const parsedPct = parseQuotaPctOverride(rawPct)
    if (parsedPct === null) throw new Error(`Invalid numeric value for --quota-pct: ${rawPct}`)
    w.quotaPctOverride = parsedPct
    return i
  }
  if (arg === '--quota-probe-cmd' && argv[i + 1]) { w.quotaProbeCmd = argv[++i]!.trim() || undefined; return i }
  if (arg === '--sandboxd') { w.sandboxdEnabled = true; return i }
  if (arg === '--sandboxd-strict') { w.sandboxdStrict = true; return i }
  if (arg === '--sandboxd-endpoint' && argv[i + 1]) {
    w.sandboxdEndpoint = argv[++i]!.trim().replace(/\/+$/, '') || w.sandboxdBase.endpoint
    return i
  }
  if (arg === '--sandboxd-socket' && argv[i + 1]) { w.sandboxdSocketPath = argv[++i]!.trim() || undefined; return i }
  if (arg === '--sandboxd-network-mode' && argv[i + 1]) {
    const rawNet = argv[++i]!.trim().toLowerCase()
    if (rawNet !== 'none' && rawNet !== 'egress_allowlist') {
      throw new Error(`Unsupported --sandboxd-network-mode "${rawNet}". Expected none or egress_allowlist.`)
    }
    w.sandboxdNetworkMode = rawNet
    return i
  }
  if (arg === '--executor-display-name' && argv[i + 1]) { w.executorDisplayName = argv[++i]!.trim() || undefined; return i }
  if (arg === '--store-heartbeat-interval-ms' && argv[i + 1]) {
    w.storeHeartbeatIntervalMs = parseIntArg(argv[++i], 30_000, '--store-heartbeat-interval-ms')
    return i
  }
  if (arg === '--standby-gate' && argv[i + 1]) {
    const rawGate = argv[++i]!.trim()
    w.standbyGatePath = rawGate ? path.resolve(rawGate) : undefined
    return i
  }
  if (arg === '--standby-timeout-ms' && argv[i + 1]) {
    w.standbyTimeoutMs = parseIntArg(argv[++i], 60_000, '--standby-timeout-ms')
    return i
  }
  return -1
}

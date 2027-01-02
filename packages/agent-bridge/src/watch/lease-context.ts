// Lease context persistence & worker heartbeat payload helpers for WatchLeaseManager.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  WatchWorkerAuthMode,
  WatchWorkerHeartbeatRequest,
  WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from '../client.ts'
import type { HeartbeatManager } from '../heartbeat.ts'
import { renameWithRetry } from './state.ts'
import type { SandboxdClient } from './sandboxd-client.ts'
import type { WatchLogFn } from './daemon-context.ts'
import type { LeaseStealBackoffOptions } from './lease-steal-backoff.ts'
import type { WatchConfig, WatchMode, WatchWorkspaceMode } from './types.ts'
import type { WorkerQuotaProbe } from './worker-quota-probe.ts'

export const LEASE_CONTEXT_FILENAME = '.ar-lease-context.json'
export const DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS = 15_000

export interface PersistedLeaseContext {
  projectId: string
  workerId: string
  leaseEpoch: number
  leaseExpiresAt: string
  leaseToken?: string
  leaseTokenExpiresAt?: string
  updatedAt: string
}

export interface HeldProjectLease {
  projectId: string
  workerId: string
  leaseEpoch: number
  leaseTtlSeconds: number
  leaseExpiresAt: string
  leaseToken?: string
  leaseTokenExpiresAt?: string
  acquiredAtMs: number
  stolenFromWorkerId?: string | null
}

export interface WatchLeaseManagerOptions {
  workerId: string
  machineLabel?: string
  workerTier?: string
  config: WatchConfig
  mode: WatchMode
  workspaceMode: WatchWorkspaceMode
  processPid: number
  client: AgentBridgeClient
  heartbeats: HeartbeatManager
  quotaProbe: WorkerQuotaProbe
  sandboxdClient?: SandboxdClient | null
  heldLeaseProjectIds: Set<string>
  resolveProjectSandboxDir: (projectId: string) => string
  getLoadState: () => {
    stopping: boolean
    draining: boolean
    activeRuns: number
    activeProjects: number
    maxConcurrent: number
  }
  onLeaseFenced: (projectId: string, reason: string) => void
  onLeaseTokenIssued?: (projectId: string, leaseToken: string) => void
  log: WatchLogFn
  nowFn?: () => number
  stealBackoff?: LeaseStealBackoffOptions
}

export interface WorkerHeartbeatBuildInput {
  workerId: string
  machineLabel: string
  workerTier?: string
  config: WatchConfig
  mode: WatchMode
  workspaceMode: WatchWorkspaceMode
  processPid: number
  heldLeasesCount: number
  quotaProbe: WorkerQuotaProbe
  sandboxdClient?: SandboxdClient | null
  load: {
    stopping: boolean
    draining: boolean
    activeRuns: number
    activeProjects: number
    maxConcurrent: number
  }
  statusOverride?: WatchWorkerStatus
}

export function resolveHostOsLabel(): string {
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'linux') return 'linux'
  return 'unknown'
}

export function resolveMachineLabel(config: WatchConfig): string {
  return (
    config.machineLabel?.trim() ||
    config.executorDisplayName?.trim() ||
    os.hostname() ||
    config.agentId
  )
}

export async function writeLeaseContextAtomic(
  sandboxDir: string,
  context: PersistedLeaseContext,
): Promise<void> {
  await mkdir(sandboxDir, { recursive: true })
  const targetPath = path.join(sandboxDir, LEASE_CONTEXT_FILENAME)
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
  await writeFile(tmpPath, `${JSON.stringify(context)}\n`, { encoding: 'utf8', mode: 0o600 })
  await renameWithRetry(tmpPath, targetPath)
}

export async function readLeaseContext(
  sandboxDir: string,
): Promise<PersistedLeaseContext | null> {
  try {
    const raw = await readFile(path.join(sandboxDir, LEASE_CONTEXT_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedLeaseContext>
    if (
      typeof parsed.projectId === 'string' &&
      typeof parsed.workerId === 'string' &&
      typeof parsed.leaseEpoch === 'number' &&
      Number.isInteger(parsed.leaseEpoch) &&
      parsed.leaseEpoch >= 0
    ) {
      const leaseToken =
        typeof parsed.leaseToken === 'string' && parsed.leaseToken.trim().length > 0
          ? parsed.leaseToken.trim()
          : undefined
      const leaseTokenExpiresAt =
        typeof parsed.leaseTokenExpiresAt === 'string' &&
        parsed.leaseTokenExpiresAt.trim().length > 0
          ? parsed.leaseTokenExpiresAt.trim()
          : undefined
      return {
        projectId: parsed.projectId,
        workerId: parsed.workerId,
        leaseEpoch: parsed.leaseEpoch,
        leaseExpiresAt: typeof parsed.leaseExpiresAt === 'string' ? parsed.leaseExpiresAt : '',
        ...(leaseToken ? { leaseToken } : {}),
        ...(leaseTokenExpiresAt ? { leaseTokenExpiresAt } : {}),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      }
    }
    return null
  } catch {
    return null
  }
}

export async function clearLeaseContext(sandboxDir: string): Promise<void> {
  await rm(path.join(sandboxDir, LEASE_CONTEXT_FILENAME), { force: true }).catch(() => {})
}

export function isLeaseFencedHttpError(err: unknown): err is BridgeHttpError {
  return (
    err instanceof BridgeHttpError &&
    err.status === 409 &&
    (err.code === 'stale_lease_epoch' || err.code === 'lease_owned_by_other')
  )
}

export async function composeWorkerHeartbeatPayload(
  input: WorkerHeartbeatBuildInput,
): Promise<WatchWorkerHeartbeatRequest> {
  const { load, statusOverride } = input
  const skipCliProbe =
    statusOverride === 'offline' ||
    statusOverride === 'draining' ||
    statusOverride === 'cooldown' ||
    load.stopping ||
    load.draining

  const qSnap = skipCliProbe
    ? input.quotaProbe.getSnapshot()
    : await input.quotaProbe.refreshIfStale(false)

  const status: WatchWorkerStatus =
    statusOverride ?? (load.stopping ? 'offline' : load.draining ? 'draining' : qSnap.status)

  const sandboxdCfg = input.config.sandboxd
  const sandboxdHealth = input.sandboxdClient?.getLastHealth() ?? null
  const authMode: WatchWorkerAuthMode = input.config.authMode ?? 'keyring'

  return {
    workerId: input.workerId,
    agentId: input.config.agentId,
    hostOs: resolveHostOsLabel(),
    authMode,
    status,
    draining: status === 'draining',
    activeRuns: load.activeRuns,
    activeProjects: load.activeProjects,
    maxConcurrent: load.maxConcurrent,
    maxConcurrency: load.maxConcurrent,
    quotaHeadroomPct: status === 'cooldown' ? 0 : qSnap.quotaHeadroomPct,
    quota5hUsedPct: qSnap.quota5hUsedPct,
    quotaSource: qSnap.quotaSource,
    quotaResetAt: qSnap.quotaResetAt,
    cooldownUntil: qSnap.cooldownUntil,
    capabilities: {
      runner: input.config.runner,
      mode: input.mode,
      workspaceMode: input.workspaceMode,
      machineLabel: input.machineLabel,
      ...(input.workerTier ? { workerTier: input.workerTier } : {}),
      sandboxdEnabled: Boolean(sandboxdCfg?.enabled),
      ...(sandboxdCfg?.enabled ? { sandboxdStrict: Boolean(sandboxdCfg.strict) } : {}),
      ...(sandboxdHealth?.backend ? { sandboxdBackend: sandboxdHealth.backend } : {}),
      bridgeVersion: '0.1.0',
    },
    metadata: {
      machineLabel: input.machineLabel,
      ...(input.workerTier ? { workerTier: input.workerTier } : {}),
      quotaTelemetrySource: qSnap.quotaTelemetrySource,
      heldLeasesCount: input.heldLeasesCount,
      sandboxdEnabled: Boolean(sandboxdCfg?.enabled),
      ...(sandboxdHealth ? { sandboxdHealthy: sandboxdHealth.healthy } : {}),
    },
    pid: input.processPid,
    runner: input.config.runner,
    bridgeVersion: '0.1.0',
  }
}

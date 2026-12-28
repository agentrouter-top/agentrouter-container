// Active-Active Multi-PC Worker Registration, Periodic Heartbeat & Monotonic Project Lease Manager.
// Coordinates PR #134 server-side `watch_workers`, `project_watch_leases`, dead-worker lease steal,
// `X-Lease-Epoch` fencing propagation (including child MCP bridge context), and clean 409 step-down.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  ClaimProjectResponse,
  Project,
  WatchWorkerAuthMode,
  WatchWorkerHeartbeatRequest,
  WatchWorkerHeartbeatResponse,
  WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from '../client.ts'
import type { HeartbeatManager } from '../heartbeat.ts'
import { isLeaseExpired, renameWithRetry } from './state.ts'
import type { SandboxdClient } from './sandboxd-client.ts'
import type { WatchLogFn } from './daemon-context.ts'
import type { WatchConfig, WatchMode, WatchWorkspaceMode } from './types.ts'
import type { WorkerQuotaProbe } from './worker-quota-probe.ts'

export const LEASE_CONTEXT_FILENAME = '.ar-lease-context.json'
export const DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS = 15_000

export interface PersistedLeaseContext {
  projectId: string
  workerId: string
  leaseEpoch: number
  leaseExpiresAt: string
  updatedAt: string
}

export interface HeldProjectLease {
  projectId: string
  workerId: string
  leaseEpoch: number
  leaseTtlSeconds: number
  leaseExpiresAt: string
  acquiredAtMs: number
  stolenFromWorkerId?: string | null
}

export interface LeaseStealEvaluation {
  allowed: boolean
  isSteal: boolean
  previousHolder: string | null
  previousLeaseExpiresAt: string | null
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
  log: WatchLogFn
  nowFn?: () => number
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
  await writeFile(tmpPath, `${JSON.stringify(context)}\n`, 'utf8')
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
      return {
        projectId: parsed.projectId,
        workerId: parsed.workerId,
        leaseEpoch: parsed.leaseEpoch,
        leaseExpiresAt: typeof parsed.leaseExpiresAt === 'string' ? parsed.leaseExpiresAt : '',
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

export class WatchLeaseManager {
  readonly workerId: string
  readonly machineLabel: string
  readonly workerTier?: string
  private readonly opts: WatchLeaseManagerOptions
  private readonly nowFn: () => number
  private readonly leases = new Map<string, HeldProjectLease>()
  private readonly fencedOutProjects = new Set<string>()
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private registered = false

  constructor(options: WatchLeaseManagerOptions) {
    this.opts = options
    this.workerId = options.workerId
    this.machineLabel = options.machineLabel?.trim() || resolveMachineLabel(options.config)
    this.workerTier = options.workerTier?.trim() || options.config.workerTier?.trim() || undefined
    this.nowFn = options.nowFn ?? (() => Date.now())
  }

  isRegistered(): boolean {
    return this.registered
  }

  getHeldLease(projectId: string): HeldProjectLease | undefined {
    return this.leases.get(projectId)
  }

  getLeaseEpoch(projectId: string): number | undefined {
    return this.leases.get(projectId)?.leaseEpoch ?? this.opts.client.getProjectLeaseEpoch?.(projectId)
  }

  listHeldLeases(): HeldProjectLease[] {
    return [...this.leases.values()]
  }

  isLeaseFencedOut(projectId: string): boolean {
    return this.fencedOutProjects.has(projectId)
  }

  clearFencedOut(projectId: string): void {
    this.fencedOutProjects.delete(projectId)
  }

  /**
   * Evaluate whether this worker may claim (or steal an expired dead-worker lease on) a project.
   */
  canAttemptLeaseSteal(
    project: Pick<Project, 'claimedBy' | 'preferredExecutorId' | 'leaseExpiresAt'>,
    nowMs = this.nowFn(),
  ): LeaseStealEvaluation {
    if (!project.claimedBy) {
      return {
        allowed: true,
        isSteal: false,
        previousHolder: project.preferredExecutorId ?? null,
        previousLeaseExpiresAt: project.leaseExpiresAt ?? null,
      }
    }

    const ownedBySelf =
      project.claimedBy === this.opts.client.agentId &&
      (!project.preferredExecutorId || project.preferredExecutorId === this.workerId)

    if (ownedBySelf) {
      return {
        allowed: true,
        isSteal: false,
        previousHolder: this.workerId,
        previousLeaseExpiresAt: project.leaseExpiresAt ?? null,
      }
    }

    const expired = isLeaseExpired(project.leaseExpiresAt, nowMs)
    const previousHolder = project.preferredExecutorId || project.claimedBy
    return {
      allowed: expired,
      isSteal: expired,
      previousHolder,
      previousLeaseExpiresAt: project.leaseExpiresAt ?? null,
    }
  }

  async buildWorkerHeartbeatPayload(
    statusOverride?: WatchWorkerStatus,
  ): Promise<WatchWorkerHeartbeatRequest> {
    const load = this.opts.getLoadState()
    const skipCliProbe =
      statusOverride === 'offline' ||
      statusOverride === 'draining' ||
      statusOverride === 'cooldown' ||
      load.stopping ||
      load.draining

    const qSnap = skipCliProbe
      ? this.opts.quotaProbe.getSnapshot()
      : await this.opts.quotaProbe.refreshIfStale(false)

    const status: WatchWorkerStatus =
      statusOverride ??
      (load.stopping ? 'offline' : load.draining ? 'draining' : qSnap.status)

    const sandboxdCfg = this.opts.config.sandboxd
    const sandboxdHealth = this.opts.sandboxdClient?.getLastHealth() ?? null
    const authMode: WatchWorkerAuthMode = this.opts.config.authMode ?? 'keyring'

    return {
      workerId: this.workerId,
      agentId: this.opts.config.agentId,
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
        runner: this.opts.config.runner,
        mode: this.opts.mode,
        workspaceMode: this.opts.workspaceMode,
        machineLabel: this.machineLabel,
        ...(this.workerTier ? { workerTier: this.workerTier } : {}),
        sandboxdEnabled: Boolean(sandboxdCfg?.enabled),
        ...(sandboxdCfg?.enabled ? { sandboxdStrict: Boolean(sandboxdCfg.strict) } : {}),
        ...(sandboxdHealth?.backend ? { sandboxdBackend: sandboxdHealth.backend } : {}),
        bridgeVersion: '0.1.0',
      },
      metadata: {
        machineLabel: this.machineLabel,
        ...(this.workerTier ? { workerTier: this.workerTier } : {}),
        quotaTelemetrySource: qSnap.quotaTelemetrySource,
        heldLeasesCount: this.leases.size,
        sandboxdEnabled: Boolean(sandboxdCfg?.enabled),
        ...(sandboxdHealth ? { sandboxdHealthy: sandboxdHealth.healthy } : {}),
      },
      pid: this.opts.processPid,
      runner: this.opts.config.runner,
      bridgeVersion: '0.1.0',
    }
  }

  /**
   * Register this Watch worker on startup via PR #134 `POST /api/bridge/v1/workers/heartbeat`.
   */
  async registerWorker(): Promise<WatchWorkerHeartbeatResponse | null> {
    const res = await this.sendWorkerHeartbeat('online')
    this.registered = true
    this.opts.log('INFO', 'watch_worker_registered', {
      workerId: this.workerId,
      machineLabel: this.machineLabel,
      tier: this.workerTier ?? 'default',
      maxConcurrent: this.opts.getLoadState().maxConcurrent,
      sandboxdEnabled: Boolean(this.opts.config.sandboxd?.enabled),
      serverAck: Boolean(res),
    })
    return res
  }

  async sendWorkerHeartbeat(
    statusOverride?: WatchWorkerStatus,
  ): Promise<WatchWorkerHeartbeatResponse | null> {
    if (typeof this.opts.client.sendWorkerHeartbeat !== 'function') return null
    const payload = await this.buildWorkerHeartbeatPayload(statusOverride)
    return this.opts.client.sendWorkerHeartbeat(payload).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.log('WARN', 'watch_worker_heartbeat_failed', {
        workerId: this.workerId,
        status: payload.status ?? 'online',
        error: msg.slice(0, 200),
      })
      return null
    })
  }

  startWorkerHeartbeatLoop(): void {
    this.stopWorkerHeartbeatLoop()
    const intervalMs = Math.max(
      1_000,
      this.opts.config.workerHeartbeatIntervalMs ?? DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS,
    )
    this.heartbeatTimer = setInterval(() => {
      const load = this.opts.getLoadState()
      if (load.stopping || load.draining) return
      void this.sendWorkerHeartbeat()
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  stopWorkerHeartbeatLoop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  /**
   * Claim (or steal an expired dead-worker lease on) a project, record monotonic `leaseEpoch`,
   * start periodic renewal, and persist `.ar-lease-context.json` for child MCP tool writes.
   */
  async claimProjectLease(
    project: Pick<Project, 'id' | 'claimedBy' | 'preferredExecutorId' | 'leaseExpiresAt'>,
    leaseTtlSeconds = this.opts.config.leaseTtlSeconds,
  ): Promise<ClaimProjectResponse & { stolenFromWorkerId?: string | null }> {
    const stealEval = this.canAttemptLeaseSteal(project)
    this.fencedOutProjects.delete(project.id)

    const claimed = await this.opts.client.claimProject(project.id, leaseTtlSeconds)
    const epoch = claimed.leaseEpoch ?? this.opts.client.getProjectLeaseEpoch?.(project.id) ?? 1
    const workerId = claimed.workerId ?? this.workerId
    const nowMs = this.nowFn()

    const held: HeldProjectLease = {
      projectId: project.id,
      workerId,
      leaseEpoch: epoch,
      leaseTtlSeconds: claimed.leaseTtlSeconds,
      leaseExpiresAt: claimed.leaseExpiresAt,
      acquiredAtMs: nowMs,
      ...(stealEval.isSteal ? { stolenFromWorkerId: stealEval.previousHolder } : {}),
    }
    this.leases.set(project.id, held)
    this.opts.heldLeaseProjectIds.add(project.id)
    if (typeof this.opts.client.setProjectLeaseEpoch === 'function') {
      this.opts.client.setProjectLeaseEpoch(project.id, epoch)
    }

    const sandboxDir = this.opts.resolveProjectSandboxDir(project.id)
    await writeLeaseContextAtomic(sandboxDir, {
      projectId: project.id,
      workerId,
      leaseEpoch: epoch,
      leaseExpiresAt: claimed.leaseExpiresAt,
      updatedAt: new Date(nowMs).toISOString(),
    }).catch(() => {})

    if (stealEval.isSteal) {
      this.opts.log('INFO', 'watch_lease_stolen', {
        projectId: project.id,
        workerId,
        previousHolder: stealEval.previousHolder ?? 'unknown',
        previousLeaseExpiresAt: stealEval.previousLeaseExpiresAt ?? 'none',
        leaseEpoch: epoch,
      })
    }

    return {
      ...claimed,
      ...(stealEval.isSteal ? { stolenFromWorkerId: stealEval.previousHolder } : {}),
    }
  }

  startLeaseRenewal(
    projectId: string,
    leaseTtlSeconds: number,
    leaseExpiresAt: string,
    leaseEpoch?: number,
  ): void {
    const effectiveEpoch = leaseEpoch ?? this.getLeaseEpoch(projectId)
    this.opts.heartbeats.start(projectId, leaseTtlSeconds, leaseExpiresAt, effectiveEpoch)
  }

  /**
   * Explicitly renew an active project lease (e.g. from periodic sweep or manual trigger).
   */
  async renewProjectLease(projectId: string, leaseTtlSeconds = this.opts.config.leaseTtlSeconds): Promise<void> {
    const currentEpoch = this.getLeaseEpoch(projectId)
    try {
      const res = await this.opts.client.heartbeat(
        projectId,
        leaseTtlSeconds,
        currentEpoch !== undefined ? { leaseEpoch: currentEpoch } : undefined,
      )
      const nextEpoch = res.leaseEpoch ?? currentEpoch ?? 1
      const prev = this.leases.get(projectId)
      this.leases.set(projectId, {
        projectId,
        workerId: res.workerId ?? prev?.workerId ?? this.workerId,
        leaseEpoch: nextEpoch,
        leaseTtlSeconds,
        leaseExpiresAt: res.leaseExpiresAt,
        acquiredAtMs: prev?.acquiredAtMs ?? this.nowFn(),
      })
      this.opts.heldLeaseProjectIds.add(projectId)
      this.opts.heartbeats.start(projectId, leaseTtlSeconds, res.leaseExpiresAt, nextEpoch)

      const sandboxDir = this.opts.resolveProjectSandboxDir(projectId)
      await writeLeaseContextAtomic(sandboxDir, {
        projectId,
        workerId: res.workerId ?? this.workerId,
        leaseEpoch: nextEpoch,
        leaseExpiresAt: res.leaseExpiresAt,
        updatedAt: new Date(this.nowFn()).toISOString(),
      }).catch(() => {})
    } catch (err) {
      if (isLeaseFencedHttpError(err)) {
        this.handleLeaseFenced(projectId, err, 'renew_heartbeat')
        return
      }
      throw err
    }
  }

  /**
   * Step down cleanly when a 409 `stale_lease_epoch` / `lease_owned_by_other` fencing response occurs.
   * Prevents duplicate post-abort writes and crash loops.
   */
  handleLeaseFenced(projectId: string, err: unknown, source: string): void {
    const alreadyFenced = this.fencedOutProjects.has(projectId)
    this.fencedOutProjects.add(projectId)
    this.leases.delete(projectId)
    this.opts.heldLeaseProjectIds.delete(projectId)
    this.opts.heartbeats.stop(projectId)
    if (typeof this.opts.client.clearProjectLeaseEpoch === 'function') {
      this.opts.client.clearProjectLeaseEpoch(projectId)
    }
    const sandboxDir = this.opts.resolveProjectSandboxDir(projectId)
    void clearLeaseContext(sandboxDir)

    if (!alreadyFenced) {
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.onLeaseFenced(projectId, `${source}: ${msg}`)
    }
  }

  async releaseProjectLease(
    projectId: string,
    options?: {
      reason?: string
      clearAffinity?: boolean
      silent?: boolean
      handoverTargetWorkerId?: string
    },
  ): Promise<boolean> {
    this.opts.heartbeats.stop(projectId)
    const held = this.leases.get(projectId)
    this.leases.delete(projectId)
    this.opts.heldLeaseProjectIds.delete(projectId)
    const sandboxDir = this.opts.resolveProjectSandboxDir(projectId)
    const clearCtxPromise = clearLeaseContext(sandboxDir)

    // Never issue a redundant `/release` call if we were already fenced out by 409!
    if (this.fencedOutProjects.has(projectId)) {
      await clearCtxPromise
      return false
    }
    if (typeof this.opts.client.releaseProject !== 'function') {
      await clearCtxPromise
      return false
    }

    try {
      await Promise.all([
        clearCtxPromise,
        this.opts.client.releaseProject(projectId, options?.reason, {
          clearAffinity: options?.clearAffinity ?? false,
          silent: options?.silent ?? true,
          leaseEpoch: held?.leaseEpoch,
          handoverTargetWorkerId: options?.handoverTargetWorkerId,
        }),
      ])
      return true
    } catch (err) {
      await clearCtxPromise
      if (isLeaseFencedHttpError(err)) {
        this.fencedOutProjects.add(projectId)
        return false
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.opts.log('WARN', 'watch_lease_release_failed', {
        projectId,
        workerId: this.workerId,
        error: msg.slice(0, 200),
      })
      return false
    }
  }

  async releaseAllLeases(options?: {
    excludeProjectIds?: ReadonlySet<string>
    clearAffinity?: boolean
    silent?: boolean
    reason?: string
  }): Promise<string[]> {
    const exclude = options?.excludeProjectIds
    const targets = new Set<string>([...this.leases.keys(), ...this.opts.heldLeaseProjectIds])
    const toRelease = [...targets].filter((pid) => !exclude?.has(pid))
    if (toRelease.length === 0) return []
    await Promise.allSettled(
      toRelease.map((pid) =>
        this.releaseProjectLease(pid, {
          clearAffinity: options?.clearAffinity ?? true,
          silent: options?.silent ?? true,
          reason: options?.reason,
        }),
      ),
    )
    return toRelease
  }
}

// Active-Active Multi-PC Worker Registration, Periodic Heartbeat & Monotonic Project Lease Manager.
// Coordinates PR #134 server-side `watch_workers`, `project_watch_leases`, dead-worker lease steal,
// `X-Lease-Epoch` fencing propagation (including child MCP bridge context), and clean 409 step-down.
import type {
  ClaimProjectResponse,
  HeartbeatResponse,
  Project,
  WatchWorkerHeartbeatRequest,
  WatchWorkerHeartbeatResponse,
  WatchWorkerStatus,
} from '@agentrouter-top/container-protocol'
import {
  DEFAULT_WORKER_HEARTBEAT_INTERVAL_MS,
  clearLeaseContext,
  composeWorkerHeartbeatPayload,
  isLeaseFencedHttpError,
  resolveMachineLabel,
  writeLeaseContextAtomic,
  type HeldProjectLease,
  type WatchLeaseManagerOptions,
} from './lease-context.ts'
import {
  LeaseStealBackoffTracker,
  evaluateLeaseStealEligibility,
  type LeaseStealBackoffDecision,
  type LeaseStealCooldownCheck,
  type LeaseStealEvaluation,
  type LeaseStealProjectSnapshot,
} from './lease-steal-backoff.ts'

export * from './lease-context.ts'
export * from './lease-steal-backoff.ts'

export class WatchLeaseManager {
  readonly workerId: string
  readonly machineLabel: string
  readonly workerTier?: string
  private readonly opts: WatchLeaseManagerOptions
  private readonly nowFn: () => number
  private readonly leases = new Map<string, HeldProjectLease>()
  private readonly fencedOutProjects = new Set<string>()
  private readonly stealBackoff: LeaseStealBackoffTracker
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private registered = false

  constructor(options: WatchLeaseManagerOptions) {
    this.opts = options
    this.workerId = options.workerId
    this.machineLabel = options.machineLabel?.trim() || resolveMachineLabel(options.config)
    this.workerTier = options.workerTier?.trim() || options.config.workerTier?.trim() || undefined
    this.nowFn = options.nowFn ?? (() => Date.now())
    this.stealBackoff = new LeaseStealBackoffTracker(options.stealBackoff)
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

  getLeaseToken(projectId: string): string | undefined {
    return this.leases.get(projectId)?.leaseToken
  }

  getLeaseTokenExpiresAt(projectId: string): string | undefined {
    return this.leases.get(projectId)?.leaseTokenExpiresAt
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

  checkStealCooldown(
    project: LeaseStealProjectSnapshot,
    stealEval: Pick<LeaseStealEvaluation, 'isSteal' | 'previousHolder' | 'previousLeaseExpiresAt'>,
    nowMs = this.nowFn(),
  ): LeaseStealCooldownCheck {
    return this.stealBackoff.check(project, stealEval, nowMs)
  }

  recordStealNoAction(
    project: LeaseStealProjectSnapshot,
    stealEval: Pick<LeaseStealEvaluation, 'previousHolder' | 'previousLeaseExpiresAt'>,
    nowMs = this.nowFn(),
  ): LeaseStealBackoffDecision {
    return this.stealBackoff.recordNoAction(project, stealEval, nowMs)
  }

  recordStealFailure(
    project: LeaseStealProjectSnapshot,
    stealEval: Pick<LeaseStealEvaluation, 'previousHolder' | 'previousLeaseExpiresAt'>,
    nowMs = this.nowFn(),
  ): LeaseStealBackoffDecision {
    return this.stealBackoff.recordFailure(project, stealEval, nowMs)
  }

  clearStealCooldown(projectId: string): void {
    this.stealBackoff.clear(projectId)
  }

  pruneStealCooldowns(activeProjectIds: ReadonlySet<string>): number {
    return this.stealBackoff.prune(activeProjectIds)
  }

  /**
   * Evaluate whether this worker may claim (or steal an expired dead-worker lease on) a project.
   */
  canAttemptLeaseSteal(
    project: Pick<Project, 'claimedBy' | 'preferredExecutorId' | 'leaseExpiresAt'>,
    nowMs = this.nowFn(),
  ): LeaseStealEvaluation {
    return evaluateLeaseStealEligibility(project, this.opts.client.agentId, this.workerId, nowMs)
  }

  async buildWorkerHeartbeatPayload(
    statusOverride?: WatchWorkerStatus,
  ): Promise<WatchWorkerHeartbeatRequest> {
    return composeWorkerHeartbeatPayload({
      workerId: this.workerId,
      machineLabel: this.machineLabel,
      workerTier: this.workerTier,
      config: this.opts.config,
      mode: this.opts.mode,
      workspaceMode: this.opts.workspaceMode,
      processPid: this.opts.processPid,
      heldLeasesCount: this.leases.size,
      quotaProbe: this.opts.quotaProbe,
      sandboxdClient: this.opts.sandboxdClient,
      load: this.opts.getLoadState(),
      statusOverride,
    })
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
    project: Pick<Project, 'id' | 'claimedBy' | 'preferredExecutorId' | 'leaseExpiresAt'> &
      Partial<Pick<Project, 'status' | 'lastEventSeq'>>,
    leaseTtlSeconds = this.opts.config.leaseTtlSeconds,
  ): Promise<ClaimProjectResponse & { stolenFromWorkerId?: string | null }> {
    const stealEval = this.canAttemptLeaseSteal(project)
    this.fencedOutProjects.delete(project.id)

    let claimed: ClaimProjectResponse
    try {
      claimed = await this.opts.client.claimProject(project.id, leaseTtlSeconds)
    } catch (err) {
      if (stealEval.isSteal) {
        const backoff = this.stealBackoff.recordFailure(project, stealEval, this.nowFn())
        const msg = err instanceof Error ? err.message : String(err)
        this.opts.log('WARN', 'watch_lease_steal_failed', {
          projectId: project.id,
          workerId: this.workerId,
          previousHolder: stealEval.previousHolder ?? 'unknown',
          previousLeaseExpiresAt: stealEval.previousLeaseExpiresAt ?? 'none',
          attempt: backoff.attempts,
          cooldownMs: backoff.cooldownMs,
          error: msg.slice(0, 200),
        })
      }
      throw err
    }

    this.stealBackoff.clear(project.id)
    const epoch = claimed.leaseEpoch ?? this.opts.client.getProjectLeaseEpoch?.(project.id) ?? 1
    const workerId = claimed.workerId ?? this.workerId
    const leaseToken = claimed.leaseToken?.trim() || undefined
    const leaseTokenExpiresAt = claimed.leaseTokenExpiresAt?.trim() || undefined
    const nowMs = this.nowFn()

    const held: HeldProjectLease = {
      projectId: project.id,
      workerId,
      leaseEpoch: epoch,
      leaseTtlSeconds: claimed.leaseTtlSeconds,
      leaseExpiresAt: claimed.leaseExpiresAt,
      ...(leaseToken ? { leaseToken } : {}),
      ...(leaseTokenExpiresAt ? { leaseTokenExpiresAt } : {}),
      acquiredAtMs: nowMs,
      ...(stealEval.isSteal ? { stolenFromWorkerId: stealEval.previousHolder } : {}),
    }
    this.leases.set(project.id, held)
    this.opts.heldLeaseProjectIds.add(project.id)
    this.opts.client.setProjectLeaseEpoch?.(project.id, epoch)
    if (leaseToken) {
      this.opts.onLeaseTokenIssued?.(project.id, leaseToken)
    }

    const sandboxDir = this.opts.resolveProjectSandboxDir(project.id)
    await writeLeaseContextAtomic(sandboxDir, {
      projectId: project.id,
      workerId,
      leaseEpoch: epoch,
      leaseExpiresAt: claimed.leaseExpiresAt,
      ...(leaseToken ? { leaseToken } : {}),
      ...(leaseTokenExpiresAt ? { leaseTokenExpiresAt } : {}),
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
   * Persist refreshed lease metadata & project-scoped `leaseToken` returned by a heartbeat response.
   */
  async recordLeaseRenewal(
    projectId: string,
    res: HeartbeatResponse,
    leaseTtlSeconds?: number,
  ): Promise<void> {
    if (this.fencedOutProjects.has(projectId)) return
    const prev = this.leases.get(projectId)
    const nextEpoch = res.leaseEpoch ?? prev?.leaseEpoch ?? this.getLeaseEpoch(projectId) ?? 1
    const nextWorkerId = res.workerId ?? prev?.workerId ?? this.workerId
    const nextLeaseToken = res.leaseToken?.trim() || prev?.leaseToken
    const nextLeaseTokenExpiresAt =
      res.leaseTokenExpiresAt?.trim() || prev?.leaseTokenExpiresAt
    const effectiveTtl = leaseTtlSeconds ?? prev?.leaseTtlSeconds ?? this.opts.config.leaseTtlSeconds

    this.leases.set(projectId, {
      projectId,
      workerId: nextWorkerId,
      leaseEpoch: nextEpoch,
      leaseTtlSeconds: effectiveTtl,
      leaseExpiresAt: res.leaseExpiresAt,
      ...(nextLeaseToken ? { leaseToken: nextLeaseToken } : {}),
      ...(nextLeaseTokenExpiresAt ? { leaseTokenExpiresAt: nextLeaseTokenExpiresAt } : {}),
      acquiredAtMs: prev?.acquiredAtMs ?? this.nowFn(),
      ...(prev?.stolenFromWorkerId !== undefined
        ? { stolenFromWorkerId: prev.stolenFromWorkerId }
        : {}),
    })
    this.opts.heldLeaseProjectIds.add(projectId)
    this.opts.client.setProjectLeaseEpoch?.(projectId, nextEpoch)
    if (res.leaseToken?.trim()) {
      this.opts.onLeaseTokenIssued?.(projectId, res.leaseToken.trim())
    }

    const sandboxDir = this.opts.resolveProjectSandboxDir(projectId)
    await writeLeaseContextAtomic(sandboxDir, {
      projectId,
      workerId: nextWorkerId,
      leaseEpoch: nextEpoch,
      leaseExpiresAt: res.leaseExpiresAt,
      ...(nextLeaseToken ? { leaseToken: nextLeaseToken } : {}),
      ...(nextLeaseTokenExpiresAt ? { leaseTokenExpiresAt: nextLeaseTokenExpiresAt } : {}),
      updatedAt: new Date(this.nowFn()).toISOString(),
    }).catch(() => {})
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
      await this.recordLeaseRenewal(projectId, res, leaseTtlSeconds)
      this.opts.heartbeats.start(projectId, leaseTtlSeconds, res.leaseExpiresAt, nextEpoch)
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
    this.stealBackoff.clear(projectId)
    this.leases.delete(projectId)
    this.opts.heldLeaseProjectIds.delete(projectId)
    this.opts.heartbeats.stop(projectId)
    this.opts.client.clearProjectLeaseEpoch?.(projectId)
    void clearLeaseContext(this.opts.resolveProjectSandboxDir(projectId))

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
    const clearCtxPromise = clearLeaseContext(this.opts.resolveProjectSandboxDir(projectId))

    // Never issue a redundant `/release` call if we were already fenced out by 409!
    if (this.fencedOutProjects.has(projectId) || typeof this.opts.client.releaseProject !== 'function') {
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

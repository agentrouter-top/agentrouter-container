// Per-project exponential cooldown tracker & pure lease-steal evaluator for expired dead-worker leases.
// Prevents 4s poll & log storms on old idle or repeatedly failing expired projects,
// while immediately invalidating cooldown whenever `lastEventSeq`, `status`, or lease metadata changes.
import type { Project } from '@agentrouter-top/container-protocol'
import { isLeaseExpired } from './state.ts'

export const DEFAULT_STEAL_IDLE_BACKOFF_BASE_MS = 30_000
export const DEFAULT_STEAL_IDLE_BACKOFF_MAX_MS = 600_000
export const DEFAULT_STEAL_FAILURE_BACKOFF_BASE_MS = 15_000
export const DEFAULT_STEAL_FAILURE_BACKOFF_MAX_MS = 300_000

export interface LeaseStealEvaluation {
  allowed: boolean
  isSteal: boolean
  previousHolder: string | null
  previousLeaseExpiresAt: string | null
}

export type LeaseStealCooldownReason = 'idle_no_action' | 'claim_failed'

export type LeaseStealProjectSnapshot = Pick<Project, 'id'> &
  Partial<Pick<Project, 'status' | 'lastEventSeq'>>

export interface LeaseStealBackoffOptions {
  idleBaseMs?: number
  idleMaxMs?: number
  failureBaseMs?: number
  failureMaxMs?: number
}

export interface LeaseStealBackoffRecord {
  projectId: string
  fingerprint: string
  reason: LeaseStealCooldownReason
  attempts: number
  cooldownMs: number
  nextEligibleAtMs: number
  loggedIdle: boolean
}

export interface LeaseStealCooldownCheck {
  inCooldown: boolean
  reason: LeaseStealCooldownReason | null
  attempts: number
  nextEligibleAtMs: number | null
  remainingMs: number
  fingerprintChanged: boolean
}

export interface LeaseStealBackoffDecision {
  attempts: number
  cooldownMs: number
  nextEligibleAtMs: number
  shouldLog: boolean
}

export function evaluateLeaseStealEligibility(
  project: Pick<Project, 'claimedBy' | 'preferredExecutorId' | 'leaseExpiresAt'>,
  selfAgentId: string,
  selfWorkerId: string,
  nowMs: number,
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
    project.claimedBy === selfAgentId &&
    (!project.preferredExecutorId || project.preferredExecutorId === selfWorkerId)

  if (ownedBySelf) {
    return {
      allowed: true,
      isSteal: false,
      previousHolder: selfWorkerId,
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

export function buildLeaseStealFingerprint(
  project: LeaseStealProjectSnapshot,
  evalResult: Pick<LeaseStealEvaluation, 'previousHolder' | 'previousLeaseExpiresAt'>,
): string {
  return [
    evalResult.previousHolder ?? '',
    evalResult.previousLeaseExpiresAt ?? '',
    project.status ?? '',
    project.lastEventSeq ?? '',
  ].join('|')
}

export class LeaseStealBackoffTracker {
  private readonly idleBaseMs: number
  private readonly idleMaxMs: number
  private readonly failureBaseMs: number
  private readonly failureMaxMs: number
  private readonly records = new Map<string, LeaseStealBackoffRecord>()

  constructor(options: LeaseStealBackoffOptions = {}) {
    this.idleBaseMs = Math.max(1, options.idleBaseMs ?? DEFAULT_STEAL_IDLE_BACKOFF_BASE_MS)
    this.idleMaxMs = Math.max(this.idleBaseMs, options.idleMaxMs ?? DEFAULT_STEAL_IDLE_BACKOFF_MAX_MS)
    this.failureBaseMs = Math.max(1, options.failureBaseMs ?? DEFAULT_STEAL_FAILURE_BACKOFF_BASE_MS)
    this.failureMaxMs = Math.max(
      this.failureBaseMs,
      options.failureMaxMs ?? DEFAULT_STEAL_FAILURE_BACKOFF_MAX_MS,
    )
  }

  get size(): number {
    return this.records.size
  }

  get(projectId: string): LeaseStealBackoffRecord | undefined {
    return this.records.get(projectId)
  }

  check(
    project: LeaseStealProjectSnapshot,
    stealEval: Pick<LeaseStealEvaluation, 'isSteal' | 'previousHolder' | 'previousLeaseExpiresAt'>,
    nowMs: number,
  ): LeaseStealCooldownCheck {
    if (!stealEval.isSteal) {
      this.records.delete(project.id)
      return {
        inCooldown: false,
        reason: null,
        attempts: 0,
        nextEligibleAtMs: null,
        remainingMs: 0,
        fingerprintChanged: false,
      }
    }

    const existing = this.records.get(project.id)
    if (!existing) {
      return {
        inCooldown: false,
        reason: null,
        attempts: 0,
        nextEligibleAtMs: null,
        remainingMs: 0,
        fingerprintChanged: false,
      }
    }

    const fingerprint = buildLeaseStealFingerprint(project, stealEval)
    if (existing.fingerprint !== fingerprint) {
      this.records.delete(project.id)
      return {
        inCooldown: false,
        reason: null,
        attempts: 0,
        nextEligibleAtMs: null,
        remainingMs: 0,
        fingerprintChanged: true,
      }
    }

    if (nowMs < existing.nextEligibleAtMs) {
      return {
        inCooldown: true,
        reason: existing.reason,
        attempts: existing.attempts,
        nextEligibleAtMs: existing.nextEligibleAtMs,
        remainingMs: existing.nextEligibleAtMs - nowMs,
        fingerprintChanged: false,
      }
    }

    return {
      inCooldown: false,
      reason: existing.reason,
      attempts: existing.attempts,
      nextEligibleAtMs: existing.nextEligibleAtMs,
      remainingMs: 0,
      fingerprintChanged: false,
    }
  }

  recordNoAction(
    project: LeaseStealProjectSnapshot,
    stealEval: Pick<LeaseStealEvaluation, 'previousHolder' | 'previousLeaseExpiresAt'>,
    nowMs: number,
  ): LeaseStealBackoffDecision {
    const fingerprint = buildLeaseStealFingerprint(project, stealEval)
    const existing = this.records.get(project.id)
    const sameIdle =
      existing !== undefined &&
      existing.fingerprint === fingerprint &&
      existing.reason === 'idle_no_action'
    const attempts = sameIdle ? existing.attempts + 1 : 1
    const cooldownMs = Math.min(this.idleMaxMs, this.idleBaseMs * 2 ** Math.min(attempts - 1, 10))
    const nextEligibleAtMs = nowMs + cooldownMs
    const shouldLog = !(
      existing !== undefined &&
      existing.fingerprint === fingerprint &&
      existing.loggedIdle
    )

    this.records.set(project.id, {
      projectId: project.id,
      fingerprint,
      reason: 'idle_no_action',
      attempts,
      cooldownMs,
      nextEligibleAtMs,
      loggedIdle: true,
    })

    return { attempts, cooldownMs, nextEligibleAtMs, shouldLog }
  }

  recordFailure(
    project: LeaseStealProjectSnapshot,
    stealEval: Pick<LeaseStealEvaluation, 'previousHolder' | 'previousLeaseExpiresAt'>,
    nowMs: number,
  ): LeaseStealBackoffDecision {
    const fingerprint = buildLeaseStealFingerprint(project, stealEval)
    const existing = this.records.get(project.id)
    const sameFailure =
      existing !== undefined &&
      existing.fingerprint === fingerprint &&
      existing.reason === 'claim_failed'
    const attempts = sameFailure ? existing.attempts + 1 : 1
    const cooldownMs = Math.min(
      this.failureMaxMs,
      this.failureBaseMs * 2 ** Math.min(attempts - 1, 10),
    )
    const nextEligibleAtMs = nowMs + cooldownMs

    this.records.set(project.id, {
      projectId: project.id,
      fingerprint,
      reason: 'claim_failed',
      attempts,
      cooldownMs,
      nextEligibleAtMs,
      loggedIdle: existing?.fingerprint === fingerprint ? existing.loggedIdle : false,
    })

    return { attempts, cooldownMs, nextEligibleAtMs, shouldLog: true }
  }

  clear(projectId: string): void {
    this.records.delete(projectId)
  }

  prune(activeProjectIds: ReadonlySet<string>): number {
    let removed = 0
    for (const projectId of this.records.keys()) {
      if (!activeProjectIds.has(projectId)) {
        this.records.delete(projectId)
        removed += 1
      }
    }
    return removed
  }
}

// Bucket 4 PR 1: Multi-Host Watch Workers (`watch_workers`), Monotonic Fencing Leases
// (`project_watch_leases`), `X-Lease-Epoch` Fencing Validation & Quota-Aware Routing.
import type { PoolClient } from 'pg'
import type { WatchWorkerHeartbeatResponse } from '@agentrouter-top/container-protocol'
import type { StoreDomainContext } from '../shared/types.ts'
import {
  acquireOrRenewLeaseTx,
  getProjectLease,
  getProjectLeaseTx,
  releaseLeaseTx,
  renewLeaseHeartbeatTx,
} from './watch-leases/lease-lifecycle.ts'
import { assertLeaseEpochForMutation } from './watch-leases/lease-fencing.ts'
import {
  evaluateQuotaRoutingGateTx,
  isPreferredWorkerHealthyForAffinityTx,
  listRoutingCandidates,
  selectPreferredWorker,
} from './watch-leases/quota-routing.ts'
import type {
  ProjectWatchLeaseRow,
  QuotaRoutingCheckResult,
  WatchWorkerPresenceTxInput,
  WatchWorkerRoutingCandidate,
} from './watch-leases/types-and-mappers.ts'
import {
  recordWorkerHeartbeat,
  upsertWorkerPresenceTx,
} from './watch-leases/worker-presence.ts'

export {
  DEFAULT_AFFINITY_MIN_HEADROOM_PCT,
  DEFAULT_LEASE_TTL_SECONDS,
  DEFAULT_MIN_CLAIM_HEADROOM_PCT,
  DEFAULT_QUOTA_YIELD_DELTA_PCT,
  DEFAULT_WATCH_WORKER_ROUTING_TTL_MS,
  MAX_LEASE_TTL_SECONDS,
  MIN_LEASE_TTL_SECONDS,
} from './watch-leases/types-and-mappers.ts'
export type {
  ProjectWatchLeaseRow,
  QuotaRoutingCheckResult,
  WatchWorkerPresenceTxInput,
  WatchWorkerRoutingCandidate,
} from './watch-leases/types-and-mappers.ts'

export class WatchLeasesDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async recordWorkerHeartbeat(
    rawBody: unknown,
    fallbackAgentId?: string,
  ): Promise<WatchWorkerHeartbeatResponse> {
    return recordWorkerHeartbeat(this.ctx, rawBody, fallbackAgentId)
  }

  async upsertWorkerPresenceTx(
    client: PoolClient,
    input: WatchWorkerPresenceTxInput,
  ): Promise<void> {
    return upsertWorkerPresenceTx(client, input)
  }

  async evaluateQuotaRoutingGateTx(
    client: PoolClient,
    workerId: string,
    overrides?: {
      quotaHeadroomPct?: number
      draining?: boolean
      cooldownUntil?: string | null
    },
  ): Promise<QuotaRoutingCheckResult> {
    return evaluateQuotaRoutingGateTx(this.ctx, client, workerId, overrides)
  }

  async isPreferredWorkerHealthyForAffinityTx(
    client: PoolClient,
    workerId: string,
  ): Promise<{ exists: boolean; healthy: boolean; reason?: string }> {
    return isPreferredWorkerHealthyForAffinityTx(this.ctx, client, workerId)
  }

  async listRoutingCandidates(options?: {
    includeCoolingOrDraining?: boolean
    maxAgeMs?: number
  }): Promise<WatchWorkerRoutingCandidate[]> {
    return listRoutingCandidates(this.ctx, options)
  }

  async selectPreferredWorker(): Promise<WatchWorkerRoutingCandidate | null> {
    return selectPreferredWorker(this.ctx)
  }

  async getProjectLeaseTx(
    client: PoolClient,
    projectId: string,
    forUpdate = false,
  ): Promise<ProjectWatchLeaseRow | null> {
    return getProjectLeaseTx(client, projectId, forUpdate)
  }

  async getProjectLease(projectId: string): Promise<ProjectWatchLeaseRow | null> {
    return getProjectLease(this.ctx.pool, projectId)
  }

  async acquireOrRenewLeaseTx(
    client: PoolClient,
    params: {
      projectId: string
      workerId: string
      agentId: string
      leaseTtlSeconds: number
      leaseExpiresAt: string
      isSelfRenewal: boolean
      existingLease: ProjectWatchLeaseRow | null
    },
  ): Promise<ProjectWatchLeaseRow> {
    return acquireOrRenewLeaseTx(client, params)
  }

  async renewLeaseHeartbeatTx(
    client: PoolClient,
    params: {
      projectId: string
      workerId: string
      agentId: string
      leaseTtlSeconds: number
      leaseExpiresAt: string
      providedLeaseEpoch?: number
    },
  ): Promise<ProjectWatchLeaseRow> {
    return renewLeaseHeartbeatTx(client, params)
  }

  async releaseLeaseTx(
    client: PoolClient,
    params: {
      projectId: string
      providedLeaseEpoch?: number
      handoverTargetWorkerId?: string | null
    },
  ): Promise<number> {
    return releaseLeaseTx(client, params)
  }

  async assertLeaseEpochForMutation(
    projectId: string,
    providedLeaseEpoch: number | undefined,
    options?: { strictOverride?: boolean },
  ): Promise<void> {
    return assertLeaseEpochForMutation(this.ctx, projectId, providedLeaseEpoch, options)
  }
}

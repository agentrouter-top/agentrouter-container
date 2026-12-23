// Background project lease heartbeat manager.
// Keeps claimed projects alive while the local Agent works; uses unref'd timers so Node exits cleanly.
import type { AgentBridgeClient } from './client.ts'

export interface ActiveLease {
  projectId: string
  leaseTtlSeconds: number
  leaseExpiresAt: string
  intervalMs: number
  consecutiveFailures: number
}

interface InternalLease extends ActiveLease {
  timer: ReturnType<typeof setInterval>
}

export class HeartbeatManager {
  private readonly leases = new Map<string, InternalLease>()
  private readonly client: AgentBridgeClient
  private readonly onError?: (projectId: string, error: unknown) => void

  constructor(
    client: AgentBridgeClient,
    options: { onError?: (projectId: string, error: unknown) => void } = {},
  ) {
    this.client = client
    this.onError = options.onError
  }

  start(projectId: string, leaseTtlSeconds: number, leaseExpiresAt: string): ActiveLease {
    this.stop(projectId)
    // Renew at 50% of TTL (clamped between 5s and 120s).
    const intervalMs = Math.max(5_000, Math.min(120_000, Math.floor((leaseTtlSeconds * 1000) / 2)))
    const entry: InternalLease = {
      projectId,
      leaseTtlSeconds,
      leaseExpiresAt,
      intervalMs,
      consecutiveFailures: 0,
      timer: setInterval(() => {
        void this.tick(projectId)
      }, intervalMs),
    }
    entry.timer.unref()
    this.leases.set(projectId, entry)
    return this.snapshot(entry)
  }

  private async tick(projectId: string): Promise<void> {
    const entry = this.leases.get(projectId)
    if (!entry) return
    try {
      const res = await this.client.heartbeat(projectId, entry.leaseTtlSeconds)
      entry.leaseExpiresAt = res.leaseExpiresAt
      entry.consecutiveFailures = 0
    } catch (err) {
      entry.consecutiveFailures += 1
      this.onError?.(projectId, err)
    }
  }

  stop(projectId: string): void {
    const existing = this.leases.get(projectId)
    if (existing) {
      clearInterval(existing.timer)
      this.leases.delete(projectId)
    }
  }

  stopAll(): void {
    for (const id of [...this.leases.keys()]) {
      this.stop(id)
    }
  }

  list(): ActiveLease[] {
    return [...this.leases.values()].map(e => this.snapshot(e))
  }

  private snapshot(e: InternalLease): ActiveLease {
    return {
      projectId: e.projectId,
      leaseTtlSeconds: e.leaseTtlSeconds,
      leaseExpiresAt: e.leaseExpiresAt,
      intervalMs: e.intervalMs,
      consecutiveFailures: e.consecutiveFailures,
    }
  }
}

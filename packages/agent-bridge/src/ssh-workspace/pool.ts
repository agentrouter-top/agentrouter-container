// Persistent multiplexed SSH connection & SFTP session pool with single-flight connect dedup,
// automatic reconnect on idempotent ops, bounded LRU eviction, idle reaper, and graceful close.
import { normalizeTargetKey } from './host-key-and-safety.ts'
import {
  SshWorkspaceError,
  type SshSession,
  type SshTransportDriver,
  type SshWorkspaceTarget,
} from './types.ts'

export interface SshWorkspacePoolOptions {
  driver: SshTransportDriver
  maxConnections?: number
  idleTimeoutMs?: number
  reapIntervalMs?: number
  now?: () => number
}

export interface SshPoolStats {
  activeConnections: number
  connectingCount: number
  totalConnects: number
  totalReconnects: number
  totalIdleEvictions: number
  totalCapacityEvictions: number
}

interface PoolEntry {
  targetKey: string
  session: SshSession
  createdAt: number
  lastUsedAt: number
  inFlight: number
}

function isTransientDisconnectError(err: unknown): boolean {
  if (err instanceof SshWorkspaceError) {
    return err.code === 'connection_closed'
  }
  const msg = err instanceof Error ? err.message : String(err)
  return /not connected|connection closed|econnreset|epipe|broken pipe|channel open failure/i.test(msg)
}

export class SshWorkspacePool {
  private readonly driver: SshTransportDriver
  private readonly maxConnections: number
  private readonly idleTimeoutMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, PoolEntry>()
  private readonly connecting = new Map<string, Promise<PoolEntry>>()
  private reaperTimer: ReturnType<typeof setInterval> | null = null
  private closed = false

  private totalConnects = 0
  private totalReconnects = 0
  private totalIdleEvictions = 0
  private totalCapacityEvictions = 0

  constructor(options: SshWorkspacePoolOptions) {
    this.driver = options.driver
    this.maxConnections = Math.max(1, options.maxConnections ?? 16)
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? 300_000)
    this.now = options.now ?? (() => Date.now())

    const reapIntervalMs = options.reapIntervalMs ?? Math.min(30_000, Math.max(1_000, Math.floor(this.idleTimeoutMs / 2)))
    if (reapIntervalMs > 0) {
      this.reaperTimer = setInterval(() => {
        void this.reapIdle()
      }, reapIntervalMs)
      this.reaperTimer.unref?.()
    }
  }

  getStats(): SshPoolStats {
    return {
      activeConnections: this.entries.size,
      connectingCount: this.connecting.size,
      totalConnects: this.totalConnects,
      totalReconnects: this.totalReconnects,
      totalIdleEvictions: this.totalIdleEvictions,
      totalCapacityEvictions: this.totalCapacityEvictions,
    }
  }

  private async evictOneIdleForCapacity(): Promise<boolean> {
    let oldestIdle: PoolEntry | null = null
    for (const entry of this.entries.values()) {
      if (entry.inFlight > 0) continue
      if (!oldestIdle || entry.lastUsedAt < oldestIdle.lastUsedAt) {
        oldestIdle = entry
      }
    }
    if (!oldestIdle) return false
    this.entries.delete(oldestIdle.targetKey)
    this.totalCapacityEvictions += 1
    await oldestIdle.session.close().catch(() => {})
    return true
  }

  private async acquireEntry(target: SshWorkspaceTarget, isRetry = false): Promise<PoolEntry> {
    if (this.closed) {
      throw new SshWorkspaceError('connection_closed', 'SshWorkspacePool has been closed')
    }
    const targetKey = normalizeTargetKey(target)

    const existing = this.entries.get(targetKey)
    if (existing) {
      if (existing.session.isAlive()) {
        existing.lastUsedAt = this.now()
        return existing
      }
      this.entries.delete(targetKey)
      await existing.session.close().catch(() => {})
    }

    const inflightConnect = this.connecting.get(targetKey)
    if (inflightConnect) {
      return inflightConnect
    }

    const connectPromise = (async (): Promise<PoolEntry> => {
      while (this.entries.size >= this.maxConnections) {
        const evicted = await this.evictOneIdleForCapacity()
        if (!evicted) {
          throw new SshWorkspaceError(
            'pool_exhausted',
            `SSH workspace pool reached maxConnections=${this.maxConnections} with all sessions busy`,
          )
        }
      }

      this.totalConnects += 1
      if (isRetry) this.totalReconnects += 1
      const session = await this.driver.connect(target, targetKey)
      if (this.closed) {
        await session.close().catch(() => {})
        throw new SshWorkspaceError('connection_closed', 'SshWorkspacePool closed during connect')
      }

      const ts = this.now()
      const entry: PoolEntry = {
        targetKey,
        session,
        createdAt: ts,
        lastUsedAt: ts,
        inFlight: 0,
      }
      session.onClose(() => {
        if (this.entries.get(targetKey) === entry) {
          this.entries.delete(targetKey)
        }
      })
      this.entries.set(targetKey, entry)
      return entry
    })()

    this.connecting.set(targetKey, connectPromise)
    try {
      return await connectPromise
    } finally {
      if (this.connecting.get(targetKey) === connectPromise) {
        this.connecting.delete(targetKey)
      }
    }
  }

  async withSession<T>(
    target: SshWorkspaceTarget,
    fn: (session: SshSession) => Promise<T>,
    options: { idempotent: boolean },
  ): Promise<T> {
    const attempt = async (isRetry: boolean): Promise<T> => {
      const entry = await this.acquireEntry(target, isRetry)
      entry.inFlight += 1
      entry.lastUsedAt = this.now()
      try {
        return await fn(entry.session)
      } catch (err) {
        if (!entry.session.isAlive() || isTransientDisconnectError(err)) {
          if (this.entries.get(entry.targetKey) === entry) {
            this.entries.delete(entry.targetKey)
          }
          await entry.session.close().catch(() => {})
        }
        throw err
      } finally {
        entry.inFlight = Math.max(0, entry.inFlight - 1)
        entry.lastUsedAt = this.now()
      }
    }

    try {
      return await attempt(false)
    } catch (err) {
      if (options.idempotent && !this.closed && isTransientDisconnectError(err)) {
        return attempt(true)
      }
      throw err
    }
  }

  async reapIdle(): Promise<number> {
    const cutoff = this.now() - this.idleTimeoutMs
    const stale: PoolEntry[] = []
    for (const entry of this.entries.values()) {
      if (entry.inFlight === 0 && (entry.lastUsedAt <= cutoff || !entry.session.isAlive())) {
        stale.push(entry)
      }
    }
    for (const entry of stale) {
      if (this.entries.get(entry.targetKey) === entry) {
        this.entries.delete(entry.targetKey)
        this.totalIdleEvictions += 1
        await entry.session.close().catch(() => {})
      }
    }
    return stale.length
  }

  async closeTarget(target: SshWorkspaceTarget): Promise<void> {
    const targetKey = normalizeTargetKey(target)
    const entry = this.entries.get(targetKey)
    if (!entry) return
    this.entries.delete(targetKey)
    await entry.session.close().catch(() => {})
  }

  async closeAll(): Promise<void> {
    this.closed = true
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }
    const pending = Array.from(this.entries.values())
    this.entries.clear()
    await Promise.all(pending.map((e) => e.session.close().catch(() => {})))
  }
}

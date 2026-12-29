// Per-project burst-coalescing window for `mesh_event` wakeups.
// Batches rapid `mesh_del:*` / AgentEvents signal bursts into a single Frontdesk wakeup
// (default 2500ms trailing debounce, 6000ms max wait, 0ms test override), with clean
// timer teardown on stop/drain and selective dedupe-key pruning when an immediate customer
// turn already consumed pending mesh items.
import path from 'node:path'

export const DEFAULT_MESH_WAKEUP_DEBOUNCE_MS = 2_500
export const DEFAULT_MESH_WAKEUP_MAX_WAIT_MS = 6_000
const MAX_TRACKED_DEDUPE_KEYS = 64

export interface MeshBurstCoalescerOptions {
  debounceMs?: number
  maxWaitMs?: number
  nowFn?: () => number
}

export interface MeshBurstFlushInfo {
  projectId: string
  sandboxDir: string
  coalescedCount: number
  waitedMs: number
  reason: 'immediate' | 'debounce' | 'max_wait'
  dedupeKeys: string[]
}

export interface MeshBurstScheduleOptions {
  sandboxDir: string
  dedupeKey?: string
  debounceMs?: number
  maxWaitMs?: number
  onFlush: (info: MeshBurstFlushInfo) => void
}

export interface MeshBurstScheduleResult {
  status: 'flushed_immediately' | 'flushed_max_wait' | 'scheduled' | 'coalesced'
  coalescedCount: number
  delayMs: number
}

interface CoalescedBurstEntry {
  projectId: string
  sandboxDir: string
  firstSignalAtMs: number
  lastSignalAtMs: number
  coalescedCount: number
  dedupeKeys: string[]
  truncatedKeys: boolean
  deadlineAtMs: number
  timer: ReturnType<typeof setTimeout>
  onFlush: (info: MeshBurstFlushInfo) => void
}

function parseNonNegInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed < 0) return undefined
  return Math.floor(parsed)
}

export function resolveMeshWakeupTiming(
  options: { debounceMs?: number; maxWaitMs?: number } = {},
  env: Record<string, string | undefined> = process.env,
): { debounceMs: number; maxWaitMs: number } {
  const rawDebounce =
    options.debounceMs ??
    parseNonNegInt(env.AR_WATCH_MESH_DEBOUNCE_MS) ??
    DEFAULT_MESH_WAKEUP_DEBOUNCE_MS
  const debounceMs = Math.max(0, Math.floor(rawDebounce))
  const rawMaxWait =
    options.maxWaitMs ??
    parseNonNegInt(env.AR_WATCH_MESH_MAX_WAIT_MS) ??
    DEFAULT_MESH_WAKEUP_MAX_WAIT_MS
  const maxWaitMs = Math.max(debounceMs, Math.floor(rawMaxWait))
  return { debounceMs, maxWaitMs }
}

const activeSandboxHolders = new Map<string, MeshWakeupBurstCoalescer>()
const workDirCoalescers = new Map<string, MeshWakeupBurstCoalescer>()

export class MeshWakeupBurstCoalescer {
  private readonly defaultDebounceMs?: number
  private readonly defaultMaxWaitMs?: number
  private readonly nowFn: () => number
  private readonly byProject = new Map<string, CoalescedBurstEntry>()
  private readonly bySandbox = new Map<string, CoalescedBurstEntry>()

  constructor(options: MeshBurstCoalescerOptions = {}) {
    this.defaultDebounceMs = options.debounceMs
    this.defaultMaxWaitMs = options.maxWaitMs
    this.nowFn = options.nowFn ?? (() => Date.now())
  }

  get pendingCount(): number {
    return this.byProject.size
  }

  isHoldingProject(projectId: string, nowMs = this.nowFn()): boolean {
    const entry = this.byProject.get(projectId)
    return entry !== undefined && nowMs < entry.deadlineAtMs
  }

  isHoldingSandbox(sandboxDir: string, nowMs = this.nowFn()): boolean {
    const norm = path.resolve(sandboxDir)
    const entry = this.bySandbox.get(norm)
    return entry !== undefined && nowMs < entry.deadlineAtMs
  }

  private removeEntry(entry: CoalescedBurstEntry): void {
    clearTimeout(entry.timer)
    if (this.byProject.get(entry.projectId) === entry) {
      this.byProject.delete(entry.projectId)
    }
    if (this.bySandbox.get(entry.sandboxDir) === entry) {
      this.bySandbox.delete(entry.sandboxDir)
    }
    if (activeSandboxHolders.get(entry.sandboxDir) === this) {
      activeSandboxHolders.delete(entry.sandboxDir)
    }
  }

  schedule(projectId: string, options: MeshBurstScheduleOptions): MeshBurstScheduleResult {
    const normSandbox = path.resolve(options.sandboxDir)
    const { debounceMs, maxWaitMs } = resolveMeshWakeupTiming({
      debounceMs: options.debounceMs ?? this.defaultDebounceMs,
      maxWaitMs: options.maxWaitMs ?? this.defaultMaxWaitMs,
    })

    if (debounceMs <= 0) {
      const existing = this.byProject.get(projectId)
      const dedupeKeys = existing ? [...existing.dedupeKeys] : []
      if (options.dedupeKey && !dedupeKeys.includes(options.dedupeKey)) {
        dedupeKeys.push(options.dedupeKey)
      }
      const coalescedCount = (existing?.coalescedCount ?? 0) + 1
      if (existing) this.removeEntry(existing)
      options.onFlush({
        projectId,
        sandboxDir: normSandbox,
        coalescedCount,
        waitedMs: 0,
        reason: 'immediate',
        dedupeKeys,
      })
      return { status: 'flushed_immediately', coalescedCount, delayMs: 0 }
    }

    const now = this.nowFn()
    const existing = this.byProject.get(projectId)
    if (existing) {
      clearTimeout(existing.timer)
      if (existing.sandboxDir !== normSandbox) {
        if (this.bySandbox.get(existing.sandboxDir) === existing) this.bySandbox.delete(existing.sandboxDir)
        if (activeSandboxHolders.get(existing.sandboxDir) === this) activeSandboxHolders.delete(existing.sandboxDir)
        existing.sandboxDir = normSandbox
        this.bySandbox.set(normSandbox, existing)
        activeSandboxHolders.set(normSandbox, this)
      }
      existing.lastSignalAtMs = now
      existing.coalescedCount += 1
      existing.onFlush = options.onFlush
      if (options.dedupeKey && !existing.dedupeKeys.includes(options.dedupeKey)) {
        if (existing.dedupeKeys.length < MAX_TRACKED_DEDUPE_KEYS) {
          existing.dedupeKeys.push(options.dedupeKey)
        } else {
          existing.truncatedKeys = true
        }
      }

      const maxDeadline = existing.firstSignalAtMs + maxWaitMs
      const remainingMax = maxDeadline - now
      const nextDelay = Math.max(0, Math.min(debounceMs, remainingMax))
      if (nextDelay <= 0) {
        const flushInfo: MeshBurstFlushInfo = {
          projectId,
          sandboxDir: existing.sandboxDir,
          coalescedCount: existing.coalescedCount,
          waitedMs: Math.max(0, now - existing.firstSignalAtMs),
          reason: 'max_wait',
          dedupeKeys: [...existing.dedupeKeys],
        }
        this.removeEntry(existing)
        options.onFlush(flushInfo)
        return {
          status: 'flushed_max_wait',
          coalescedCount: flushInfo.coalescedCount,
          delayMs: 0,
        }
      }

      const willHitMaxWait = remainingMax <= debounceMs
      existing.deadlineAtMs = now + nextDelay
      existing.timer = setTimeout(() => {
        const flushedAt = this.nowFn()
        const flushInfo: MeshBurstFlushInfo = {
          projectId,
          sandboxDir: existing.sandboxDir,
          coalescedCount: existing.coalescedCount,
          waitedMs: Math.max(0, flushedAt - existing.firstSignalAtMs),
          reason: willHitMaxWait ? 'max_wait' : 'debounce',
          dedupeKeys: [...existing.dedupeKeys],
        }
        this.removeEntry(existing)
        existing.onFlush(flushInfo)
      }, nextDelay)
      existing.timer.unref?.()
      return { status: 'coalesced', coalescedCount: existing.coalescedCount, delayMs: nextDelay }
    }

    const delayMs = Math.min(debounceMs, maxWaitMs)
    const entry: CoalescedBurstEntry = {
      projectId,
      sandboxDir: normSandbox,
      firstSignalAtMs: now,
      lastSignalAtMs: now,
      coalescedCount: 1,
      dedupeKeys: options.dedupeKey ? [options.dedupeKey] : [],
      truncatedKeys: false,
      deadlineAtMs: now + delayMs,
      onFlush: options.onFlush,
      timer: setTimeout(() => {
        const flushedAt = this.nowFn()
        const flushInfo: MeshBurstFlushInfo = {
          projectId,
          sandboxDir: entry.sandboxDir,
          coalescedCount: entry.coalescedCount,
          waitedMs: Math.max(0, flushedAt - entry.firstSignalAtMs),
          reason: 'debounce',
          dedupeKeys: [...entry.dedupeKeys],
        }
        this.removeEntry(entry)
        entry.onFlush(flushInfo)
      }, delayMs),
    }
    entry.timer.unref?.()
    this.byProject.set(projectId, entry)
    this.bySandbox.set(normSandbox, entry)
    activeSandboxHolders.set(normSandbox, this)
    return { status: 'scheduled', coalescedCount: 1, delayMs }
  }

  consumeDedupeKeys(sandboxDir: string, consumedKeys: readonly string[]): boolean {
    if (consumedKeys.length === 0) return false
    const normSandbox = path.resolve(sandboxDir)
    const entry = this.bySandbox.get(normSandbox)
    if (!entry) return false
    const consumedSet = new Set(consumedKeys)
    entry.dedupeKeys = entry.dedupeKeys.filter((k) => !consumedSet.has(k))
    if (!entry.truncatedKeys && entry.dedupeKeys.length === 0) {
      this.removeEntry(entry)
      return true
    }
    return false
  }

  cancel(projectId: string): boolean {
    const entry = this.byProject.get(projectId)
    if (!entry) return false
    this.removeEntry(entry)
    return true
  }

  cancelAll(): number {
    const entries = [...this.byProject.values()]
    for (const entry of entries) {
      this.removeEntry(entry)
    }
    return entries.length
  }
}

export function getWorkDirMeshBurstCoalescer(workDir: string): MeshWakeupBurstCoalescer {
  const key = path.resolve(workDir)
  let coalescer = workDirCoalescers.get(key)
  if (!coalescer) {
    coalescer = new MeshWakeupBurstCoalescer()
    workDirCoalescers.set(key, coalescer)
  }
  return coalescer
}

export function isSandboxMeshBurstHolding(sandboxDir: string, nowMs = Date.now()): boolean {
  const norm = path.resolve(sandboxDir)
  const holder = activeSandboxHolders.get(norm)
  if (!holder) return false
  return holder.isHoldingSandbox(norm, nowMs)
}

export function pruneConsumedMeshBurstKeys(
  sandboxDir: string,
  consumedKeys: readonly string[],
): boolean {
  const norm = path.resolve(sandboxDir)
  const holder = activeSandboxHolders.get(norm)
  if (!holder) return false
  return holder.consumeDedupeKeys(norm, consumedKeys)
}

export function cancelAllMeshBurstWakeups(workDir: string): number {
  const key = path.resolve(workDir)
  const coalescer = workDirCoalescers.get(key)
  if (!coalescer) return 0
  const count = coalescer.cancelAll()
  workDirCoalescers.delete(key)
  return count
}

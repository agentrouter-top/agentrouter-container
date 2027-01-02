// Single-instance watcher lock with fs.watch + poll preemption (--takeover).
// Wire-compatible with existing coordinator-watch.lock schema:
//   { "pid": <number>, "token": "<hex>", "user_id": "<matrixId>", "started_at_utc": "<ISO UTC>" }
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  type FSWatcher,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export interface WatcherLockRecord {
  pid: number
  token: string
  user_id: string
  started_at_utc: string
}

export interface WatcherSupersededInfo {
  superseded: true
  superseded_by_pid: number | null
  superseded_by_token: string
  superseded_at_utc: string
}

export type AcquireWatcherLockResult =
  | {
      acquired: true
      token: string
      record: WatcherLockRecord
      previousHolder: WatcherLockRecord | null
    }
  | {
      acquired: false
      holder: WatcherLockRecord
    }

function formatUtcIso(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/u, 'Z')
}

export function isProcessAlive(pid: unknown): boolean {
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return false
  if (num === process.pid) return true
  try {
    process.kill(num, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

export function readLockFile(lockFile: string): WatcherLockRecord | null {
  if (!lockFile || !existsSync(lockFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8')) as Partial<WatcherLockRecord>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.token !== 'string' || !parsed.token) {
      return null
    }
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      token: parsed.token,
      user_id: typeof parsed.user_id === 'string' ? parsed.user_id : '',
      started_at_utc: typeof parsed.started_at_utc === 'string' ? parsed.started_at_utc : '',
    }
  } catch {
    return null
  }
}

function writeJsonAtomicSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  const payload = `${JSON.stringify(data, null, 2)}\n`
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 })
    // Windows fs.watch readers can briefly hold a handle during rename; retry briefly on EPERM/EBUSY.
    let renamed = false
    let lastErr: unknown
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmpPath, filePath)
        renamed = true
        break
      } catch (err) {
        lastErr = err
        const code = (err as NodeJS.ErrnoException)?.code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
          throw err
        }
        // Synchronous short spin (5-10ms) for rare Windows lock-file rename contention.
        const until = Date.now() + 10
        while (Date.now() < until) {
          // intentional brief wait
        }
      }
    }
    if (!renamed) throw lastErr
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

export function acquireWatcherLock(options: {
  lockFile: string
  takeover?: boolean
  userId?: string
  pid?: number
  token?: string
  isAliveFn?: (pid: unknown) => boolean
}): AcquireWatcherLockResult {
  const lockFile = options.lockFile
  const takeover = Boolean(options.takeover)
  const userId = options.userId ?? ''
  const pid = options.pid ?? process.pid
  const token = options.token ?? randomBytes(12).toString('hex')
  const isAliveFn = options.isAliveFn ?? isProcessAlive

  const existing = readLockFile(lockFile)
  if (existing && existing.token && existing.token !== token) {
    const holderAlive = isAliveFn(existing.pid)
    if (holderAlive && !takeover) {
      return {
        acquired: false,
        holder: existing,
      }
    }
  }

  const record: WatcherLockRecord = {
    pid,
    token,
    user_id: userId,
    started_at_utc: formatUtcIso(),
  }
  writeJsonAtomicSync(lockFile, record)
  return {
    acquired: true,
    token,
    record,
    previousHolder: existing && existing.token !== token ? existing : null,
  }
}

export function checkLockSuperseded(lockFile: string, myToken: string): WatcherSupersededInfo | null {
  const current = readLockFile(lockFile)
  if (!current) return null
  if (current.token && current.token !== myToken) {
    return {
      superseded: true,
      superseded_by_pid: current.pid || null,
      superseded_by_token: current.token,
      superseded_at_utc: current.started_at_utc || formatUtcIso(),
    }
  }
  return null
}

export function releaseWatcherLock(lockFile: string, myToken: string): boolean {
  if (!lockFile || !myToken) return false
  const current = readLockFile(lockFile)
  if (!current || current.token !== myToken) return false
  try {
    unlinkSync(lockFile)
    return true
  } catch {
    return false
  }
}

/**
 * Active single-instance lock guard monitoring preemption via `fs.watch` + interval polling.
 */
export class WatcherLockGuard {
  readonly lockFile: string
  readonly token: string
  readonly record: WatcherLockRecord
  readonly previousHolder: WatcherLockRecord | null
  private fsWatcher: FSWatcher | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private supersededInfo: WatcherSupersededInfo | null = null
  private released = false

  constructor(params: {
    lockFile: string
    token: string
    record: WatcherLockRecord
    previousHolder: WatcherLockRecord | null
  }) {
    this.lockFile = params.lockFile
    this.token = params.token
    this.record = params.record
    this.previousHolder = params.previousHolder
  }

  static acquire(options: {
    lockFile: string
    takeover?: boolean
    userId?: string
    pid?: number
    token?: string
    isAliveFn?: (pid: unknown) => boolean
  }):
    | { acquired: true; guard: WatcherLockGuard }
    | { acquired: false; holder: WatcherLockRecord } {
    const res = acquireWatcherLock(options)
    if (!res.acquired) return res
    return {
      acquired: true,
      guard: new WatcherLockGuard({
        lockFile: options.lockFile,
        token: res.token,
        record: res.record,
        previousHolder: res.previousHolder,
      }),
    }
  }

  checkNow(onSuperseded?: (info: WatcherSupersededInfo) => void): WatcherSupersededInfo | null {
    if (this.supersededInfo) return this.supersededInfo
    const info = checkLockSuperseded(this.lockFile, this.token)
    if (info) {
      this.supersededInfo = info
      onSuperseded?.(info)
    }
    return this.supersededInfo
  }

  getSupersededInfo(): WatcherSupersededInfo | null {
    return this.supersededInfo
  }

  startWatching(onSuperseded: (info: WatcherSupersededInfo) => void, pollMs = 250): void {
    const check = (): void => {
      if (this.supersededInfo || this.released) return
      const info = checkLockSuperseded(this.lockFile, this.token)
      if (info && !this.supersededInfo) {
        this.supersededInfo = info
        onSuperseded(info)
      }
    }

    const lockDir = path.dirname(this.lockFile)
    if (existsSync(lockDir)) {
      try {
        this.fsWatcher = watch(lockDir, { persistent: false }, () => check())
        this.fsWatcher.on('error', () => {
          // Interval poll below remains active as fallback.
        })
      } catch {
        // Fallback poll interval handles environments without fs.watch support.
      }
    }

    const effectivePollMs = Math.max(20, Math.floor(pollMs))
    this.pollTimer = setInterval(check, effectivePollMs)
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref()
    }
  }

  release(): void {
    if (this.released) return
    this.released = true
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.fsWatcher) {
      try {
        this.fsWatcher.close()
      } catch {
        // ignore close errors
      }
      this.fsWatcher = null
    }
    releaseWatcherLock(this.lockFile, this.token)
  }
}

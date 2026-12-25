// Bounded Content-Addressed SHA-256 Local Disk Cache for `container_space_fetch_local`.
// - Keyed strictly by verified 64-char hex SHA-256 (<cacheDir>/<xx>/<sha256>.blob).
// - Streaming single-pass SHA-256 verification on every cache hit (OOM-safe, TOCTOU-free, auto-purges corrupt entries).
// - Materializes independent copies into disposable per-turn temp dirs so turn cleanup never mutates or deletes cache blobs.
// - Bounded LRU eviction by mtime (`AR_FETCH_CACHE_MAX_BYTES`, default 2 GiB).
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const DEFAULT_FETCH_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i
const STALE_TMP_MS = 60 * 60 * 1000 // 1 hour

export interface FetchCacheConfig {
  cacheDir: string
  maxBytes: number
}

export interface FetchCacheStats {
  cacheDir: string
  maxBytes: number
  entryCount: number
  totalBytes: number
}

export interface CacheMaterializeResult {
  hit: boolean
  bytes?: number
  corrupted: boolean
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value.trim())
}

export function resolveFetchCacheConfig(
  overrides?: { cacheDir?: string; maxBytes?: number },
  env: NodeJS.ProcessEnv = process.env,
): FetchCacheConfig {
  const rawDir = overrides?.cacheDir?.trim() || env.AR_FETCH_CACHE_DIR?.trim()
  const cacheDir = path.resolve(rawDir || path.join(os.tmpdir(), 'ar-fetch-cache'))

  let maxBytes = DEFAULT_FETCH_CACHE_MAX_BYTES
  if (
    typeof overrides?.maxBytes === 'number' &&
    Number.isFinite(overrides.maxBytes) &&
    overrides.maxBytes >= 0
  ) {
    maxBytes = Math.floor(overrides.maxBytes)
  } else if (env.AR_FETCH_CACHE_MAX_BYTES !== undefined && env.AR_FETCH_CACHE_MAX_BYTES.trim() !== '') {
    const parsed = Number(env.AR_FETCH_CACHE_MAX_BYTES.trim())
    if (Number.isFinite(parsed) && parsed >= 0) {
      maxBytes = Math.floor(parsed)
    }
  }

  return { cacheDir, maxBytes }
}

export async function renameFileWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  const delays = [2, 5, 10, 20, 40, 80]
  for (let i = 0; ; i += 1) {
    try {
      await rename(tmpPath, targetPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && i < delays.length) {
        await new Promise((r) => setTimeout(r, delays[i]!))
        continue
      }
      await rm(tmpPath, { force: true }).catch(() => {})
      throw err
    }
  }
}

function isContainedInside(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedCandidate = path.resolve(candidatePath)
  const rel = path.relative(resolvedRoot, resolvedCandidate)
  return Boolean(
    rel &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel),
  )
}

const cacheDirMutexes = new Map<string, Promise<void>>()

async function withCacheDirLock<T>(cacheDir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(cacheDir)
  const prev = cacheDirMutexes.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  cacheDirMutexes.set(key, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (cacheDirMutexes.get(key) === chained) {
      cacheDirMutexes.delete(key)
    }
  }
}

interface CacheBlobEntry {
  sha256: string
  filePath: string
  size: number
  mtimeMs: number
}

export class FetchDiskCache {
  readonly cacheDir: string
  readonly maxBytes: number
  private lastTouchMs = 0

  constructor(options?: Partial<FetchCacheConfig>) {
    const resolved = resolveFetchCacheConfig(options)
    this.cacheDir = resolved.cacheDir
    this.maxBytes = resolved.maxBytes
  }

  /** Resolve a validated, traversal-safe blob path strictly inside `this.cacheDir`. */
  getBlobPath(sha256: string): string {
    if (!isValidSha256Hex(sha256)) {
      throw new Error(`Invalid SHA-256 cache key: ${JSON.stringify(sha256)}`)
    }
    const norm = sha256.trim().toLowerCase()
    const shard = norm.slice(0, 2)
    const blobPath = path.resolve(this.cacheDir, shard, `${norm}.blob`)
    if (!isContainedInside(this.cacheDir, blobPath)) {
      throw new Error(`Cache blob path escaped cache root: ${blobPath}`)
    }
    return blobPath
  }

  private nextTouchDate(): Date {
    const now = Date.now()
    const next = Math.max(now, this.lastTouchMs + 1)
    this.lastTouchMs = next
    return new Date(next)
  }

  /**
   * Stream a cached blob to `destPath` while verifying its SHA-256 in a single pass.
   * - On verified hit: atomically moves verified copy to `destPath` and updates cache mtime for LRU.
   * - On hash mismatch / corruption: removes BOTH temp copy and corrupt cache entry so caller re-downloads.
   */
  async materializeIfValid(
    expectedSha256: string,
    destPath: string,
  ): Promise<CacheMaterializeResult> {
    if (this.maxBytes <= 0 || !isValidSha256Hex(expectedSha256)) {
      return { hit: false, corrupted: false }
    }
    const normSha = expectedSha256.trim().toLowerCase()
    const resolvedDest = path.resolve(destPath)
    if (resolvedDest === this.cacheDir || isContainedInside(this.cacheDir, resolvedDest)) {
      throw new Error(`Destination path cannot be inside fetch cache directory: ${resolvedDest}`)
    }

    const blobPath = this.getBlobPath(normSha)
    try {
      const info = await lstat(blobPath)
      if (!info.isFile()) {
        return { hit: false, corrupted: false }
      }
    } catch {
      return { hit: false, corrupted: false }
    }

    await mkdir(path.dirname(resolvedDest), { recursive: true })
    const tmpDest = `${resolvedDest}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
    const hash = createHash('sha256')
    let bytesCopied = 0

    try {
      const hasher = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          hash.update(buf)
          bytesCopied += buf.byteLength
          callback(null, buf)
        },
      })
      await pipeline(createReadStream(blobPath), hasher, createWriteStream(tmpDest))
    } catch {
      await rm(tmpDest, { force: true }).catch(() => {})
      return { hit: false, corrupted: false }
    }

    const actualSha = hash.digest('hex')
    if (actualSha !== normSha) {
      await rm(tmpDest, { force: true }).catch(() => {})
      await rm(blobPath, { force: true }).catch(() => {})
      return { hit: false, corrupted: true }
    }

    await renameFileWithRetry(tmpDest, resolvedDest)
    const touchDate = this.nextTouchDate()
    await utimes(blobPath, touchDate, touchDate).catch(() => {})
    return {
      hit: true,
      bytes: bytesCopied,
      corrupted: false,
    }
  }

  /**
   * Atomically store verified bytes under `<cacheDir>/<xx>/<sha256>.blob` and enforce LRU byte cap.
   */
  async put(sha256: string, bytes: Uint8Array): Promise<boolean> {
    if (this.maxBytes <= 0 || !isValidSha256Hex(sha256)) {
      return false
    }
    if (bytes.byteLength > this.maxBytes) {
      return false
    }

    const normSha = sha256.trim().toLowerCase()
    const computed = createHash('sha256').update(bytes).digest('hex')
    if (computed !== normSha) {
      return false
    }

    const blobPath = this.getBlobPath(normSha)
    return withCacheDirLock(this.cacheDir, async () => {
      await mkdir(path.dirname(blobPath), { recursive: true })
      const tmpBlob = `${blobPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
      await writeFile(tmpBlob, bytes)
      await renameFileWithRetry(tmpBlob, blobPath)
      const touchDate = this.nextTouchDate()
      await utimes(blobPath, touchDate, touchDate).catch(() => {})
      await this.evictIfNeededLocked(normSha)
      return true
    })
  }

  async getStats(): Promise<FetchCacheStats> {
    const entries = await this.scanBlobEntries(false)
    let totalBytes = 0
    for (const entry of entries) {
      totalBytes += entry.size
    }
    return {
      cacheDir: this.cacheDir,
      maxBytes: this.maxBytes,
      entryCount: entries.length,
      totalBytes,
    }
  }

  private async scanBlobEntries(pruneStaleTemp: boolean): Promise<CacheBlobEntry[]> {
    const entries: CacheBlobEntry[] = []
    let shardDirs: Array<{ name: string; isDirectory: () => boolean }>
    try {
      shardDirs = await readdir(this.cacheDir, { withFileTypes: true })
    } catch {
      return entries
    }

    const nowMs = Date.now()
    for (const shard of shardDirs) {
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue
      const shardPath = path.join(this.cacheDir, shard.name)
      let files: Array<{ name: string; isFile: () => boolean }>
      try {
        files = await readdir(shardPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.isFile()) continue
        const fullPath = path.join(shardPath, file.name)
        if (file.name.includes('.tmp.')) {
          if (pruneStaleTemp) {
            try {
              const info = await stat(fullPath)
              if (nowMs - info.mtimeMs > STALE_TMP_MS) {
                await rm(fullPath, { force: true }).catch(() => {})
              }
            } catch {
              // ignore transient stat error
            }
          }
          continue
        }
        if (!file.name.endsWith('.blob')) continue
        const stem = file.name.slice(0, -'.blob'.length)
        if (!SHA256_HEX_RE.test(stem)) continue
        try {
          const info = await stat(fullPath)
          if (!info.isFile()) continue
          entries.push({
            sha256: stem.toLowerCase(),
            filePath: fullPath,
            size: info.size,
            mtimeMs: info.mtimeMs,
          })
        } catch {
          // ignore file removed concurrently
        }
      }
    }
    return entries
  }

  private async evictIfNeededLocked(protectedSha256: string): Promise<void> {
    const entries = await this.scanBlobEntries(true)
    let totalBytes = 0
    for (const entry of entries) {
      totalBytes += entry.size
    }
    if (totalBytes <= this.maxBytes) return

    // LRU eviction: oldest mtimeMs first, tie-break deterministically by sha256.
    const candidates = entries
      .filter((e) => e.sha256 !== protectedSha256)
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.sha256.localeCompare(b.sha256))

    for (const candidate of candidates) {
      if (totalBytes <= this.maxBytes) break
      await rm(candidate.filePath, { force: true }).catch(() => {})
      totalBytes -= candidate.size
    }
  }
}

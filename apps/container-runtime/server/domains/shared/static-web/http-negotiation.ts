// HTTP content negotiation, strong ETag/304 handling, compressed responder,
// and O(1) bounded LRU cache for compressible static web assets.

import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { HttpError } from '../../../errors.ts'
import {
  isWithinRoot,
  makeCompressedPayload,
  type CachedCompressedPayload,
} from '../css-bundler.ts'

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'

export const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.svg',
  '.map',
  '.txt',
])

export interface CachedStaticAsset extends CachedCompressedPayload {
  mtimeMs: number
  size: number
}

export class BoundedLruCache<K, V> {
  private readonly maxEntries: number
  private readonly map = new Map<K, V>()

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  get size(): number {
    return this.map.size
  }

  has(key: K): boolean {
    return this.map.has(key)
  }

  get(key: K): V | undefined {
    const val = this.map.get(key)
    if (val === undefined && !this.map.has(key)) return undefined
    this.map.delete(key)
    this.map.set(key, val as V)
    return val
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next()
      if (!oldest.done) this.map.delete(oldest.value)
    }
    this.map.set(key, value)
  }

  delete(key: K): boolean {
    return this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
  }
}

export const STATIC_ASSET_CACHE_MAX_ENTRIES = 256
const staticAssetCache = new BoundedLruCache<string, CachedStaticAsset>(STATIC_ASSET_CACHE_MAX_ENTRIES)

export function acceptsGzipEncoding(req: IncomingMessage): boolean {
  const raw = req.headers['accept-encoding']
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '')
  if (!header) return false
  let sawGzipAlias = false
  let bestQ = 0
  for (const part of header.split(',')) {
    const segments = part.trim().toLowerCase().split(';')
    const coding = segments[0]?.trim()
    if (coding !== 'gzip' && coding !== 'x-gzip') continue
    sawGzipAlias = true
    let q = 1
    for (let i = 1; i < segments.length; i += 1) {
      const m = segments[i]?.trim().match(/^q\s*=\s*([0-9.]+)$/)
      if (m) {
        const parsed = Number(m[1])
        if (Number.isFinite(parsed)) q = parsed
      }
    }
    if (q > bestQ) bestQ = q
  }
  return sawGzipAlias && bestQ > 0
}

export function matchesIfNoneMatch(req: IncomingMessage, etag: string): boolean {
  const ifNoneMatch = req.headers['if-none-match']
  const inm = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch
  if (typeof inm !== 'string' || !inm.trim()) return false
  if (inm.trim() === '*') return true
  return inm
    .split(',')
    .map((t) => t.trim())
    .some((token) => token === etag || token === `W/${etag}`)
}

export function matchesVersionToken(reqVersion: string | null | undefined, digest: string): boolean {
  if (!reqVersion) return false
  const clean = reqVersion.trim()
  if (!clean) return false
  return clean === digest || clean === digest.slice(0, 16)
}

export function resolveCacheControl(
  cleanRel: string,
  targetPath: string,
  digest: string | null,
  reqVersion: string | null,
): string {
  if (cleanRel === 'index.html') return 'no-cache'
  if (digest && matchesVersionToken(reqVersion, digest)) {
    return IMMUTABLE_CACHE_CONTROL
  }
  const isViteHashedAsset =
    cleanRel.startsWith('assets/') && /-[A-Za-z0-9_-]{8,}\.(js|mjs|css)$/i.test(targetPath)
  if (isViteHashedAsset) return IMMUTABLE_CACHE_CONTROL
  const isVendorAsset = cleanRel.startsWith('vendor/') && /\.(js|mjs|wasm)$/i.test(targetPath)
  if (isVendorAsset) return 'public, max-age=86400'
  const isMediaAsset = /\.(webp|png|jpe?g|gif|avif|svg|ico|woff2?)$/i.test(targetPath)
  if (isMediaAsset) return 'public, max-age=3600'
  return 'no-cache'
}

export function sendCompressedResponse(
  payload: CachedCompressedPayload,
  contentType: string,
  cacheControl: string,
  headOnly: boolean,
  req: IncomingMessage,
  res: ServerResponse,
  extraHeaders?: Record<string, string>,
): void {
  const useGzip = acceptsGzipEncoding(req)
  const etag = useGzip ? payload.etagGzip : payload.etagRaw

  if (!cacheControl.toLowerCase().includes('no-store') && matchesIfNoneMatch(req, etag)) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      Vary: 'Accept-Encoding',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    })
    res.end()
    return
  }

  const body = useGzip ? payload.gzipBuffer : payload.rawBuffer
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(body.byteLength),
    'Cache-Control': cacheControl,
    ETag: etag,
    Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  }
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip'
  }
  res.writeHead(200, headers)
  res.end(headOnly ? undefined : body)
}

export async function getOrLoadStaticAsset(resolvedFilePath: string): Promise<CachedStaticAsset> {
  const fileStat = await stat(resolvedFilePath)
  if (!fileStat.isFile()) {
    throw new HttpError(404, 'not_found', 'Static asset is not a file')
  }
  const existing = staticAssetCache.get(resolvedFilePath)
  if (existing && existing.mtimeMs === fileStat.mtimeMs && existing.size === fileStat.size) {
    return existing
  }
  const rawBuffer = await readFile(resolvedFilePath)
  const payload = makeCompressedPayload(rawBuffer)
  const entry: CachedStaticAsset = {
    ...payload,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
  }
  staticAssetCache.set(resolvedFilePath, entry)
  return entry
}

export async function tryGetStaticDigest(realWebDir: string, relPath: string): Promise<string | null> {
  const candidate = path.join(realWebDir, relPath)
  if (!isWithinRoot(realWebDir, candidate)) return null
  try {
    const realTarget = await realpath(candidate)
    if (!isWithinRoot(realWebDir, realTarget)) return null
    const asset = await getOrLoadStaticAsset(realTarget)
    return asset.digest
  } catch {
    return null
  }
}

export function getCachedStaticAssetDigest(fullPath: string): string | null {
  return staticAssetCache.get(fullPath)?.digest ?? null
}

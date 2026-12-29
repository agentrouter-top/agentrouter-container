import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import type { ClientRequestArgs } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { isPublicIpAddress } from './bundle-ip-guard.ts'
import { MAX_PROFILE_BUNDLE_BYTES } from './types.ts'

export { isPublicIpAddress }

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'instance-data',
])

export type BundleDnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>

export interface ValidatedBundleTarget {
  url: URL
  hostname: string
  port: number
  pinnedAddress: string
  pinnedFamily: 4 | 6
  pinnedAddresses: ReadonlyArray<{ address: string; family: 4 | 6 }>
}

export async function resolveAndValidateBundleTarget(
  rawUrl: string,
  lookupFn: BundleDnsLookupFn = (h) => dnsLookup(h, { all: true, verbatim: true }),
): Promise<ValidatedBundleTarget> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid bundleRef URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsafe bundleRef protocol "${parsed.protocol}": only https: is allowed`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('bundleRef URL must not contain embedded credentials')
  }
  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const hostname = rawHost.replace(/\.+$/, '')
  if (
    !hostname ||
    hostname.includes('%') ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localdomain')
  ) {
    throw new Error(`Unsafe bundleRef hostname "${hostname || rawHost}": local/internal hosts are blocked`)
  }

  const port = parsed.port ? Number(parsed.port) : 443
  const literalFamily = isIP(hostname)
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPublicIpAddress(hostname)) {
      throw new Error(`Unsafe bundleRef IP address "${hostname}": non-public IP is blocked`)
    }
    return {
      url: parsed,
      hostname,
      port,
      pinnedAddress: hostname,
      pinnedFamily: literalFamily,
      pinnedAddresses: [{ address: hostname, family: literalFamily }],
    }
  }

  const resolved = await lookupFn(hostname)
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`Unable to resolve bundleRef hostname "${hostname}"`)
  }

  const ipv4List: Array<{ address: string; family: 4 | 6 }> = []
  const ipv6List: Array<{ address: string; family: 4 | 6 }> = []
  const seen = new Set<string>()
  for (const entry of resolved) {
    if (!entry || typeof entry.address !== 'string' || !isPublicIpAddress(entry.address)) {
      throw new Error(
        `Unsafe bundleRef DNS resolution for "${hostname}": resolved non-public IP ${entry?.address ?? 'unknown'}`,
      )
    }
    const cleanAddr = entry.address.trim().replace(/^\[|\]$/g, '')
    if (seen.has(cleanAddr)) continue
    seen.add(cleanAddr)
    const fam: 4 | 6 = isIP(cleanAddr) === 6 ? 6 : 4
    if (fam === 4) ipv4List.push({ address: cleanAddr, family: 4 })
    else ipv6List.push({ address: cleanAddr, family: 6 })
  }

  const ordered = [...ipv4List, ...ipv6List]
  const chosen = ordered[0]!
  return {
    url: parsed,
    hostname,
    port,
    pinnedAddress: chosen.address,
    pinnedFamily: chosen.family,
    pinnedAddresses: ordered,
  }
}

export async function validateBundleUrlSafe(
  rawUrl: string,
  lookupFn: BundleDnsLookupFn = (h) => dnsLookup(h, { all: true, verbatim: true }),
): Promise<URL> {
  const target = await resolveAndValidateBundleTarget(rawUrl, lookupFn)
  return target.url
}

export function createPinnedLookup(
  connectAddress: string,
  connectFamily: 4 | 6,
): NonNullable<ClientRequestArgs['lookup']> {
  return (_host, lookupOpts, cb) => {
    const callback =
      typeof lookupOpts === 'function'
        ? lookupOpts
        : (cb as (
            err: NodeJS.ErrnoException | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number,
          ) => void)
    const wantAll = typeof lookupOpts === 'object' && lookupOpts !== null && Boolean(lookupOpts.all)
    if (wantAll) {
      callback(null, [{ address: connectAddress, family: connectFamily }])
    } else {
      callback(null, connectAddress, connectFamily)
    }
  }
}

function fetchPinnedHttpsBundle(
  target: ValidatedBundleTarget,
  options: { timeoutMs: number; maxBytes: number; requestFn?: typeof https.request },
): Promise<Uint8Array> {
  const requestFn = options.requestFn ?? https.request
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false
    const doneErr = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }
    const doneOk = (bytes: Uint8Array) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(bytes)
    }

    const req = requestFn(
      {
        protocol: 'https:',
        hostname: target.hostname,
        port: target.port,
        path: `${target.url.pathname}${target.url.search}`,
        method: 'GET',
        agent: false, // Never inherit globalAgent keep-alive or ambient HTTP proxy
        lookup: createPinnedLookup(target.pinnedAddress, target.pinnedFamily),
        ...(isIP(target.hostname) === 0 ? { servername: target.hostname } : {}),
        headers: {
          Host: target.url.host,
          Connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (REDIRECT_STATUS_CODES.has(status)) {
          res.destroy()
          req.destroy()
          doneErr(new Error(`bundleRef redirect blocked (HTTP ${status})`))
          return
        }
        if (status < 200 || status >= 300) {
          res.destroy()
          req.destroy()
          doneErr(new Error(`bundleRef fetch failed with HTTP ${status}`))
          return
        }
        const rawLen = res.headers['content-length']
        const declared = Number(Array.isArray(rawLen) ? rawLen[0] : rawLen)
        if (Number.isFinite(declared) && declared > options.maxBytes) {
          res.destroy()
          req.destroy()
          doneErr(
            new Error(`bundleRef payload exceeds ${options.maxBytes} bytes (Content-Length=${declared})`),
          )
          return
        }

        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
          total += buf.byteLength
          if (total > options.maxBytes) {
            res.destroy()
            req.destroy()
            doneErr(new Error(`bundleRef payload exceeds ${options.maxBytes} bytes`))
            return
          }
          chunks.push(buf)
        })
        res.on('error', (err) => doneErr(err instanceof Error ? err : new Error(String(err))))
        res.on('end', () => {
          const combined = Buffer.concat(chunks, total)
          doneOk(new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength))
        })
      },
    )

    const timer = setTimeout(() => {
      req.destroy()
      doneErr(new Error(`bundleRef fetch timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)
    timer.unref?.()

    req.on('error', (err) => doneErr(err instanceof Error ? err : new Error(String(err))))
    req.end()
  })
}

function normalizeSha256Checksum(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^sha256:/, '')
  if (!/^[a-f0-9]{64}$/.test(cleaned)) {
    throw new Error(`Invalid SHA-256 checksum format: ${raw}`)
  }
  return cleaned
}

async function readFetchResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.ok) {
    throw new Error(`bundleRef fetch failed with HTTP ${response.status}`)
  }
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`bundleRef payload exceeds ${maxBytes} bytes (Content-Length=${declared})`)
    }
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new Error(`bundleRef payload exceeds ${maxBytes} bytes`)
    return buf
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) throw new Error(`bundleRef payload exceeds ${maxBytes} bytes`)
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return merged
}

export async function fetchVerifiedBundleInstructions(input: {
  bundleRef?: string | null
  instructionsMarkdown?: string | null
  checksum?: string | null
  fetchImpl?: typeof fetch
  lookupFn?: BundleDnsLookupFn
  requestFn?: typeof https.request
}): Promise<{ markdown: string; sha256: string; source: 'inline' | 'bundleRef' } | null> {
  const expectedChecksum = input.checksum ? normalizeSha256Checksum(input.checksum) : null

  if (typeof input.instructionsMarkdown === 'string' && input.instructionsMarkdown.length > 0) {
    const bytes = Buffer.from(input.instructionsMarkdown, 'utf8')
    if (bytes.byteLength > MAX_PROFILE_BUNDLE_BYTES) {
      throw new Error(
        `Inline instructionsMarkdown exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes (${bytes.byteLength})`,
      )
    }
    const actualSha256 = createHash('sha256').update(bytes).digest('hex')
    if (expectedChecksum && actualSha256 !== expectedChecksum) {
      throw new Error(
        `Inline instructionsMarkdown checksum mismatch: expected ${expectedChecksum}, got ${actualSha256}`,
      )
    }
    return { markdown: input.instructionsMarkdown, sha256: actualSha256, source: 'inline' }
  }

  if (!input.bundleRef) {
    return null
  }

  const target = await resolveAndValidateBundleTarget(input.bundleRef, input.lookupFn)
  let bytes: Uint8Array
  if (input.fetchImpl) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    timer.unref?.()
    try {
      const response = await input.fetchImpl(target.url.toString(), {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      })
      bytes = await readFetchResponseBytes(response, MAX_PROFILE_BUNDLE_BYTES)
    } finally {
      clearTimeout(timer)
    }
  } else {
    bytes = await fetchPinnedHttpsBundle(target, {
      timeoutMs: 15_000,
      maxBytes: MAX_PROFILE_BUNDLE_BYTES,
      requestFn: input.requestFn,
    })
  }

  const actualSha256 = createHash('sha256').update(bytes).digest('hex')
  if (expectedChecksum && actualSha256 !== expectedChecksum) {
    throw new Error(
      `bundleRef checksum mismatch: expected ${expectedChecksum}, got ${actualSha256}`,
    )
  }

  const markdown = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return { markdown, sha256: actualSha256, source: 'bundleRef' }
}

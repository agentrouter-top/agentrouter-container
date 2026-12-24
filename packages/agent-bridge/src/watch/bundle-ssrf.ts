import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { MAX_PROFILE_BUNDLE_BYTES } from './types.ts'

function isPrivateIpv4Tuple(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && octets[2] === 0) return true // 192.0.0.0/24
  if (a === 192 && b === 0 && octets[2] === 2) return true // TEST-NET-1
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15
  if (a === 198 && b === 51 && octets[2] === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && octets[2] === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast & reserved
  return false
}

export function isPublicIpAddress(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase()
  const family = isIP(ip)
  if (family === 4) {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false
    }
    return !isPrivateIpv4Tuple(parts as [number, number, number, number])
  }
  if (family === 6) {
    const bare = ip.split('%')[0] ?? ip
    if (bare === '::' || bare === '::1') return false
    if (bare.startsWith('::ffff:')) {
      const tail = bare.slice(7)
      if (isIP(tail) === 4) {
        return isPublicIpAddress(tail)
      }
      const hexParts = tail.split(':')
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0]!, 16)
        const lo = Number.parseInt(hexParts[1]!, 16)
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return !isPrivateIpv4Tuple([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])
        }
      }
      return false
    }
    if (/^fe[89ab]/i.test(bare)) return false // fe80::/10 link-local
    if (/^f[cd]/i.test(bare)) return false // fc00::/7 unique local
    if (/^ff/i.test(bare)) return false // ff00::/8 multicast
    if (bare.startsWith('2001:db8:')) return false // documentation
    return true
  }
  return false
}

export async function validateBundleUrlSafe(
  rawUrl: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string; family: number }>> = (h) =>
    dnsLookup(h, { all: true }),
): Promise<URL> {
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
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localdomain')
  ) {
    throw new Error(`Unsafe bundleRef hostname "${hostname}": local/internal hosts are blocked`)
  }
  if (isIP(hostname) !== 0) {
    if (!isPublicIpAddress(hostname)) {
      throw new Error(`Unsafe bundleRef IP address "${hostname}": non-public IP is blocked`)
    }
    return parsed
  }

  const resolved = await lookupFn(hostname)
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error(`Unable to resolve bundleRef hostname "${hostname}"`)
  }
  for (const entry of resolved) {
    if (!isPublicIpAddress(entry.address)) {
      throw new Error(
        `Unsafe bundleRef DNS resolution for "${hostname}": resolved non-public IP ${entry.address}`,
      )
    }
  }
  return parsed
}

function normalizeSha256Checksum(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^sha256:/, '')
  if (!/^[a-f0-9]{64}$/.test(cleaned)) {
    throw new Error(`Invalid SHA-256 checksum format: ${raw}`)
  }
  return cleaned
}

export async function fetchVerifiedBundleInstructions(input: {
  bundleRef?: string | null
  instructionsMarkdown?: string | null
  checksum?: string | null
  fetchImpl?: typeof fetch
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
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

  const safeUrl = await validateBundleUrlSafe(input.bundleRef, input.lookupFn)
  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  timer.unref()

  let bytes: Uint8Array
  try {
    const response = await fetchImpl(safeUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`bundleRef fetch failed with HTTP ${response.status}`)
    }
    const contentLengthHeader = response.headers.get('content-length')
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > MAX_PROFILE_BUNDLE_BYTES) {
        throw new Error(
          `bundleRef payload exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes (Content-Length=${declared})`,
        )
      }
    }
    if (!response.body) {
      const buf = new Uint8Array(await response.arrayBuffer())
      if (buf.byteLength > MAX_PROFILE_BUNDLE_BYTES) {
        throw new Error(`bundleRef payload exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes`)
      }
      bytes = buf
    } else {
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            total += value.byteLength
            if (total > MAX_PROFILE_BUNDLE_BYTES) {
              throw new Error(`bundleRef payload exceeds ${MAX_PROFILE_BUNDLE_BYTES} bytes`)
            }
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
      bytes = merged
    }
  } finally {
    clearTimeout(timer)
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


// IPv4/IPv6 public-IP validation, URL hop validation, DNS resolution with timeout & AbortSignal, and header helpers.
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { HttpError } from '../../errors.ts'

export interface ResolvedDnsRecord { address: string; family: number }
export type SsrfLookupFn = (hostname: string) => Promise<ResolvedDnsRecord[]>

export interface ValidatedHopTarget {
  url: URL
  hostname: string
  port: number
  pinnedAddress: string
  pinnedFamily: 4 | 6
  /** All validated public DNS IPs ordered IPv4-first (deduplicated) for multi-IP retry rotation. */
  pinnedAddresses?: ReadonlyArray<{ address: string; family: 4 | 6 }>
}

export const DEFAULT_ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443])
export const DEFAULT_USER_AGENT = 'XuZhang-ExternalIngest/1.0 (+https://xuzhang.ai)'
export const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
export const ANTI_BOT_GATE_STATUS_CODES = new Set([401, 403, 429, 503])
export const ALLOWED_BASE_MIMES = new Set(['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown', 'application/json', 'application/pdf'])

const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback',
  'metadata', 'metadata.google.internal', 'metadata.goog',
  'metadata.tencentyun.com', 'metadata.aliyun.internal', 'instance-data', '169.254.169.254',
])

export function createSsrfAbortError(): HttpError {
  return new HttpError(499, 'url_ingest_aborted', 'External URL fetch aborted')
}

export function parseAllowedPortsEnv(raw: string | undefined | null): Set<number> {
  if (!raw || !raw.trim()) return new Set(DEFAULT_ALLOWED_PORTS)
  const ports = new Set<number>()
  for (const token of raw.split(',')) {
    const n = Number(token.trim())
    if (Number.isInteger(n) && n >= 1 && n <= 65535) ports.add(n)
  }
  return ports.size > 0 ? ports : new Set(DEFAULT_ALLOWED_PORTS)
}

function isNonPublicIpv4Bytes(a: number, b: number, c: number, d: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true // 6to4 relay
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  void d
  return false
}

function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

/** Expands any valid IPv6 literal (including embedded IPv4 suffix) into exact 16 bytes. */
function parseIpv6Bytes(rawIp: string): Uint8Array | null {
  if (rawIp.includes('%')) return null
  let work = rawIp.toLowerCase()
  const lastColon = work.lastIndexOf(':')
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(work.slice(lastColon + 1))
    if (!v4) return null
    work = `${work.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : []

  let groups: string[]
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  } else {
    if (left.length !== 8) return null
    groups = left
  }

  const out = new Uint8Array(16)
  for (let i = 0; i < 8; i += 1) {
    const g = groups[i]!
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    const val = Number.parseInt(g, 16)
    out[i * 2] = (val >> 8) & 0xff
    out[i * 2 + 1] = val & 0xff
  }
  return out
}

/** Returns true ONLY if `ipRaw` is a globally routable public unicast IPv4 or IPv6 address. */
export function isPublicIpAddress(ipRaw: string): boolean {
  const ip = ipRaw.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (!ip || ip.includes('%')) return false
  const family = isIP(ip)
  if (family === 4) {
    const v4 = parseIpv4Bytes(ip)
    return Boolean(v4 && !isNonPublicIpv4Bytes(v4[0], v4[1], v4[2], v4[3]))
  }
  if (family === 6) {
    const b = parseIpv6Bytes(ip)
    if (!b) return false
    if (b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) {
      return !isNonPublicIpv4Bytes(b[12]!, b[13]!, b[14]!, b[15]!)
    }
    if ((b[0]! & 0xe0) !== 0x20) return false // Strictly 2000::/3 IANA global unicast
    if (b[0] === 0x20 && b[1] === 0x01) {
      if (b[2] === 0x00 && b[3] === 0x00) return false // Teredo
      if (b[2] === 0x00 && b[3] === 0x02 && b[4] === 0x00 && b[5] === 0x00) return false // Benchmarking
      if (b[2] === 0x00 && b[3] === 0x03) return false // AMT
      if (b[2] === 0x00 && ((b[3]! & 0xf0) === 0x10 || (b[3]! & 0xf0) === 0x20)) return false // ORCHIDv1/v2
      if (b[2] === 0x0d && b[3] === 0xb8) return false // Documentation
    }
    if (b[0] === 0x20 && b[1] === 0x02) return false // 6to4
    if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0x00) return false // RFC 9637 Doc
    return true
  }
  return false
}

export async function validateAndResolveUrlHop(
  rawUrl: string,
  options: { allowedPorts?: ReadonlySet<number>; lookupFn?: SsrfLookupFn; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ValidatedHopTarget> {
  if (options.signal?.aborted) throw createSsrfAbortError()

  let parsed: URL
  try { parsed = new URL(rawUrl) } catch { throw new HttpError(400, 'url_ingest_invalid_url', 'Invalid URL syntax') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'url_ingest_invalid_scheme', `Unsupported URL scheme "${parsed.protocol}": only http: and https: are permitted`)
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'url_ingest_credentials_forbidden', 'URLs with embedded credentials are not permitted')
  }
  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS
  if (!Number.isInteger(effectivePort) || !allowedPorts.has(effectivePort)) {
    throw new HttpError(400, 'url_ingest_port_forbidden', `Port ${effectivePort} is not permitted for external URL ingest`)
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '')
  if (!hostname || hostname.includes('%')) {
    throw new HttpError(400, 'url_ingest_ssrf_blocked', 'Empty or scoped hostname is not permitted')
  }
  if (
    BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') || hostname.endsWith('.internal') || hostname.endsWith('.localdomain')
  ) {
    throw new HttpError(400, 'url_ingest_ssrf_blocked', `Blocked internal or reserved hostname: "${hostname}"`)
  }

  const literalFamily = isIP(hostname)
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPublicIpAddress(hostname)) {
      throw new HttpError(400, 'url_ingest_ssrf_blocked', `Blocked non-public IP address: "${hostname}"`)
    }
    return { url: parsed, hostname, port: effectivePort, pinnedAddress: hostname, pinnedFamily: literalFamily, pinnedAddresses: [{ address: hostname, family: literalFamily }] }
  }

  const lookupFn: SsrfLookupFn = options.lookupFn ?? ((h) => dnsLookup(h, { all: true, verbatim: true }))
  const dnsTimeoutMs = options.timeoutMs !== undefined ? Math.max(1, Math.floor(options.timeoutMs)) : null
  let records: ResolvedDnsRecord[]
  let dnsTimer: ReturnType<typeof setTimeout> | null = null
  let onAbort: (() => void) | null = null
  try {
    const racers: Array<Promise<ResolvedDnsRecord[]>> = [lookupFn(hostname)]
    if (dnsTimeoutMs !== null) {
      racers.push(new Promise<ResolvedDnsRecord[]>((_res, rej) => {
        dnsTimer = setTimeout(() => rej(new HttpError(504, 'url_ingest_timeout', 'External URL DNS resolution timed out')), dnsTimeoutMs)
        dnsTimer.unref?.()
      }))
    }
    if (options.signal) {
      racers.push(new Promise<ResolvedDnsRecord[]>((_res, rej) => {
        onAbort = () => rej(createSsrfAbortError())
        if (options.signal!.aborted) onAbort()
        else options.signal!.addEventListener('abort', onAbort, { once: true })
      }))
    }
    records = racers.length === 1 ? await racers[0]! : await Promise.race(racers)
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(502, 'url_ingest_dns_failed', `Failed to resolve hostname "${hostname}"`)
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer)
    if (options.signal && onAbort) options.signal.removeEventListener('abort', onAbort)
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new HttpError(502, 'url_ingest_dns_failed', `No DNS records found for "${hostname}"`)
  }
  const ipv4List: Array<{ address: string; family: 4 | 6 }> = []
  const ipv6List: Array<{ address: string; family: 4 | 6 }> = []
  const seenIps = new Set<string>()
  for (const rec of records) {
    if (!rec || typeof rec.address !== 'string' || !isPublicIpAddress(rec.address)) {
      throw new HttpError(400, 'url_ingest_ssrf_blocked', `Blocked DNS resolution to non-public IP for "${hostname}"`)
    }
    if (seenIps.has(rec.address)) continue
    seenIps.add(rec.address)
    if (isIP(rec.address) === 6) ipv6List.push({ address: rec.address, family: 6 })
    else ipv4List.push({ address: rec.address, family: 4 })
  }
  const orderedAddresses = [...ipv4List, ...ipv6List]
  const chosen = orderedAddresses[0]!
  return { url: parsed, hostname, port: effectivePort, pinnedAddress: chosen.address, pinnedFamily: chosen.family, pinnedAddresses: orderedAddresses }
}

export function parseContentTypeHeader(raw: string | undefined): {
  contentType: string; baseMimeType: string; charset: string | null
} {
  const full = (raw ?? '').trim()
  const parts = full.split(';').map((s) => s.trim())
  const baseMimeType = (parts[0] ?? '').toLowerCase()
  let charset: string | null = null
  for (let i = 1; i < parts.length; i += 1) {
    const match = parts[i]?.match(/^charset\s*=\s*["']?([^"';\s]+)["']?$/i)
    if (match?.[1]) { charset = match[1].trim().toLowerCase(); break }
  }
  return { contentType: full || 'application/octet-stream', baseMimeType, charset }
}

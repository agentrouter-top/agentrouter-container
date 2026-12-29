// Trusted reverse-proxy policy and spoof-resistant client IP / base URL resolution.
// Ignores X-Forwarded-* / X-Real-IP headers from untrusted socket peers and peels X-Forwarded-For right-to-left.
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'

const SAFE_HTTP_HOST_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/
const DISABLED_TOKENS = new Set(['none', 'off', 'false', '0'])
const MAX_TRUST_PROXY_HOPS = 16

export interface ParsedCidr {
  family: 4 | 6
  bytes: Uint8Array
  prefixLen: number
}

export interface ProxyTrustPolicy {
  /** Parsed CIDR rules for trusted reverse-proxy peers. Empty unless `trustAnyPeerWithHops` is true. */
  trustedCidrs: ParsedCidr[]
  /** Explicit max proxy hops (0 = trust nothing; >=1 = peel up to N hops including direct peer). */
  trustHops: number | null
  /** True only when TRUST_PROXY_HOPS >= 1 was explicitly set without TRUSTED_PROXY_CIDRS. */
  trustAnyPeerWithHops: boolean
}

export interface ProxyTrustOptions {
  env?: Record<string, string | undefined>
  policy?: ProxyTrustPolicy
}

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

function parseIpv4Bytes(ip: string): Uint8Array | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const out = new Uint8Array(4)
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i]!
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out[i] = n
  }
  return out
}

function parseIpv6Bytes(rawIp: string): Uint8Array | null {
  if (rawIp.includes('%')) return null
  let work = rawIp.toLowerCase()
  const lastColon = work.lastIndexOf(':')
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(work.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16)
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16)
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`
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

/**
 * Normalizes a socket/header IP token to canonical IPv4 or IPv6 text (unwrapping IPv4-mapped `::ffff:`
 * addresses, bracketed IPv6, and optional `:port` on IPv4). Returns null if not a valid IP literal.
 */
export function normalizeIpAddress(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  let token = raw.trim()
  if (!token) return null
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']')
    if (closeIdx <= 1) return null
    token = token.slice(1, closeIdx)
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(token)) {
    token = token.slice(0, token.lastIndexOf(':'))
  }
  const zoneIdx = token.indexOf('%')
  if (zoneIdx !== -1) token = token.slice(0, zoneIdx)
  token = token.toLowerCase()

  const fam = isIP(token)
  if (fam === 4) {
    const v4 = parseIpv4Bytes(token)
    return v4 ? `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}` : null
  }
  if (fam === 6) {
    const b = parseIpv6Bytes(token)
    if (!b) return null
    const isV4Mapped = b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff
    if (isV4Mapped) {
      return `${b[12]}.${b[13]}.${b[14]}.${b[15]}`
    }
    return token
  }
  return null
}

export function parseCidr(raw: string): ParsedCidr | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const slashIdx = trimmed.indexOf('/')
  const ipPart = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx).trim()
  const normalized = normalizeIpAddress(ipPart)
  if (!normalized) return null
  const fam = isIP(normalized)
  if (fam !== 4 && fam !== 6) return null
  const maxBits = fam === 4 ? 32 : 128

  let prefixLen = maxBits
  if (slashIdx !== -1) {
    const lenStr = trimmed.slice(slashIdx + 1).trim()
    if (!/^\d{1,3}$/.test(lenStr)) return null
    const parsedLen = Number(lenStr)
    if (!Number.isInteger(parsedLen) || parsedLen < 0 || parsedLen > maxBits) return null
    prefixLen = parsedLen
  }

  const bytes = fam === 4 ? parseIpv4Bytes(normalized) : parseIpv6Bytes(normalized)
  if (!bytes) return null
  return { family: fam, bytes, prefixLen }
}

export function ipMatchesCidr(ipRaw: string, cidr: ParsedCidr): boolean {
  const normalized = normalizeIpAddress(ipRaw)
  if (!normalized) return false
  const fam = isIP(normalized)
  if (fam !== cidr.family) return false
  const bytes = fam === 4 ? parseIpv4Bytes(normalized) : parseIpv6Bytes(normalized)
  if (!bytes) return false

  const fullBytes = Math.floor(cidr.prefixLen / 8)
  const remBits = cidr.prefixLen % 8
  for (let i = 0; i < fullBytes; i += 1) {
    if (bytes[i] !== cidr.bytes[i]) return false
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff
    if ((bytes[fullBytes]! & mask) !== (cidr.bytes[fullBytes]! & mask)) return false
  }
  return true
}

const DEFAULT_LOOPBACK_CIDRS: ParsedCidr[] = [parseCidr('127.0.0.0/8')!, parseCidr('::1/128')!]

export function resolveProxyTrustPolicy(
  env: Record<string, string | undefined> = process.env,
): ProxyTrustPolicy {
  const rawCidrs = env.TRUSTED_PROXY_CIDRS?.trim() ?? ''
  const rawHops = env.TRUST_PROXY_HOPS?.trim() ?? ''

  let trustHops: number | null = null
  if (rawHops !== '') {
    const parsed = Number(rawHops)
    if (Number.isInteger(parsed) && parsed >= 0) {
      trustHops = Math.min(parsed, MAX_TRUST_PROXY_HOPS)
    } else {
      trustHops = 0 // fail closed on invalid TRUST_PROXY_HOPS
    }
  }

  if (trustHops === 0) {
    return { trustedCidrs: [], trustHops: 0, trustAnyPeerWithHops: false }
  }

  if (rawCidrs !== '') {
    if (DISABLED_TOKENS.has(rawCidrs.toLowerCase())) {
      return { trustedCidrs: [], trustHops: 0, trustAnyPeerWithHops: false }
    }
    const parsed = rawCidrs
      .split(',')
      .map((entry) => parseCidr(entry))
      .filter((entry): entry is ParsedCidr => entry !== null)
    return { trustedCidrs: parsed, trustHops, trustAnyPeerWithHops: false }
  }

  if (trustHops !== null && trustHops > 0) {
    return { trustedCidrs: [], trustHops, trustAnyPeerWithHops: true }
  }

  // Safe default: trust ONLY loopback proxies (local Caddy/Nginx/test harness); external peers cannot spoof X-Forwarded-*.
  return { trustedCidrs: DEFAULT_LOOPBACK_CIDRS, trustHops: null, trustAnyPeerWithHops: false }
}

export function isTrustedProxyPeer(
  remoteAddress: string | undefined,
  policy: ProxyTrustPolicy,
): boolean {
  if (policy.trustHops === 0) return false
  const peer = normalizeIpAddress(remoteAddress)
  if (!peer) return false
  if (policy.trustAnyPeerWithHops) return true
  return policy.trustedCidrs.some((cidr) => ipMatchesCidr(peer, cidr))
}

export function resolveClientIp(req: IncomingMessage, options?: ProxyTrustOptions): string {
  const policy = options?.policy ?? resolveProxyTrustPolicy(options?.env)
  const peerIp = normalizeIpAddress(req.socket?.remoteAddress) ?? '127.0.0.1'
  if (!isTrustedProxyPeer(req.socket?.remoteAddress, policy)) {
    return peerIp
  }

  const rawXffHeader = req.headers['x-forwarded-for']
  const xffRaw = Array.isArray(rawXffHeader) ? rawXffHeader.join(',') : rawXffHeader
  if (xffRaw) {
    const tokens = xffRaw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
    if (tokens.length > 0) {
      // Walk right-to-left: direct socket peer was hop #1; peel only trusted proxy hops.
      let hopsPeeled = 1
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        const candidate = normalizeIpAddress(tokens[i])
        if (!candidate) {
          return peerIp // Fail closed on malformed rightmost XFF token
        }
        const canPeelMore = policy.trustHops === null || hopsPeeled < policy.trustHops
        const candidateIsTrustedProxy =
          policy.trustedCidrs.length > 0
            ? policy.trustedCidrs.some((cidr) => ipMatchesCidr(candidate, cidr))
            : policy.trustAnyPeerWithHops
        if (canPeelMore && candidateIsTrustedProxy && i > 0) {
          hopsPeeled += 1
          continue
        }
        return candidate
      }
    }
  }

  const realIp = normalizeIpAddress(headerStr(req, 'x-real-ip'))
  if (realIp) return realIp
  return peerIp
}

export function resolveRequestBaseUrl(req: IncomingMessage, options?: ProxyTrustOptions): string {
  const policy = options?.policy ?? resolveProxyTrustPolicy(options?.env)
  const trustedPeer = isTrustedProxyPeer(req.socket?.remoteAddress, policy)

  const socketProto = (req.socket as TLSSocket | undefined)?.encrypted ? 'https' : 'http'
  let proto = socketProto
  let fwdHost: string | undefined

  if (trustedPeer) {
    const rawProto = headerStr(req, 'x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    if (rawProto === 'https' || rawProto === 'http') {
      proto = rawProto
    }
    fwdHost = headerStr(req, 'x-forwarded-host')?.split(',')[0]?.trim()
  }

  const directHost = req.headers.host?.trim()
  const host =
    (fwdHost && SAFE_HTTP_HOST_RE.test(fwdHost) ? fwdHost : null) ||
    (directHost && SAFE_HTTP_HOST_RE.test(directHost) ? directHost : null) ||
    '127.0.0.1:3000'
  return `${proto}://${host}`
}

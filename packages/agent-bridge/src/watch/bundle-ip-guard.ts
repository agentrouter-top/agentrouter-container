// Strict 128-bit IPv4/IPv6 public-unicast IP address validation (parity with container-runtime ssrf-fetch.ts).
import { isIP } from 'node:net'

function isNonPublicIpv4Bytes(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true // 192.88.99.0/24 deprecated 6to4 relay
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true // multicast (224/4), reserved (240/4), broadcast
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
  if (rawIp.includes('%')) return null // Reject scoped/zone IPv6 addresses
  let work = rawIp.toLowerCase()

  const lastColon = work.lastIndexOf(':')
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(work.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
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
 * Returns true ONLY if `ipRaw` is a globally routable public unicast IPv4 or IPv6 address.
 * Blocks IPv4-compatible `::127.0.0.1`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, Teredo `2001::/32`,
 * uncompressed `0:0:0:0:0:0:0:1`, scoped zone IDs, ULA, link-local, multicast, and documentation ranges.
 */
export function isPublicIpAddress(ipRaw: string): boolean {
  const ip = ipRaw.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (!ip || ip.includes('%')) return false

  const family = isIP(ip)
  if (family === 4) {
    const v4 = parseIpv4Bytes(ip)
    if (!v4) return false
    return !isNonPublicIpv4Bytes(v4[0], v4[1], v4[2], v4[3])
  }

  if (family === 6) {
    const b = parseIpv6Bytes(ip)
    if (!b) return false

    const first10Zero = b.subarray(0, 10).every((x) => x === 0)
    // Allow IPv4-mapped IPv6 (`::ffff:0:0/96`) ONLY when embedded IPv4 is public unicast
    if (first10Zero && b[10] === 0xff && b[11] === 0xff) {
      return !isNonPublicIpv4Bytes(b[12]!, b[13]!, b[14]!, b[15]!)
    }

    // Strict IANA global unicast allowlist: ONLY `2000::/3` (blocks ::/128, ::1, ::/96 IPv4-compat,
    // 64:ff9b::/96 NAT64, 64:ff9b:1::/48, 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8)
    if ((b[0]! & 0xe0) !== 0x20) return false

    // Subtract special-purpose / tunneling / documentation ranges inside `2000::/3`
    if (b[0] === 0x20 && b[1] === 0x01) {
      if (b[2] === 0x00 && b[3] === 0x00) return false // 2001::/32 Teredo
      if (b[2] === 0x00 && b[3] === 0x02 && b[4] === 0x00 && b[5] === 0x00) return false // 2001:2::/48 Benchmarking
      if (b[2] === 0x00 && b[3] === 0x03) return false // 2001:3::/32 AMT
      if (b[2] === 0x00 && (b[3]! & 0xf0) === 0x10) return false // 2001:10::/28 ORCHIDv1
      if (b[2] === 0x00 && (b[3]! & 0xf0) === 0x20) return false // 2001:20::/28 ORCHIDv2
      if (b[2] === 0x0d && b[3] === 0xb8) return false // 2001:db8::/32 Documentation
    }
    if (b[0] === 0x20 && b[1] === 0x02) return false // 2002::/16 6to4
    if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0x00) return false // 3fff::/20 RFC 9637

    return true
  }

  return false
}

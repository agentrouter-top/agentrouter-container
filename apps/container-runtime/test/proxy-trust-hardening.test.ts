import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  ipMatchesCidr,
  normalizeIpAddress,
  parseCidr,
  resolveClientIp,
  resolveProxyTrustPolicy,
  resolveRequestBaseUrl,
} from '../server/routes/helpers.ts'

function mockReq(input: {
  remoteAddress?: string
  encrypted?: boolean
  headers?: Record<string, string | string[]>
}): IncomingMessage {
  return {
    headers: Object.fromEntries(
      Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    ),
    socket: {
      remoteAddress: input.remoteAddress,
      encrypted: input.encrypted ?? false,
    },
  } as unknown as IncomingMessage
}

describe('Proxy Trust Hardening (X-Forwarded-For / X-Forwarded-Host / CIDR)', () => {
  it('normalizes IPv4-mapped IPv6 and matches IPv4/IPv6 CIDRs accurately', () => {
    expect(normalizeIpAddress('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeIpAddress('::ffff:7f00:1')).toBe('127.0.0.1')
    expect(normalizeIpAddress('198.51.100.7:54321')).toBe('198.51.100.7')
    expect(normalizeIpAddress('[2001:db8::1]')).toBe('2001:db8::1')
    expect(normalizeIpAddress('not-an-ip')).toBeNull()

    const c10 = parseCidr('10.0.0.0/8')!
    expect(ipMatchesCidr('10.25.4.9', c10)).toBe(true)
    expect(ipMatchesCidr('::ffff:10.25.4.9', c10)).toBe(true)
    expect(ipMatchesCidr('11.0.0.1', c10)).toBe(false)

    const c6 = parseCidr('fd00::/8')!
    expect(ipMatchesCidr('fd12:3456::1', c6)).toBe(true)
    expect(ipMatchesCidr('2606:2800::1', c6)).toBe(false)
  })

  it('ignores spoofed X-Forwarded-For and X-Real-IP from untrusted external socket peers by default', () => {
    const req = mockReq({
      remoteAddress: '203.0.113.42',
      headers: {
        'X-Forwarded-For': '1.2.3.4, 5.6.7.8',
        'X-Real-IP': '9.9.9.9',
      },
    })
    expect(resolveClientIp(req, { env: {} })).toBe('203.0.113.42')

    // Even unconfigured RFC1918 peer is untrusted unless explicitly listed in TRUSTED_PROXY_CIDRS
    const dockerPeer = mockReq({
      remoteAddress: '172.18.0.5',
      headers: { 'X-Forwarded-For': '198.51.100.1' },
    })
    expect(resolveClientIp(dockerPeer, { env: {} })).toBe('172.18.0.5')
  })

  it('blocks X-Forwarded-* even from loopback when TRUST_PROXY_HOPS=0 or TRUSTED_PROXY_CIDRS=none', () => {
    const loopbackReq = mockReq({
      remoteAddress: '127.0.0.1',
      headers: {
        Host: 'app.local:3000',
        'X-Forwarded-For': '198.51.100.77',
        'X-Real-IP': '198.51.100.77',
        'X-Forwarded-Host': 'evil.phish.example',
        'X-Forwarded-Proto': 'https',
      },
    })
    for (const env of [
      { TRUST_PROXY_HOPS: '0' },
      { TRUSTED_PROXY_CIDRS: 'none' },
      { TRUSTED_PROXY_CIDRS: 'off' },
      { TRUST_PROXY_HOPS: 'invalid' },
    ]) {
      expect(resolveClientIp(loopbackReq, { env })).toBe('127.0.0.1')
      expect(resolveRequestBaseUrl(loopbackReq, { env })).toBe('http://app.local:3000')
    }
  })

  it('peels X-Forwarded-For right-to-left across trusted proxy hops and defeats leftmost spoofing', () => {
    const env = { TRUSTED_PROXY_CIDRS: '10.0.0.0/8,172.16.0.0/12' }
    // Attacker injected leftmost 1.1.1.1; edge proxy appended real client 198.51.100.55; internal LB 10.0.0.2 forwarded to 10.0.0.1
    const req = mockReq({
      remoteAddress: '::ffff:10.0.0.1',
      headers: {
        'X-Forwarded-For': '1.1.1.1, 198.51.100.55, 10.0.0.2',
      },
    })
    expect(resolveClientIp(req, { env })).toBe('198.51.100.55')

    // Loopback default preserves local reverse proxy / test harness behavior while defeating leftmost spoof
    const loopbackChain = mockReq({
      remoteAddress: '::ffff:127.0.0.1',
      headers: { 'X-Forwarded-For': '1.1.1.1, 198.51.100.77' },
    })
    expect(resolveClientIp(loopbackChain, { env: {} })).toBe('198.51.100.77')

    // Explicit TRUST_PROXY_HOPS=1 without CIDR takes rightmost entry only
    const hops1 = mockReq({
      remoteAddress: '172.18.0.2',
      headers: { 'X-Forwarded-For': '1.1.1.1, 203.0.113.88' },
    })
    expect(resolveClientIp(hops1, { env: { TRUST_PROXY_HOPS: '1' } })).toBe('203.0.113.88')

    // Malformed rightmost XFF token fails closed to socket peer IP
    const malformed = mockReq({
      remoteAddress: '10.0.0.1',
      headers: { 'X-Forwarded-For': '198.51.100.55, not-an-ip' },
    })
    expect(resolveClientIp(malformed, { env })).toBe('10.0.0.1')
  })

  it('ignores X-Forwarded-Host / X-Forwarded-Proto from untrusted peers and validates them from trusted peers', () => {
    const untrusted = mockReq({
      remoteAddress: '203.0.113.9',
      headers: {
        Host: 'container.internal:3000',
        'X-Forwarded-Host': 'evil.phish.example',
        'X-Forwarded-Proto': 'https',
      },
    })
    expect(resolveRequestBaseUrl(untrusted, { env: {} })).toBe('http://container.internal:3000')

    const tlsUntrusted = mockReq({
      remoteAddress: '203.0.113.9',
      encrypted: true,
      headers: {
        Host: 'container.example.com',
        'X-Forwarded-Host': 'evil.phish.example',
        'X-Forwarded-Proto': 'http',
      },
    })
    expect(resolveRequestBaseUrl(tlsUntrusted, { env: {} })).toBe('https://container.example.com')

    const trustedPolicy = resolveProxyTrustPolicy({ TRUSTED_PROXY_CIDRS: '10.0.0.0/8' })
    const trustedValid = mockReq({
      remoteAddress: '10.0.0.5',
      headers: {
        Host: '127.0.0.1:3000',
        'X-Forwarded-Host': 'xuzhang.agentrouter.top',
        'X-Forwarded-Proto': 'https',
      },
    })
    expect(resolveRequestBaseUrl(trustedValid, { policy: trustedPolicy })).toBe(
      'https://xuzhang.agentrouter.top',
    )

    // Trusted peer sending unsafe scheme/host still rejected cleanly
    const trustedBadHeaders = mockReq({
      remoteAddress: '10.0.0.5',
      headers: {
        Host: 'fallback.example.com',
        'X-Forwarded-Host': 'evil.com/path?x=1',
        'X-Forwarded-Proto': 'javascript',
      },
    })
    expect(resolveRequestBaseUrl(trustedBadHeaders, { policy: trustedPolicy })).toBe(
      'http://fallback.example.com',
    )
  })
})

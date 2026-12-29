import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ClientRequest, ClientRequestArgs, IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  createPinnedLookup,
  fetchVerifiedBundleInstructions,
  isPublicIpAddress,
  resolveAndValidateBundleTarget,
  validateBundleUrlSafe,
} from '../src/watch/bundle-ssrf.ts'

describe('Watch Bundle SSRF Hardening (128-bit IPv6 + IP-Pinned Fetch)', () => {
  it('blocks IPv4-compatible, NAT64, 6to4, Teredo, uncompressed ::1, scoped IPv6, and metadata ranges', () => {
    const blockedIps = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '192.88.99.1',
      '224.0.0.1',
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      '0000:0000:0000:0000:0000:0000:0000:0001',
      '::127.0.0.1', // IPv4-compatible loopback
      '::10.0.0.5', // IPv4-compatible RFC1918
      '::7f00:1', // IPv4-compatible hex loopback
      '::ffff:127.0.0.1', // IPv4-mapped loopback
      '::ffff:7f00:1', // IPv4-mapped hex loopback
      '0:0:0:0:0:ffff:7f00:1', // uncompressed IPv4-mapped loopback
      '64:ff9b::127.0.0.1', // NAT64 RFC 6052
      '64:ff9b::8.8.8.8', // NAT64 even to public IPv4
      '64:ff9b:1::10.0.0.1', // NAT64 local-use
      '2002:7f00:0001::1', // 6to4 embedding 127.0.0.1
      '2002:c0a8:0101::1', // 6to4 embedding 192.168.1.1
      '2001:0000:4136:e378:8000:63bf:3fff:fdd2', // Teredo 2001::/32
      '2001:db8::1', // Documentation
      '3fff::1', // RFC 9637 Documentation
      'fc00::1', // ULA
      'fd12:3456::1', // ULA
      'fe80::1', // Link-local
      'fe80::1%eth0', // Scoped link-local
      'ff02::1', // Multicast
    ]
    for (const ip of blockedIps) {
      expect(isPublicIpAddress(ip), `expected blocked: ${ip}`).toBe(false)
    }

    const publicIps = [
      '93.184.216.34',
      '1.1.1.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '::ffff:93.184.216.34',
      '[2606:2800:220:1:248:1893:25c8:1946]',
    ]
    for (const ip of publicIps) {
      expect(isPublicIpAddress(ip), `expected public: ${ip}`).toBe(true)
    }
  })

  it('blocks trailing-dot internal hostnames and IPv6 tunnel DNS resolutions', async () => {
    await expect(validateBundleUrlSafe('https://localhost./bundle.md')).rejects.toThrow(/local\/internal/)
    await expect(validateBundleUrlSafe('https://metadata.google.internal/computeMetadata/v1/')).rejects.toThrow(
      /local\/internal/,
    )
    await expect(validateBundleUrlSafe('https://[0:0:0:0:0:0:0:1]/bundle.md')).rejects.toThrow(
      /non-public IP/,
    )
    await expect(validateBundleUrlSafe('https://[64:ff9b::127.0.0.1]/bundle.md')).rejects.toThrow(
      /non-public IP/,
    )
    await expect(
      validateBundleUrlSafe('https://rebind-nat64.example.com/bundle.md', async () => [
        { address: '64:ff9b::169.254.169.254', family: 6 },
      ]),
    ).rejects.toThrow(/non-public IP/)
  })

  it('pins the validated IP into https.request (zero second DNS lookup -> defeats DNS rebinding TOCTOU)', async () => {
    let lookupCalls = 0
    const rebindingLookup = async () => {
      lookupCalls += 1
      if (lookupCalls === 1) return [{ address: '93.184.216.34', family: 4 }]
      // A naive implementation calling DNS a second time during fetch would hit 127.0.0.1!
      return [{ address: '127.0.0.1', family: 4 }]
    }

    const markdown = '# Pinned Bundle\nZero DNS rebinding.\n'
    const sha256 = createHash('sha256').update(markdown, 'utf8').digest('hex')

    let capturedOpts: ClientRequestArgs | null = null
    let pinnedSingleResult: { address: string; family?: number } | null = null
    let pinnedAllResult: Array<{ address: string; family: number }> | null = null

    const mockRequestFn = ((
      options: ClientRequestArgs,
      cb?: (res: IncomingMessage) => void,
    ): ClientRequest => {
      capturedOpts = options
      if (typeof options.lookup === 'function') {
        options.lookup('cdn.example.com', {}, (_err, address, family) => {
          pinnedSingleResult = { address: String(address), family }
        })
        options.lookup('cdn.example.com', { all: true }, (_err, list) => {
          pinnedAllResult = list as unknown as Array<{ address: string; family: number }>
        })
      }
      const req = new EventEmitter() as unknown as ClientRequest
      req.destroy = () => req
      req.end = () => {
        const res = new EventEmitter() as unknown as IncomingMessage
        res.statusCode = 200
        res.headers = { 'content-length': String(Buffer.byteLength(markdown)) }
        res.destroy = () => res
        cb?.(res)
        queueMicrotask(() => {
          res.emit('data', Buffer.from(markdown, 'utf8'))
          res.emit('end')
        })
        return req
      }
      return req
    }) as typeof import('node:https').request

    const fetched = await fetchVerifiedBundleInstructions({
      bundleRef: 'https://cdn.example.com/profile.md',
      checksum: sha256,
      lookupFn: rebindingLookup,
      requestFn: mockRequestFn,
    })

    expect(fetched).toEqual({ markdown, sha256, source: 'bundleRef' })
    expect(lookupCalls).toBe(1) // Strictly ONE DNS lookup — never re-queried on connect!
    expect(capturedOpts).toBeTruthy()
    expect(capturedOpts!.agent).toBe(false)
    expect((capturedOpts as unknown as { servername?: string }).servername).toBe('cdn.example.com')
    expect(pinnedSingleResult).toEqual({ address: '93.184.216.34', family: 4 })
    expect(pinnedAllResult).toEqual([{ address: '93.184.216.34', family: 4 }])

    // Redirect responses are immediately blocked on the pinned transport
    const redirectRequestFn = ((
      _options: ClientRequestArgs,
      cb?: (res: IncomingMessage) => void,
    ): ClientRequest => {
      const req = new EventEmitter() as unknown as ClientRequest
      req.destroy = () => req
      req.end = () => {
        const res = new EventEmitter() as unknown as IncomingMessage
        res.statusCode = 302
        res.headers = { location: 'https://127.0.0.1/secret' }
        res.destroy = () => res
        cb?.(res)
        return req
      }
      return req
    }) as typeof import('node:https').request

    await expect(
      fetchVerifiedBundleInstructions({
        bundleRef: 'https://cdn.example.com/redirect.md',
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        requestFn: redirectRequestFn,
      }),
    ).rejects.toThrow(/redirect blocked/)

    // Verify resolveAndValidateBundleTarget orders IPv4 ahead of IPv6 and createPinnedLookup works cleanly
    const resolved = await resolveAndValidateBundleTarget(
      'https://dual.example.com/bundle.md',
      async () => [
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: '93.184.216.34', family: 4 },
      ],
    )
    expect(resolved.pinnedAddress).toBe('93.184.216.34')
    expect(resolved.pinnedFamily).toBe(4)
    expect(resolved.pinnedAddresses).toHaveLength(2)

    const customLookup = createPinnedLookup('2606:2800:220:1:248:1893:25c8:1946', 6)
    let cbAddr = ''
    customLookup('ignored', {}, (_err, addr) => {
      cbAddr = String(addr)
    })
    expect(cbAddr).toBe('2606:2800:220:1:248:1893:25c8:1946')
  })
})

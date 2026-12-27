// True DNS-Rebinding-Proof, IP-Pinned SSRF-Hardened HTTP/HTTPS Fetcher (`ssrf-fetch.ts`).
// Security Invariants:
// 1. Strictly allows `http:` and `https:` only; blocks credentials in URL & non-allowlisted ports.
// 2. Full 128-bit IPv6 + IPv4 public-IP check blocking RFC1918, loopback, link-local, CGNAT
//    (100.64.0.0/10), cloud metadata (169.254.169.254), multicast, IPv4-mapped/translated/compatible
//    IPv6, NAT64 (64:ff9b::/96), Teredo (2001::/32), 6to4 (2002::/16), ULA (fc00::/7), link-local (fe80::/10).
// 3. Resolves DNS ONCE per hop, verifies EVERY returned A/AAAA IP, and pins the Node socket via custom
//    `lookup` callback (preserving original `Host` header & TLS `servername` SNI) -> DNS-rebinding proof!
// 4. Disables automatic redirects; manually follows <= 3 hops re-validating scheme + host + DNS + IP each hop.
// 5. Enforces total 15s deadline and streaming 5 MiB body cap (raw wire AND decompressed bytes).
import { lookup as dnsLookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import type { Transform } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { EXTERNAL_INGEST_DEFAULTS } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'

export interface ResolvedDnsRecord {
  address: string
  family: number
}

export type SsrfLookupFn = (hostname: string) => Promise<ResolvedDnsRecord[]>

export interface SsrfFetchOptions {
  maxBytes?: number
  timeoutMs?: number
  maxRedirects?: number
  allowedPorts?: ReadonlySet<number>
  userAgent?: string
  lookupFn?: SsrfLookupFn
  /**
   * Test-only socket-connect address rewriter (never populated by runtime config or HTTP routes).
   * Runs strictly AFTER full scheme + hostname + DNS + `isPublicIpAddress` validation succeeds.
   */
  connectAddressMapper?: (
    validatedIp: string,
    family: 4 | 6,
    hostname: string,
  ) => { address: string; family: 4 | 6 }
}

export interface SsrfFetchResult {
  sourceUrl: string
  finalUrl: string
  redirectCount: number
  statusCode: number
  contentType: string
  baseMimeType: string
  charset: string | null
  headers: Record<string, string>
  body: Uint8Array
  pinnedIps: string[]
}

const DEFAULT_ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443])
const DEFAULT_USER_AGENT = 'XuZhang-ExternalIngest/1.0 (+https://xuzhang.ai)'

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.tencentyun.com',
  'metadata.aliyun.internal',
  'instance-data',
  '169.254.169.254',
])

const ALLOWED_BASE_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'text/markdown',
  'application/json',
  'application/pdf',
])

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
const ANTI_BOT_GATE_STATUS_CODES = new Set([401, 403, 429, 503])

export function parseAllowedPortsEnv(raw: string | undefined | null): Set<number> {
  if (!raw || !raw.trim()) {
    return new Set(DEFAULT_ALLOWED_PORTS)
  }
  const ports = new Set<number>()
  for (const token of raw.split(',')) {
    const n = Number(token.trim())
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      ports.add(n)
    }
  }
  return ports.size > 0 ? ports : new Set(DEFAULT_ALLOWED_PORTS)
}

function isNonPublicIpv4Bytes(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true // 0.0.0.0/8 "this network"
  if (a === 10) return true // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT (RFC6598)
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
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
  if (rawIp.includes('%')) return null // Reject scoped/zone IPv6 addresses
  let work = rawIp.toLowerCase()

  // Handle embedded IPv4 tail like `::ffff:127.0.0.1` or `64:ff9b::10.0.0.1`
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
 * Fails closed on malformed, private, loopback, link-local, CGNAT, multicast, metadata, or tunneling ranges.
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

    // Strict IANA global unicast allowlist: ONLY `2000::/3` (blocks ::/128, ::1, ::/96, 0200::/7,
    // 64:ff9b::/96 NAT64, 100::/64, fc00::/7 ULA, fe00::/9, fe80::/10, fec0::/10, ff00::/8, reserved)
    if ((b[0]! & 0xe0) !== 0x20) return false

    // Subtract non-global / special-purpose allocations inside `2000::/3`:
    if (b[0] === 0x20 && b[1] === 0x01) {
      if (b[2] === 0x00 && b[3] === 0x00) return false // 2001::/32 Teredo
      if (b[2] === 0x00 && b[3] === 0x02 && b[4] === 0x00 && b[5] === 0x00) return false // 2001:2::/48 Benchmarking
      if (b[2] === 0x00 && b[3] === 0x03) return false // 2001:3::/32 AMT
      if (b[2] === 0x00 && (b[3]! & 0xf0) === 0x10) return false // 2001:10::/28 ORCHIDv1
      if (b[2] === 0x00 && (b[3]! & 0xf0) === 0x20) return false // 2001:20::/28 ORCHIDv2
      if (b[2] === 0x0d && b[3] === 0xb8) return false // 2001:db8::/32 Documentation
    }
    if (b[0] === 0x20 && b[1] === 0x02) return false // 2002::/16 6to4
    if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0x00) return false // 3fff::/20 Documentation (RFC 9637)

    return true
  }

  return false
}

export interface ValidatedHopTarget {
  url: URL
  hostname: string
  port: number
  pinnedAddress: string
  pinnedFamily: 4 | 6
  /** All validated public DNS IPs ordered IPv4-first (deduplicated) for multi-IP retry rotation. */
  pinnedAddresses?: ReadonlyArray<{ address: string; family: 4 | 6 }>
}

export async function validateAndResolveUrlHop(
  rawUrl: string,
  options: {
    allowedPorts?: ReadonlySet<number>
    lookupFn?: SsrfLookupFn
    timeoutMs?: number
  } = {},
): Promise<ValidatedHopTarget> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new HttpError(400, 'url_ingest_invalid_url', 'Invalid URL syntax')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(
      400,
      'url_ingest_invalid_scheme',
      `Unsupported URL scheme "${parsed.protocol}": only http: and https: are permitted`,
    )
  }

  if (parsed.username || parsed.password) {
    throw new HttpError(
      400,
      'url_ingest_credentials_forbidden',
      'URLs with embedded credentials are not permitted',
    )
  }

  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS
  if (!Number.isInteger(effectivePort) || !allowedPorts.has(effectivePort)) {
    throw new HttpError(
      400,
      'url_ingest_port_forbidden',
      `Port ${effectivePort} is not permitted for external URL ingest`,
    )
  }

  const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const hostname = rawHost.replace(/\.+$/, '')
  if (!hostname || hostname.includes('%')) {
    throw new HttpError(400, 'url_ingest_ssrf_blocked', 'Empty or scoped hostname is not permitted')
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localdomain')
  ) {
    throw new HttpError(
      400,
      'url_ingest_ssrf_blocked',
      `Blocked internal or reserved hostname: "${hostname}"`,
    )
  }

  const literalFamily = isIP(hostname)
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPublicIpAddress(hostname)) {
      throw new HttpError(
        400,
        'url_ingest_ssrf_blocked',
        `Blocked non-public IP address: "${hostname}"`,
      )
    }
    return {
      url: parsed,
      hostname,
      port: effectivePort,
      pinnedAddress: hostname,
      pinnedFamily: literalFamily,
      pinnedAddresses: [{ address: hostname, family: literalFamily }],
    }
  }

  const lookupFn: SsrfLookupFn =
    options.lookupFn ?? ((h) => dnsLookup(h, { all: true, verbatim: true }))
  const dnsTimeoutMs =
    options.timeoutMs !== undefined ? Math.max(1, Math.floor(options.timeoutMs)) : null
  let records: ResolvedDnsRecord[]
  let dnsTimer: ReturnType<typeof setTimeout> | null = null
  try {
    if (dnsTimeoutMs !== null) {
      records = await Promise.race([
        lookupFn(hostname),
        new Promise<ResolvedDnsRecord[]>((_resolve, reject) => {
          dnsTimer = setTimeout(() => {
            reject(new HttpError(504, 'url_ingest_timeout', 'External URL DNS resolution timed out'))
          }, dnsTimeoutMs)
          dnsTimer.unref?.()
        }),
      ])
    } else {
      records = await lookupFn(hostname)
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(502, 'url_ingest_dns_failed', `Failed to resolve hostname "${hostname}"`)
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer)
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new HttpError(502, 'url_ingest_dns_failed', `No DNS records found for "${hostname}"`)
  }

  const ipv4List: Array<{ address: string; family: 4 | 6 }> = []
  const ipv6List: Array<{ address: string; family: 4 | 6 }> = []
  const seenIps = new Set<string>()
  for (const rec of records) {
    if (!rec || typeof rec.address !== 'string' || !isPublicIpAddress(rec.address)) {
      throw new HttpError(
        400,
        'url_ingest_ssrf_blocked',
        `Blocked DNS resolution to non-public IP for "${hostname}"`,
      )
    }
    if (seenIps.has(rec.address)) continue
    seenIps.add(rec.address)
    const fam: 4 | 6 = isIP(rec.address) === 6 ? 6 : 4
    if (fam === 4) ipv4List.push({ address: rec.address, family: 4 })
    else ipv6List.push({ address: rec.address, family: 6 })
  }

  const orderedAddresses = [...ipv4List, ...ipv6List]
  const chosen = orderedAddresses[0]!
  return {
    url: parsed,
    hostname,
    port: effectivePort,
    pinnedAddress: chosen.address,
    pinnedFamily: chosen.family,
    pinnedAddresses: orderedAddresses,
  }
}

function parseContentTypeHeader(raw: string | undefined): {
  contentType: string
  baseMimeType: string
  charset: string | null
} {
  const full = (raw ?? '').trim()
  const parts = full.split(';').map((s) => s.trim())
  const baseMimeType = (parts[0] ?? '').toLowerCase()
  let charset: string | null = null
  for (let i = 1; i < parts.length; i += 1) {
    const match = parts[i]?.match(/^charset\s*=\s*["']?([^"';\s]+)["']?$/i)
    if (match?.[1]) {
      charset = match[1].trim().toLowerCase()
      break
    }
  }
  return { contentType: full || 'application/octet-stream', baseMimeType, charset }
}

interface SingleHopResponse {
  statusCode: number
  headers: Record<string, string>
  body: Uint8Array
}

function executePinnedHttpRequest(
  hop: ValidatedHopTarget,
  opts: {
    remainingMs: number
    maxBytes: number
    userAgent: string
    connectAddress: string
    connectFamily: 4 | 6
  },
): Promise<SingleHopResponse> {
  return new Promise<SingleHopResponse>((resolve, reject) => {
    if (opts.remainingMs <= 0) {
      reject(new HttpError(504, 'url_ingest_timeout', 'External URL fetch timed out'))
      return
    }

    let settled = false
    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(deadlineTimer)
      reject(err)
    }
    const finishOk = (res: SingleHopResponse) => {
      if (settled) return
      settled = true
      clearTimeout(deadlineTimer)
      resolve(res)
    }

    const isHttps = hop.url.protocol === 'https:'
    const requestFn = isHttps ? https.request : http.request

    // Custom pinned lookup handling BOTH single-result and Node 20/24 `{ all: true }` signatures.
    const pinnedLookup: http.ClientRequestArgs['lookup'] = (_host, lookupOpts, cb) => {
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
        callback(null, [{ address: opts.connectAddress, family: opts.connectFamily }])
      } else {
        callback(null, opts.connectAddress, opts.connectFamily)
      }
    }

    const reqHeaders: Record<string, string> = {
      Host: hop.url.host,
      'User-Agent': opts.userAgent,
      Accept:
        'text/html,application/xhtml+xml,text/markdown,text/plain,application/json,application/pdf;q=0.9,*/*;q=0.1',
      'Accept-Encoding': 'gzip, deflate, br',
      Connection: 'close',
    }

    const req = requestFn(
      {
        protocol: hop.url.protocol,
        hostname: hop.hostname,
        port: hop.port,
        path: `${hop.url.pathname}${hop.url.search}`,
        method: 'GET',
        agent: false, // Never inherit globalAgent keep-alive or NODE_USE_ENV_PROXY!
        headers: reqHeaders,
        lookup: pinnedLookup,
        ...(isHttps && isIP(hop.hostname) === 0 ? { servername: hop.hostname } : {}),
      },
      (res) => {
        const statusCode = res.statusCode ?? 0
        const flatHeaders: Record<string, string> = {}
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue
          flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
        }

        // Redirects carry no body we need — immediately destroy socket to prevent endless-body leaks
        if (REDIRECT_STATUS_CODES.has(statusCode)) {
          finishOk({ statusCode, headers: flatHeaders, body: new Uint8Array(0) })
          res.destroy()
          req.destroy()
          return
        }

        // Fast-fail Content-Length header check
        const rawLen = flatHeaders['content-length']
        if (rawLen) {
          const declared = Number(rawLen)
          if (Number.isFinite(declared) && declared > opts.maxBytes) {
            res.destroy()
            req.destroy()
            finishError(
              new HttpError(
                413,
                'url_ingest_too_large',
                `External response exceeds maximum allowed size (${opts.maxBytes} bytes)`,
              ),
            )
            return
          }
        }

        // Media-type gate on 2xx responses BEFORE buffering large unwanted binaries
        const { baseMimeType } = parseContentTypeHeader(flatHeaders['content-type'])
        if (
          statusCode >= 200 &&
          statusCode < 300 &&
          baseMimeType &&
          !ALLOWED_BASE_MIMES.has(baseMimeType)
        ) {
          res.destroy()
          req.destroy()
          finishError(
            new HttpError(
              415,
              'url_ingest_unsupported_media_type',
              `Unsupported external media type "${baseMimeType}"`,
            ),
          )
          return
        }

        const encoding = (flatHeaders['content-encoding'] ?? '').trim().toLowerCase()
        let wireBytes = 0
        let decodedBytes = 0
        const chunks: Buffer[] = []

        const abortTooLarge = () => {
          res.destroy()
          req.destroy()
          finishError(
            new HttpError(
              413,
              'url_ingest_too_large',
              `External response exceeded maximum allowed size (${opts.maxBytes} bytes)`,
            ),
          )
        }

        let decoderStream: Transform | null = null
        if (encoding === 'gzip' || encoding === 'x-gzip') {
          decoderStream = createGunzip()
        } else if (encoding === 'deflate') {
          decoderStream = createInflate()
        } else if (encoding === 'br') {
          decoderStream = createBrotliDecompress()
        }

        const collectChunk = (chunk: Buffer) => {
          if (settled) return
          decodedBytes += chunk.byteLength
          if (decodedBytes > opts.maxBytes) {
            decoderStream?.destroy?.()
            abortTooLarge()
            return
          }
          chunks.push(chunk)
        }

        if (decoderStream) {
          res.on('data', (chunk: Buffer) => {
            if (settled) return
            wireBytes += chunk.byteLength
            if (wireBytes > opts.maxBytes) {
              decoderStream?.destroy?.()
              abortTooLarge()
            }
          })
          decoderStream.on('data', (chunk: Buffer) => collectChunk(chunk))
          decoderStream.on('error', () => {
            res.destroy()
            req.destroy()
            finishError(
              new HttpError(502, 'url_ingest_decode_error', 'Failed to decompress external HTTP response'),
            )
          })
          decoderStream.on('end', () => {
            const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
            finishOk({
              statusCode,
              headers: flatHeaders,
              body: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
            })
          })
          res.pipe(decoderStream)
        } else {
          res.on('data', (chunk: Buffer) => {
            wireBytes += chunk.byteLength
            if (wireBytes > opts.maxBytes) {
              abortTooLarge()
              return
            }
            collectChunk(chunk)
          })
          res.on('end', () => {
            const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
            finishOk({
              statusCode,
              headers: flatHeaders,
              body: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
            })
          })
        }

        res.on('error', (err) => {
          finishError(
            new HttpError(502, 'url_ingest_fetch_failed', `External fetch stream error: ${err.message}`),
          )
        })
      },
    )

    const deadlineTimer = setTimeout(() => {
      req.destroy()
      finishError(new HttpError(504, 'url_ingest_timeout', 'External URL fetch timed out'))
    }, opts.remainingMs)
    deadlineTimer.unref?.()

    req.on('error', (err) => {
      finishError(new HttpError(502, 'url_ingest_fetch_failed', `External fetch failed: ${err.message}`))
    })
    req.end()
  })
}

/**
 * Fetches an external `http:` / `https:` URL with strict SSRF, IP-pinning (DNS-rebinding proof),
 * redirect hop re-validation (`<= 3`), 15s total deadline, and 5 MiB streaming cap.
 */
export async function ssrfFetch(
  rawUrl: string,
  options: SsrfFetchOptions = {},
): Promise<SsrfFetchResult> {
  const maxBytes = Math.max(1_024, Math.floor(options.maxBytes ?? EXTERNAL_INGEST_DEFAULTS.URL_INGEST_MAX_BYTES))
  const timeoutMs = Math.max(200, Math.floor(options.timeoutMs ?? EXTERNAL_INGEST_DEFAULTS.URL_INGEST_TIMEOUT_MS))
  const maxRedirects = Math.max(
    0,
    Math.floor(options.maxRedirects ?? EXTERNAL_INGEST_DEFAULTS.URL_INGEST_MAX_REDIRECTS),
  )
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT
  const deadlineMs = Date.now() + timeoutMs

  let currentUrl = rawUrl.trim()
  let redirectCount = 0
  const pinnedIps: string[] = []

  while (true) {
    const preDnsRemainingMs = deadlineMs - Date.now()
    if (preDnsRemainingMs <= 0) {
      throw new HttpError(504, 'url_ingest_timeout', 'External URL fetch timed out')
    }
    const hop = await validateAndResolveUrlHop(currentUrl, {
      allowedPorts,
      lookupFn: options.lookupFn,
      timeoutMs: preDnsRemainingMs,
    })
    pinnedIps.push(hop.pinnedAddress)

    const connectTarget = options.connectAddressMapper
      ? options.connectAddressMapper(hop.pinnedAddress, hop.pinnedFamily, hop.hostname)
      : { address: hop.pinnedAddress, family: hop.pinnedFamily }

    const remainingMs = deadlineMs - Date.now()
    const response = await executePinnedHttpRequest(hop, {
      remainingMs,
      maxBytes,
      userAgent,
      connectAddress: connectTarget.address,
      connectFamily: connectTarget.family,
    })

    if (REDIRECT_STATUS_CODES.has(response.statusCode)) {
      const location = response.headers['location']?.trim()
      if (!location) {
        throw new HttpError(502, 'url_ingest_invalid_redirect', 'Redirect response missing Location header')
      }
      redirectCount += 1
      if (redirectCount > maxRedirects) {
        throw new HttpError(
          400,
          'url_ingest_too_many_redirects',
          `Exceeded maximum redirect hops (${maxRedirects})`,
        )
      }
      try {
        currentUrl = new URL(location, hop.url).toString()
      } catch {
        throw new HttpError(400, 'url_ingest_invalid_redirect', 'Malformed redirect Location URL')
      }
      continue
    }

    const { contentType, baseMimeType, charset } = parseContentTypeHeader(
      response.headers['content-type'],
    )

    // Verify PDF magic bytes early if 2xx PDF
    if (response.statusCode >= 200 && response.statusCode < 300 && baseMimeType === 'application/pdf') {
      const head = Buffer.from(response.body.subarray(0, 16)).toString('ascii')
      if (!head.includes('%PDF-')) {
        throw new HttpError(
          415,
          'url_ingest_unsupported_media_type',
          'Response declared application/pdf but failed %PDF- magic byte verification',
        )
      }
    }

    // For non-2xx non-anti-bot HTTP errors (e.g. 404, 500, 502), fail clearly
    if (
      response.statusCode >= 400 &&
      !ANTI_BOT_GATE_STATUS_CODES.has(response.statusCode)
    ) {
      throw new HttpError(
        502,
        'url_ingest_upstream_error',
        `External URL returned HTTP ${response.statusCode}`,
        { upstreamStatus: response.statusCode },
      )
    }

    return {
      sourceUrl: rawUrl.trim(),
      finalUrl: hop.url.toString(),
      redirectCount,
      statusCode: response.statusCode,
      contentType,
      baseMimeType: baseMimeType || 'text/html',
      charset,
      headers: response.headers,
      body: response.body,
      pinnedIps,
    }
  }
}

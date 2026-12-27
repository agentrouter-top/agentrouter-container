// SSRF-Hardened WeChat iLink CDN Downloader (`wechat-ilink-cdn.ts`).
// Security Invariants:
// 1. Strictly allowlists CDN hosts to `https:` `*.weixin.qq.com` and `*.qpic.cn` (blocks
//    `evil-weixin.qq.com`, bare `weixin.qq.com`, arbitrary `*.qq.com`, IPs, non-443 ports, creds).
// 2. DNS-validated IP-pinned sockets (`agent: false`, no proxy inheritance) -> DNS-rebinding proof.
// 3. Re-validates syntax + host allowlist + DNS + public IP on every redirect hop (`<= 2`),
//    catching malformed `Location` URLs cleanly as `HttpError(400, 'wechat_cdn_invalid_redirect')`.
// 4. Hard `maxBytes` streaming cap, `20s` total timeout, and `AbortSignal` support.
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { HttpError } from '../../errors.ts'
import {
  validateAndResolveUrlHop,
  type SsrfLookupFn,
  type ValidatedHopTarget,
} from './ssrf-fetch.ts'
import { DEFAULT_ILINK_CDN_BASE_URL, type IlinkMediaRef } from './wechat-ilink-protocol.ts'

export const WECHAT_CDN_DEFAULT_TIMEOUT_MS = 20_000
export const WECHAT_CDN_MAX_REDIRECTS = 2
export const WECHAT_IMAGE_MAX_BYTES = 25 * 1024 * 1024
export const WECHAT_VOICE_MAX_BYTES = 15 * 1024 * 1024
export const WECHAT_FILE_MAX_BYTES = 50 * 1024 * 1024

const STRICT_DNS_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
const ALLOWED_HTTPS_PORT = new Set([443])

export interface WechatCdnDownloadOptions {
  maxBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
  lookupFn?: SsrfLookupFn
  /**
   * Test-only socket-connect address rewriter / allowlisted test origins.
   * NEVER populated by production runtime config or HTTP requests.
   */
  connectAddressMapper?: (
    validatedIp: string,
    family: 4 | 6,
    hostname: string,
  ) => { address: string; family: 4 | 6 }
  allowedOriginsForTest?: ReadonlySet<string>
}

/** Returns true ONLY for valid subdomains of `weixin.qq.com` or `qpic.cn` (rejects `evil-weixin.qq.com`, bare apex, arbitrary `*.qq.com`, IPs). */
export function isAllowedWechatCdnHost(rawHost: string): boolean {
  const host = String(rawHost ?? '').trim().toLowerCase()
  if (!host || host.length > 253) return false
  if (isIP(host) !== 0) return false
  if (!STRICT_DNS_HOST_RE.test(host)) return false
  return host.endsWith('.weixin.qq.com') || host.endsWith('.qpic.cn')
}

export function resolveWechatMediaDownloadUrl(
  media: IlinkMediaRef | undefined,
  cdnBaseUrl: string = DEFAULT_ILINK_CDN_BASE_URL,
  fallbackDirectUrl?: string,
): string | null {
  const fullUrl = media?.full_url?.trim() || fallbackDirectUrl?.trim() || ''
  if (fullUrl) return fullUrl
  const encParam =
    media?.encrypt_query_param?.trim() || media?.encrypted_query_param?.trim() || ''
  if (!encParam) return null
  const base = (cdnBaseUrl.trim() || DEFAULT_ILINK_CDN_BASE_URL).replace(/\/+$/, '')
  return `${base}/c2c/download?encrypted_query_param=${encodeURIComponent(encParam)}`
}

function assertAllowedCdnUrlSyntax(
  rawUrl: string,
  allowedOriginsForTest?: ReadonlySet<string>,
): { parsed: URL; isTestOrigin: boolean } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'Malformed WeChat CDN URL')
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'Credentials in WeChat CDN URL are forbidden')
  }
  if (allowedOriginsForTest && allowedOriginsForTest.has(parsed.origin)) {
    return { parsed, isTestOrigin: true }
  }
  if (parsed.protocol !== 'https:') {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'WeChat CDN URL must use https:')
  }
  if (parsed.port && parsed.port !== '443') {
    throw new HttpError(400, 'wechat_cdn_ssrf_blocked', 'WeChat CDN URL must use port 443')
  }
  if (!isAllowedWechatCdnHost(parsed.hostname)) {
    throw new HttpError(
      400,
      'wechat_cdn_ssrf_blocked',
      `Blocked non-allowlisted WeChat CDN host: "${parsed.hostname}"`,
    )
  }
  return { parsed, isTestOrigin: false }
}

function executePinnedCdnGet(
  hop: ValidatedHopTarget,
  opts: {
    remainingMs: number
    maxBytes: number
    connectAddress: string
    connectFamily: 4 | 6
    signal?: AbortSignal
  },
): Promise<{ statusCode: number; headers: Record<string, string>; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new HttpError(499, 'wechat_cdn_aborted', 'WeChat CDN download aborted'))
      return
    }
    if (opts.remainingMs <= 0) {
      reject(new HttpError(504, 'wechat_cdn_timeout', 'WeChat CDN download timed out'))
      return
    }

    let settled = false
    const onAbort = () => {
      req.destroy()
      finishErr(new HttpError(499, 'wechat_cdn_aborted', 'WeChat CDN download aborted'))
    }
    const cleanup = () => {
      clearTimeout(deadlineTimer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const finishErr = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const finishOk = (out: { statusCode: number; headers: Record<string, string>; body: Uint8Array }) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(out)
    }

    const isHttps = hop.url.protocol === 'https:'
    const requestFn = isHttps ? https.request : http.request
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

    const req = requestFn(
      {
        protocol: hop.url.protocol,
        hostname: hop.hostname,
        port: hop.port,
        path: `${hop.url.pathname}${hop.url.search}`,
        method: 'GET',
        agent: false,
        headers: { Host: hop.url.host, 'User-Agent': 'XuZhang-WechatIlink/1.0', Connection: 'close' },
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

        if (REDIRECT_STATUS_CODES.has(statusCode)) {
          finishOk({ statusCode, headers: flatHeaders, body: new Uint8Array(0) })
          res.destroy()
          req.destroy()
          return
        }

        const declared = Number(flatHeaders['content-length'] ?? '')
        if (Number.isFinite(declared) && declared > opts.maxBytes) {
          res.destroy()
          req.destroy()
          finishErr(new HttpError(413, 'wechat_cdn_too_large', `WeChat CDN payload exceeds max (${opts.maxBytes} bytes)`))
          return
        }

        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          total += chunk.byteLength
          if (total > opts.maxBytes) {
            res.destroy()
            req.destroy()
            finishErr(new HttpError(413, 'wechat_cdn_too_large', `WeChat CDN payload exceeds max (${opts.maxBytes} bytes)`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
          finishOk({
            statusCode,
            headers: flatHeaders,
            body: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
          })
        })
        res.on('error', (err) => {
          finishErr(new HttpError(502, 'wechat_cdn_fetch_failed', `WeChat CDN stream error: ${err.message}`))
        })
      },
    )

    const deadlineTimer = setTimeout(() => {
      req.destroy()
      finishErr(new HttpError(504, 'wechat_cdn_timeout', 'WeChat CDN download timed out'))
    }, opts.remainingMs)
    deadlineTimer.unref?.()

    opts.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      finishErr(new HttpError(502, 'wechat_cdn_fetch_failed', `WeChat CDN request failed: ${err.message}`))
    })
    req.end()
  })
}

/**
 * Downloads encrypted/raw media bytes from an allowlisted Tencent CDN URL using DNS-validated
 * IP-pinned sockets, redirect re-validation, `maxBytes` cap, and `20s` timeout.
 */
export async function downloadWechatCdnBytes(
  rawUrl: string,
  options: WechatCdnDownloadOptions = {},
): Promise<Uint8Array> {
  const maxBytes = Math.max(1_024, Math.floor(options.maxBytes ?? WECHAT_IMAGE_MAX_BYTES))
  const timeoutMs = Math.max(200, Math.floor(options.timeoutMs ?? WECHAT_CDN_DEFAULT_TIMEOUT_MS))
  const deadlineMs = Date.now() + timeoutMs

  let currentUrl = rawUrl.trim()
  let redirects = 0

  while (true) {
    const remaining = deadlineMs - Date.now()
    if (remaining <= 0) {
      throw new HttpError(504, 'wechat_cdn_timeout', 'WeChat CDN download timed out')
    }
    const { parsed, isTestOrigin } = assertAllowedCdnUrlSyntax(
      currentUrl,
      options.allowedOriginsForTest,
    )

    let hop: ValidatedHopTarget
    if (isTestOrigin) {
      const host = parsed.hostname.replace(/^\[|\]$/g, '')
      const fam: 4 | 6 = isIP(host) === 6 ? 6 : 4
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
      hop = {
        url: parsed,
        hostname: host,
        port,
        pinnedAddress: isIP(host) ? host : '127.0.0.1',
        pinnedFamily: fam,
      }
    } else {
      hop = await validateAndResolveUrlHop(currentUrl, {
        allowedPorts: ALLOWED_HTTPS_PORT,
        lookupFn: options.lookupFn,
        timeoutMs: remaining,
      })
    }

    const connectTarget = options.connectAddressMapper
      ? options.connectAddressMapper(hop.pinnedAddress, hop.pinnedFamily, hop.hostname)
      : { address: hop.pinnedAddress, family: hop.pinnedFamily }

    const res = await executePinnedCdnGet(hop, {
      remainingMs: deadlineMs - Date.now(),
      maxBytes,
      connectAddress: connectTarget.address,
      connectFamily: connectTarget.family,
      signal: options.signal,
    })

    if (REDIRECT_STATUS_CODES.has(res.statusCode)) {
      const loc = res.headers['location']?.trim()
      if (!loc) {
        throw new HttpError(502, 'wechat_cdn_invalid_redirect', 'WeChat CDN redirect missing Location')
      }
      redirects += 1
      if (redirects > WECHAT_CDN_MAX_REDIRECTS) {
        throw new HttpError(400, 'wechat_cdn_too_many_redirects', 'WeChat CDN exceeded max redirects')
      }
      try {
        currentUrl = new URL(loc, hop.url).toString()
      } catch {
        throw new HttpError(400, 'wechat_cdn_invalid_redirect', 'Malformed WeChat CDN redirect Location URL')
      }
      continue
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new HttpError(
        502,
        'wechat_cdn_upstream_error',
        `WeChat CDN returned HTTP ${res.statusCode}`,
        { upstreamStatus: res.statusCode },
      )
    }

    return res.body
  }
}

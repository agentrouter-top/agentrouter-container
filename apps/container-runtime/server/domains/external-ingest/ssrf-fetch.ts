// True DNS-Rebinding-Proof, IP-Pinned SSRF-Hardened HTTP/HTTPS Fetcher (`ssrf-fetch.ts`) — thin orchestrator.
// Delegates IP/URL/DNS policy to `./ssrf-ip-policy.ts` and pinned socket/decompression transport to `./ssrf-pinned-http.ts`.
import { EXTERNAL_INGEST_DEFAULTS } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import {
  ANTI_BOT_GATE_STATUS_CODES,
  DEFAULT_ALLOWED_PORTS,
  DEFAULT_USER_AGENT,
  REDIRECT_STATUS_CODES,
  createSsrfAbortError,
  parseContentTypeHeader,
  validateAndResolveUrlHop,
  type SsrfLookupFn,
} from './ssrf-ip-policy.ts'
import { executePinnedHttpRequest, type PinnedHttpRequestFn } from './ssrf-pinned-http.ts'

export {
  isPublicIpAddress,
  parseAllowedPortsEnv,
  validateAndResolveUrlHop,
  type ResolvedDnsRecord,
  type SsrfLookupFn,
  type ValidatedHopTarget,
} from './ssrf-ip-policy.ts'
export {
  buildPinnedRequestOptions,
  sanitizeSocketErrorMessage,
  type PinnedHttpRequestFn,
} from './ssrf-pinned-http.ts'

export interface SsrfFetchOptions {
  maxBytes?: number
  timeoutMs?: number
  maxRedirects?: number
  allowedPorts?: ReadonlySet<number>
  userAgent?: string
  lookupFn?: SsrfLookupFn
  signal?: AbortSignal
  /** Test-only low-level request hook (never populated in production). */
  requestFn?: PinnedHttpRequestFn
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

/**
 * Fetches an external `http:` / `https:` URL with strict SSRF, IP-pinning (DNS-rebinding proof),
 * redirect hop re-validation (`<= 3`), 15s total deadline, AbortSignal support, and 5 MiB streaming cap.
 */
export async function ssrfFetch(
  rawUrl: string,
  options: SsrfFetchOptions = {},
): Promise<SsrfFetchResult> {
  const maxBytes = Math.max(
    1_024,
    Math.floor(options.maxBytes ?? EXTERNAL_INGEST_DEFAULTS.URL_INGEST_MAX_BYTES),
  )
  const timeoutMs = Math.max(
    200,
    Math.floor(options.timeoutMs ?? EXTERNAL_INGEST_DEFAULTS.URL_INGEST_TIMEOUT_MS),
  )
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
    if (options.signal?.aborted) {
      throw createSsrfAbortError()
    }
    const preDnsRemainingMs = deadlineMs - Date.now()
    if (preDnsRemainingMs <= 0) {
      throw new HttpError(504, 'url_ingest_timeout', 'External URL fetch timed out')
    }
    const hop = await validateAndResolveUrlHop(currentUrl, {
      allowedPorts,
      lookupFn: options.lookupFn,
      timeoutMs: preDnsRemainingMs,
      signal: options.signal,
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
      signal: options.signal,
      requestFn: options.requestFn,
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
    if (response.statusCode >= 400 && !ANTI_BOT_GATE_STATUS_CODES.has(response.statusCode)) {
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

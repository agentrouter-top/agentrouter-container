// IP-pinned single-hop HTTP/HTTPS executor with `autoSelectFamily: false`, native C++ zlib maxOutputLength,
// stacked-encoding bomb rejection, AbortSignal teardown, and sanitized socket errors.
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import type { Transform } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { HttpError } from '../../errors.ts'
import {
  ALLOWED_BASE_MIMES,
  REDIRECT_STATUS_CODES,
  createSsrfAbortError,
  parseContentTypeHeader,
  type ValidatedHopTarget,
} from './ssrf-ip-policy.ts'

export interface SingleHopResponse {
  statusCode: number
  headers: Record<string, string>
  body: Uint8Array
}

export type PinnedHttpRequestFn = (
  options: https.RequestOptions & { autoSelectFamily?: boolean },
  callback?: (res: http.IncomingMessage) => void,
) => http.ClientRequest

export interface ExecutePinnedHttpOptions {
  remainingMs: number
  maxBytes: number
  userAgent: string
  connectAddress: string
  connectFamily: 4 | 6
  signal?: AbortSignal
  requestFn?: PinnedHttpRequestFn
}

const MAX_SOCKET_ERR_CHARS = 200

export function sanitizeSocketErrorMessage(raw: unknown): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '')
  const cleaned = str.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return 'unknown socket error'
  return cleaned.length > MAX_SOCKET_ERR_CHARS ? `${cleaned.slice(0, MAX_SOCKET_ERR_CHARS - 3)}...` : cleaned
}

export function buildPinnedRequestOptions(
  hop: ValidatedHopTarget,
  opts: Pick<ExecutePinnedHttpOptions, 'userAgent' | 'connectAddress' | 'connectFamily'>,
): https.RequestOptions & { autoSelectFamily: false } {
  const isHttps = hop.url.protocol === 'https:'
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
    if (wantAll) callback(null, [{ address: opts.connectAddress, family: opts.connectFamily }])
    else callback(null, opts.connectAddress, opts.connectFamily)
  }

  return {
    protocol: hop.url.protocol,
    hostname: hop.hostname,
    port: hop.port,
    path: `${hop.url.pathname}${hop.url.search}`,
    method: 'GET',
    agent: false, // Never inherit globalAgent keep-alive or NODE_USE_ENV_PROXY!
    autoSelectFamily: false,
    headers: {
      Host: hop.url.host,
      'User-Agent': opts.userAgent,
      Accept:
        'text/html,application/xhtml+xml,text/markdown,text/plain,application/json,application/pdf;q=0.9,*/*;q=0.1',
      'Accept-Encoding': 'gzip, deflate, br',
      Connection: 'close',
    },
    lookup: pinnedLookup,
    ...(isHttps && isIP(hop.hostname) === 0 ? { servername: hop.hostname } : {}),
  }
}

export function executePinnedHttpRequest(
  hop: ValidatedHopTarget,
  opts: ExecutePinnedHttpOptions,
): Promise<SingleHopResponse> {
  return new Promise<SingleHopResponse>((resolve, reject) => {
    if (opts.signal?.aborted) { reject(createSsrfAbortError()); return }
    if (opts.remainingMs <= 0) {
      reject(new HttpError(504, 'url_ingest_timeout', 'External URL fetch timed out'))
      return
    }

    let settled = false
    let activeRes: http.IncomingMessage | null = null
    let activeDecoder: Transform | null = null
    let req: http.ClientRequest | null = null

    const teardownStreams = () => {
      try { activeDecoder?.destroy?.() } catch { /* ignore */ }
      try { activeRes?.destroy?.() } catch { /* ignore */ }
      try { req?.destroy?.() } catch { /* ignore */ }
    }
    const cleanup = () => {
      clearTimeout(deadlineTimer)
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
    }
    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      teardownStreams()
      reject(err)
    }
    const finishOk = (res: SingleHopResponse) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(res)
    }
    const onAbort = () => {
      finishError(createSsrfAbortError())
    }
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true })

    const isHttps = hop.url.protocol === 'https:'
    const requestFn: PinnedHttpRequestFn =
      opts.requestFn ?? ((isHttps ? https.request : http.request) as unknown as PinnedHttpRequestFn)
    const reqOptions = buildPinnedRequestOptions(hop, opts)

    req = requestFn(reqOptions, (res) => {
      activeRes = res
      const statusCode = res.statusCode ?? 0
      const flatHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) flatHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
      }

      if (REDIRECT_STATUS_CODES.has(statusCode)) {
        finishOk({ statusCode, headers: flatHeaders, body: new Uint8Array(0) })
        teardownStreams()
        return
      }

      const declared = Number(flatHeaders['content-length'] ?? '')
      if (flatHeaders['content-length'] && Number.isFinite(declared) && declared > opts.maxBytes) {
        finishError(new HttpError(413, 'url_ingest_too_large', `External response exceeds maximum allowed size (${opts.maxBytes} bytes)`))
        return
      }

      const { baseMimeType } = parseContentTypeHeader(flatHeaders['content-type'])
      if (statusCode >= 200 && statusCode < 300 && baseMimeType && !ALLOWED_BASE_MIMES.has(baseMimeType)) {
        finishError(new HttpError(415, 'url_ingest_unsupported_media_type', `Unsupported external media type "${baseMimeType}"`))
        return
      }

      const encodingTokens = (flatHeaders['content-encoding'] ?? '')
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t && t !== 'identity')
      if (encodingTokens.length > 1) {
        finishError(new HttpError(502, 'url_ingest_decode_error', 'Multi-layer stacked content-encoding is not permitted'))
        return
      }

      const encoding = encodingTokens[0] ?? ''
      let wireBytes = 0
      let decodedBytes = 0
      const chunks: Buffer[] = []
      const abortTooLarge = () => {
        finishError(new HttpError(413, 'url_ingest_too_large', `External response exceeded maximum allowed size (${opts.maxBytes} bytes)`))
      }

      const zlibOpts = { maxOutputLength: opts.maxBytes + 1 }
      let decoderStream: Transform | null = null
      if (encoding === 'gzip' || encoding === 'x-gzip') decoderStream = createGunzip(zlibOpts)
      else if (encoding === 'deflate') decoderStream = createInflate(zlibOpts)
      else if (encoding === 'br') decoderStream = createBrotliDecompress(zlibOpts)
      activeDecoder = decoderStream

      const collectChunk = (chunk: Buffer) => {
        if (settled) return
        decodedBytes += chunk.byteLength
        if (decodedBytes > opts.maxBytes) { abortTooLarge(); return }
        chunks.push(chunk)
      }
      const finalizeBody = () => {
        if (settled) return
        const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
        finishOk({
          statusCode,
          headers: flatHeaders,
          body: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
        })
      }

      if (decoderStream) {
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          wireBytes += chunk.byteLength
          if (wireBytes > opts.maxBytes) abortTooLarge()
        })
        decoderStream.on('data', collectChunk)
        decoderStream.on('error', (err: NodeJS.ErrnoException) => {
          if (err?.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
            abortTooLarge()
            return
          }
          finishError(new HttpError(502, 'url_ingest_decode_error', 'Failed to decompress external HTTP response'))
        })
        decoderStream.on('end', finalizeBody)
        res.pipe(decoderStream)
      } else {
        res.on('data', (chunk: Buffer) => {
          wireBytes += chunk.byteLength
          if (wireBytes > opts.maxBytes) { abortTooLarge(); return }
          collectChunk(chunk)
        })
        res.on('end', finalizeBody)
      }

      res.on('aborted', () => {
        finishError(new HttpError(502, 'url_ingest_fetch_failed', 'External response stream aborted prematurely'))
      })
      res.on('close', () => {
        if (!settled && res.complete === false) {
          finishError(new HttpError(502, 'url_ingest_fetch_failed', 'External response stream closed prematurely'))
        }
      })
      res.on('error', (err) => {
        finishError(new HttpError(502, 'url_ingest_fetch_failed', `External fetch stream error: ${sanitizeSocketErrorMessage(err)}`))
      })
    })

    const deadlineTimer = setTimeout(() => {
      finishError(new HttpError(504, 'url_ingest_timeout', 'External URL fetch timed out'))
    }, opts.remainingMs)
    deadlineTimer.unref?.()

    req.on('error', (err) => {
      finishError(new HttpError(502, 'url_ingest_fetch_failed', `External fetch failed: ${sanitizeSocketErrorMessage(err)}`))
    })
    req.end()
  })
}

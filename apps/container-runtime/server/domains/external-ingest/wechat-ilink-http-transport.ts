// Zero-dependency IPv4-first Node HTTP/HTTPS transport (`autoSelectFamily: false`) + fetchImpl adapter.
// Eliminates EU -> China Happy-Eyeballs 250ms IPv6 failover ETIMEDOUT loops on `ilinkai.weixin.qq.com`.
import { lookup as nodeDnsLookup, type LookupAddress, type LookupOptions } from 'node:dns'
import { request as nodeHttpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { request as nodeHttpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { HttpError } from '../../errors.ts'
import { parseWeixinApiJson } from './wechat-ilink-json-and-urls.ts'

export type IlinkDnsLookupFn = NonNullable<HttpsRequestOptions['lookup']>
export type IlinkNodeRequestFn = (
  options: HttpsRequestOptions & { autoSelectFamily?: boolean },
  callback?: (res: IncomingMessage) => void,
) => ClientRequest

export interface IlinkNodeTransportHooks {
  lookup?: IlinkDnsLookupFn
  httpRequest?: IlinkNodeRequestFn
  httpsRequest?: IlinkNodeRequestFn
}

export interface IlinkJsonTransportInput {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: Record<string, unknown>
  timeoutMs: number
  maxResponseBytes: number
  signal?: AbortSignal
}

const redirectBlockedErr = (status: number) =>
  new HttpError(400, 'wechat_ilink_redirect_blocked', `Blocked unexpected HTTP ${status} redirect from WeChat iLink upstream`)
const upstreamHttpErr = (status: number) =>
  new HttpError(502, 'wechat_ilink_upstream_http_error', `WeChat iLink upstream returned HTTP ${status}`, { upstreamStatus: status })
const responseTooLargeErr = (maxBytes: number) =>
  new HttpError(502, 'wechat_ilink_response_too_large', `WeChat iLink response exceeds maximum allowed size (${maxBytes} bytes)`)

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted')
  err.name = 'AbortError'
  ;(err as Error & { code?: string }).code = 'ABORT_ERR'
  return err
}

function makeTimeoutError(timeoutMs: number): Error {
  const err = new Error(`WeChat iLink request timed out after ${timeoutMs}ms`)
  err.name = 'TimeoutError'
  ;(err as Error & { code?: string }).code = 'ABORT_ERR'
  return err
}

/** IPv4-first DNS lookup compatible with single-record & `all: true` callers; short-circuits IPv4/IPv6 literals. */
export function createIpv4FirstLookup(dnsLookupImpl: typeof nodeDnsLookup = nodeDnsLookup): IlinkDnsLookupFn {
  return ((
    hostname: string,
    optionsOrCb: number | LookupOptions | ((err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void),
    maybeCb?: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!
    const rawOpts: LookupOptions =
      typeof optionsOrCb === 'number'
        ? { family: optionsOrCb }
        : typeof optionsOrCb === 'object' && optionsOrCb !== null
          ? { ...optionsOrCb }
          : {}
    const bareHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
    const ipFamily = isIP(bareHost)
    if (ipFamily === 4 || ipFamily === 6) {
      if (rawOpts.all) cb(null, [{ address: bareHost, family: ipFamily }])
      else cb(null, bareHost, ipFamily)
      return
    }
    delete (rawOpts as LookupOptions & { verbatim?: boolean }).verbatim
    const lookupOpts: LookupOptions = { ...rawOpts, order: 'ipv4first' }
    ;(dnsLookupImpl as (h: string, o: LookupOptions, c: typeof cb) => void)(bareHost, lookupOpts, cb)
  }) as IlinkDnsLookupFn
}

const DEFAULT_IPV4_FIRST_LOOKUP = createIpv4FirstLookup()

export async function executeIlinkFetchRequest<T>(
  fetchImpl: typeof fetch,
  input: IlinkJsonTransportInput,
): Promise<{ status: number; data: T }> {
  const timeoutSignal = AbortSignal.timeout(Math.max(100, Math.floor(input.timeoutMs)))
  const combinedSignal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal

  const response = await fetchImpl(input.url, {
    method: input.method,
    headers: input.headers,
    redirect: 'manual',
    ...(input.method === 'POST' ? { body: JSON.stringify(input.body ?? {}) } : {}),
    signal: combinedSignal,
  })

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {})
    throw redirectBlockedErr(response.status)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 524) return { status: 524, data: {} as T }
    throw upstreamHttpErr(response.status)
  }
  const declaredLen = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLen) && declaredLen > input.maxResponseBytes) {
    await response.body?.cancel().catch(() => {})
    throw responseTooLargeErr(input.maxResponseBytes)
  }

  let rawText: string
  if (response.body) {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        totalBytes += value.byteLength
        if (totalBytes > input.maxResponseBytes) {
          await reader.cancel().catch(() => {})
          throw responseTooLargeErr(input.maxResponseBytes)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    rawText = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
  } else {
    rawText = await response.text()
    if (Buffer.byteLength(rawText, 'utf8') > input.maxResponseBytes) {
      throw responseTooLargeErr(input.maxResponseBytes)
    }
  }
  return { status: response.status, data: parseWeixinApiJson<T>(rawText) }
}

export function executeIlinkNodeHttpRequest<T>(
  input: IlinkJsonTransportInput,
  hooks?: IlinkNodeTransportHooks,
): Promise<{ status: number; data: T }> {
  const timeoutMs = Math.max(100, Math.floor(input.timeoutMs))
  if (input.signal?.aborted) return Promise.reject(makeAbortError(input.signal.reason))

  const parsed = new URL(input.url)
  const isHttps = parsed.protocol === 'https:'
  if (!isHttps && parsed.protocol !== 'http:') {
    return Promise.reject(new HttpError(400, 'wechat_ilink_invalid_baseurl', `Unsupported protocol: ${parsed.protocol}`))
  }

  const requestFn: IlinkNodeRequestFn = isHttps
    ? (hooks?.httpsRequest ?? (nodeHttpsRequest as unknown as IlinkNodeRequestFn))
    : (hooks?.httpRequest ?? (nodeHttpRequest as unknown as IlinkNodeRequestFn))
  const reqOptions: HttpsRequestOptions & { autoSelectFamily?: boolean } = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port || undefined,
    path: `${parsed.pathname}${parsed.search}`,
    method: input.method,
    headers: { ...input.headers },
    autoSelectFamily: false,
    lookup: hooks?.lookup ?? DEFAULT_IPV4_FIRST_LOOKUP,
  }

  return new Promise<{ status: number; data: T }>((resolve, reject) => {
    let settled = false
    let totalTimer: ReturnType<typeof setTimeout> | null = null
    let req: ClientRequest | null = null

    const cleanup = () => {
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null }
      if (input.signal) input.signal.removeEventListener('abort', onAbort)
    }
    const resolveOnce = (val: { status: number; data: T }) => {
      if (settled) return; settled = true; cleanup(); resolve(val)
    }
    const rejectOnce = (err: unknown) => {
      if (settled) return; settled = true; cleanup(); reject(err)
    }
    const onAbort = () => {
      const err = makeAbortError(input.signal?.reason)
      req?.destroy(err)
      rejectOnce(err)
    }
    if (input.signal) input.signal.addEventListener('abort', onAbort, { once: true })

    req = requestFn(reqOptions, (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400) { res.destroy(); rejectOnce(redirectBlockedErr(status)); return }
      if (status < 200 || status >= 300) {
        res.destroy()
        if (status === 524) resolveOnce({ status: 524, data: {} as T })
        else rejectOnce(upstreamHttpErr(status))
        return
      }
      const declaredLen = Number(res.headers['content-length'] ?? '')
      if (Number.isFinite(declaredLen) && declaredLen > input.maxResponseBytes) {
        res.destroy(); rejectOnce(responseTooLargeErr(input.maxResponseBytes)); return
      }

      const chunks: Buffer[] = []
      let totalBytes = 0
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.byteLength
        if (totalBytes > input.maxResponseBytes) {
          res.destroy(); req?.destroy(); rejectOnce(responseTooLargeErr(input.maxResponseBytes)); return
        }
        chunks.push(buf)
      })
      res.on('error', rejectOnce)
      res.on('end', () => {
        if (settled) return
        if (res.complete === false) { rejectOnce(new Error('WeChat iLink upstream response terminated prematurely')); return }
        try {
          resolveOnce({ status, data: parseWeixinApiJson<T>(Buffer.concat(chunks).toString('utf8')) })
        } catch (err) { rejectOnce(err) }
      })
    })

    const failTimeout = () => { const err = makeTimeoutError(timeoutMs); req?.destroy(err); rejectOnce(err) }
    totalTimer = setTimeout(failTimeout, timeoutMs)
    totalTimer.unref?.()
    req.setTimeout(timeoutMs, failTimeout)
    req.on('error', rejectOnce)

    if (input.method === 'POST') req.end(Buffer.from(JSON.stringify(input.body ?? {}), 'utf8'))
    else req.end()
  })
}

// HTTP / Unix-socket / fetch transport for `sandboxd` keeping execution deadlines armed across the full body stream.
import http from 'node:http'
import https from 'node:https'
import { StringDecoder } from 'node:string_decoder'
import { URL } from 'node:url'
import type { SandboxdWatchConfig } from './types.ts'

export interface RawHttpResponse {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  stream: AsyncIterable<Buffer>
  close: () => void
}

export interface OpenSandboxdRequestArgs {
  method: 'GET' | 'POST'
  pathname: string
  headers?: Record<string, string>
  body?: string
  timeoutMs: number
  signal?: AbortSignal
}

async function openViaFetch(
  config: SandboxdWatchConfig,
  fetchImpl: typeof fetch,
  args: OpenSandboxdRequestArgs,
  timeoutMs: number,
): Promise<RawHttpResponse> {
  const controller = new AbortController()
  let deadlineError: Error | null = null
  let rejectWait: ((err: Error) => void) | null = null
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let cleanedUp = false

  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    rejectWait = reject
  })
  deadlinePromise.catch(() => {})

  const abortWith = (err: Error) => {
    if (!deadlineError) deadlineError = err
    rejectWait?.(err)
    controller.abort(err)
    if (activeReader) void activeReader.cancel(err).catch(() => {})
  }

  const timer = setTimeout(
    () => abortWith(new Error(`sandboxd request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  )
  timer.unref?.()

  const onCallerAbort = () =>
    abortWith(
      args.signal?.reason instanceof Error
        ? args.signal.reason
        : new Error('sandboxd request aborted'),
    )
  if (args.signal) {
    if (args.signal.aborted) onCallerAbort()
    else args.signal.addEventListener('abort', onCallerAbort, { once: true })
  }

  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    clearTimeout(timer)
    if (args.signal) args.signal.removeEventListener('abort', onCallerAbort)
  }

  const combined = args.signal ? AbortSignal.any([args.signal, controller.signal]) : controller.signal
  try {
    const res = await fetchImpl(`${config.endpoint}${args.pathname}`, {
      method: args.method,
      headers: args.headers,
      body: args.body,
      signal: combined,
    })
    const headersObj: Record<string, string> = {}
    res.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v })
    if (!res.body) cleanup()

    const close = () => {
      cleanup()
      if (activeReader) void activeReader.cancel().catch(() => {})
      else if (res.body && !res.body.locked) void res.body.cancel().catch(() => {})
    }

    const bodyStream: AsyncIterable<Buffer> = {
      async *[Symbol.asyncIterator]() {
        if (!res.body) { cleanup(); return }
        const reader = res.body.getReader()
        activeReader = reader
        try {
          while (true) {
            if (deadlineError) throw deadlineError
            const next = await Promise.race([reader.read(), deadlinePromise])
            if (deadlineError) throw deadlineError
            if (next.done) break
            if (next.value) yield Buffer.from(next.value)
          }
        } finally {
          activeReader = null
          cleanup()
          await reader.cancel().catch(() => {})
          reader.releaseLock()
        }
      },
    }
    return { statusCode: res.status, headers: headersObj, stream: bodyStream, close }
  } catch (err) {
    cleanup()
    throw err
  }
}

/**
 * Open a streaming HTTP/HTTPS/Unix-socket request to `sandboxd`.
 * The request timeout stays armed for the ENTIRE body stream (not cleared at headers),
 * cleanly tearing down the reader/socket on timeout, caller abort, early consumer break, or completion.
 */
export async function openSandboxdRequest(
  config: SandboxdWatchConfig,
  fetchImpl: typeof fetch | undefined,
  args: OpenSandboxdRequestArgs,
): Promise<RawHttpResponse> {
  const timeoutMs = Math.max(1, Math.floor(args.timeoutMs))
  if (fetchImpl && !config.socketPath) {
    return openViaFetch(config, fetchImpl, args, timeoutMs)
  }

  return new Promise<RawHttpResponse>((resolve, reject) => {
    const targetUrl = new URL(args.pathname, config.socketPath ? 'http://localhost' : config.endpoint)
    const isHttps = !config.socketPath && targetUrl.protocol === 'https:'
    const transport = isHttps ? https : http
    const reqHeaders: Record<string, string> = { ...(args.headers ?? {}) }
    if (args.body !== undefined) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(args.body, 'utf8'))
    }
    const reqOptions: http.RequestOptions = config.socketPath
      ? { socketPath: config.socketPath, path: `${targetUrl.pathname}${targetUrl.search}`, method: args.method, headers: reqHeaders }
      : {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: args.method,
          headers: reqHeaders,
        }

    let settled = false
    let cleanedUp = false
    let activeRes: http.IncomingMessage | null = null

    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      clearTimeout(timer)
      if (args.signal) args.signal.removeEventListener('abort', onAbort)
    }
    const destroyAll = (err?: Error) => {
      cleanup()
      if (activeRes && !activeRes.destroyed) activeRes.destroy(err)
      if (!req.destroyed) req.destroy(err)
    }

    const req = transport.request(reqOptions, (res) => {
      if (settled) return
      settled = true
      activeRes = res
      res.once('end', cleanup)
      res.once('close', cleanup)
      res.once('error', cleanup)

      const wrappedStream: AsyncIterable<Buffer> = {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const chunk of res) {
              yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            }
          } finally {
            cleanup()
            if (!res.complete && !res.destroyed) res.destroy()
            if (!req.destroyed && !res.complete) req.destroy()
          }
        },
      }
      resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, stream: wrappedStream, close: () => destroyAll() })
    })

    const onAbort = () =>
      destroyAll(
        args.signal?.reason instanceof Error ? args.signal.reason : new Error('sandboxd request aborted'),
      )
    if (args.signal) {
      if (args.signal.aborted) onAbort()
      else args.signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(
      () => destroyAll(new Error(`sandboxd request timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    timer.unref?.()

    req.once('error', (err) => {
      cleanup()
      if (!settled) { settled = true; reject(err) }
    })
    req.once('close', () => { if (!activeRes) cleanup() })

    if (args.body !== undefined) req.write(args.body)
    req.end()
  })
}

/**
 * Read UTF-8 text from a byte stream up to `maxBytes`, immediately halting & closing the stream once capped.
 */
export async function readBoundedStreamText(
  stream: AsyncIterable<Buffer>,
  maxBytes = 1024 * 1024,
): Promise<string> {
  const limit = Math.max(0, Math.floor(maxBytes))
  const decoder = new StringDecoder('utf8')
  let out = ''
  let total = 0

  for await (const rawChunk of stream) {
    if (limit === 0) break
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
    const remaining = limit - total
    if (remaining <= 0) break
    if (chunk.byteLength <= remaining) {
      out += decoder.write(chunk)
      total += chunk.byteLength
      if (total >= limit) break
    } else {
      out += decoder.write(chunk.subarray(0, remaining))
      total = limit
      break
    }
  }
  out += decoder.end()
  return out
}

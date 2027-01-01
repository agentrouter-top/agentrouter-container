import type { IncomingMessage, ServerResponse } from 'node:http'
import { mergeVary } from './http-io-helpers.ts'

export function isOriginAllowed(origin: string, allowedPatterns: readonly string[]): boolean {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.origin !== origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return false
  }
  if (parsed.hostname.includes('*')) return false

  const anyPort = `${parsed.protocol}//${parsed.hostname}:*`
  return allowedPatterns.some((pattern) => {
    if (pattern === origin || pattern === anyPort) return true
    const match = /^(https?:)\/\/\*\.([^:/*]+)(?::(\d+|\*))?$/.exec(pattern)
    if (!match || match[1] !== parsed.protocol) return false
    const [, , domain, port = ''] = match
    if (port !== '*' && port !== parsed.port) return false
    const suffix = `.${domain}`
    return parsed.hostname.endsWith(suffix) &&
      parsed.hostname.slice(0, -suffix.length).split('.').every(Boolean)
  })
}

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  allowedOrigins: readonly string[] = [],
): boolean {
  if (!pathname.startsWith('/api/') || allowedOrigins.length === 0) return false

  res.setHeader('Vary', mergeVary(res.getHeader('Vary'), 'Origin'))
  const origin = req.headers.origin
  if (!origin || !isOriginAllowed(origin, allowedOrigins)) return false

  res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Access-Control-Allow-Credentials', 'true')
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    [
      'Content-Type',
      'Authorization',
      'X-Subject',
      'X-Subject-Name',
      'Last-Event-ID',
      'Idempotency-Key',
      'X-Idempotency-Key',
      'Range',
      'If-None-Match',
      'X-Sandbox-Path',
      'X-Sandbox-Filename',
      'X-Sandbox-Mime-Type',
      'X-Sandbox-Sha256',
      'X-Sandbox-Area',
      'X-Sandbox-Bucket',
      'X-Sandbox-Collision',
      'X-Sandbox-Version-Note',
      'X-Space-Path',
      'X-Space-Filename',
      'X-Space-Mime-Type',
      'X-Space-Description',
      'X-Space-Tags',
      'X-Space-Sha256',
      'X-Voice-Duration-Sec',
      'X-Audio-Duration-Ms',
    ].join(', '),
  )
  res.setHeader(
    'Access-Control-Expose-Headers',
    [
      'Content-Type',
      'Content-Disposition',
      'Content-Length',
      'Content-Range',
      'Accept-Ranges',
      'ETag',
      'Retry-After',
      'X-Compiled-File-Id',
      'X-Latest-Bundle-Excluded-Count',
      'X-External-Ref-ReadOnly',
    ].join(', '),
  )
  if ((req.method ?? '').toUpperCase() === 'OPTIONS') {
    res.setHeader('Access-Control-Max-Age', '600')
    res.writeHead(204)
    res.end()
    return true
  }
  return false
}

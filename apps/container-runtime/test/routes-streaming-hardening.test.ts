import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RouteContext, SseCleanupFn } from '../server/routes/helpers.ts'
import * as streaming from '../server/routes/streaming.ts'
import {
  MAX_SSE_BACKPRESSURE_BYTES,
  acceptsGzipEncoding,
  contentDisposition,
  contentDispositionInline,
  openSseStream,
  serveByteStreamWithRange,
} from '../server/routes/streaming.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROUTES_DIR = path.resolve(__dirname, '../server/routes')

function createMockSsePair() {
  const req = new EventEmitter() as IncomingMessage
  const res = new EventEmitter() as unknown as ServerResponse & {
    chunks: string[]
    ended: boolean
    writableEnded: boolean
    destroyed: boolean
    writableLength: number
  }
  res.chunks = []
  res.ended = false
  res.writableEnded = false
  res.destroyed = false
  res.writableLength = 0
  ;(res as unknown as Record<string, unknown>).writeHead = vi.fn(() => res)
  ;(res as unknown as Record<string, unknown>).write = vi.fn((chunk: string) => {
    res.chunks.push(String(chunk))
    return true
  })
  ;(res as unknown as Record<string, unknown>).end = vi.fn(() => {
    res.ended = true
    res.writableEnded = true
    return res
  })
  return { req, res }
}

function createMockSseCtx(keepaliveMs = 25) {
  const eventsBus = new EventEmitter()
  const activeSseCleanups = new Set<SseCleanupFn>()
  const recordProjectTraffic = vi.fn()
  const store = {
    eventsBus,
    pool: { query: vi.fn(async () => ({ rows: [] })) },
    artifacts: { computeCounts: vi.fn(async () => ({})) },
    listProjectEventsAfter: vi.fn(async () => []),
    recordProjectTraffic,
    registerDeferredTrafficFlush: vi.fn(() => () => {}),
  }
  const ctx = {
    config: {
      sseKeepaliveIntervalMs: keepaliveMs,
      ssePollIntervalMs: 60_000,
      autoReleaseSubjects: new Set<string>(),
    },
    store,
    activeSseCleanups,
    getBuildHash: () => 'testbuild01',
  } as unknown as RouteContext
  return { ctx, eventsBus, activeSseCleanups, recordProjectTraffic }
}

function createMockDownloadRes() {
  let statusCode = 0
  let headers: Record<string, string> = {}
  let body: Buffer | undefined
  const presetHeaders = new Map<string, string>()
  const res = {
    getHeader: (name: string) => presetHeaders.get(name.toLowerCase()),
    writeHead: (code: number, hdrs?: Record<string, string>) => {
      statusCode = code
      headers = { ...(hdrs ?? {}) }
      return res
    },
    end: (chunk?: Buffer) => {
      body = chunk
      return res
    },
  } as unknown as ServerResponse
  return {
    res,
    getResult: () => ({ statusCode, headers, body }),
  }
}

const EXPECTED_BUS_CHANNELS = (projectId: string, ownerSubject: string) => [
  `studio_status:${projectId}`,
  `usage_status:${projectId}`,
  `annotation:${projectId}`,
  `canvas_focus:${projectId}`,
  `artifact_upserted:${projectId}`,
  `artifact_archived:${projectId}`,
  `meeting_session_updated:${projectId}`,
  `meeting_chunk_transcribed:${projectId}`,
  `meeting_session_finalized:${projectId}`,
  `release_mode:${projectId}`,
  `auto_release_override:${ownerSubject}`,
]

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('routes/streaming hardening & modular decomposition', () => {
  it('disconnects stalled SSE subscriber on keepalive when writableLength exceeds 2 MiB and leaks 0 bus listeners', () => {
    vi.useFakeTimers()
    const projectId = 'proj_bp_keepalive'
    const owner = 'owner_bp'
    const { ctx, eventsBus, activeSseCleanups } = createMockSseCtx(20)
    const { req, res } = createMockSsePair()

    openSseStream(ctx, projectId, 0, req, res, undefined, 'auto', owner)
    expect(activeSseCleanups.size).toBe(1)
    for (const ch of EXPECTED_BUS_CHANNELS(projectId, owner)) {
      expect(eventsBus.listenerCount(ch)).toBe(1)
    }

    const writesBefore = res.chunks.length
    res.writableLength = MAX_SSE_BACKPRESSURE_BYTES + 1
    vi.advanceTimersByTime(25)

    expect(res.chunks.length).toBe(writesBefore)
    expect(res.ended).toBe(true)
    expect(activeSseCleanups.size).toBe(0)
    for (const ch of EXPECTED_BUS_CHANNELS(projectId, owner)) {
      expect(eventsBus.listenerCount(ch)).toBe(0)
    }
  })

  it('cleans up dead SSE socket (writableEnded or destroyed) on keepalive without writing', () => {
    vi.useFakeTimers()
    for (const deadProp of ['writableEnded', 'destroyed'] as const) {
      const projectId = `proj_dead_${deadProp}`
      const owner = `owner_${deadProp}`
      const { ctx, eventsBus, activeSseCleanups } = createMockSseCtx(20)
      const { req, res } = createMockSsePair()

      openSseStream(ctx, projectId, 0, req, res, undefined, 'auto', owner)
      const writesBefore = res.chunks.length
      res[deadProp] = true
      vi.advanceTimersByTime(25)

      expect(res.chunks.length).toBe(writesBefore)
      expect(activeSseCleanups.size).toBe(0)
      for (const ch of EXPECTED_BUS_CHANNELS(projectId, owner)) {
        expect(eventsBus.listenerCount(ch)).toBe(0)
      }
    }
  })

  it('writes keepalive frames on healthy SSE sockets without inflating traffic metrics', () => {
    vi.useFakeTimers()
    const projectId = 'proj_healthy_ka'
    const owner = 'owner_healthy'
    const { ctx, eventsBus, activeSseCleanups, recordProjectTraffic } = createMockSseCtx(20)
    const { req, res } = createMockSsePair()

    openSseStream(ctx, projectId, 0, req, res, undefined, 'auto', owner)
    vi.advanceTimersByTime(45)

    const keepalives = res.chunks.filter((c) => c === ': keepalive\n\n')
    expect(keepalives.length).toBe(2)
    expect(recordProjectTraffic).not.toHaveBeenCalled()

    for (const fn of Array.from(activeSseCleanups)) fn(true)
    expect(activeSseCleanups.size).toBe(0)
    expect(recordProjectTraffic).not.toHaveBeenCalled()
    for (const ch of EXPECTED_BUS_CHANNELS(projectId, owner)) {
      expect(eventsBus.listenerCount(ch)).toBe(0)
    }
  })

  it('parses RFC 9110 Accept-Encoding q-values accurately (rejecting gzip;q=0 even alongside *)', () => {
    expect(acceptsGzipEncoding(undefined)).toBe(false)
    expect(acceptsGzipEncoding('')).toBe(false)
    expect(acceptsGzipEncoding('gzip')).toBe(true)
    expect(acceptsGzipEncoding('GZIP, deflate')).toBe(true)
    expect(acceptsGzipEncoding('x-gzip')).toBe(true)
    expect(acceptsGzipEncoding('br, gzip;q=0.5')).toBe(true)
    expect(acceptsGzipEncoding('*')).toBe(true)
    expect(acceptsGzipEncoding('*;q=0.1')).toBe(true)

    expect(acceptsGzipEncoding('gzip;q=0')).toBe(false)
    expect(acceptsGzipEncoding('gzip; q=0.000')).toBe(false)
    expect(acceptsGzipEncoding('x-gzip;q=0')).toBe(false)
    expect(acceptsGzipEncoding('gzip;q=0, *;q=1')).toBe(false)
    expect(acceptsGzipEncoding('*;q=0')).toBe(false)
    expect(acceptsGzipEncoding('br, deflate')).toBe(false)
    expect(acceptsGzipEncoding('my-gzip')).toBe(false)
    expect(acceptsGzipEncoding('gzip;q=invalid')).toBe(false)
    expect(acceptsGzipEncoding('gzip;q=-0.5')).toBe(false)
    expect(acceptsGzipEncoding('gzip;q=2')).toBe(false)
  })

  it('honors Accept-Encoding: gzip;q=0 in serveByteStreamWithRange and compresses valid gzip/x-gzip', async () => {
    const payload = Buffer.from('AgentRouter streaming hardening payload line.\n'.repeat(120), 'utf8')
    const meta = { filename: 'notes.txt', mimeType: 'text/plain; charset=utf-8', sha256: 'abc123' }
    const url = new URL('http://localhost/files/notes.txt')

    // Explicit gzip;q=0 (even with *;q=1) MUST stay uncompressed
    for (const hdr of ['gzip;q=0', 'br, gzip; q=0.000, *;q=1']) {
      const mock = createMockDownloadRes()
      const req = { headers: { 'accept-encoding': hdr } } as unknown as IncomingMessage
      await serveByteStreamWithRange(req, mock.res, 'GET', url, meta, payload)
      const out = mock.getResult()
      expect(out.statusCode).toBe(200)
      expect(out.headers['Content-Encoding']).toBeUndefined()
      expect(out.body?.equals(payload)).toBe(true)
    }

    // Valid x-gzip and positive q-weight MUST return gzipped payload
    for (const hdr of ['x-gzip', 'br, gzip;q=0.8']) {
      const mock = createMockDownloadRes()
      const req = { headers: { 'accept-encoding': hdr } } as unknown as IncomingMessage
      await serveByteStreamWithRange(req, mock.res, 'GET', url, meta, payload)
      const out = mock.getResult()
      expect(out.statusCode).toBe(200)
      expect(out.headers['Content-Encoding']).toBe('gzip')
      expect(out.headers.Vary).toBe('Accept-Encoding')
      expect(out.body && gunzipSync(out.body).equals(payload)).toBe(true)
    }
  })

  it('safely escapes RFC 5987 Content-Disposition without throwing URIError on lone surrogates', () => {
    // Lone high, lone low, and reversed surrogates must NEVER throw URIError
    for (const fn of [contentDisposition, contentDispositionInline]) {
      expect(() => fn('bad\uD800high.txt')).not.toThrow()
      expect(() => fn('bad\uDC00low.txt')).not.toThrow()
      expect(() => fn('rev\uDC00\uD800pair.txt')).not.toThrow()
      expect(fn('bad\uD800high.txt')).toContain("filename*=UTF-8''bad%EF%BF%BDhigh.txt")
    }

    // Valid surrogate pair emoji stays intact
    expect(contentDisposition('ship-\uD83D\uDE80.pdf')).toContain("filename*=UTF-8''ship-%F0%9F%9A%80.pdf")

    // RFC 5987 attr-char exclusions ! ' ( ) * MUST be percent-encoded
    const specials = contentDisposition("plan (final)!'*.docx")
    expect(specials).toContain("filename*=UTF-8''plan%20%28final%29%21%27%2A.docx")
    const inlineSpecials = contentDispositionInline("clip (1)!'*.mp3")
    expect(inlineSpecials).toContain("filename*=UTF-8''clip%20%281%29%21%27%2A.mp3")

    // CRLF / control chars / quotes / backslashes stripped from ASCII fallback
    const injected = contentDisposition('a\r\nX-Evil: 1"\\b.txt')
    const asciiPart = injected.split(';')[1] ?? ''
    expect(asciiPart).not.toMatch(/[\r\n]/)
    expect(asciiPart).toBe(' filename="a__X-Evil: 1__b.txt"')
  })

  it('preserves 100% export parity, line budgets (<35L barrel, <320L submodules), and 0-cycle DAG', () => {
    const requiredExports = [
      'contentDisposition',
      'contentDispositionInline',
      'getSseProjectHub',
      'isLiveTeamBoardSseEvent',
      'notifyProjectEvent',
      'openSseStream',
      'serveDocxExportResponse',
      'serveByteStreamWithRange',
    ] as const
    for (const name of requiredExports) {
      expect(typeof (streaming as Record<string, unknown>)[name]).toBe('function')
    }

    const lineCount = (relPath: string) =>
      fs.readFileSync(path.join(ROUTES_DIR, relPath), 'utf8').trimEnd().split('\n').length
    expect(lineCount('streaming.ts')).toBeLessThan(35)
    expect(lineCount('streaming/sse-stream.ts')).toBeLessThan(320)
    expect(lineCount('streaming/byte-range-and-export.ts')).toBeLessThan(320)

    // Verify 0-cycle import graph across streaming.ts and streaming/*.ts
    const files = ['streaming.ts', 'streaming/sse-stream.ts', 'streaming/byte-range-and-export.ts']
    const adj = new Map<string, string[]>()
    for (const rel of files) {
      const full = path.join(ROUTES_DIR, rel)
      const src = fs.readFileSync(full, 'utf8')
      const deps: string[] = []
      for (const m of src.matchAll(/(?:import|export)\s+[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
        const spec = m[1]
        if (spec && spec.startsWith('.')) {
          const resolved = path.relative(ROUTES_DIR, path.resolve(path.dirname(full), spec)).replace(/\\/g, '/')
          if (files.includes(resolved)) deps.push(resolved)
        }
      }
      adj.set(rel, deps)
    }
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const hasCycle = (node: string): boolean => {
      if (visiting.has(node)) return true
      if (visited.has(node)) return false
      visiting.add(node)
      for (const nxt of adj.get(node) ?? []) {
        if (hasCycle(nxt)) return true
      }
      visiting.delete(node)
      visited.add(node)
      return false
    }
    for (const f of files) expect(hasCycle(f)).toBe(false)
  })
})

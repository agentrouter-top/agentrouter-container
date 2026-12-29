import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { readWaitCursor } from '../src/sidecar/spool.ts'
import {
  DEFAULT_SSE_IDLE_TIMEOUT_MS,
  SseIdleTimeoutError,
  streamSignalsSseWithWatchdog,
  waitForSignalsSseWithWatchdog,
} from '../src/signal-wait-sse.ts'

const execFileAsync = promisify(execFile)
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts')

function makeSignalPayload(seq: number, id: string, title: string) {
  const now = new Date().toISOString()
  return {
    id,
    seq,
    topic: 'customer.blocker',
    severity: 'high',
    source: 'customer_ui',
    actorRole: 'customer',
    status: 'pending',
    title,
    summary: `Signal ${seq} summary`,
    payload: {},
    untrustedTelemetry: true as const,
    createdAt: now,
    updatedAt: now,
  }
}

describe('signal-wait --source sse idle heartbeat watchdog & Last-Event-ID reconnect', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('defaults SSE idle watchdog to 90s (3x server keepalive interval) and resets watchdog on keepalive comments', async () => {
    expect(DEFAULT_SSE_IDLE_TIMEOUT_MS).toBe(90_000)

    const socketsToClose: ServerResponse[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.startsWith('/api/bridge/v1/signals/stream')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        socketsToClose.push(res)
        // Emit keepalive comments every 40ms across 160ms total (> 90ms idleTimeoutMs!) then emit signal
        let count = 0
        const iv = setInterval(() => {
          count += 1
          if (count <= 4) {
            res.write(': keepalive\n\n')
          } else {
            clearInterval(iv)
            const sig = makeSignalPayload(158, 'sig_keepalive_158', 'Arrived after keepalives')
            res.write(`id: 158\nevent: platform_signal\ndata: ${JSON.stringify(sig)}\n\n`)
            res.end()
          }
        }, 35)
        req.on('close', () => clearInterval(iv))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(async () => {
      for (const s of socketsToClose) try { s.end() } catch { /* ignore */ }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const addr = server.address() as AddressInfo

    const idleTimeouts: number[] = []
    const received: Array<{ id: string; seq: number }> = []
    await streamSignalsSseWithWatchdog({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      token: 'ar_brg_keepalive_tok',
      agentId: 'wait-keepalive',
      afterSeq: 150,
      idleTimeoutMs: 90,
      onIdleTimeout: ({ idleTimeoutMs }) => idleTimeouts.push(idleTimeoutMs),
      onSignal: (sig) => { received.push({ id: sig.id, seq: sig.seq }) },
    })

    expect(idleTimeouts).toEqual([])
    expect(received).toEqual([{ id: 'sig_keepalive_158', seq: 158 }])
  })

  it('triggers watchdog reconnect with Last-Event-ID when SSE socket stalls silently (pod rollout repro) and delivers post-reconnect signals', async () => {
    const spoolDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sse-watchdog-'))
    cleanups.push(() => rm(spoolDir, { recursive: true, force: true }))

    const seenRequests: Array<{ lastEventId: string | undefined; afterSeq: string | null }> = []
    const danglingResponses: ServerResponse[] = []

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
      if (parsedUrl.pathname !== '/api/bridge/v1/signals/stream') {
        res.writeHead(404)
        res.end()
        return
      }
      seenRequests.push({
        lastEventId: typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined,
        afterSeq: parsedUrl.searchParams.get('afterSeq'),
      })
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      danglingResponses.push(res)

      if (seenRequests.length === 1) {
        // Attempt 1: send server_hello + id: 157, then SILENTLY HANG (simulating dead TCP socket after pod rollout)
        res.write('id: 157\nevent: server_hello\ndata: {"ok":true}\n\n')
        return
      }
      // Attempt 2 (post-reconnect): deliver missed signals 158 & 173!
      const sig158 = makeSignalPayload(158, 'sig_missed_158', 'Customer voice bug')
      const sig173 = makeSignalPayload(173, 'sig_missed_173', 'Customer follow-up')
      res.write(`id: 158\nevent: platform_signal\ndata: ${JSON.stringify(sig158)}\n\n`)
      res.write(`id: 173\nevent: platform_signal\ndata: ${JSON.stringify(sig173)}\n\n`)
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(async () => {
      for (const r of danglingResponses) try { r.end() } catch { /* ignore */ }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const addr = server.address() as AddressInfo

    const idleEvents: Array<{ attempt: number; lastEventId: string }> = []
    const reconnectEvents: Array<{ attempt: number; reason: string; lastEventId: string }> = []

    const res = await waitForSignalsSseWithWatchdog(
      {
        source: 'sse',
        spoolDir,
        url: `http://127.0.0.1:${addr.port}`,
        token: 'ar_brg_rollout_tok',
        agentId: 'wait-rollout',
        consumerId: 'conv-rollout-1',
        afterSeq: 150,
        timeoutMs: 5_000,
        coalesceMs: 30,
        includeLocalHooks: false,
      },
      {
        idleTimeoutMs: 80,
        reconnectDelayMs: 25,
        onIdleTimeout: (info) => idleEvents.push({ attempt: info.attempt, lastEventId: info.lastEventId }),
        onReconnect: (info) => reconnectEvents.push({ attempt: info.attempt, reason: info.reason, lastEventId: info.lastEventId }),
      },
    )

    expect(res.ok).toBe(true)
    expect(res.source).toBe('sse')
    expect(res.count).toBe(2)
    expect(res.lastSeq).toBe(173)
    expect(res.signals.map((s) => s.seq)).toEqual([158, 173])

    // Verify watchdog fired on attempt 1 and reconnected with advanced Last-Event-ID = "157"!
    expect(idleEvents).toEqual([{ attempt: 1, lastEventId: '157' }])
    expect(reconnectEvents[0]).toMatchObject({ attempt: 1, reason: 'idle_timeout', lastEventId: '157' })
    expect(seenRequests.length).toBe(2)
    expect(seenRequests[0]).toEqual({ lastEventId: '150', afterSeq: '150' })
    expect(seenRequests[1]).toEqual({ lastEventId: '157', afterSeq: '157' })

    const saved = await readWaitCursor(spoolDir, 'conv-rollout-1')
    expect(saved.lastSeq).toBe(173)
  })

  it('rejects streamSignalsSseWithWatchdog with SseIdleTimeoutError when connection hangs before headers', async () => {
    const danglingReqs: ServerResponse[] = []
    const server = createServer((_req, res) => {
      danglingReqs.push(res) // never writes headers
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(async () => {
      for (const r of danglingReqs) try { r.end() } catch { /* ignore */ }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const addr = server.address() as AddressInfo

    await expect(
      streamSignalsSseWithWatchdog({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        token: 'ar_brg_hang_tok',
        agentId: 'wait-hang',
        afterSeq: 10,
        idleTimeoutMs: 60,
        onSignal: () => {},
      }),
    ).rejects.toBeInstanceOf(SseIdleTimeoutError)
  })

  it('CLI `signal-wait --source sse` wires idle watchdog via AR_SIGNAL_SSE_IDLE_TIMEOUT_MS and recovers cleanly', async () => {
    const spoolDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sse-cli-'))
    cleanups.push(() => rm(spoolDir, { recursive: true, force: true }))

    let attempt = 0
    const openRes: ServerResponse[] = []
    const server = createServer((req, res) => {
      if (!req.url?.startsWith('/api/bridge/v1/signals/stream')) {
        res.writeHead(404)
        res.end()
        return
      }
      attempt += 1
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      openRes.push(res)
      if (attempt === 1) {
        res.write(': keepalive\n\n')
        return // stall silently
      }
      const sig = makeSignalPayload(201, 'sig_cli_201', 'Recovered via CLI watchdog')
      res.write(`id: 201\nevent: platform_signal\ndata: ${JSON.stringify(sig)}\n\n`)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(async () => {
      for (const r of openRes) try { r.end() } catch { /* ignore */ }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const addr = server.address() as AddressInfo

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--experimental-strip-types',
        CLI_PATH,
        'signal-wait',
        '--source', 'sse',
        '--url', `http://127.0.0.1:${addr.port}`,
        '--token', 'ar_brg_cli_sse_tok',
        '--spool-dir', spoolDir,
        '--consumer-id', 'cli-watchdog-1',
        '--after-seq', '200',
        '--coalesce-ms', '20',
        '--timeout-ms', '5000',
      ],
      {
        env: { ...process.env, AR_SIGNAL_SSE_IDLE_TIMEOUT_MS: '80' },
        timeout: 10_000,
      },
    )
    const parsed = JSON.parse(stdout.trim())
    expect(parsed.ok).toBe(true)
    expect(parsed.source).toBe('sse')
    expect(parsed.lastSeq).toBe(201)
    expect(parsed.signals[0].id).toBe('sig_cli_201')
    expect(attempt).toBe(2)
  })
})

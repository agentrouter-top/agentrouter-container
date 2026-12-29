import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PlatformSignal, Project } from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { AgentWatchDaemon, type RunnerTurnRequest, type WatchConfig } from '../src/watch.ts'
import { writeWatchStateAtomic } from '../src/watch/state.ts'
import { pollScopedPlatformRepliesOnce, stopProjectScopedSignalSse } from '../src/watch/scoped-signal-sse.ts'
import type { WatchDaemonContext } from '../src/watch/daemon-context.ts'

const tempDirs: string[] = []
const openServers: http.Server[] = []

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>((r) => s.close(() => r()))
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

async function waitFor(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

function makeProject(id: string, agentId: string): Project {
  const now = new Date().toISOString()
  return {
    id,
    containerId: 'demo-container',
    subject: `sub_${id}`,
    title: `Project ${id}`,
    status: 'in_progress',
    workflowMode: 'direct',
    uploadUnlocked: true,
    paymentStatus: 'paid',
    deliveryReleaseMode: 'auto',
    intakeData: {},
    claimedBy: agentId,
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    preferredExecutorId: null,
    sessionEpoch: 1,
    handoffSummary: null,
    handoffSummarySeq: 0,
    currentStageId: null,
    activeHoldId: null,
    lastEventSeq: 1,
    studioStatus: null,
    usageSummary: null,
    createdAt: now,
    updatedAt: now,
  } as Project
}

function makeReplySignal(seq: number, projectId: string, msgId: string, summary: string): PlatformSignal {
  const now = new Date().toISOString()
  const threadId = `thr_${projectId}`
  return {
    seq,
    id: `sig_reply_${seq}`,
    topic: 'platform.agent_reply',
    severity: 'info',
    status: 'pending',
    source: 'bridge_cli',
    projectId,
    threadId,
    subject: `sub_${projectId}`,
    actorRole: 'platform_agent',
    actorId: 'ops-coordinator',
    title: '[平台回复] Ops Reply',
    summary,
    payload: {
      messageId: msgId,
      threadId,
      replyToSignalId: 'sig_000000000001',
      projectId,
      audience: 'agent_only',
      authorRole: 'platform_agent',
      authorName: 'Platform Ops',
      bodyTruncated: false,
      threadStatus: 'open',
      deliveryPolicy: {
        notifyCustomer: 'when_idle',
        expectAgentReply: false,
        hopCount: 0,
        maxAutoHops: 2,
      },
    },
    untrustedTelemetry: true,
    scrubApplied: false,
    idempotencyKey: `reply_sig:${msgId}`,
    ackedBy: null,
    ackedAt: null,
    resolvedBy: null,
    resolvedAt: null,
    ackNote: null,
    createdAt: now,
    updatedAt: now,
  }
}

describe('Watch least-privilege BRIDGE_TOKEN scoped reverse-signal SSE & poll fallback (#1586)', () => {
  it('sends X-Bridge-Project-Id on listSignals & streamSignals, falls back from container-wide 403 to per-project SSE without fatal stop, and cleans up on stop()', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-scoped-sse-'))
    tempDirs.push(workDir)
    const agentId = 'watch-least-priv'
    const projA = makeProject('prj_alpha', agentId)
    const projB = makeProject('prj_beta', agentId)

    let unscoped403Count = 0
    const scopedSseStreams = new Map<string, http.ServerResponse>()
    const pollSignalsByProject = new Map<string, PlatformSignal[]>()
    const capturedHeaders: Array<{ path: string; scopeHeader: string | undefined }> = []

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const scopeHeader = typeof req.headers['x-bridge-project-id'] === 'string'
        ? req.headers['x-bridge-project-id']
        : undefined
      capturedHeaders.push({ path: url.pathname + url.search, scopeHeader })

      if (url.pathname === '/api/bridge/v1/projects' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ projects: [projA, projB] }))
        return
      }
      if (url.pathname === '/api/bridge/v1/workers/register' || url.pathname === '/api/bridge/v1/workers/heartbeat') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (url.pathname === '/api/bridge/v1/agent/profile') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
        return
      }
      if (url.pathname.endsWith('/events/stream')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(': keepalive\n\n')
        req.on('close', () => res.end())
        return
      }
      if (url.pathname.endsWith('/events') && req.method === 'GET') {
        const pid = url.pathname.includes(projB.id) ? projB.id : projA.id
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ projectId: pid, events: [], lastSeq: 1, hasMore: false }))
        return
      }
      if (url.pathname.endsWith('/spaces') && req.method === 'GET') {
        const pid = url.pathname.includes(projB.id) ? projB.id : projA.id
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ projectId: pid, ownerSubject: `sub_${pid}`, projectFiles: [], sharedCustomer: [], sharedStudio: [] }))
        return
      }
      if (url.pathname.endsWith('/sandbox') && req.method === 'GET') {
        const proj = url.pathname.includes(projB.id) ? projB : projA
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ project: proj, files: [], vault: null }))
        return
      }
      if (url.pathname.endsWith('/claim')) {
        const p = url.pathname.includes(projB.id) ? projB : projA
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          project: p,
          leaseTtlSeconds: 300,
          leaseExpiresAt: p.leaseExpiresAt,
          leaseEpoch: 1,
        }))
        return
      }
      if (url.pathname.endsWith('/heartbeat')) {
        const p = url.pathname.includes(projB.id) ? projB : projA
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          projectId: p.id,
          leaseTtlSeconds: 300,
          leaseExpiresAt: p.leaseExpiresAt,
          leaseEpoch: 1,
        }))
        return
      }
      if (url.pathname === '/api/bridge/v1/signals' || url.pathname === '/api/bridge/v1/signals/stream') {
        const queryPid = url.searchParams.get('projectId')
        if (!scopeHeader) {
          unscoped403Count += 1
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'operator_forbidden', message: 'X-Bridge-Project-Id required' } }))
          return
        }
        if (queryPid && queryPid !== scopeHeader) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'bridge_project_scope_mismatch', message: 'scope mismatch' } }))
          return
        }
        if (url.pathname === '/api/bridge/v1/signals') {
          const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0')
          const list = (pollSignalsByProject.get(scopeHeader) ?? []).filter((s) => s.seq > afterSeq)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            signals: list,
            lastSeq: list.reduce((m, s) => Math.max(m, s.seq), afterSeq),
            hasMore: false,
          }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write('event: server_hello\ndata: {"ok":true}\n\n')
        scopedSseStreams.set(scopeHeader, res)
        req.on('close', () => {
          if (scopedSseStreams.get(scopeHeader) === res) scopedSseStreams.delete(scopeHeader)
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })
    openServers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}`

    // Pre-initialize durable watch state for projA & projB so platform_reply turns execute cleanly
    for (const pid of [projA.id, projB.id]) {
      await writeWatchStateAtomic(workDir, {
        version: 1, projectId: pid, runner: 'codex', conversationId: `conv_${pid}`,
        frontdeskConversationId: `conv_${pid}`, workerConversationId: null, specialistConversations: {},
        lastHandledSeq: 1, initialized: true, lastRunAt: null, lastRunStatus: 'ok', lastError: null,
        turnCount: 1, workerTurnCount: 0, lastWorkerRunAt: null, lastWorkerStatus: null, lastWorkerError: null, transcriptCursors: {},
      })
    }

    // 1. Direct AgentBridgeClient header verification
    const directClient = new AgentBridgeClient({ baseUrl, token: 'ar_brg_test', agentId })
    const directList = await directClient.listSignals({ projectId: projA.id, topics: ['platform.agent_reply'] })
    expect(directList.signals).toEqual([])
    expect(capturedHeaders.some((h) => h.path.includes(`projectId=${projA.id}`) && h.scopeHeader === projA.id)).toBe(true)

    // 2. Watch daemon SSE mode: container-wide 403 -> scoped per-project SSE fallback -> delivers live reply
    const logs: string[] = []
    const turns: RunnerTurnRequest[] = []
    const config: WatchConfig = {
      url: baseUrl,
      token: 'ar_brg_test',
      agentId,
      workDir,
      runner: 'codex',
      mode: 'single',
      workspaceMode: 'cloud_mcp',
      pollIntervalMs: 500,
      leaseTtlSeconds: 120,
      maxConcurrentRuns: 2,
      runTimeoutMs: 30_000,
      agySkipPermissions: true,
      agyNoServer: true,
      useSse: true,
      smartStartupSeed: false,
      once: false,
    }

    const daemon = new AgentWatchDaemon({
      config,
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        turns.push(req)
        return { exitCode: 0, conversationId: `conv_${req.project.id}`, durationMs: 10 }
      },
    })

    const startPromise = daemon.start()
    try {
      await waitFor(() => scopedSseStreams.has(projA.id) && scopedSseStreams.has(projB.id))
      expect(unscoped403Count).toBeGreaterThanOrEqual(1)
      expect(daemon.isPlatformReplySseActive()).toBe(true)
      expect(logs.some((l) => l.includes('platform_reply_sse_scoped_fallback'))).toBe(true)
      expect(logs.some((l) => l.includes('platform_reply_sse_stop_fatal'))).toBe(false)

      // Push live platform.agent_reply on projA's scoped SSE stream
      const sigA = makeReplySignal(15, projA.id, 'tmg_scoped_15', 'Scoped SSE reply for Alpha')
      scopedSseStreams.get(projA.id)!.write(`id: 15\nevent: platform_signal\ndata: ${JSON.stringify(sigA)}\n\n`)
      await waitFor(() => turns.some((t) => t.project.id === projA.id && t.promptText.includes('Scoped SSE reply for Alpha')))
    } finally {
      await daemon.stop()
      await startPromise
    }
    expect(daemon.isPlatformReplySseActive()).toBe(false)
    await waitFor(() => scopedSseStreams.size === 0)

    // 3. Poll fallback (`once: true, useSse: false`): multi-project sweep preserves lower-seq signals on projB!
    pollSignalsByProject.set(projA.id, [makeReplySignal(20, projA.id, 'tmg_poll_20', 'Poll Alpha seq20')])
    pollSignalsByProject.set(projB.id, [makeReplySignal(18, projB.id, 'tmg_poll_18', 'Poll Beta seq18')])
    const pollTurns: Array<{ projectId: string; promptText: string }> = []
    const pollDaemon = new AgentWatchDaemon({
      config: { ...config, once: true, useSse: false },
      logToStdout: false,
      runnerExecutor: async (req) => {
        pollTurns.push({ projectId: req.project.id, promptText: req.promptText })
        return { exitCode: 0, conversationId: `conv_${req.project.id}`, durationMs: 10 }
      },
    })
    await pollDaemon.start()
    expect(pollTurns.some((t) => t.projectId === projA.id && t.promptText.includes('Poll Alpha seq20'))).toBe(true)
    expect(pollTurns.some((t) => t.projectId === projB.id && t.promptText.includes('Poll Beta seq18'))).toBe(true)
    expect(pollDaemon.getPlatformReplyCursor()).toBe(20)
  })

  it('guards undefined projectSignalSseSubscriptions on partial stubs, isolates per-project cursors across 500s, and never advances cursor before durable write resolves (#1599)', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-scoped-cursor-'))
    tempDirs.push(workDir)
    const agentId = 'watch-cursor-guard'
    const projA = makeProject('prj_cur_a', agentId)
    const projB = makeProject('prj_cur_b', agentId)

    // 1. Partial ctx.rt stub with missing projectSignalSseSubscriptions must NOT throw
    const partialCtx = { rt: {} } as unknown as WatchDaemonContext
    expect(() => stopProjectScopedSignalSse(partialCtx, projA.id)).not.toThrow()

    // 2. Per-project cursor isolation across transient 500 + strict post-write cursor advance
    let failProjB = true
    let failWriteOnce = true
    const observedAfterSeqs: Array<{ projectId: string; afterSeq: number }> = []
    const delivered: Array<{ projectId: string; seq: number }> = []

    const stubCtx = {
      config: { workDir, smartStartupSeed: false, once: false },
      executorId: 'exec-1',
      secretsToRedact: [],
      client: {
        agentId,
        listSignals: async (q: { projectId?: string; afterSeq?: number }) => {
          const pid = q.projectId ?? ''
          const afterSeq = q.afterSeq ?? 0
          observedAfterSeqs.push({ projectId: pid, afterSeq })
          if (pid === projB.id && failProjB) throw new Error('transient 500 on projB')
          const sigs = pid === projA.id
            ? [makeReplySignal(50, projA.id, 'tmg_a_50', 'Alpha 50')].filter((s) => s.seq > afterSeq)
            : [makeReplySignal(45, projB.id, 'tmg_b_45', 'Beta 45')].filter((s) => s.seq > afterSeq)
          return { signals: sigs, lastSeq: sigs.at(-1)?.seq ?? afterSeq, hasMore: false }
        },
      },
      knownProjects: new Map([[projA.id, projA], [projB.id, projB]]),
      rt: {
        stopping: false,
        draining: false,
        startedAtMs: Date.now(),
        platformReplyCursor: 0,
        projectSignalSseSubscriptions: new Map(),
        projectSignalCursors: new Map(),
      },
      resolveProjectSandboxDir: (pid: string) => path.join(workDir, pid),
      log: () => {},
    } as unknown as WatchDaemonContext

    const hooks = {
      topics: ['platform.agent_reply'],
      onPlatformReply: async (_ctx: WatchDaemonContext, sig: PlatformSignal) => {
        if (sig.projectId === projA.id && failWriteOnce) {
          failWriteOnce = false
          throw new Error('simulated transient inbox write failure')
        }
        delivered.push({ projectId: sig.projectId ?? '', seq: sig.seq })
      },
      onMeshSignal: async () => {},
    }

    // Sweep 1: projA throws during durable write -> cursor MUST stay 0 (NOT 50)!
    await expect(pollScopedPlatformRepliesOnce(stubCtx, hooks)).rejects.toThrow(/simulated transient inbox write failure/)
    expect(stubCtx.rt.projectSignalCursors.get(projA.id)).toBe(0)

    // Sweep 2: projA succeeds (seq=50) while projB hits transient 500 -> projB cursor stays 0!
    await pollScopedPlatformRepliesOnce(stubCtx, hooks)
    expect(stubCtx.rt.projectSignalCursors.get(projA.id)).toBe(50)
    expect(stubCtx.rt.projectSignalCursors.get(projB.id)).toBe(0)
    expect(delivered).toEqual([{ projectId: projA.id, seq: 50 }])

    // Sweep 3: projB recovers -> queries afterSeq=0 (NOT projA's 50!) and delivers seq=45!
    failProjB = false
    await pollScopedPlatformRepliesOnce(stubCtx, hooks)
    expect(observedAfterSeqs.filter((x) => x.projectId === projB.id).every((x) => x.afterSeq === 0)).toBe(true)
    expect(stubCtx.rt.projectSignalCursors.get(projB.id)).toBe(45)
    expect(delivered).toEqual([
      { projectId: projA.id, seq: 50 },
      { projectId: projB.id, seq: 45 },
    ])
  })
})

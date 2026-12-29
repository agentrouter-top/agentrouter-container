import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  HandoffContextResponse,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import {
  AgentWatchDaemon,
  analyzeCustomerBatchSlashIsolation,
  buildFrontdeskPrompt,
  buildLowRatingFollowupMessage,
  parseWatchLeadingSlashCommand,
  readWatchState,
  sanitizeCustomerBodyForWatchPrompt,
  WATCH_BLOCKED_SLASH_REPLY,
  WATCH_CLEAR_CONFIRMATION_REPLY,
  WATCH_COMPACT_CONFIRMATION_REPLY,
  type RunnerTurnRequest,
  type WatchConfig,
} from '../src/watch.ts'

function makeWatchConfig(
  overrides: Partial<WatchConfig> & { url: string; workDir: string; agentId: string },
): WatchConfig {
  return {
    token: 'ar_brg_slash_isolation_token',
    runner: 'codex',
    mode: 'dual',
    workspaceMode: 'cloud_mcp',
    pollIntervalMs: 250,
    leaseTtlSeconds: 120,
    once: false,
    maxConcurrentRuns: 2,
    runTimeoutMs: 15_000,
    agySkipPermissions: true,
    agyNoServer: false,
    useSse: false,
    smartStartupSeed: true,
    ...overrides,
  }
}

interface SimServer {
  baseUrl: string
  project: Project
  events: ProjectEvent[]
  handoffUpdates: Array<{ handoffSummary: string; handoffSummarySeq: number }>
  addCustomerMessage: (body: string, meta?: Record<string, unknown>) => ProjectEvent
  addSignalEvent: (eventType: string, payload: Record<string, unknown>) => ProjectEvent
  close: () => Promise<void>
}

async function startSimulatedServer(options?: {
  deliveryReleaseMode?: 'auto' | 'manual_release'
}): Promise<SimServer> {
  const nowIso = new Date().toISOString()
  let seq = 0
  const events: ProjectEvent[] = []
  const handoffUpdates: SimServer['handoffUpdates'] = []

  const project: Project = {
    id: 'prj_slash_sim',
    containerId: 'bid-delivery-v1',
    subject: 'cust_slash_1',
    title: 'Slash Isolation Tender Project',
    kind: 'space',
    status: 'in_progress',
    workflowMode: 'direct',
    deliveryReleaseMode: options?.deliveryReleaseMode ?? 'auto',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: null,
    currentStageId: 'drafting',
    intakeData: { scope: '50-page SLA tender' },
    mountedVaultProfileId: null,
    claimedBy: null,
    leaseExpiresAt: null,
    preferredExecutorId: null,
    lastExecutorSeenAt: null,
    handoffSummary: 'Prior summary: SLA P1 <= 15m agreed with customer.',
    handoffSummarySeq: 0,
    sessionEpoch: 1,
    activeHoldId: null,
    lastEventSeq: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  }

  const addCustomerMessage = (body: string, meta?: Record<string, unknown>): ProjectEvent => {
    seq += 1
    const evt: ProjectEvent = {
      seq,
      id: `evt_${seq}`,
      projectId: project.id,
      actor: { role: 'customer', id: project.subject, name: 'Customer' },
      createdAt: new Date().toISOString(),
      payload: {
        kind: 'text',
        body,
        format: 'plain',
        attachments: [],
        ...(meta ? { meta } : {}),
      },
    }
    events.push(evt)
    project.lastEventSeq = seq
    return evt
  }

  const addSignalEvent = (eventType: string, payload: Record<string, unknown>): ProjectEvent => {
    seq += 1
    const occurredAt = new Date().toISOString()
    const evt: ProjectEvent = {
      seq,
      id: `evt_${seq}`,
      projectId: project.id,
      actor: { role: 'system', id: 'signal_bus', name: 'Signal Bus' },
      createdAt: occurredAt,
      payload: {
        kind: 'signal_received',
        eventId: `sigevt_${seq}`,
        source: 'rating_inline',
        eventType,
        severity: 'warn',
        subject: project.subject,
        dedupeKey: `sig_${seq}`,
        traceId: `tr_${seq}`,
        caseId: `case_${seq}`,
        coalesced: false,
        occurrenceCount: 1,
        occurredAt,
        payload,
      },
    }
    events.push(evt)
    project.lastEventSeq = seq
    return evt
  }

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  }

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const json = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(json),
    })
    res.end(json)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && pathname === '/api/bridge/v1/definition') {
      send(res, 404, { error: { code: 'not_found', message: 'not found' } })
      return
    }
    if (method === 'GET' && pathname === '/api/bridge/v1/agent-profile') {
      send(res, 404, { error: { code: 'not_found', message: 'not found' } })
      return
    }
    if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
      send(res, 200, { projects: [project] })
      return
    }
    if (method === 'GET' && pathname === `/api/bridge/v1/projects/${project.id}/spaces`) {
      send(res, 200, {
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [
          {
            id: 'fil_spec_1',
            projectId: project.id,
            subject: project.subject,
            area: 'deliverables',
            path: 'v1/技术方案.md',
            filename: '技术方案.md',
            mimeType: 'text/markdown; charset=utf-8',
            bytes: 12_400,
            sha256: 'a'.repeat(64),
            version: 'v1.0',
            uploadedBy: 'agent',
            createdAt: nowIso,
          },
        ],
      })
      return
    }
    if (method === 'GET' && pathname === `/api/bridge/v1/projects/${project.id}/events`) {
      const afterSeq = Number(url.searchParams.get('afterSeq') ?? '0')
      const filtered = events.filter((e) => e.seq > afterSeq)
      send(res, 200, {
        projectId: project.id,
        events: filtered,
        lastSeq: project.lastEventSeq,
        hasMore: false,
      })
      return
    }
    if (method === 'GET' && pathname === `/api/bridge/v1/projects/${project.id}/files`) {
      send(res, 200, { files: [] })
      return
    }
    if (method === 'GET' && pathname === `/api/bridge/v1/projects/${project.id}/vault`) {
      send(res, 200, { profile: null, items: [] })
      return
    }
    if (method === 'GET' && pathname === `/api/bridge/v1/projects/${project.id}/shared-files`) {
      send(res, 200, { files: [] })
      return
    }
    if (method === 'POST' && pathname === `/api/bridge/v1/projects/${project.id}/claim`) {
      project.claimedBy = String(req.headers['x-agent-id'] ?? 'watch-test')
      project.leaseExpiresAt = new Date(Date.now() + 120_000).toISOString()
      send(res, 200, {
        project,
        leaseTtlSeconds: 120,
        leaseExpiresAt: project.leaseExpiresAt,
      })
      return
    }
    if (method === 'POST' && pathname === `/api/bridge/v1/projects/${project.id}/heartbeat`) {
      send(res, 200, {
        projectId: project.id,
        agentId: String(req.headers['x-agent-id'] ?? 'watch-test'),
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      })
      return
    }
    if (method === 'POST' && pathname === `/api/bridge/v1/projects/${project.id}/release`) {
      project.claimedBy = null
      send(res, 200, { project, releasedBy: String(req.headers['x-agent-id'] ?? 'watch-test') })
      return
    }
    if (method === 'GET' && pathname === `/api/bridge/v1/projects/${project.id}/handoff-context`) {
      const ctx: HandoffContextResponse = {
        projectId: project.id,
        sessionEpoch: project.sessionEpoch ?? 1,
        preferredExecutorId: project.preferredExecutorId ?? null,
        handoffSummary: project.handoffSummary ?? null,
        handoffSummarySeq: project.handoffSummarySeq ?? 0,
        recentTurns: events
          .filter((e) => e.payload.kind === 'text')
          .slice(-6)
          .map((e) => ({
            seq: e.seq,
            role: e.actor.role === 'customer' ? 'customer' : 'assistant',
            kind: 'text',
            createdAt: e.createdAt,
            summary: e.payload.kind === 'text' ? e.payload.body : '',
          })),
        spaceManifest: [
          {
            fileId: 'fil_spec_1',
            area: 'deliverables',
            path: 'v1/技术方案.md',
            filename: '技术方案.md',
            bytes: 12_400,
            version: 'v1.0',
          },
        ],
        unresolvedAnnotations: [],
      }
      send(res, 200, ctx)
      return
    }
    if (method === 'POST' && pathname === `/api/bridge/v1/projects/${project.id}/handoff-summary`) {
      const body = await readJson(req)
      const summary = String(body.handoffSummary ?? '')
      const summarySeq = Number(body.handoffSummarySeq ?? 0)
      project.handoffSummary = summary
      project.handoffSummarySeq = summarySeq
      handoffUpdates.push({ handoffSummary: summary, handoffSummarySeq: summarySeq })
      send(res, 200, {
        projectId: project.id,
        sessionEpoch: project.sessionEpoch ?? 1,
        handoffSummary: summary,
        handoffSummarySeq: summarySeq,
        updated: true,
      })
      return
    }
    if (method === 'POST' && pathname === `/api/bridge/v1/projects/${project.id}/events`) {
      const body = await readJson(req)
      seq += 1
      const evt: ProjectEvent = {
        seq,
        id: `evt_${seq}`,
        projectId: project.id,
        actor: { role: 'agent', id: String(req.headers['x-agent-id'] ?? 'watch-test'), name: 'Coordinator' },
        createdAt: new Date().toISOString(),
        payload: body.payload as ProjectEvent['payload'],
      }
      events.push(evt)
      project.lastEventSeq = seq
      send(res, 201, { event: evt, deduplicated: false })
      return
    }
    if (method === 'POST' && pathname === `/api/bridge/v1/projects/${project.id}/usage`) {
      send(res, 200, { project, recorded: true, deduplicated: false })
      return
    }

    send(res, 404, { error: { code: 'not_found', message: `Unhandled ${method} ${pathname}` } })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    project,
    events,
    handoffUpdates,
    addCustomerMessage,
    addSignalEvent,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Layer 3 Watch CLI Slash Command Isolation, /clear, /compact & Low-Rating Follow-Up', () => {
  const dirs: string[] = []
  const servers: SimServer[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close()
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('strictly blocks unknown /xxx tokens, preserves Unix paths, and translates /swarm /plan /review /brief into natural-language directives', () => {
    // Disallowed CLI commands blocked
    for (const cmd of ['/model', '/settings', '/mcp', '/skills', '/hooks', '/exit', '/login', '/feedback']) {
      const parsed = parseWatchLeadingSlashCommand(`${cmd} foo`)
      expect(parsed?.kind).toBe('blocked')
      const sanitized = sanitizeCustomerBodyForWatchPrompt(`${cmd} foo`)
      expect(sanitized).not.toContain(cmd)
      expect(sanitized).toContain('已拦截受限系统指令')
    }

    // Unix paths are NOT falsely classified as CLI commands
    expect(parseWatchLeadingSlashCommand('/usr/local/bin/check.sh')).toBeNull()
    expect(sanitizeCustomerBodyForWatchPrompt('/usr/local/bin/check.sh')).toBe('/usr/local/bin/check.sh')

    // All 4 directive commands translate into structured natural-language prompt directives with raw `/cmd` stripped
    const directives: Array<['swarm' | 'plan' | 'review' | 'brief', string]> = [
      ['swarm', 'Multi-Role Parallel Collaboration'],
      ['plan', 'Plan-First / Read-Only Outline Mode'],
      ['review', 'Independent Compliance & Quality Review'],
      ['brief', 'Project Briefing Refresh'],
    ]
    for (const [cmd, expectedHeading] of directives) {
      const evt: ProjectEvent = {
        seq: 10,
        id: 'evt_10',
        projectId: 'prj_x',
        actor: { role: 'customer', id: 'u1', name: 'Customer' },
        createdAt: new Date().toISOString(),
        payload: {
          kind: 'text',
          body: `/${cmd} 请重点核查第 4 章 SLA`,
          format: 'plain',
          attachments: [],
          meta: { slashCommand: cmd },
        },
      }
      const prompt = buildFrontdeskPrompt({
        container: null,
        project: {
          id: 'prj_x',
          containerId: 'bid-delivery-v1',
          subject: 'u1',
          title: 'Test Project',
          kind: 'space',
          status: 'in_progress',
          workflowMode: 'direct',
          paymentStatus: 'waived',
          uploadUnlocked: true,
          studioStatus: null,
          usageSummary: null,
          currentStageId: 'drafting',
          intakeData: {},
          mountedVaultProfileId: null,
          claimedBy: null,
          leaseExpiresAt: null,
          activeHoldId: null,
          lastEventSeq: 10,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        sandboxDir: '/tmp/sbx',
        syncResult: {
          projectId: 'prj_x',
          sandboxDir: '/tmp/sbx',
          projectMetadataPath: '/tmp/sbx/project.json',
          vaultProfilePath: null,
          vaultItemsPath: null,
          downloaded: [],
          skipped: [],
          sharedStudioCount: 0,
          sharedCustomerCount: 0,
          sharedFiles: [],
          sharedDownloaded: [],
          sharedSkipped: [],
          prunedSharedFiles: [],
          vaultItemsCount: 0,
          lastEventSeq: 10,
          cloudMode: true,
        },
        reason: 'customer_events',
        newCustomerEvents: [evt],
        conversationId: null,
        priorHandledSeq: 9,
        studioStatus: {
          state: 'idle',
          currentTaskType: null,
          currentTaskSummary: null,
          startedAt: null,
          lastCompletedSummary: null,
          lastCompletedAt: null,
          lastStatus: null,
          lastError: null,
          workerTurnCount: 0,
          queuedDispatch: false,
          updatedAt: new Date().toISOString(),
        },
        workerRunningNow: false,
        customInstructions: null,
      })

      expect(prompt).toContain(expectedHeading)
      expect(prompt).toContain('请重点核查第 4 章 SLA')
      expect(prompt).not.toContain(`\n  /${cmd} `)
    }

    // Spoofed `meta.slashCommand` rejected cleanly
    const spoofedEvt: ProjectEvent = {
      seq: 11,
      id: 'evt_11',
      projectId: 'prj_x',
      actor: { role: 'customer', id: 'u1' },
      createdAt: new Date().toISOString(),
      payload: {
        kind: 'text',
        body: '/model gpt-5',
        format: 'plain',
        attachments: [],
        meta: { slashCommand: 'plan' },
      },
    }
    const analysis = analyzeCustomerBatchSlashIsolation([spoofedEvt])
    expect(analysis.allEventsBlocked).toBe(true)
    expect(analysis.blockedCommands).toEqual(['/model'])
  })

  it('Watch Layer 3 blocks disallowed /model without invoking runner, executes real /clear & /compact preserving ALL files & history, and handles low-rating gentle follow-up', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-slash-'))
    dirs.push(workDir)
    const sim = await startSimulatedServer()
    servers.push(sim)

    // Create a workspace file to verify /clear & /compact NEVER delete workspace files!
    const sandboxDir = getProjectSandboxDir(workDir, sim.project.id)
    const { mkdir } = await import('node:fs/promises')
    await mkdir(sandboxDir, { recursive: true })
    const keptFile = path.join(sandboxDir, 'important-draft.md')
    await writeFile(keptFile, '# Precious User Draft\nKeep intact!\n', 'utf8')

    const runnerCalls: Array<{ conversationId: string | null; promptText: string }> = []
    let convCounter = 0

    const cfg = makeWatchConfig({
      url: sim.baseUrl,
      workDir,
      agentId: 'watch-slash-test',
    })
    const daemon = new AgentWatchDaemon({
      config: cfg,
      logToStdout: false,
      client: new AgentBridgeClient({
        baseUrl: sim.baseUrl,
        token: cfg.token,
        agentId: cfg.agentId,
      }),
      runnerExecutor: async (req: RunnerTurnRequest) => {
        runnerCalls.push({
          conversationId: req.conversationId,
          promptText: req.promptText,
        })
        convCounter += 1
        return {
          exitCode: 0,
          conversationId: req.conversationId ?? `conv_fresh_${convCounter}`,
          durationMs: 25,
          responseText: 'Turn completed cleanly.',
        }
      },
    })

    // Turn 1: Normal customer turn establishes `conv_fresh_1`
    sim.addCustomerMessage('请梳理第 4 章 SLA 指标与违约条款')
    await daemon.pollOnce({ waitForRuns: true })
    expect(runnerCalls).toHaveLength(1)
    expect(runnerCalls[0]!.conversationId).toBeNull()
    const stateAfterTurn1 = await readWatchState(workDir, sim.project.id)
    expect(stateAfterTurn1?.frontdeskConversationId).toBe('conv_fresh_1')

    // Turn 2: Disallowed `/model gpt-5` sneaks past Layer 1/2 -> Layer 3 blocks WITHOUT calling runner!
    sim.addCustomerMessage('/model gpt-5')
    await daemon.pollOnce({ waitForRuns: true })
    expect(runnerCalls).toHaveLength(1) // ZERO runner calls!
    const blockedReply = sim.events.find(
      (e) => e.actor.role === 'agent' && e.payload.kind === 'text' && e.payload.body === WATCH_BLOCKED_SLASH_REPLY,
    )
    expect(blockedReply).toBeTruthy()

    // Turn 3: `/clear` resets frontdeskConversationId to null, posts confirmation, preserves ALL history & files!
    const eventsBeforeClear = sim.events.length
    sim.addCustomerMessage('/clear', { slashCommand: 'clear' })
    await daemon.pollOnce({ waitForRuns: true })
    expect(runnerCalls).toHaveLength(1) // Pure /clear requires 0 wasted LLM calls!
    const stateAfterClear = await readWatchState(workDir, sim.project.id)
    expect(stateAfterClear?.frontdeskConversationId).toBeNull()
    expect(stateAfterClear?.conversationId).toBeNull()
    // ALL history preserved + confirmation note posted!
    expect(sim.events.length).toBeGreaterThan(eventsBeforeClear)
    expect(
      sim.events.some(
        (e) =>
          e.actor.role === 'agent' &&
          e.payload.kind === 'text' &&
          e.payload.body === WATCH_CLEAR_CONFIRMATION_REPLY,
      ),
    ).toBe(true)
    // Workspace file 100% preserved!
    expect(await readFile(keptFile, 'utf8')).toContain('Precious User Draft')

    // Turn 4: Next normal turn starts brand-new `conv_fresh_2`!
    sim.addCustomerMessage('现在开始新的报价核算主题')
    await daemon.pollOnce({ waitForRuns: true })
    expect(runnerCalls).toHaveLength(2)
    expect(runnerCalls[1]!.conversationId).toBeNull()
    const stateAfterTurn4 = await readWatchState(workDir, sim.project.id)
    expect(stateAfterTurn4?.frontdeskConversationId).toBe('conv_fresh_2')

    // Turn 5: `/compact` summarizes active project context into compact handoff memory,
    // starts a fresh `conv_fresh_3` (`!== conv_fresh_2`) seeded with that summary, confirms completion,
    // and preserves ALL files & UI chat history!
    const eventsBeforeCompact = sim.events.length
    sim.addCustomerMessage('/compact 保留 SLA 和报价关键结论', { slashCommand: 'compact' })
    await daemon.pollOnce({ waitForRuns: true })

    expect(runnerCalls).toHaveLength(3)
    // Started a FRESH conversation (conversationId === null passed into runner, NOT old `conv_fresh_2`)!
    expect(runnerCalls[2]!.conversationId).toBeNull()
    expect(runnerCalls[2]!.promptText).toContain('Compacted Context Memory')
    expect(runnerCalls[2]!.promptText).toContain('保留 SLA 和报价关键结论')
    expect(runnerCalls[2]!.promptText).toContain('技术方案.md')
    expect(sim.handoffUpdates.some((u) => u.handoffSummary.includes('Compacted Context Memory'))).toBe(true)

    const stateAfterCompact = await readWatchState(workDir, sim.project.id)
    expect(stateAfterCompact?.frontdeskConversationId).toBe('conv_fresh_3')
    expect(stateAfterCompact?.frontdeskConversationId).not.toBe('conv_fresh_2')
    // Confirmation posted & ALL history + files preserved!
    expect(sim.events.length).toBeGreaterThan(eventsBeforeCompact)
    expect(
      sim.events.some(
        (e) =>
          e.actor.role === 'agent' &&
          e.payload.kind === 'text' &&
          e.payload.body === WATCH_COMPACT_CONFIRMATION_REPLY,
      ),
    ).toBe(true)
    expect(await readFile(keptFile, 'utf8')).toContain('Precious User Draft')

    // Turn 6: Low-rating signal (`rating: 2`) triggers gentle follow-up once without invoking runner!
    sim.addSignalEvent('feedback.rating_low', {
      source: 'rating_inline',
      rating: 2,
      feedbackId: 'fbk_low_2',
    })
    await daemon.pollOnce({ waitForRuns: true })
    expect(runnerCalls).toHaveLength(3) // ZERO extra LLM turns!
    expect(
      sim.events.some(
        (e) =>
          e.actor.role === 'agent' &&
          e.payload.kind === 'text' &&
          e.payload.body === buildLowRatingFollowupMessage(2),
      ),
    ).toBe(true)

    await daemon.stop()
  })
})

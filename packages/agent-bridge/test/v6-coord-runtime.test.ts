import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveCliStreamProfile, type PostAgentEventInput, type Project, type ProjectEvent } from '@agentrouter-top/container-protocol'
import { parseCliArgs } from '../src/cli.ts'
import type { AgentBridgeClient } from '../src/client.ts'
import { TurnEdgeBudget, filterOutboundTurnEvent } from '../src/edge-filter.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import {
  AgentWatchDaemon,
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_FRONTDESK_IDLE_STALL_MS,
  DEFAULT_WORKER_AGY_MODEL,
  buildFrontdeskPrompt,
  isLegacyFrontdeskProfileModel,
  resolveWatchLaneModel,
  type PromptSyncResult,
  type RunnerTurnRequest,
  type StudioStatusFile,
  type WatchConfig,
} from '../src/watch.ts'
import { formatEventForPrompt } from '../src/watch/prompt-safety.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function makeProject(overrides: Partial<Project> = {}): Project {
  const ts = '2026-12-30T08:00:00.000Z'
  return {
    id: 'prj_v6_coord_01',
    containerId: 'generic-workspace-v1',
    subject: 'sub_customer_01',
    title: 'V6 Coordinator Runtime Test',
    kind: 'space',
    status: 'in_progress',
    workflowMode: 'direct',
    collaborationMode: 'autonomous',
    paymentStatus: 'paid',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: null,
    currentStageId: 'drafting',
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: 'watch-v6',
    leaseExpiresAt: null,
    activeHoldId: null,
    lastEventSeq: 14,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  }
}

function makeIdleStudioStatus(): StudioStatusFile {
  return {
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
    updatedAt: '2026-12-30T08:00:00.000Z',
  }
}

function makeSyncResult(sandboxDir = '/tmp/ar-v6-test'): PromptSyncResult {
  return {
    projectId: 'prj_v6_coord_01',
    sandboxDir,
    lastEventSeq: 14,
    projectMetadataPath: path.join(sandboxDir, 'project.json'),
    vaultProfilePath: null,
    vaultItemsPath: null,
    downloaded: [],
    skipped: [],
    vaultItemsCount: 0,
    cloudMode: true,
  }
}

function makeCustomerEvent(seq: number, body: string, extra: Partial<Extract<ProjectEvent['payload'], { kind: 'text' }>> = {}): ProjectEvent {
  return {
    seq,
    id: `evt_${seq}`,
    projectId: 'prj_v6_coord_01',
    actor: { role: 'customer', id: 'sub_customer_01' },
    createdAt: '2026-12-30T08:01:00.000Z',
    payload: {
      kind: 'text',
      body,
      format: 'markdown',
      attachments: [],
      ...extra,
    },
  }
}

describe('V6 Coordinator Runtime: Frontdesk decoupling, quote-reply & fileReceipts', () => {
  it('defaults Frontdesk to fast Gemini Helium (High) and tightens idle stall watchdog to 90s', () => {
    expect(DEFAULT_FRONTDESK_AGY_MODEL).toBe('Gemini Helium (High)')
    expect(DEFAULT_WORKER_AGY_MODEL).toBe('Gemini Neon (High)')
    expect(DEFAULT_FRONTDESK_IDLE_STALL_MS).toBe(90_000)

    const parsed = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://container.example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_v6_default',
      AR_WATCH_MODEL: 'Gemini Neon (High)',
    })
    expect(parsed.mode).toBe('watch')
    if (parsed.mode === 'watch') {
      // Setting general AR_WATCH_MODEL must NOT silently overwrite agy Frontdesk onto slow Neon!
      expect(parsed.config.frontdeskModel).toBe('Gemini Helium (High)')
      expect(parsed.config.workerModel).toBe('Gemini Neon (High)')
      expect(parsed.config.explicitOverrides?.frontdeskModel).toBe(false)
      expect(parsed.config.frontdeskIdleStallMs).toBe(90_000)
    }

    const envIdleOverride = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://container.example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_v6_idle',
      AR_WATCH_FRONTDESK_IDLE_STALL_MS: '60000',
      AR_WATCH_FRONTDESK_MODEL: 'Gemini Hydrogen (High)',
    })
    expect(envIdleOverride.mode).toBe('watch')
    if (envIdleOverride.mode === 'watch') {
      expect(envIdleOverride.config.frontdeskIdleStallMs).toBe(60_000)
      expect(envIdleOverride.config.frontdeskModel).toBe('Gemini Hydrogen (High)')
      expect(envIdleOverride.config.explicitOverrides?.frontdeskModel).toBe(true)
    }
  })

  it('ignores legacy Gemini Helium (Low) server profile defaults while honoring explicit non-legacy profile or env overrides', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v6-profile-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    expect(isLegacyFrontdeskProfileModel('Gemini Helium (Low)', 'agy')).toBe(true)
    expect(isLegacyFrontdeskProfileModel('gemini-helium-low', 'agy')).toBe(true)
    expect(isLegacyFrontdeskProfileModel('Gemini Helium (High)', 'agy')).toBe(false)
    expect(isLegacyFrontdeskProfileModel('Gemini Helium (Low)', 'codex')).toBe(false)

    // 1. Legacy server profile returning Gemini Helium (Low) does NOT downgrade Frontdesk from Gemini Helium (High)
    const legacyParsed = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://container.example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_v6_legacy_prof',
      AR_WORK_DIR: workDir,
    })
    expect(legacyParsed.mode).toBe('watch')
    if (legacyParsed.mode === 'watch') {
      const daemon = new AgentWatchDaemon({
        config: legacyParsed.config,
        client: {
          agentId: 'watch-v6',
          getAgentProfile: async () => ({
            recipe: 'generic-v1',
            executionMode: 'local_bridge',
            isolationProfileId: null,
            bundleRef: null,
            bundleVersion: null,
            checksum: null,
            defaultRunner: 'agy',
            frontdeskModel: 'Gemini Helium (Low)',
            workerModel: null,
            maxConcurrentSpecialists: null,
            instructionsMarkdown: null,
            updatedAt: new Date().toISOString(),
          }),
        } as unknown as AgentBridgeClient,
        logToStdout: false,
      })
      await daemon.ensureAgentProfileSynced()
      expect(daemon.getEffectiveProfileSettings().frontdeskModel).toBe('Gemini Helium (High)')
    }

    // 2. Explicit AR_WATCH_FRONTDESK_MODEL always wins over any profile override
    const explicitParsed = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://container.example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_v6_explicit_fd',
      AR_WORK_DIR: workDir,
      AR_WATCH_FRONTDESK_MODEL: 'Gemini Helium (High)',
    })
    expect(explicitParsed.mode).toBe('watch')
    if (explicitParsed.mode === 'watch') {
      const daemon = new AgentWatchDaemon({
        config: explicitParsed.config,
        client: {
          agentId: 'watch-v6',
          getAgentProfile: async () => ({
            recipe: 'generic-v1',
            executionMode: 'local_bridge',
            isolationProfileId: null,
            bundleRef: null,
            bundleVersion: null,
            checksum: null,
            defaultRunner: 'agy',
            frontdeskModel: 'Gemini Neon (High)',
            workerModel: null,
            maxConcurrentSpecialists: null,
            instructionsMarkdown: null,
            updatedAt: new Date().toISOString(),
          }),
        } as unknown as AgentBridgeClient,
        logToStdout: false,
      })
      await daemon.ensureAgentProfileSynced()
      expect(daemon.getEffectiveProfileSettings().frontdeskModel).toBe('Gemini Helium (High)')
    }

    const cfg: WatchConfig = {
      url: 'https://container.example.test',
      token: 'ar_brg_v6',
      agentId: 'watch-v6',
      workDir,
      runner: 'agy',
      mode: 'dual',
      pollIntervalMs: 3000,
      leaseTtlSeconds: 300,
      once: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 60_000,
      agySkipPermissions: true,
      agyNoServer: false,
      smartStartupSeed: false,
    }
    const fdReq: RunnerTurnRequest = {
      project: makeProject(),
      sandboxDir: workDir,
      promptFile: path.join(workDir, 'p.md'),
      promptText: 'hi',
      conversationId: null,
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    }
    expect(resolveWatchLaneModel(cfg, fdReq, {})).toBe('Gemini Helium (High)')
  })

  it('keeps Coordinator Handoff Discipline & quote-reply guidance active on BOTH cold and warm Frontdesk turns while staying under 900 chars on warm resume', () => {
    const project = makeProject()
    const syncResult = makeSyncResult()

    const coldPrompt = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent(12, '帮我起草完整架构方案并核对 5 份 PDF')],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(coldPrompt).toContain('**Studio Handoff**')
    expect(coldPrompt).toContain('container_dispatch_specialist')
    expect(coldPrompt).toContain('replyToSeq')
    expect(coldPrompt).toContain('fileReceipts')

    const warmSinglePrompt = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent(13, '顺便把预算表也重算一下')],
      conversationId: 'conv_warm_v6',
      priorHandledSeq: 12,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(warmSinglePrompt).toContain('**Studio Handoff**')
    expect(warmSinglePrompt).toContain('container_dispatch_specialist')
    expect(warmSinglePrompt).toContain('replyToSeq')
    expect(warmSinglePrompt.length).toBeLessThan(900)

    const warmMultiQueuedPrompt = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [
        makeCustomerEvent(14, '交付周期改成 20 天', { replyToSeq: 11, replyToExcerpt: '原计划 30 天' }),
        makeCustomerEvent(15, '另外补充下运维 SLA'),
      ],
      conversationId: 'conv_warm_v6',
      priorHandledSeq: 13,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: true,
      customInstructions: null,
    })
    expect(warmMultiQueuedPrompt).toContain('**Studio Handoff**')
    expect(warmMultiQueuedPrompt).toContain('#14, #15')
    expect(warmMultiQueuedPrompt).toContain('ReplyTo: #11')

    expect(
      formatEventForPrompt(
        makeCustomerEvent(14, '交付周期改成 20 天', { replyToSeq: 11, replyToExcerpt: '原计划 30 天' }),
      ),
    ).toContain('ReplyTo: #11 ("原计划 30 天")')
  })

  it('forwards replyToSeq, replyToExcerpt, and fileReceipts through container_post_message and sanitizes them at edge filter', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v6-tool-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const posted: Array<{ projectId: string; input: PostAgentEventInput }> = []
    const mockClient = {
      postEvent: vi.fn(async (projectId: string, input: PostAgentEventInput) => {
        posted.push({ projectId, input })
        return { event: { seq: 99, id: 'evt_99', projectId, actor: { role: 'agent', id: 'a' }, createdAt: new Date().toISOString(), payload: input.payload }, deduplicated: false }
      }),
    } as unknown as AgentBridgeClient

    const tools = createBridgeTools({
      client: mockClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    const postTool = tools.find((t) => t.name === 'container_post_message')!

    await postTool.execute({
      projectId: 'prj_v6_coord_01',
      body: '已更新预算明细并归档旧稿。',
      replyToSeq: 14,
      replyToExcerpt: '交付周期改成 20 天',
      fileReceipts: [
        { action: 'write', filename: '预算明细.xlsx', section: '总表', fileId: 'fil_budget_1' },
        { action: 'archive', filename: '旧版草稿.docx', fileId: 'fil_old_1' },
      ],
      citations: [
        {
          id: 'cit_budget_1',
          fileId: 'fil_budget_csv',
          filename: '报价明细.csv',
          startLine: 4,
          endLine: 6,
          headerLine: 1,
          label: '报价明细 · 第 4–6 行',
        },
      ],
    })

    expect(posted).toHaveLength(1)
    const payload = posted[0]!.input.payload
    expect(payload.kind).toBe('text')
    if (payload.kind === 'text') {
      expect(payload.replyToSeq).toBe(14)
      expect(payload.replyToExcerpt).toBe('交付周期改成 20 天')
      expect(payload.fileReceipts).toEqual([
        { action: 'write', filename: '预算明细.xlsx', section: '总表', fileId: 'fil_budget_1' },
        { action: 'archive', filename: '旧版草稿.docx', fileId: 'fil_old_1' },
      ])
      expect(payload.citations).toEqual([
        {
          id: 'cit_budget_1',
          fileId: 'fil_budget_csv',
          filename: '报价明细.csv',
          startLine: 4,
          endLine: 6,
          headerLine: 1,
          label: '报价明细 · 第 4–6 行',
        },
      ])
    }

    // Edge filter scrubs secrets & <think> tags from replyToExcerpt, fileReceipts & citations without dropping valid items
    const filtered = filterOutboundTurnEvent(
      {
        payload: {
          kind: 'text',
          body: '回复完成',
          format: 'markdown',
          attachments: [],
          replyToSeq: 14,
          replyToExcerpt: '<think>secret</think>携带令牌 ar_brg_supersecret123 的问题',
          fileReceipts: [
            {
              action: 'read',
              filename: '方案说明.md',
              section: '密钥 sk-1234567890abcdef',
              fileId: 'fil_doc_1',
            },
          ],
          citations: [
            {
              id: 'cit_sec',
              fileId: 'fil_doc_1',
              filename: '方案说明.md',
              startLine: 10,
              endLine: 12,
              excerpt: '<think>raw</think>预算口径 sk-1234567890abcdef',
              label: '方案说明 · 第 10–12 行',
            },
          ],
        },
      },
      resolveCliStreamProfile({ tier: 'L1' }),
      new TurnEdgeBudget(64_000),
      { secrets: ['ar_brg_supersecret123'] },
    )
    expect(filtered).not.toBeNull()
    if (filtered && filtered.payload.kind === 'text') {
      expect(filtered.payload.replyToSeq).toBe(14)
      expect(filtered.payload.replyToExcerpt).not.toContain('ar_brg_supersecret123')
      expect(filtered.payload.replyToExcerpt).not.toContain('<think>')
      expect(filtered.payload.fileReceipts?.[0]?.filename).toBe('方案说明.md')
      expect(filtered.payload.fileReceipts?.[0]?.section).not.toContain('sk-1234567890abcdef')
      expect(filtered.payload.fileReceipts?.[0]?.fileId).toBe('fil_doc_1')
      expect(filtered.payload.citations?.[0]?.fileId).toBe('fil_doc_1')
      expect(filtered.payload.citations?.[0]?.startLine).toBe(10)
      expect(filtered.payload.citations?.[0]?.endLine).toBe(12)
      expect(filtered.payload.citations?.[0]?.excerpt).not.toContain('sk-1234567890abcdef')
      expect(filtered.payload.citations?.[0]?.excerpt).not.toContain('<think>')
    }
  })

  it('clears coordinatorStage to null on Frontdesk idle-stall self-abort so server state never hangs on triaging', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v6-stall-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const project = makeProject({ id: 'prj_stall_v6', lastEventSeq: 1 })
    const studioUpdates: Array<Record<string, unknown>> = []
    const mockClient = {
      agentId: 'watch-v6',
      getAgentProfile: async () => null,
      getCatalog: async () => ({ protocolVersion: 'abp/1.0', catalog: { primitives: [] }, container: { id: 'generic-workspace-v1', version: '1.0.0', name: 'G', description: 'G', branding: { title: 'G' }, primitives: [], intake: { fields: [] }, stages: [] } }),
      listProjects: async () => ({ projects: [project] }),
      claimProject: async () => ({ project, leaseTtlSeconds: 300, leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(), leaseEpoch: 1, workerId: 'watch-v6' }),
      heartbeat: async () => ({ projectId: project.id, agentId: 'watch-v6', leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(), leaseEpoch: 1, workerId: 'watch-v6' }),
      releaseProject: async () => ({ project, releasedBy: 'watch-v6', leaseEpoch: 1 }),
      getEvents: async (_pid: string, opts?: { afterSeq?: number }) => {
        const evt = makeCustomerEvent(1, '请帮我核对文档')
        const events = (opts?.afterSeq ?? 0) < 1 ? [evt] : []
        return { projectId: project.id, events, lastSeq: 1, hasMore: false }
      },
      getProjectSpaces: async () => ({ projectId: project.id, ownerSubject: project.subject, sharedStudio: [], sharedCustomer: [], projectFiles: [] }),
      postEvent: async () => ({ event: makeCustomerEvent(2, 'ok'), deduplicated: false }),
      updateStudioStatus: async (_pid: string, body: Record<string, unknown>) => {
        studioUpdates.push(body)
        return { project, studioStatus: { state: body.state ?? 'idle', taskType: null, summary: null, startedAt: null, updatedAt: new Date().toISOString(), coordinatorStage: body.coordinatorStage ?? null } }
      },
      setExecutorLoadProvider: () => {},
      setOnStaleLeaseEpoch: () => {},
      setProjectLeaseEpoch: () => {},
      clearProjectLeaseEpoch: () => {},
      getTrafficStats: () => ({ bytesIn: 0, bytesOut: 0, byProject: {} }),
    } as unknown as AgentBridgeClient

    const daemon = new AgentWatchDaemon({
      config: {
        url: 'http://127.0.0.1:1',
        token: 'ar_brg_v6_stall',
        agentId: 'watch-v6',
        workDir,
        runner: 'agy',
        mode: 'dual',
        pollIntervalMs: 1_000,
        leaseTtlSeconds: 300,
        once: true,
        maxConcurrentRuns: 1,
        runTimeoutMs: 10_000,
        frontdeskTimeoutMs: 0,
        frontdeskIdleStallMs: 80,
        agySkipPermissions: true,
        agyNoServer: true,
        useSse: false,
        smartStartupSeed: false,
        emitCoordinatorReceipts: false,
      },
      client: mockClient,
      logToStdout: false,
      runnerExecutor: async (req) => {
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) return resolve()
          req.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return {
          exitCode: 124,
          conversationId: null,
          durationMs: 85,
          timedOut: true,
          errorMessage: 'stalled',
        }
      },
    })

    await daemon.pollOnce({ waitForRuns: 'frontdesk' })
    expect(studioUpdates.some((u) => u.coordinatorStage === 'triaging')).toBe(true)
    expect(studioUpdates[studioUpdates.length - 1]?.coordinatorStage).toBeNull()
  })
})

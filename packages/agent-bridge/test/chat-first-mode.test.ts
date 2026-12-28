// Chat-First (95% Alignment Mode) Watch enforcement, worker dispatch hold & Frontdesk prompt contract tests.
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContainerDefinitionSchema,
  ProjectSchema,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import {
  AgentWatchDaemon,
  buildFrontdeskPrompt,
  buildWatchPrompt,
  writeStudioDispatchAtomic,
  type PromptSyncResult,
  type RunnerTurnRequest,
  type StudioStatusFile,
} from '../src/watch.ts'
import {
  CHAT_FIRST_ALIGNMENT_HOLD_REASON,
  buildChatFirstAlignmentPromptLines,
  isChatFirstAlignmentActive,
} from '../src/watch/chat-first-mode.ts'

const CONTAINER = ContainerDefinitionSchema.parse({
  id: 'chat-first-test-v1',
  version: '1.0.0',
  name: 'Chat-First Alignment Test Container',
  description: 'Test container for Chat-First (95% Alignment Mode).',
  branding: { title: 'Test Studio', locale: 'zh-CN' },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: {
    fields: [],
    vaultMount: { enabled: false, profileType: 'default', label: 'Vault', required: false },
  },
  stages: [],
})

function makeProject(collaborationMode?: 'autonomous' | 'chat_first'): Project {
  const now = '2026-12-28T10:00:00.000Z'
  return ProjectSchema.parse({
    id: 'prj_chatfirst_01',
    containerId: 'chat-first-test-v1',
    subject: 'usr_alice',
    title: '智慧园区标书项目',
    status: 'in_progress',
    workflowMode: 'direct',
    ...(collaborationMode ? { collaborationMode } : {}),
    uploadUnlocked: true,
    paymentStatus: 'waived',
    intakeData: {},
    lastEventSeq: 3,
    createdAt: now,
    updatedAt: now,
  })
}

function makeSyncResult(): PromptSyncResult {
  const dir = path.join('/tmp', 'ar-chat-first-prompt-test')
  return {
    projectId: 'prj_chatfirst_01',
    sandboxDir: dir,
    projectMetadataPath: path.join(dir, 'project.json'),
    vaultProfilePath: null,
    vaultItemsPath: null,
    downloaded: [],
    skipped: [],
    vaultItemsCount: 0,
    lastEventSeq: 3,
    cloudMode: true,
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
    updatedAt: '2026-12-28T10:00:00.000Z',
  }
}

function makeCustomerEvent(body = '帮我起草一份技术方案'): ProjectEvent {
  return {
    seq: 3,
    id: 'evt_cf_01',
    projectId: 'prj_chatfirst_01',
    actor: { role: 'customer', id: 'usr_alice', name: 'Alice' },
    createdAt: '2026-12-28T10:01:00.000Z',
    payload: {
      kind: 'text',
      body,
      format: 'plain',
      attachments: [],
    },
  }
}

describe('Chat-First (95% Alignment Mode) prompt contract', () => {
  it('injects structured 95% alignment & 3-option recommendation contract in Frontdesk & single-lane prompts (new + warm resume)', () => {
    const chatFirstProject = makeProject('chat_first')
    expect(isChatFirstAlignmentActive(chatFirstProject)).toBe(true)
    expect(buildChatFirstAlignmentPromptLines(chatFirstProject).length).toBeGreaterThan(0)

    for (const conversationId of [null, 'conv_warm_01']) {
      const frontdeskPrompt = buildFrontdeskPrompt({
        container: CONTAINER,
        project: chatFirstProject,
        sandboxDir: makeSyncResult().sandboxDir,
        syncResult: makeSyncResult(),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent()],
        conversationId,
        priorHandledSeq: conversationId ? 2 : 0,
        studioStatus: makeIdleStudioStatus(),
        workerRunningNow: false,
        customInstructions: null,
      })

      expect(frontdeskPrompt).toContain('Collaboration Mode: `chat_first`')
      expect(frontdeskPrompt).toContain('聊天模式（先聊清楚 / 95% 对齐）')
      expect(frontdeskPrompt).toContain('≥95%')
      expect(frontdeskPrompt).toContain('3 个具体')
      expect(frontdeskPrompt).toContain('推荐')
      expect(frontdeskPrompt).toContain('确认对齐，开始执行')
      expect(frontdeskPrompt).toContain('自主推进')
      expect(frontdeskPrompt).toContain('container_dispatch_specialist')
      // Must NOT contradict itself with Studio Handoff dispatch guidance while chat_first is active
      expect(frontdeskPrompt).not.toContain('**Studio Handoff**')
    }

    const singlePrompt = buildWatchPrompt({
      container: CONTAINER,
      project: chatFirstProject,
      sandboxDir: makeSyncResult().sandboxDir,
      syncResult: makeSyncResult(),
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent()],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })
    expect(singlePrompt).toContain('聊天模式（先聊清楚 / 95% 对齐）')
    expect(singlePrompt).toContain('确认对齐，开始执行')
  })

  it('stays completely inactive for autonomous or legacy projects without collaborationMode', () => {
    for (const proj of [makeProject('autonomous'), makeProject(undefined)]) {
      expect(isChatFirstAlignmentActive(proj)).toBe(false)
      expect(buildChatFirstAlignmentPromptLines(proj)).toEqual([])
      const prompt = buildFrontdeskPrompt({
        container: CONTAINER,
        project: proj,
        sandboxDir: makeSyncResult().sandboxDir,
        syncResult: makeSyncResult(),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent()],
        conversationId: null,
        priorHandledSeq: 0,
        studioStatus: makeIdleStudioStatus(),
        workerRunningNow: false,
        customInstructions: null,
      })
      expect(prompt).not.toContain('聊天模式（先聊清楚 / 95% 对齐）')
      expect(prompt).toContain('**Studio Handoff**')
    }
  })
})

describe('Chat-First Watch dual-mode hard worker dispatch guard', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('holds ALL background worker dispatches with chat_first_alignment_hold until switched back to autonomous', async () => {
    const server = new InMemoryContainerServer({ container: CONTAINER, bridgeToken: 'br_cf_tok' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-watch-chat-first-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // 1. Create project & enable `chat_first` via PATCH /collaboration-mode
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_alice' },
      body: JSON.stringify({ title: '先聊清楚测试项目', workflowMode: 'direct' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: Project }
    expect(project.collaborationMode).toBe('autonomous')

    const patchRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/collaboration-mode`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_alice' },
        body: JSON.stringify({ mode: 'chat_first' }),
      },
    )
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as { project: Project; collaborationMode: string }
    expect(patched.collaborationMode).toBe('chat_first')
    expect(patched.project.collaborationMode).toBe('chat_first')

    // 2. Post customer message that would normally trigger safety-net drafting dispatch
    const msgRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/events`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_alice' },
        body: JSON.stringify({ body: '请直接开始撰写完整技术标书并生成交付文档！' }),
      },
    )
    expect(msgRes.status).toBe(201)

    // Also pre-stage a pending `.ar-studio-dispatch.json` to prove Watch refuses to launch even pre-queued dispatches!
    const projectSandboxDir = getProjectSandboxDir(workDir, project.id)
    await writeStudioDispatchAtomic(projectSandboxDir, {
      taskType: 'draft',
      summary: '预排队的后台撰写任务',
      requestedAt: new Date().toISOString(),
      source: 'frontdesk',
    })

    const capturedRuns: RunnerTurnRequest[] = []
    const logs: string[] = []
    const daemon = new AgentWatchDaemon({
      config: {
        url: baseUrl,
        token: 'br_cf_tok',
        agentId: 'watch_cf_test',
        workDir,
        runner: 'custom',
        mode: 'dual',
        pollIntervalMs: 500,
        leaseTtlSeconds: 120,
        maxConcurrentRuns: 4,
        runTimeoutMs: 30_000,
        once: true,
        agySkipPermissions: true,
        agyNoServer: true,
        useSse: false,
        smartStartupSeed: false,
      },
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        capturedRuns.push(req)
        return {
          exitCode: 0,
          conversationId: req.lane === 'worker' ? 'conv_wk_1' : 'conv_fd_1',
          durationMs: 20,
          responseText: '方案 1（推荐）：先对齐核心指标；方案 2：先定目录；方案 3：先做风险评估。',
        }
      },
    })

    // 3. Poll while in `chat_first` -> Frontdesk runs with alignment contract, Worker is strictly HELD!
    const sweep1 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep1.triggered).toContain(project.id)
    expect(sweep1.workerTriggered).toEqual([])
    expect(sweep1.workerHeldChatFirst).toContain(project.id)

    const frontdeskRuns = capturedRuns.filter((r) => r.lane === 'frontdesk')
    const workerRunsDuringHold = capturedRuns.filter((r) => r.lane === 'worker')
    expect(frontdeskRuns.length).toBe(1)
    expect(workerRunsDuringHold.length).toBe(0)
    expect(frontdeskRuns[0]!.promptText).toContain('聊天模式（先聊清楚 / 95% 对齐）')
    expect(frontdeskRuns[0]!.promptText).toContain('确认对齐，开始执行')

    // Audit log must record `worker_dispatch_skipped` with reason `chat_first_alignment_hold`
    const hasHoldAuditLog = logs.some(
      (line) =>
        line.includes('worker_dispatch_skipped') && line.includes(CHAT_FIRST_ALIGNMENT_HOLD_REASON),
    )
    expect(hasHoldAuditLog).toBe(true)

    // Pre-staged dispatch file remains untouched on disk while held
    await expect(stat(path.join(projectSandboxDir, '.ar-studio-dispatch.json'))).resolves.toBeTruthy()

    // 4. Switch back to `autonomous` -> held dispatch now executes cleanly on next sweep!
    const resumePatch = await fetch(
      `${baseUrl}/api/container/v1/projects/${encodeURIComponent(project.id)}/collaboration-mode`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_alice' },
        body: JSON.stringify({ mode: 'autonomous' }),
      },
    )
    expect(resumePatch.status).toBe(200)

    const sweep2 = await daemon.pollOnce({ waitForRuns: true })
    expect(sweep2.workerTriggered).toContain(project.id)
    const workerRunsAfterResume = capturedRuns.filter((r) => r.lane === 'worker')
    expect(workerRunsAfterResume.length).toBe(1)
  })
})

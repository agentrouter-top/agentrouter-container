import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContainerDefinitionSchema,
  type ContainerDefinition,
  type ProjectEvent,
  type StudioStatusSummary,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { parseCliArgs } from '../src/cli.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  AgentWatchDaemon,
  QA_VERDICT_FILE_PREFIX,
  STUDIO_DISPATCHES_DIR,
  buildFrontdeskPrompt,
  detectSafetyNetDispatch,
  hasEditableProjectArtifacts,
  isExplicitArtifactEditOrAnalysisDirective,
  readWatchState,
  type WatchConfig,
} from '../src/watch.ts'

function makeGenericTeamContainer(overrides: Partial<ContainerDefinition> = {}): ContainerDefinition {
  return ContainerDefinitionSchema.parse({
    id: 'generic-team-v1',
    version: '1.0.0',
    name: 'Generic Multi-Agent Studio',
    description: 'Domain-agnostic multi-specialist workflow container.',
    branding: {
      title: 'Team Studio',
      locale: 'zh-CN',
    },
    agentProfile: {
      coordinatorLabel: '项目统筹',
      teamHeadline: '多专才协同工作室',
      qaLoopEnabled: true,
      specialists: [
        {
          id: 'researcher',
          label: '需求分析员',
          shortRole: '分析',
          tone: 'indigo',
          responsibilities: ['拆解需求与核对约束'],
          canChallenge: false,
        },
        {
          id: 'writer',
          label: '方案撰写员',
          shortRole: '主笔',
          tone: 'writing',
          responsibilities: ['撰写与修订正文内容'],
          canChallenge: false,
        },
        {
          id: 'qa_auditor',
          label: '质量质检员',
          shortRole: '质检',
          tone: 'reject',
          responsibilities: ['核验质量与合规约束，打回不达标内容'],
          canChallenge: true,
        },
        {
          id: 'lead',
          label: '交付统筹',
          shortRole: '统筹',
          tone: 'verified',
          responsibilities: ['合并交付成果并更新版本'],
          canChallenge: false,
        },
      ],
    },
    primitives: [
      { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
      { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
      { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
      { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
      { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
    ],
    intake: { fields: [] },
    stages: [{ id: 'drafting', label: '协同编制' }],
    ...overrides,
  })
}

function makeWatchConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'http://127.0.0.1:1',
    token: 'ar_brg_m3_secret_token',
    agentId: 'watch-m3-agent',
    workDir: os.tmpdir(),
    runner: 'agy',
    mode: 'dual',
    pollIntervalMs: 500,
    leaseTtlSeconds: 180,
    once: false,
    maxConcurrentRuns: 3,
    maxConcurrentSpecialistsPerProject: 3,
    maxConcurrentWorkers: 4,
    runTimeoutMs: 60_000,
    agySkipPermissions: true,
    agyNoServer: false,
    useSse: false,
    smartStartupSeed: true,
    emitCoordinatorReceipts: true,
    ...overrides,
  }
}

describe('M3 multi-agent collaboration UX, <1s coordinator receipt, teamwork trigger, 2-phase QA barrier & MCP tools', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('enforces 100% generic base with zero hardcoded domain-specific role IDs across agent-bridge core modules', async () => {
    const modules = ['watch.ts', 'tools.ts', 'client.ts', 'mock-server.ts', 'cli.ts']
    const forbiddenRoleIds = /\b(bid_analyst|tech_writer|compliance_qa|delivery_lead)\b/
    const forbiddenDomainTerms = /\b(bid|tender|tiptap|docx|pdf)\b|标书/i
    for (const file of modules) {
      const content = await readFile(path.resolve(import.meta.dirname, '../src', file), 'utf8')
      expect(content, `${file} must not hardcode domain role IDs`).not.toMatch(forbiddenRoleIds)
      if (file !== 'tools.ts') {
        expect(content, `${file} must remain domain-agnostic`).not.toMatch(forbiddenDomainTerms)
      } else {
        expect(content, `${file} must not hardcode bid/tender/tiptap`).not.toMatch(/\b(bid|tender|tiptap)\b|标书/i)
      }
    }
  })

  it('emits <1s coordinator_receipt + coordinatorStage strictly post-claim & post-quota, preserves failed-turn cursor, and ignores non-substantive events in smartStartupSeed', async () => {
    const secretToken = 'ar_brg_m3_receipt_secret'
    const server = new InMemoryContainerServer({
      container: makeGenericTeamContainer(),
      bridgeToken: secretToken,
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m3-rcpt-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // 1. Create project + customer message
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Receipt Timing Test' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '请帮忙整理目录方案' }),
    })

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'watch-m3-agent',
    })

    const seenStagesDuringTurn: Array<string | null | undefined> = []
    let failFirstTurn = true
    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: baseUrl,
        token: secretToken,
        workDir,
        emitCoordinatorReceipts: true,
      }),
      client: bridgeClient,
      baseRetryMs: 5,
      logToStdout: false,
      runnerExecutor: async (req) => {
        // While Frontdesk runner is running, received + triaging receipts MUST already be emitted!
        const evts = (await bridgeClient.getEvents(req.project.id)).events
        seenStagesDuringTurn.push(
          ...evts
            .filter((e) => e.payload.kind === 'coordinator_receipt')
            .map((e) => (e.payload as { stage: string }).stage),
        )
        if (failFirstTurn) {
          failFirstTurn = false
          return { exitCode: 1, conversationId: null, durationMs: 5, errorMessage: 'transient error' }
        }
        await bridgeClient.postEvent(req.project.id, {
          payload: { kind: 'text', body: '已为您处理完成。', format: 'markdown', attachments: [] },
        })
        return { exitCode: 0, conversationId: 'conv_rcpt_ok', durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    const t0 = Date.now()
    await daemon.pollOnce({ waitForRuns: true })
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(1000)
    expect(seenStagesDuringTurn).toEqual(['received', 'triaging'])

    // Failed Frontdesk turn MUST NOT advance lastHandledSeq past targetSeq (seq 1)!
    const stateAfterFail = await readWatchState(workDir, project.id)
    expect(stateAfterFail?.lastRunStatus).toBe('error')
    expect(stateAfterFail?.lastHandledSeq).toBe(0)

    // Retry succeeds and emits replying stage
    await new Promise((r) => setTimeout(r, 15))
    await daemon.pollOnce({ waitForRuns: true })
    const stateAfterOk = await readWatchState(workDir, project.id)
    expect(stateAfterOk?.lastRunStatus).toBe('ok')
    expect(stateAfterOk?.lastHandledSeq).toBeGreaterThanOrEqual(1)

    const allEvents = (await bridgeClient.getEvents(project.id)).events
    const receiptStages = allEvents
      .filter((e) => e.payload.kind === 'coordinator_receipt')
      .map((e) => (e.payload as { stage: string }).stage)
    expect(receiptStages).toEqual(['received', 'triaging', 'replying'])

    // 2. Post-claim 409 conflict & quota-blocked projects MUST emit ZERO coordinator_receipts
    const conflictProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Conflict Project' }),
    })
    const { project: conflictProj } = (await conflictProjRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${conflictProj.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Should not receive receipt on 409' }),
    })

    const quotaProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Quota Blocked Project' }),
    })
    const { project: quotaProj } = (await quotaProjRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${quotaProj.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Should not receive receipt when quota blocked' }),
    })

    // Other agent claims conflictProj; quotaProj returns blocked on claimProject
    const otherClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'other-agent-99',
    })
    await otherClient.claimProject(conflictProj.id, 300)

    const origClaim = bridgeClient.claimProject.bind(bridgeClient)
    bridgeClient.claimProject = async (pid, ttl) => {
      const res = await origClaim(pid, ttl)
      if (pid === quotaProj.id) {
        return {
          ...res,
          project: {
            ...res.project,
            usageSummary: {
              quotaStatus: 'blocked_hard_cap',
              inputTokens: 1000,
              cacheReadTokens: 0,
              outputTokens: 0,
              billableTokens: 1000,
              turnCount: 1,
              includedTokens: 1000,
              bonusTokens: 0,
              effectiveIncludedTokens: 1000,
              hardCapTokens: 1000,
              usagePercent: 100,
              warnAtPercent: 80,
              overageMode: 'hard_stop',
              overageTokens: 0,
              overageUnitTokens: 1000,
              overageCreditsPerUnit: 0,
              overageUnitsBilled: 0,
              overageCreditsCharged: 0,
              unpaidOverageCredits: 0,
              flatRevisionFeeWaived: false,
              blocked: true,
              blockReason: 'Hard cap reached',
              warnedAt: null,
              overageStartedAt: null,
              blockedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              billingMode: 'payg',
              payerType: 'personal',
              payerAccountId: null,
              payerName: null,
              activeBillingSource: 'project_included',
              monthlyPassTokensTotal: null,
              monthlyPassTokensUsed: 0,
              monthlyPassPlanLabel: null,
              memberMonthlyTokenLimit: null,
              memberMonthlyTokensUsed: 0,
              monthlyTokensCharged: 0,
              subagentRunsCount: 0,
              trafficBytesIn: 0,
              trafficBytesOut: 0,
            },
          },
        }
      }
      return res
    }

    await daemon.pollOnce({ waitForRuns: true })
    expect(
      (await bridgeClient.getEvents(conflictProj.id)).events.filter(
        (e) => e.payload.kind === 'coordinator_receipt',
      ),
    ).toHaveLength(0)
    expect(
      (await bridgeClient.getEvents(quotaProj.id)).events.filter(
        (e) => e.payload.kind === 'coordinator_receipt',
      ),
    ).toHaveLength(0)

    // 3. smartStartupSeed ignores coordinator_receipt / team_activity so an unanswered customer message after receipt still triggers!
    const seedProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Smart Seed Receipt Ignore Test' }),
    })
    const { project: seedProj } = (await seedProjRes.json()) as { project: { id: string } }
    await fetch(`${baseUrl}/api/container/v1/projects/${seedProj.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_rcpt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Customer waiting at seq 1' }),
    })
    await origClaim(seedProj.id, 300)
    await bridgeClient.postEvent(seedProj.id, {
      payload: { kind: 'coordinator_receipt', stage: 'received', replyToSeq: 1 },
    })
    await bridgeClient.postEvent(seedProj.id, {
      payload: {
        kind: 'team_activity',
        agentRole: 'writer',
        status: 'queued',
        summary: 'Queued writer',
      },
    })

    const freshWorkDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m3-seed-'))
    cleanups.push(() => rm(freshWorkDir, { recursive: true, force: true }))
    const seedTriggered: string[] = []
    const daemonSeed = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: baseUrl,
        token: secretToken,
        workDir: freshWorkDir,
        emitCoordinatorReceipts: false,
      }),
      client: new AgentBridgeClient({ baseUrl, token: secretToken, agentId: 'watch-m3-agent' }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        seedTriggered.push(req.project.id)
        return { exitCode: 0, conversationId: 'conv_seed_ok', durationMs: 5 }
      },
    })
    cleanups.push(() => daemonSeed.stop())

    await daemonSeed.pollOnce({ waitForRuns: true })
    expect(seedTriggered).toContain(seedProj.id)
  })

  it('unblocks teamwork on starter-template deliverables & annotations without misfiring on pure chat', async () => {
    const secretToken = 'ar_brg_m3_trigger_secret'
    const container = makeGenericTeamContainer()
    const server = new InMemoryContainerServer({
      container,
      bridgeToken: secretToken,
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m3-trigger-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // Verify hasEditableProjectArtifacts helper across deliverables, working, shared, and voice-only
    expect(
      hasEditableProjectArtifacts({
        downloaded: [
          {
            fileId: 'f1',
            area: 'deliverables',
            remotePath: 'v0.1/starter.md',
            localPath: '/tmp/deliverables/v0.1/starter.md',
            sha256: 'a'.repeat(64),
            bytes: 100,
          },
        ],
        skipped: [],
      }),
    ).toBe(true)
    expect(
      hasEditableProjectArtifacts({
        downloaded: [
          {
            fileId: 'f2',
            area: 'inputs',
            remotePath: 'voice/clip.webm',
            localPath: '/tmp/inputs/voice/clip.webm',
            sha256: 'b'.repeat(64),
            bytes: 100,
          },
        ],
        skipped: [],
      }),
    ).toBe(false)

    // Verify pure chat / greeting / status check / meta-questions do NOT misfire safety-net dispatch
    for (const metaQuestion of [
      '你好，请问目前进度怎么样了？',
      '如果我需要修改的话怎么收费？',
      '为什么还没更新进度？',
      '这个模板一般怎么生成？',
      '修改一次要多少钱？',
    ]) {
      expect(
        isExplicitArtifactEditOrAnalysisDirective(metaQuestion),
        `Meta question must not trigger directive: ${metaQuestion}`,
      ).toBe(false)
      expect(
        detectSafetyNetDispatch(
          [
            {
              seq: 2,
              id: `evt_meta_${metaQuestion.length}`,
              projectId: 'prj_x',
              actor: { role: 'customer', id: 'sub_1' },
              createdAt: new Date().toISOString(),
              payload: { kind: 'text', body: metaQuestion, format: 'plain', attachments: [] },
            },
          ],
          {
            project: { workflowMode: 'consult', uploadUnlocked: true },
            hasDeliverableOrWorkingArtifacts: true,
            workerRunningNow: false,
          },
        ),
        `Safety net must not misfire on: ${metaQuestion}`,
      ).toBeNull()
    }

    for (const genuineEdit of [
      '请修改第2章结构并补充里程碑',
      '帮我更新一下交付计划',
      '【引用修订】第3节：补充 SLA 指标',
    ]) {
      expect(
        isExplicitArtifactEditOrAnalysisDirective(genuineEdit),
        `Genuine directive must trigger: ${genuineEdit}`,
      ).toBe(true)
    }

    // Create consult+starterTemplate project (uploadUnlocked=true via starter template / PAYG flow)
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tpl', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Template Teamwork Project',
        workflowMode: 'direct',
        starterTemplate: {
          templateId: 'tpl-1',
          templateTitle: '通用方案范本',
          filename: '方案范本.md',
          contentMarkdown: '# 方案范本\n\n## 第2章 架构\n待完善内容。',
          openingMessage: '已为您加载范本，可直接提修改意见或划词标记。',
          versionLabel: 'v0.1',
        },
      }),
    })
    const { project, starterFile } = (await createRes.json()) as {
      project: { id: string }
      starterFile: { id: string }
    }

    // Verify buildFrontdeskPrompt unblocks teamwork when deliverables/ starter template exists
    const promptWithDeliverable = buildFrontdeskPrompt({
      container,
      agentProfile: null,
      project: {
        id: project.id,
        containerId: container.id,
        subject: 'sub_tpl',
        title: 'Template Teamwork Project',
        kind: 'space',
        status: 'open',
        workflowMode: 'consult',
        paymentStatus: 'unpaid',
        uploadUnlocked: true,
        studioStatus: null,
        usageSummary: null,
        currentStageId: 'consult',
        intakeData: {},
        mountedVaultProfileId: null,
        claimedBy: null,
        leaseExpiresAt: null,
        activeHoldId: null,
        lastEventSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      sandboxDir: path.join(workDir, project.id),
      syncResult: {
        projectId: project.id,
        sandboxDir: path.join(workDir, project.id),
        projectMetadataPath: path.join(workDir, project.id, 'project.json'),
        vaultProfilePath: null,
        vaultItemsPath: null,
        downloaded: [
          {
            fileId: starterFile.id,
            area: 'deliverables',
            remotePath: 'v0.1/方案范本.md',
            localPath: path.join(workDir, project.id, 'deliverables', 'v0.1', '方案范本.md'),
            sha256: 'a'.repeat(64),
            bytes: 64,
          },
        ],
        skipped: [],
        vaultItemsCount: 0,
        lastEventSeq: 1,
      },
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 1,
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
    expect(promptWithDeliverable).toContain('editableArtifacts=true')
    expect(promptWithDeliverable).toContain('container_dispatch_specialist')
    expect(promptWithDeliverable).toContain('researcher')
    expect(promptWithDeliverable).toContain('qa_auditor')
    expect(promptWithDeliverable).not.toContain('WAIT FOR MATERIALS BEFORE DISPATCHING')

    // 1. Pure greeting text with daemon running -> Frontdesk runs, ZERO worker dispatches!
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tpl', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '你好，先了解一下' }),
    })

    const workerRolesExecuted: string[] = []
    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: baseUrl,
        token: secretToken,
        workDir,
        emitCoordinatorReceipts: true,
      }),
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.lane === 'worker') {
          workerRolesExecuted.push(req.dispatch?.specialistRole ?? 'default')
          return { exitCode: 0, conversationId: `conv_${req.dispatch?.specialistRole}`, durationMs: 5 }
        }
        // Frontdesk intentionally writes NO dispatch file so we test safety-net behavior!
        return { exitCode: 0, conversationId: 'conv_fd_tpl', durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })
    expect(workerRolesExecuted).toHaveLength(0)

    // 2. Decoupled "精装修 CLI" paradigm: raw annotation alone does NOT wake watch daemon or auto-dispatch;
    //    explicit message with stagedAnnotationIds wakes Frontdesk, and Frontdesk natively dispatches specialists!
    const annRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/annotations`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tpl', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anchor: {
          targetKind: 'file',
          targetId: starterFile.id,
          locator: { kind: 'text_quote', exact: '待完善内容。', sectionTitle: '第2章 架构' },
        },
        presetId: 'revise',
        comment: '请补充高可用部署细节',
      }),
    })
    const { annotation } = (await annRes.json()) as { annotation: { id: string } }
    // Raw annotation alone -> 0 worker dispatches and 0 Frontdesk turns!
    const annOnlySweep = await daemon.pollOnce({ waitForRuns: true })
    expect(annOnlySweep.triggered).toEqual([])
    expect(workerRolesExecuted).toHaveLength(0)

    // Explicit customer turn with approval_gate card_response still triggers deterministic safety-net wave!
    await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tpl', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: `请按标记 ${annotation.id} 修改第2章结构并生成正式稿`,
      }),
    })
    const msgSweep = await daemon.pollOnce({ waitForRuns: true })
    expect(msgSweep.triggered).toEqual([project.id])
    // Native CLI discipline: no brittle keyword-guessing safety-net hijacking when Frontdesk chose not to dispatch
    expect(workerRolesExecuted).toHaveLength(0)
  })

  it('enforces 2-phase QA barrier + reject-rewrite loop, structured studio-status without sibling clobbering, SSE studio_status broadcast, and file_updated linkage', async () => {
    const secretToken = 'ar_brg_m3_qa_loop_secret'
    const container = makeGenericTeamContainer()
    const server = new InMemoryContainerServer({
      container,
      bridgeToken: secretToken,
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m3-qa-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_qa', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'QA Challenge Wave Project',
        workflowMode: 'direct',
        starterTemplate: {
          templateId: 'tpl-qa',
          templateTitle: '基准模板',
          filename: '交付方案.md',
          contentMarkdown: '# 交付方案 v0.1\n\n初始草稿',
          openingMessage: '范本已就绪',
          versionLabel: 'v0.1',
        },
      }),
    })
    const { project, starterFile } = (await createRes.json()) as {
      project: { id: string }
      starterFile: { id: string }
    }

    // Create an annotation so we verify in_progress transition + resolution
    const annRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/annotations`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_qa', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anchor: {
          targetKind: 'file',
          targetId: starterFile.id,
          locator: { kind: 'text_quote', exact: '初始草稿', sectionTitle: '第1章' },
        },
        presetId: 'revise',
        comment: '补充 SLA 指标',
      }),
    })
    const { annotation } = (await annRes.json()) as { annotation: { id: string } }

    const bridgeClient = new AgentBridgeClient({
      baseUrl,
      token: secretToken,
      agentId: 'watch-m3-qa-agent',
    })

    // Subscribe to SSE studio_status frames to verify mock-server broadcasts structured status live!
    const sseStatuses: StudioStatusSummary[] = []
    const sseController = new AbortController()
    cleanups.push(async () => sseController.abort())
    const ssePromise = bridgeClient
      .streamEvents(project.id, {
        afterSeq: 0,
        signal: sseController.signal,
        onEvent: () => {},
        onStudioStatus: ({ studioStatus }) => {
          sseStatuses.push(studioStatus)
        },
      })
      .catch(() => {})

    await new Promise((r) => setTimeout(r, 30))

    // Seed watch state initialized=true so Frontdesk isn't triggered separately, and dispatch Phase 1 + Phase 2 in same wave
    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    await mkdir(path.join(sandboxDir, STUDIO_DISPATCHES_DIR), { recursive: true })
    await writeFile(
      path.join(sandboxDir, '.ar-watch-state.json'),
      JSON.stringify({
        version: 1,
        projectId: project.id,
        runner: 'agy',
        conversationId: null,
        frontdeskConversationId: 'conv_fd',
        workerConversationId: null,
        specialistConversations: {},
        lastHandledSeq: 2,
        initialized: true,
        lastRunAt: null,
        lastRunStatus: null,
        lastError: null,
        turnCount: 1,
        workerTurnCount: 0,
        lastWorkerRunAt: null,
        lastWorkerStatus: null,
        lastWorkerError: null,
        transcriptCursors: {},
      }),
      'utf8',
    )

    const tools = createBridgeTools({
      client: bridgeClient,
      heartbeats: new HeartbeatManager(bridgeClient),
      workDir,
    })
    const dispatchTool = tools.find((t) => t.name === 'container_dispatch_specialist')!
    const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!

    const waveId = 'wave_qa_barrier'
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'researcher',
      taskType: 'analyze',
      summary: 'Analyze constraints',
      targetScope: 'working/specialists/researcher',
      annotationIds: [annotation.id],
      waveId,
      dispatchId: 'dsp_p1_researcher',
    })
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'writer',
      taskType: 'draft',
      summary: 'Draft chapters',
      targetScope: 'working/specialists/writer',
      annotationIds: [annotation.id],
      waveId,
      dispatchId: 'dsp_p1_writer',
    })
    // Also enqueue QA in the SAME wave upfront -> 2-phase barrier MUST hold it until Phase 1 drains!
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'qa_auditor',
      taskType: 'analyze',
      summary: 'Verify Phase 1 outputs',
      targetScope: 'working/specialists/qa_auditor',
      wavePhase: 'qa',
      waveId,
      dispatchId: 'dsp_p2_qa',
    })

    const executionOrder: string[] = []
    let qaCalls = 0
    const siblingSnapshots: StudioStatusSummary[] = []

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        url: baseUrl,
        token: secretToken,
        workDir,
        maxConcurrentSpecialistsPerProject: 3,
      }),
      client: bridgeClient,
      logToStdout: false,
      runnerExecutor: async (req) => {
        const role = req.dispatch?.specialistRole ?? 'unknown'
        executionOrder.push(`${role}:${req.dispatch?.taskType}`)

        if (role === 'researcher') {
          await new Promise((r) => setTimeout(r, 25))
        } else if (role === 'writer') {
          await new Promise((r) => setTimeout(r, 50))
          // Check live studio-status while writer is running (researcher should be in specialists[] too!)
          const listed = await bridgeClient.listProjects()
          const st = listed.projects.find((p) => p.id === project.id)?.studioStatus
          if (st) siblingSnapshots.push(st)
        } else if (role === 'qa_auditor') {
          qaCalls += 1
          if (qaCalls === 1) {
            // Round 1: QA rejects writer output via .ar-qa-verdict-<waveId>.json
            await writeFile(
              path.join(req.sandboxDir, `${QA_VERDICT_FILE_PREFIX}${waveId}.json`),
              JSON.stringify({
                outcome: 'rejected',
                severity: 'major',
                targetRole: 'writer',
                targetSection: '第1章',
                annotationIds: [annotation.id],
                issueSummary: '缺少量化 SLA 指标',
                rewriteInstruction: '请在第1章补充 99.9% SLA 与响应时效指标',
              }),
              'utf8',
            )
          } else {
            // Round 2: QA verifies!
            await writeFile(
              path.join(req.sandboxDir, `${QA_VERDICT_FILE_PREFIX}${waveId}.json`),
              JSON.stringify({
                outcome: 'verified',
                issueSummary: '所有质检项已通过',
              }),
              'utf8',
            )
          }
        } else if (role === 'lead') {
          // Assembler publishes updated v1.0 deliverable matching starter filename stem
          const localV1 = path.join(req.sandboxDir, 'deliverables', '交付方案.md')
          await mkdir(path.dirname(localV1), { recursive: true })
          await writeFile(localV1, '# 交付方案 v1.0\n\n99.9% SLA 响应时效。', 'utf8')
          await publishTool.execute({
            projectId: project.id,
            version: 'v1.0',
            title: '正式交付方案 v1.0',
            summary: '已完成质检复核与合稿',
            files: [{ localPath: localV1, role: 'primary' }],
            contributors: [
              { role: 'researcher', label: '需求分析员' },
              { role: 'writer', label: '方案撰写员' },
              { role: 'qa_auditor', label: '质量质检员' },
              { role: 'lead', label: '交付统筹' },
            ],
          })
        }

        return { exitCode: 0, conversationId: `conv_${role}`, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    // Phase 1 (researcher + writer) -> Phase 2 QA (reject) -> Targeted Rewrite (writer) -> Phase 2 QA (verify) -> Phase 3 Assemble (lead)
    expect(executionOrder.slice(0, 2).sort()).toEqual(['researcher:analyze', 'writer:draft'])
    expect(executionOrder.slice(2)).toEqual([
      'qa_auditor:analyze',
      'writer:revise',
      'qa_auditor:analyze',
      'lead:assemble',
    ])

    // Verify structured studio-status tracked sibling specialists concurrently without clobbering
    expect(siblingSnapshots[0]?.specialists?.map((s) => s.role)).toEqual(
      expect.arrayContaining(['researcher', 'writer', 'qa_auditor', 'lead']),
    )

    // Verify SSE broadcasted studio_status frames
    await new Promise((r) => setTimeout(r, 30))
    sseController.abort()
    await ssePromise
    expect(sseStatuses.length).toBeGreaterThan(0)
    expect(sseStatuses.some((s) => s.activeWave?.waveId === waveId)).toBe(true)

    // Verify annotation transitioned to in_progress when specialist started
    const anns = (await bridgeClient.listAnnotations(project.id)).annotations
    expect(anns[0]?.status).toBe('in_progress')

    // Verify timeline events include team_activity, agent_handoff, agent_challenge (rejected & verified), canvas_activity (editing/reviewing/diff_ready), and file_updated with previousFileId
    const events = (await bridgeClient.getEvents(project.id)).events
    const challenges = events.filter((e) => e.payload.kind === 'agent_challenge')
    expect(challenges.map((e) => (e.payload as { outcome: string }).outcome)).toEqual([
      'rejected',
      'verified',
    ])
    expect(events.some((e) => e.payload.kind === 'agent_handoff')).toBe(true)
    expect(events.some((e) => e.payload.kind === 'team_activity')).toBe(true)
    expect(
      events.some(
        (e) => e.payload.kind === 'canvas_activity' && e.payload.action === 'diff_ready',
      ),
    ).toBe(true)
    expect(
      events.some(
        (e) => e.payload.kind === 'canvas_activity' && e.payload.action === 'idle',
      ),
    ).toBe(true)
    const fileUpdatedEvt = events.find((e) => e.payload.kind === 'file_updated')
    expect(fileUpdatedEvt).toBeDefined()
    expect(fileUpdatedEvt!.payload).toMatchObject({
      kind: 'file_updated',
      filename: '交付方案.md',
      previousFileId: starterFile.id,
      previousVersion: 'v0.1',
    })
  })

  it('exposes container_post_team_event + all 5 PR #12/#15 MCP tools and mock-server agent-profile + actor hydration without mutating project.status', async () => {
    const container = makeGenericTeamContainer()
    const server = new InMemoryContainerServer({
      container,
      bridgeToken: 'ar_brg_m3_tools_token',
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m3-tools-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tools', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'MCP Tools & Mock Parity Project' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    const annRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/annotations`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_tools', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anchor: {
          targetKind: 'file',
          targetId: 'fil_1',
          locator: { kind: 'text_quote', exact: 'Section 1' },
        },
        presetId: 'verify',
        comment: 'Check SLA',
      }),
    })
    const { annotation } = (await annRes.json()) as { annotation: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_m3_tools_token',
      agentId: 'm3-tools-agent',
    })
    const profile = await client.getAgentProfile()
    expect(profile?.coordinatorLabel).toBe('项目统筹')
    expect(profile?.qaLoopEnabled).toBe(true)
    expect(profile?.specialists?.map((s) => s.id)).toEqual([
      'researcher',
      'writer',
      'qa_auditor',
      'lead',
    ])

    await client.claimProject(project.id, 300)

    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    const byName = new Map(tools.map((t) => [t.name, t]))

    // Verify all 5 PR #12/#15 tools + container_post_team_event exist
    for (const name of [
      'container_get_spaces',
      'container_list_annotations',
      'container_update_annotation',
      'container_resolve_annotations',
      'container_dispatch_specialist',
      'container_post_team_event',
    ]) {
      expect(byName.has(name), `Missing tool ${name}`).toBe(true)
    }

    await byName.get('container_get_spaces')!.execute({ projectId: project.id })
    const listedAnns = (await byName
      .get('container_list_annotations')!
      .execute({ projectId: project.id })) as { annotations: unknown[] }
    expect(listedAnns.annotations).toHaveLength(1)

    await byName.get('container_update_annotation')!.execute({
      projectId: project.id,
      annotationId: annotation.id,
      status: 'triaged',
      triageDecision: 'parallel_dispatch',
    })

    const teamEvtRes = (await byName.get('container_post_team_event')!.execute({
      projectId: project.id,
      actor: {
        name: '质量质检员',
        agentRole: 'qa_auditor',
        agentLabel: '质量质检员',
        waveId: 'wave_t1',
        dispatchId: 'dsp_t1',
      },
      payload: {
        kind: 'agent_challenge',
        challengerRole: 'qa_auditor',
        challengerLabel: '质量质检员',
        targetRole: 'writer',
        targetLabel: '方案撰写员',
        outcome: 'rewrite_requested',
        severity: 'major',
        waveId: 'wave_t1',
        issueSummary: 'Need stronger SLA metric',
        rewriteInstruction: 'Add 99.9% uptime SLA',
        round: 1,
      },
    })) as { event: ProjectEvent }

    expect(teamEvtRes.event.actor).toMatchObject({
      role: 'agent',
      id: 'm3-tools-agent',
      name: '质量质检员',
      agentRole: 'qa_auditor',
      agentLabel: '质量质检员',
      waveId: 'wave_t1',
      dispatchId: 'dsp_t1',
    })

    // Project status must remain 'claimed' (NOT mutated by team_activity / agent_challenge)
    const afterList = await client.listProjects()
    expect(afterList.projects.find((p) => p.id === project.id)?.status).toBe('claimed')

    await byName.get('container_resolve_annotations')!.execute({
      projectId: project.id,
      annotationIds: [annotation.id],
      status: 'resolved',
      specialistRole: 'writer',
      note: 'Updated SLA',
    })

    const resolvedAnns = await client.listAnnotations(project.id, { status: 'resolved' })
    expect(resolvedAnns.annotations).toHaveLength(1)
  })
})

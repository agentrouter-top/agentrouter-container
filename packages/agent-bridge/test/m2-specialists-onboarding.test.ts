import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContainerDefinitionSchema,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from '../src/client.ts'
import { parseCliArgs } from '../src/cli.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  AgentWatchDaemon,
  MAX_PROFILE_BUNDLE_BYTES,
  STUDIO_DISPATCHES_DIR,
  STUDIO_NOTES_FILENAME,
  STUDIO_WAVES_DIR,
  buildAgyWarmFrontdeskCommand,
  buildFrontdeskPrompt,
  buildRunnerCommand,
  fetchVerifiedBundleInstructions,
  readWatchState,
  validateBundleUrlSafe,
  writeWatchStateAtomic,
  type RunnerTurnRequest,
  type WatchConfig,
} from '../src/watch.ts'

function makeProject(overrides: Partial<Project> = {}): Project {
  const now = new Date().toISOString()
  return {
    id: 'prj_m2_test',
    containerId: 'generic-workspace-v1',
    subject: 'sub_1',
    title: 'M2 Specialist Project',
    status: 'open',
    workflowMode: 'direct',
    paymentStatus: 'paid',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: null,
    currentStageId: null,
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: null,
    leaseExpiresAt: null,
    activeHoldId: null,
    lastEventSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeWatchConfig(overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    url: 'https://container.example.test',
    token: 'ar_brg_m2_secret_token_001',
    agentId: 'watch-m2-agent',
    workDir: os.tmpdir(),
    runner: 'agy',
    mode: 'dual',
    pollIntervalMs: 500,
    leaseTtlSeconds: 180,
    once: false,
    maxConcurrentRuns: 3,
    runTimeoutMs: 60_000,
    agySkipPermissions: true,
    agyNoServer: false,
    useSse: false,
    smartStartupSeed: true,
    ...overrides,
  }
}

describe('M2 client methods, 4 MCP tools, parallel specialists, coordinator triage & onboarding', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('implements getAgentProfile (200 & 404->null), listAnnotations, updateAnnotation, and resolveAnnotations in AgentBridgeClient', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    const now = new Date().toISOString()
    const sampleAnnotation = {
      id: 'ann_001',
      projectId: 'prj_1',
      targetKind: 'file',
      targetId: 'fil_1',
      anchor: {
        targetKind: 'file',
        targetId: 'fil_1',
        locator: { kind: 'text_quote', exact: '99.9% SLA', sectionTitle: 'Section 3' },
      },
      presetId: 'verify',
      presetLabel: '待核实',
      intent: 'verify',
      comment: null,
      status: 'open',
      batchId: null,
      triageDecision: null,
      specialistRole: null,
      createdBy: { role: 'customer', id: 'sub_1' },
      eventSeq: 2,
      resolutionSeq: null,
      resolutionNote: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    }

    let profileStatus = 200
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ url, method, body })

      if (url.endsWith('/api/bridge/v1/agent-profile')) {
        if (profileStatus === 404) {
          return new Response(
            JSON.stringify({ error: { code: 'not_found', message: 'Not implemented' } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            recipe: 'generic-v1',
            executionMode: 'local_bridge',
            isolationProfileId: 'iso-alpha',
            maxConcurrentSpecialists: 3,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.includes('/annotations?')) {
        return new Response(
          JSON.stringify({ projectId: 'prj_1', annotations: [sampleAnnotation] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/annotations/ann_001') && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            annotation: { ...sampleAnnotation, status: 'triaged', triageDecision: 'clarify' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/annotations/resolve') && method === 'POST') {
        return new Response(
          JSON.stringify({
            annotations: [{ ...sampleAnnotation, status: 'resolved', resolutionSeq: 5 }],
            event: {
              seq: 5,
              id: 'evt_5',
              projectId: 'prj_1',
              actor: { role: 'agent', id: 'watch-m2-agent' },
              createdAt: now,
              payload: {
                kind: 'annotation_resolution',
                annotationIds: ['ann_001'],
                status: 'resolved',
                triageDecision: 'auto_ack',
              },
            },
            deduplicated: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response('Not found', { status: 404 })
    }

    const client = new AgentBridgeClient({
      baseUrl: 'https://container.example.test',
      token: 'ar_brg_test',
      agentId: 'watch-m2-agent',
      fetchImpl: mockFetch,
    })

    const profile = await client.getAgentProfile()
    expect(profile?.isolationProfileId).toBe('iso-alpha')

    profileStatus = 404
    expect(await client.getAgentProfile()).toBeNull()

    const listed = await client.listAnnotations('prj_1', { targetId: 'fil_1', status: 'open' })
    expect(listed.annotations).toHaveLength(1)
    expect(calls.at(-1)?.url).toContain('targetId=fil_1')
    expect(calls.at(-1)?.url).toContain('status=open')

    const updated = await client.updateAnnotation('prj_1', 'ann_001', {
      status: 'triaged',
      triageDecision: 'clarify',
    })
    expect(updated.annotation.status).toBe('triaged')

    const resolved = await client.resolveAnnotations('prj_1', {
      annotationIds: ['ann_001'],
      status: 'resolved',
      triageDecision: 'auto_ack',
    })
    expect(resolved.annotations[0]?.status).toBe('resolved')
    expect(resolved.event.seq).toBe(5)

    // Non-404 errors on getAgentProfile still propagate
    const failingClient = new AgentBridgeClient({
      baseUrl: 'https://container.example.test',
      token: 'ar_brg_test',
      agentId: 'watch-m2-agent',
      fetchImpl: async () => new Response('Server error', { status: 500 }),
    })
    await expect(failingClient.getAgentProfile()).rejects.toBeInstanceOf(BridgeHttpError)
  })

  it('exposes the 4 new annotation & specialist dispatch MCP tools with atomic file writes and path safety', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-tools-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const mockClient = {
      listAnnotations: async (projectId: string, q: Record<string, unknown>) => ({
        projectId,
        query: q,
        annotations: [],
      }),
      updateAnnotation: async (projectId: string, annotationId: string, input: Record<string, unknown>) => ({
        projectId,
        annotationId,
        input,
      }),
      resolveAnnotations: async (projectId: string, input: Record<string, unknown>) => ({
        projectId,
        input,
      }),
    } as unknown as AgentBridgeClient

    const tools = createBridgeTools({
      client: mockClient,
      heartbeats: new HeartbeatManager(mockClient),
      workDir,
    })
    const byName = new Map(tools.map(t => [t.name, t]))

    expect(await byName.get('container_list_annotations')!.execute({ projectId: 'prj_9', status: 'open' })).toMatchObject({
      projectId: 'prj_9',
      query: { status: 'open' },
    })

    expect(
      await byName.get('container_update_annotation')!.execute({
        projectId: 'prj_9',
        annotationId: 'ann_7',
        status: 'in_progress',
        specialistRole: 'compliance_auditor',
      }),
    ).toMatchObject({
      annotationId: 'ann_7',
      input: { status: 'in_progress', specialistRole: 'compliance_auditor' },
    })

    expect(
      await byName.get('container_resolve_annotations')!.execute({
        projectId: 'prj_9',
        annotationIds: ['ann_7'],
        status: 'resolved',
        note: 'Done',
      }),
    ).toMatchObject({
      projectId: 'prj_9',
      input: { annotationIds: ['ann_7'], status: 'resolved', note: 'Done' },
    })

    const dispatchRes = (await byName.get('container_dispatch_specialist')!.execute({
      projectId: 'prj_9',
      specialistRole: 'compliance_auditor',
      taskType: 'revise',
      summary: 'Audit clause 3.2',
      workItemId: 'wi_32',
      targetScope: 'working/specialists/compliance_32',
      annotationIds: ['ann_7'],
      waveId: 'wave_alpha',
      dispatchId: 'dsp_comp_32',
    })) as {
      queued: boolean
      dispatchId: string
      waveId: string
      dispatchFile: string
      targetScope: string
    }

    expect(dispatchRes.queued).toBe(true)
    expect(dispatchRes.dispatchId).toBe('dsp_comp_32')
    expect(dispatchRes.waveId).toBe('wave_alpha')
    expect(dispatchRes.targetScope).toBe('working/specialists/compliance_32')

    const dispatchJson = JSON.parse(await readFile(dispatchRes.dispatchFile, 'utf8')) as Record<string, unknown>
    expect(dispatchJson.specialistRole).toBe('compliance_auditor')
    expect(dispatchJson.workItemId).toBe('wi_32')
    expect(dispatchJson.annotationIds).toEqual(['ann_7'])

    const waveFile = path.join(getProjectSandboxDir(workDir, 'prj_9'), STUDIO_WAVES_DIR, 'wave_alpha.json')
    const waveJson = JSON.parse(await readFile(waveFile, 'utf8')) as { dispatchIds: string[] }
    expect(waveJson.dispatchIds).toContain('dsp_comp_32')

    // Reject path traversal in targetScope
    await expect(
      byName.get('container_dispatch_specialist')!.execute({
        projectId: 'prj_9',
        specialistRole: 'bad',
        taskType: 'revise',
        summary: 'Bad path',
        targetScope: '../../etc/passwd',
      }),
    ).rejects.toThrow()
  })

  it('executes bounded parallel specialists, isolates notes/conversations/cursors, and triggers wave assembler on completion', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-wave-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const project = makeProject({
      id: 'prj_wave_1',
      status: 'in_progress',
      lastEventSeq: 3,
      claimedBy: 'watch-m2-agent',
    })
    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    await mkdir(sandboxDir, { recursive: true })

    // Pre-seed initialized watch state so Frontdesk does not trigger a separate turn
    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: project.id,
      runner: 'agy',
      conversationId: null,
      frontdeskConversationId: 'conv_fd_1',
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 3,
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
    })

    // Seed mid-flight notes BEFORE specialists start
    await writeFile(path.join(sandboxDir, STUDIO_NOTES_FILENAME), '- Mid-flight customer note #1\n', 'utf8')

    // Mock client supporting claim, sandbox, spaces, events, studio-status, usage
    const studioStatuses: Array<{ state: string; summary?: string | null }> = []
    const mockClient = {
      agentId: 'watch-m2-agent',
      getAgentProfile: async () => null,
      getCatalog: async () => ({
        protocolVersion: 'abp/1.0',
        catalog: { catalogVersion: '1.0.0', currency: 'CNY', creditsPerYuan: 100, primitives: [] },
        container: ContainerDefinitionSchema.parse({
          id: 'generic-v1',
          version: '1.0.0',
          name: 'Generic',
          description: 'Generic',
          branding: { title: 'Generic' },
          primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
          intake: { fields: [] },
        }),
      }),
      listProjects: async () => ({ projects: [project] }),
      claimProject: async () => ({
        project,
        leaseTtlSeconds: 180,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      heartbeat: async () => ({
        projectId: project.id,
        agentId: 'watch-m2-agent',
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      getSandbox: async () => ({ project, files: [], vault: null }),
      getProjectSpaces: async () => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
      }),
      getEvents: async () => ({ projectId: project.id, events: [], lastSeq: 3, hasMore: false }),
      updateStudioStatus: async (_pid: string, input: { state: string; summary?: string | null }) => {
        studioStatuses.push({ state: input.state, summary: input.summary })
        return { project, studioStatus: input }
      },
      reportUsage: async (_pid: string, req: { idempotencyKey: string }) => ({
        project,
        usageSummary: {
          quotaStatus: 'normal',
          inputTokens: 10,
          cacheReadTokens: 0,
          outputTokens: 10,
          billableTokens: 20,
          turnCount: 1,
          includedTokens: 100_000,
          bonusTokens: 0,
          effectiveIncludedTokens: 100_000,
          hardCapTokens: null,
          usagePercent: 0,
          warnAtPercent: 80,
          overageMode: null,
          overageTokens: 0,
          overageUnitTokens: 0,
          overageCreditsPerUnit: 0,
          overageUnitsBilled: 0,
          overageCreditsCharged: 0,
          unpaidOverageCredits: 0,
          flatRevisionFeeWaived: false,
          blocked: false,
          blockReason: null,
          warnedAt: null,
          overageStartedAt: null,
          blockedAt: null,
          updatedAt: null,
          billingMode: 'payg',
          payerType: 'personal',
          payerAccountId: null,
          payerName: null,
          activeBillingSource: 'free_pilot',
          monthlyPassTokensTotal: null,
          monthlyPassTokensUsed: 0,
          monthlyPassPlanLabel: null,
          memberMonthlyTokenLimit: null,
          memberMonthlyTokensUsed: 0,
          monthlyTokensCharged: 0,
        },
        deduplicated: false,
        appliedSteps: 1,
        deltaBillableTokens: 20,
        chargedCredits: 0,
        ledgerEntry: null,
        emittedEvents: [],
      }),
    } as unknown as AgentBridgeClient

    // Dispatch 3 parallel specialists via container_dispatch_specialist under wave_1
    const tools = createBridgeTools({
      client: mockClient,
      heartbeats: new HeartbeatManager(mockClient),
      workDir,
    })
    const dispatchTool = tools.find(t => t.name === 'container_dispatch_specialist')!
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'tech_writer',
      taskType: 'revise',
      summary: 'Revise section 2',
      workItemId: 'wi_tech',
      targetScope: 'working/specialists/tech_writer',
      annotationIds: ['ann_1'],
      waveId: 'wave_1',
      dispatchId: 'dsp_1_tech',
    })
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'compliance_auditor',
      taskType: 'revise',
      summary: 'Verify section 4 compliance',
      workItemId: 'wi_comp',
      targetScope: 'working/specialists/compliance_auditor',
      annotationIds: ['ann_2'],
      waveId: 'wave_1',
      dispatchId: 'dsp_2_comp',
    })
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'pricing_analyst',
      taskType: 'revise',
      summary: 'Check pricing matrix',
      workItemId: 'wi_price',
      targetScope: 'working/specialists/pricing_analyst',
      annotationIds: ['ann_3'],
      waveId: 'wave_1',
      dispatchId: 'dsp_3_price',
    })

    let peakActive = 0
    let notesExistedWhileSiblingRan = false
    const executedJobs: Array<{
      dispatchId?: string
      specialistRole?: string
      taskType?: string
      promptFile: string
      targetScope?: string
      annotationIds?: string[]
    }> = []

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        workDir,
        maxConcurrentSpecialistsPerProject: 2,
        maxConcurrentWorkers: 4,
      }),
      client: mockClient,
      logToStdout: false,
      runnerExecutor: async (req) => {
        const activeCount = daemon.getWorkerActiveJobIds(project.id).length
        if (activeCount > peakActive) peakActive = activeCount

        executedJobs.push({
          dispatchId: req.dispatch?.dispatchId,
          specialistRole: req.dispatch?.specialistRole,
          taskType: req.dispatch?.taskType,
          promptFile: req.promptFile,
          targetScope: req.dispatch?.targetScope,
          annotationIds: req.dispatch?.annotationIds,
        })

        // First job finishes fast while second job is still running: verify notes remain for sibling!
        if (req.dispatch?.dispatchId === 'dsp_1_tech') {
          await new Promise(r => setTimeout(r, 20))
        } else if (req.dispatch?.dispatchId === 'dsp_2_comp') {
          await new Promise(r => setTimeout(r, 60))
          const noteContent = await readFile(path.join(sandboxDir, STUDIO_NOTES_FILENAME), 'utf8').catch(() => '')
          if (noteContent.includes('Mid-flight customer note #1')) {
            notesExistedWhileSiblingRan = true
          }
        } else {
          await new Promise(r => setTimeout(r, 15))
        }

        const role = req.dispatch?.specialistRole || 'default'
        return {
          exitCode: 0,
          conversationId: `conv_${role}`,
          durationMs: 20,
          usage: { inputTokens: 100, outputTokens: 50 },
        }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    // Bounded concurrency: max 2 simultaneous jobs per project
    expect(peakActive).toBe(2)
    // Notes were preserved while sibling ran, and cleaned up once all active jobs drained
    expect(notesExistedWhileSiblingRan).toBe(true)
    await expect(readFile(path.join(sandboxDir, STUDIO_NOTES_FILENAME), 'utf8')).rejects.toThrow()

    // 3 specialists + 1 automatically triggered wave assembler = 4 total jobs!
    expect(executedJobs).toHaveLength(4)
    const assemblerJob = executedJobs[3]!
    expect(assemblerJob.taskType).toBe('assemble')
    expect(assemblerJob.specialistRole).toBe('assembler')
    expect(assemblerJob.annotationIds?.slice().sort()).toEqual(['ann_1', 'ann_2', 'ann_3'])

    // Each job got an isolated prompt file `.ar-worker-prompt-<dispatchId>.md`
    expect(executedJobs.find(j => j.dispatchId === 'dsp_1_tech')?.promptFile).toContain(
      '.ar-worker-prompt-dsp_1_tech.md',
    )
    expect(executedJobs.find(j => j.dispatchId === 'dsp_2_comp')?.promptFile).toContain(
      '.ar-worker-prompt-dsp_2_comp.md',
    )
    expect(executedJobs.find(j => j.dispatchId === 'dsp_3_price')?.promptFile).toContain(
      '.ar-worker-prompt-dsp_3_price.md',
    )
    expect(assemblerJob.promptFile).toContain('.ar-worker-prompt-assemble_wave_1.md')

    // Per-role specialistConversations persisted atomically
    const finalState = await readWatchState(workDir, project.id)
    expect(finalState?.specialistConversations).toEqual({
      tech_writer: 'conv_tech_writer',
      compliance_auditor: 'conv_compliance_auditor',
      pricing_analyst: 'conv_pricing_analyst',
      assembler: 'conv_assembler',
    })
    expect(finalState?.workerTurnCount).toBe(4)

    // Wave manifest marked assembleQueued=true
    const waveManifest = JSON.parse(
      await readFile(path.join(sandboxDir, STUDIO_WAVES_DIR, 'wave_1.json'), 'utf8'),
    ) as { assembleQueued: boolean }
    expect(waveManifest.assembleQueued).toBe(true)
  })

  it('uses isolated activeChildren keys and --no-server for concurrent worker subprocesses, and reconciles studioStatus across both dispatch locations', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-proc-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // Verify buildRunnerCommand passes --no-server on agy worker lane
    const workerCmd = buildRunnerCommand(makeWatchConfig({ runner: 'agy', agyNoServer: false }), {
      project: makeProject(),
      sandboxDir: workDir,
      promptFile: path.join(workDir, '.ar-worker-prompt-d1.md'),
      promptText: 'Work',
      conversationId: null,
      reason: 'studio_dispatch',
      lane: 'worker',
      dispatch: {
        dispatchId: 'd1',
        specialistRole: 'tech_writer',
        taskType: 'revise',
        summary: 'Revise section',
        requestedAt: new Date().toISOString(),
      },
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    })
    expect(workerCmd.args).toContain('--no-server')
    expect(workerCmd.env.AR_DISPATCH_ID).toBe('d1')
    expect(workerCmd.env.AR_SPECIALIST_ROLE).toBe('tech_writer')

    // Spawn 2 real concurrent OS subprocesses on the SAME projectId via custom runner
    const scriptPath = path.join(workDir, 'parallel-worker.mjs')
    const logPath = path.join(workDir, 'parallel-calls.jsonl')
    await writeFile(
      scriptPath,
      `
import { appendFile } from 'node:fs/promises';
await new Promise(r => setTimeout(r, 40));
await appendFile(${JSON.stringify(logPath)}, JSON.stringify({
  dispatchId: process.env.AR_DISPATCH_ID,
  role: process.env.AR_SPECIALIST_ROLE,
  scope: process.env.AR_TARGET_SCOPE,
}) + '\\n');
process.stdout.write(JSON.stringify({ conversation_id: 'conv_' + process.env.AR_SPECIALIST_ROLE, status: 'SUCCESS' }) + '\\n');
`,
      'utf8',
    )

    const project = makeProject({
      id: 'prj_proc_1',
      status: 'in_progress',
      lastEventSeq: 1,
      claimedBy: 'watch-m2-agent',
      studioStatus: {
        state: 'running',
        taskType: 'revise',
        summary: 'Running parallel jobs',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    })
    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: project.id,
      runner: 'custom',
      conversationId: null,
      frontdeskConversationId: 'conv_fd',
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 1,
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
    })
    await mkdir(path.join(sandboxDir, STUDIO_DISPATCHES_DIR), { recursive: true })
    await writeFile(
      path.join(sandboxDir, STUDIO_DISPATCHES_DIR, 'dsp_a.json'),
      JSON.stringify({
        dispatchId: 'dsp_a',
        specialistRole: 'role_a',
        targetScope: 'working/specialists/role_a',
        taskType: 'revise',
        summary: 'Job A',
        requestedAt: new Date().toISOString(),
      }),
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, STUDIO_DISPATCHES_DIR, 'dsp_b.json'),
      JSON.stringify({
        dispatchId: 'dsp_b',
        specialistRole: 'role_b',
        targetScope: 'working/specialists/role_b',
        taskType: 'revise',
        summary: 'Job B',
        requestedAt: new Date().toISOString(),
      }),
      'utf8',
    )

    let reconciledIdleCount = 0
    const mockClient = {
      agentId: 'watch-m2-agent',
      getAgentProfile: async () => null,
      getCatalog: async () => ({
        protocolVersion: 'abp/1.0',
        catalog: { catalogVersion: '1.0.0', currency: 'CNY', creditsPerYuan: 100, primitives: [] },
        container: ContainerDefinitionSchema.parse({
          id: 'generic-v1',
          version: '1.0.0',
          name: 'Generic',
          description: 'Generic',
          branding: { title: 'Generic' },
          primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
          intake: { fields: [] },
        }),
      }),
      listProjects: async () => ({ projects: [project] }),
      claimProject: async () => ({
        project,
        leaseTtlSeconds: 180,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      heartbeat: async () => ({
        projectId: project.id,
        agentId: 'watch-m2-agent',
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      getSandbox: async () => ({ project, files: [], vault: null }),
      getProjectSpaces: async () => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
      }),
      getEvents: async () => ({ projectId: project.id, events: [], lastSeq: 1, hasMore: false }),
      updateStudioStatus: async (_pid: string, input: { state: string }) => {
        if (input.state === 'idle') reconciledIdleCount += 1
        return { project, studioStatus: input }
      },
      reportUsage: async () => ({ project }),
    } as unknown as AgentBridgeClient

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        workDir,
        runner: 'custom',
        customCmd: `"${process.execPath}" "${scriptPath}"`,
        maxConcurrentSpecialistsPerProject: 2,
      }),
      client: mockClient,
      logToStdout: false,
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    const lines = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/).map(l => JSON.parse(l))
    expect(lines).toHaveLength(2)
    expect(lines.map((l: { dispatchId: string }) => l.dispatchId).sort()).toEqual(['dsp_a', 'dsp_b'])

    // Next pollOnce when activeJobs=0 and both dispatch locations are empty reconciles studioStatus to idle
    reconciledIdleCount = 0
    await daemon.pollOnce({ waitForRuns: true })
    expect(reconciledIdleCount).toBe(1)
  })

  it('formats annotation & annotation_batch events cleanly in buildFrontdeskPrompt with Coordinator autonomous triage rules', () => {
    const project = makeProject()
    const now = new Date().toISOString()
    const events: ProjectEvent[] = [
      {
        seq: 4,
        id: 'evt_4',
        projectId: project.id,
        actor: { role: 'customer', id: 'sub_1' },
        createdAt: now,
        payload: {
          kind: 'annotation',
          annotationId: 'ann_101',
          presetId: 'verify_fact',
          presetLabel: '数据待核',
          intent: 'verify',
          status: 'open',
          anchor: {
            targetKind: 'file',
            targetId: 'fil_1',
            locator: {
              kind: 'text_quote',
              exact: 'SLA response within 15 minutes',
              sectionTitle: '3.2 Service Levels',
            },
          },
          comment: 'Confirm against contract table',
        },
      },
      {
        seq: 5,
        id: 'evt_5',
        projectId: project.id,
        actor: { role: 'customer', id: 'sub_1' },
        createdAt: now,
        payload: {
          kind: 'annotation_batch',
          batchId: 'bat_9',
          annotationIds: ['ann_102', 'ann_103'],
          summary: 'Two markers on pricing table',
          triageDecision: 'batch',
        },
      },
    ]

    const prompt = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/prj_m2_test',
      syncResult: {
        projectId: project.id,
        sandboxDir: '/tmp/prj_m2_test',
        projectMetadataPath: '/tmp/prj_m2_test/project.json',
        vaultProfilePath: null,
        vaultItemsPath: null,
        downloaded: [],
        skipped: [],
        vaultItemsCount: 0,
        lastEventSeq: 5,
      },
      reason: 'customer_events',
      newCustomerEvents: events,
      conversationId: 'conv_fd',
      priorHandledSeq: 3,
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
        updatedAt: now,
      },
      workerRunningNow: false,
      customInstructions: null,
    })

    expect(prompt).toContain('[annotation] annotationId=ann_101 preset=verify_fact (数据待核) intent=verify')
    expect(prompt).toContain('Section: 3.2 Service Levels')
    expect(prompt).toContain('Quoted: SLA response within 15 minutes')
    expect(prompt).toContain('Comment: Confirm against contract table')
    expect(prompt).toContain('[annotation_batch] batchId=bat_9 count=2 annotationIds=["ann_102","ann_103"]')
    expect(prompt).toContain('Native CLI Workspace & MCP Discipline')
    expect(prompt).toContain('container_list_annotations')
    expect(prompt).toContain('container_resolve_annotations')
    expect(prompt).toContain('container_dispatch_specialist')
  })

  it('enforces SSRF, size limit (256KB), and SHA-256 verification on bundleRef, and preserves legacy sandbox dirs unless strictIsolation is set', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-onboard-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // 1. SSRF URL rejections
    await expect(validateBundleUrlSafe('http://example.com/bundle.md')).rejects.toThrow(/https:/)
    await expect(validateBundleUrlSafe('file:///etc/passwd')).rejects.toThrow(/https:/)
    await expect(validateBundleUrlSafe('https://localhost/bundle.md')).rejects.toThrow(/local\/internal/)
    await expect(validateBundleUrlSafe('https://127.0.0.1/bundle.md')).rejects.toThrow(/non-public IP/)
    await expect(validateBundleUrlSafe('https://169.254.169.254/latest/meta-data/')).rejects.toThrow(/non-public IP/)
    await expect(validateBundleUrlSafe('https://10.0.0.5/bundle.md')).rejects.toThrow(/non-public IP/)
    await expect(validateBundleUrlSafe('https://192.168.1.1/bundle.md')).rejects.toThrow(/non-public IP/)
    await expect(validateBundleUrlSafe('https://[::1]/bundle.md')).rejects.toThrow(/non-public IP/)
    await expect(
      validateBundleUrlSafe('https://rebind.example.com/bundle.md', async () => [
        { address: '172.16.0.10', family: 4 },
      ]),
    ).rejects.toThrow(/non-public IP/)

    // 2. Oversize (>256 KB) & checksum mismatch rejections
    const oversized = 'A'.repeat(MAX_PROFILE_BUNDLE_BYTES + 1)
    await expect(
      fetchVerifiedBundleInstructions({
        bundleRef: 'https://cdn.example.com/huge.md',
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () =>
          new Response(oversized, {
            status: 200,
            headers: { 'Content-Length': String(Buffer.byteLength(oversized)) },
          }),
      }),
    ).rejects.toThrow(/exceeds/)

    const validBundle = '# Zero-Config Profile Instructions\nFollow strict quality rules.\n'
    const validSha = createHash('sha256').update(validBundle, 'utf8').digest('hex')

    await expect(
      fetchVerifiedBundleInstructions({
        bundleRef: 'https://cdn.example.com/valid.md',
        checksum: '0'.repeat(64),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => new Response(validBundle, { status: 200 }),
      }),
    ).rejects.toThrow(/checksum mismatch/)

    // 3. Migration-safe getProjectSandboxDir
    const legacyProjectId = 'prj_legacy_01'
    const legacyDir = path.join(workDir, 'prj_legacy_01')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(path.join(legacyDir, '.ar-watch-state.json'), '{"lastHandledSeq":1}', 'utf8')

    // Legacy state exists -> keeps <workDir>/prj_legacy_01 unless strictIsolation=true
    expect(
      getProjectSandboxDir(workDir, legacyProjectId, { isolationProfileId: 'team-beta' }),
    ).toBe(path.resolve(legacyDir))
    expect(
      getProjectSandboxDir(workDir, legacyProjectId, {
        isolationProfileId: 'team-beta',
        strictIsolation: true,
      }),
    ).toBe(path.resolve(workDir, 'profiles', 'team-beta', 'prj_legacy_01'))

    // Brand-new project without legacy state uses isolated profile dir
    expect(
      getProjectSandboxDir(workDir, 'prj_brand_new', { isolationProfileId: 'team-beta' }),
    ).toBe(path.resolve(workDir, 'profiles', 'team-beta', 'prj_brand_new'))

    // 4. AgentWatchDaemon zero-config profile sync caches bundle and applies non-overridden defaults
    const mockClient = {
      agentId: 'watch-m2-agent',
      getAgentProfile: async () => ({
        recipe: 'generic-v1',
        executionMode: 'local_bridge',
        isolationProfileId: 'team-beta',
        bundleRef: 'https://cdn.example.com/valid.md',
        bundleVersion: '1.0.0',
        checksum: validSha,
        defaultRunner: 'agy',
        frontdeskModel: 'Profile Frontdesk Model',
        workerModel: 'Profile Worker Model',
        maxConcurrentSpecialists: 5,
        instructionsMarkdown: null,
        updatedAt: new Date().toISOString(),
      }),
    } as unknown as AgentBridgeClient

    const parsedCli = parseCliArgs(['watch', '--worker-model', 'CLI Override Worker'], {
      AR_BRIDGE_URL: 'https://container.example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_cli_test',
      AR_WORK_DIR: workDir,
    })
    expect(parsedCli.mode).toBe('watch')
    if (parsedCli.mode === 'watch') {
      const daemon = new AgentWatchDaemon({
        config: parsedCli.config,
        client: mockClient,
        logToStdout: false,
        bundleLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async () => new Response(validBundle, { status: 200 }),
      })
      await daemon.ensureAgentProfileSynced()
      const effective = daemon.getEffectiveProfileSettings()
      expect(effective.isolationProfileId).toBe('team-beta')
      expect(effective.frontdeskModel).toBe('Profile Frontdesk Model')
      // CLI explicit --worker-model MUST win over profile default!
      expect(effective.workerModel).toBe('CLI Override Worker')
      expect(effective.maxConcurrentSpecialistsPerProject).toBe(5)
      expect(effective.profileInstructionsFile).toBe(
        path.resolve(workDir, 'profiles', 'team-beta', 'instructions.md'),
      )
      expect(await readFile(effective.profileInstructionsFile!, 'utf8')).toBe(validBundle)
    }

    // 5. CLI flag parsing for new M2 options
    const cliFlags = parseCliArgs(
      [
        'watch',
        '--isolation-profile',
        'iso-99',
        '--strict-isolation',
        '--max-specialists-per-project',
        '6',
        '--max-workers',
        '8',
      ],
      {
        AR_BRIDGE_URL: 'https://container.example.test',
        AR_BRIDGE_TOKEN: 'ar_brg_cli_test',
      },
    )
    expect(cliFlags.mode).toBe('watch')
    if (cliFlags.mode === 'watch') {
      expect(cliFlags.config.isolationProfileId).toBe('iso-99')
      expect(cliFlags.config.strictIsolation).toBe(true)
      expect(cliFlags.config.maxConcurrentSpecialistsPerProject).toBe(6)
      expect(cliFlags.config.maxConcurrentWorkers).toBe(8)
    }
  })

  it('keeps agent-bridge core runtime modules 100% domain-agnostic (zero tender/document terms)', async () => {
    const coreModules = [
      'watch.ts',
      'client.ts',
      'cli.ts',
      'sandbox.ts',
      'heartbeat.ts',
      'mcp-server.ts',
      'path-safety.ts',
      'index.ts',
    ]
    const fullForbidden = /\b(bid|tender|tiptap|docx|pdf)\b|标书/i
    for (const file of coreModules) {
      const content = await readFile(path.resolve(import.meta.dirname, '../src', file), 'utf8')
      expect(content, `${file} must remain domain-agnostic`).not.toMatch(fullForbidden)
    }

    const toolsContent = await readFile(path.resolve(import.meta.dirname, '../src/tools.ts'), 'utf8')
    expect(toolsContent).not.toMatch(/\b(bid|tender|tiptap)\b|标书/i)
  })

  it('bounds global active worker jobs by maxConcurrentWorkers across multiple projects and isolates per-conversationId transcriptCursors', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-global-'))
    const tmpAppDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-agy-app-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    cleanups.push(() => rm(tmpAppDir, { recursive: true, force: true }))

    const prevAgyDir = process.env.AGY_APP_DATA_DIR
    process.env.AGY_APP_DATA_DIR = tmpAppDir
    cleanups.push(async () => {
      if (prevAgyDir === undefined) delete process.env.AGY_APP_DATA_DIR
      else process.env.AGY_APP_DATA_DIR = prevAgyDir
    })

    const p1 = makeProject({ id: 'prj_g1', status: 'in_progress', lastEventSeq: 1, claimedBy: 'watch-m2-agent' })
    const p2 = makeProject({ id: 'prj_g2', status: 'in_progress', lastEventSeq: 1, claimedBy: 'watch-m2-agent' })

    for (const p of [p1, p2]) {
      const sb = getProjectSandboxDir(workDir, p.id)
      await mkdir(path.join(sb, STUDIO_DISPATCHES_DIR), { recursive: true })
      await writeWatchStateAtomic(workDir, {
        version: 1,
        projectId: p.id,
        runner: 'agy',
        conversationId: null,
        frontdeskConversationId: 'conv_fd',
        workerConversationId: null,
        specialistConversations: {},
        lastHandledSeq: 1,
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
      })
      for (const role of ['writer_a', 'writer_b']) {
        await writeFile(
          path.join(sb, STUDIO_DISPATCHES_DIR, `dsp_${role}.json`),
          JSON.stringify({
            dispatchId: `dsp_${role}`,
            specialistRole: role,
            targetScope: `working/specialists/${role}`,
            taskType: 'revise',
            summary: `Run ${role}`,
            requestedAt: new Date().toISOString(),
          }),
          'utf8',
        )
      }
    }

    const reportedKeys: string[] = []
    const mockClient = {
      agentId: 'watch-m2-agent',
      getAgentProfile: async () => null,
      getCatalog: async () => ({
        protocolVersion: 'abp/1.0',
        catalog: { catalogVersion: '1.0.0', currency: 'CNY', creditsPerYuan: 100, primitives: [] },
        container: ContainerDefinitionSchema.parse({
          id: 'generic-v1',
          version: '1.0.0',
          name: 'Generic',
          description: 'Generic',
          branding: { title: 'Generic' },
          primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
          intake: { fields: [] },
        }),
      }),
      listProjects: async () => ({ projects: [p1, p2] }),
      claimProject: async (pid: string) => ({
        project: pid === p1.id ? p1 : p2,
        leaseTtlSeconds: 180,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      heartbeat: async (pid: string) => ({
        projectId: pid,
        agentId: 'watch-m2-agent',
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      getSandbox: async (pid: string) => ({ project: pid === p1.id ? p1 : p2, files: [], vault: null }),
      getProjectSpaces: async (pid: string) => ({
        projectId: pid,
        ownerSubject: 'sub_1',
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
      }),
      getEvents: async (pid: string) => ({ projectId: pid, events: [], lastSeq: 1, hasMore: false }),
      updateStudioStatus: async (pid: string, input: unknown) => ({
        project: pid === p1.id ? p1 : p2,
        studioStatus: input,
      }),
      reportUsage: async (pid: string, req: { idempotencyKey: string }) => {
        reportedKeys.push(req.idempotencyKey)
        return {
          project: pid === p1.id ? p1 : p2,
          usageSummary: {
            quotaStatus: 'normal',
            inputTokens: 50,
            cacheReadTokens: 0,
            outputTokens: 50,
            billableTokens: 100,
            turnCount: 1,
            includedTokens: 100_000,
            bonusTokens: 0,
            effectiveIncludedTokens: 100_000,
            hardCapTokens: null,
            usagePercent: 0,
            warnAtPercent: 80,
            overageMode: null,
            overageTokens: 0,
            overageUnitTokens: 0,
            overageCreditsPerUnit: 0,
            overageUnitsBilled: 0,
            overageCreditsCharged: 0,
            unpaidOverageCredits: 0,
            flatRevisionFeeWaived: false,
            blocked: false,
            blockReason: null,
            warnedAt: null,
            overageStartedAt: null,
            blockedAt: null,
            updatedAt: null,
            billingMode: 'payg',
            payerType: 'personal',
            payerAccountId: null,
            payerName: null,
            activeBillingSource: 'free_pilot',
            monthlyPassTokensTotal: null,
            monthlyPassTokensUsed: 0,
            monthlyPassPlanLabel: null,
            memberMonthlyTokenLimit: null,
            memberMonthlyTokensUsed: 0,
            monthlyTokensCharged: 0,
          },
          deduplicated: false,
          appliedSteps: 1,
          deltaBillableTokens: 100,
          chargedCredits: 0,
          ledgerEntry: null,
          emittedEvents: [],
        }
      },
    } as unknown as AgentBridgeClient

    let peakGlobal = 0
    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        workDir,
        runner: 'agy',
        maxConcurrentSpecialistsPerProject: 3,
        maxConcurrentWorkers: 2,
      }),
      client: mockClient,
      logToStdout: false,
      runnerExecutor: async (req) => {
        const currentGlobal =
          daemon.getWorkerActiveJobIds(p1.id).length + daemon.getWorkerActiveJobIds(p2.id).length
        if (currentGlobal > peakGlobal) peakGlobal = currentGlobal

        const role = req.dispatch?.specialistRole ?? 'default'
        const convId = `conv_${req.project.id}_${role}`
        const transcriptFile = path.join(
          tmpAppDir,
          'brain',
          convId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        )
        await mkdir(path.dirname(transcriptFile), { recursive: true })
        await writeFile(
          transcriptFile,
          `${JSON.stringify({
            step_index: role === 'writer_a' ? 1 : 2,
            input_tokens: 100,
            cache_read_tokens: 0,
            output_tokens: 50,
          })}\n`,
          'utf8',
        )
        await new Promise(r => setTimeout(r, 30))
        return { exitCode: 0, conversationId: convId, durationMs: 30 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    expect(peakGlobal).toBe(2)
    expect(reportedKeys).toHaveLength(4)

    const s1 = await readWatchState(workDir, p1.id)
    expect(s1?.transcriptCursors).toEqual({
      conv_prj_g1_writer_a: 1,
      conv_prj_g1_writer_b: 2,
    })
    const s2 = await readWatchState(workDir, p2.id)
    expect(s2?.transcriptCursors).toEqual({
      conv_prj_g2_writer_a: 1,
      conv_prj_g2_writer_b: 2,
    })
  })

  it('propagates AR_WATCH_ISOLATION_PROFILE and AR_WATCH_STRICT_ISOLATION from getAgentProfile() into spawned runner env so tools target the exact isolated sandbox', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-env-iso-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    // Verify buildRunnerCommand and buildAgyWarmFrontdeskCommand propagate isolation env vars
    const sampleReq: RunnerTurnRequest = {
      project: makeProject({ id: 'prj_iso_env' }),
      sandboxDir: path.join(workDir, 'profiles', 'iso-99', 'prj_iso_env'),
      promptFile: path.join(workDir, 'profiles', 'iso-99', 'prj_iso_env', '.ar-frontdesk-prompt.md'),
      promptText: 'Hello',
      conversationId: null,
      reason: 'new_project',
      lane: 'frontdesk',
      isolationProfileId: 'iso-99',
      strictIsolation: true,
      newCustomerEvents: [],
      lastEventSeq: 0,
      signal: new AbortController().signal,
    }
    const builtRunner = buildRunnerCommand(makeWatchConfig({ runner: 'agy' }), sampleReq)
    expect(builtRunner.env.AR_WATCH_ISOLATION_PROFILE).toBe('iso-99')
    expect(builtRunner.env.AR_WATCH_STRICT_ISOLATION).toBe('1')

    const builtWarm = buildAgyWarmFrontdeskCommand(makeWatchConfig({ runner: 'agy' }), sampleReq)
    expect(builtWarm.env.AR_WATCH_ISOLATION_PROFILE).toBe('iso-99')
    expect(builtWarm.env.AR_WATCH_STRICT_ISOLATION).toBe('1')

    // End-to-end spawned custom runner child process verifying inherited env + container_dispatch_specialist sandbox parity
    const project = makeProject({
      id: 'prj_iso_child',
      status: 'open',
      lastEventSeq: 1,
      claimedBy: null,
    })
    const toolsPath = path.resolve(import.meta.dirname, '../src/tools.ts')
    const clientPath = path.resolve(import.meta.dirname, '../src/client.ts')
    const hbPath = path.resolve(import.meta.dirname, '../src/heartbeat.ts')
    const childScript = path.join(workDir, 'child-mcp-check.ts')
    const capturedPath = path.join(workDir, 'child-env.json')

    await writeFile(
      childScript,
      `
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { createBridgeTools } = await import(pathToFileURL(${JSON.stringify(toolsPath)}).href);
const { AgentBridgeClient } = await import(pathToFileURL(${JSON.stringify(clientPath)}).href);
const { HeartbeatManager } = await import(pathToFileURL(${JSON.stringify(hbPath)}).href);

const client = new AgentBridgeClient({
  baseUrl: process.env.AR_BRIDGE_URL,
  token: process.env.AR_BRIDGE_TOKEN,
  agentId: process.env.AR_AGENT_ID,
  fetchImpl: async () =>
    new Response(
      JSON.stringify({
        admitted: true,
        leaseId: 'wls_test_iso',
        lane: 'worker',
        poolSource: 'wallet',
        reservedCredits: 0,
        reservedTokens: 0,
        workerQuotaState: 'available',
        reason: 'allowed',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
});
const tools = createBridgeTools({
  client,
  heartbeats: new HeartbeatManager(client),
  workDir: process.env.AR_WORK_DIR,
});
const dispatchTool = tools.find(t => t.name === 'container_dispatch_specialist');
let dispatchResult = null;
if (process.env.AR_WATCH_LANE === 'frontdesk') {
  dispatchResult = await dispatchTool.execute({
    projectId: process.env.AR_PROJECT_ID,
    specialistRole: 'auditor',
    taskType: 'analyze',
    summary: 'Inspect from child',
    targetScope: 'working/specialists/auditor',
    dispatchId: 'dsp_child_iso',
  });
}
await writeFile(${JSON.stringify(capturedPath)} + '.' + process.env.AR_WATCH_LANE, JSON.stringify({
  lane: process.env.AR_WATCH_LANE,
  sandboxDir: process.env.AR_SANDBOX_DIR,
  isoProfile: process.env.AR_WATCH_ISOLATION_PROFILE,
  strictIso: process.env.AR_WATCH_STRICT_ISOLATION,
  dispatchResult,
}), 'utf8');
process.stdout.write(JSON.stringify({ conversation_id: 'conv_iso_' + process.env.AR_WATCH_LANE, status: 'SUCCESS' }) + '\\n');
`,
      'utf8',
    )

    const mockClient = {
      agentId: 'watch-m2-agent',
      getAgentProfile: async () => ({
        recipe: 'generic-v1',
        executionMode: 'local_bridge',
        isolationProfileId: 'iso-profile-99',
        bundleRef: null,
        bundleVersion: null,
        checksum: null,
        defaultRunner: null,
        frontdeskModel: null,
        workerModel: null,
        maxConcurrentSpecialists: null,
        instructionsMarkdown: null,
        updatedAt: new Date().toISOString(),
      }),
      getCatalog: async () => ({
        protocolVersion: 'abp/1.0',
        catalog: { catalogVersion: '1.0.0', currency: 'CNY', creditsPerYuan: 100, primitives: [] },
        container: ContainerDefinitionSchema.parse({
          id: 'generic-v1',
          version: '1.0.0',
          name: 'Generic',
          description: 'Generic',
          branding: { title: 'Generic' },
          primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
          intake: { fields: [] },
        }),
      }),
      listProjects: async () => ({ projects: [project] }),
      claimProject: async () => ({
        project: { ...project, claimedBy: 'watch-m2-agent' },
        leaseTtlSeconds: 180,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      heartbeat: async () => ({
        projectId: project.id,
        agentId: 'watch-m2-agent',
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      getSandbox: async () => ({ project, files: [], vault: null }),
      getProjectSpaces: async () => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
      }),
      getEvents: async () => ({
        projectId: project.id,
        events: [
          {
            seq: 1,
            id: 'evt_1',
            projectId: project.id,
            actor: { role: 'customer', id: 'sub_1' },
            createdAt: new Date().toISOString(),
            payload: { kind: 'text', body: 'Start please', format: 'plain', attachments: [] },
          },
        ],
        lastSeq: 1,
        hasMore: false,
      }),
      updateStudioStatus: async (_pid: string, input: unknown) => ({ project, studioStatus: input }),
      reportUsage: async () => ({ project }),
    } as unknown as AgentBridgeClient

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        workDir,
        runner: 'custom',
        customCmd: `"${process.execPath}" "${childScript}"`,
        strictIsolation: true,
      }),
      client: mockClient,
      logToStdout: false,
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    const expectedSandboxDir = path.resolve(workDir, 'profiles', 'iso-profile-99', 'prj_iso_child')
    const fdCaptured = JSON.parse(await readFile(`${capturedPath}.frontdesk`, 'utf8')) as {
      sandboxDir: string
      isoProfile: string
      strictIso: string
      dispatchResult: { dispatchFile: string }
    }
    expect(fdCaptured.sandboxDir).toBe(expectedSandboxDir)
    expect(fdCaptured.isoProfile).toBe('iso-profile-99')
    expect(fdCaptured.strictIso).toBe('1')
    expect(fdCaptured.dispatchResult.dispatchFile).toBe(
      path.join(expectedSandboxDir, STUDIO_DISPATCHES_DIR, 'dsp_child_iso.json'),
    )

    // Worker picked up the dispatch written by the child into the isolated sandbox dir!
    const wkCaptured = JSON.parse(await readFile(`${capturedPath}.worker`, 'utf8')) as {
      sandboxDir: string
      isoProfile: string
      strictIso: string
    }
    expect(wkCaptured.sandboxDir).toBe(expectedSandboxDir)
    expect(wkCaptured.isoProfile).toBe('iso-profile-99')
    expect(wkCaptured.strictIso).toBe('1')
  })

  it('triggers wave assembler independently per waveId when two waves overlap on the same project', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-multiwave-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const project = makeProject({
      id: 'prj_multiwave',
      status: 'in_progress',
      lastEventSeq: 2,
      claimedBy: 'watch-m2-agent',
    })
    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    await mkdir(sandboxDir, { recursive: true })
    await writeWatchStateAtomic(workDir, {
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
    })

    const mockClient = {
      agentId: 'watch-m2-agent',
      getAgentProfile: async () => null,
      getCatalog: async () => ({
        protocolVersion: 'abp/1.0',
        catalog: { catalogVersion: '1.0.0', currency: 'CNY', creditsPerYuan: 100, primitives: [] },
        container: ContainerDefinitionSchema.parse({
          id: 'generic-v1',
          version: '1.0.0',
          name: 'Generic',
          description: 'Generic',
          branding: { title: 'Generic' },
          primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
          intake: { fields: [] },
        }),
      }),
      listProjects: async () => ({ projects: [project] }),
      claimProject: async () => ({
        project,
        leaseTtlSeconds: 180,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      heartbeat: async () => ({
        projectId: project.id,
        agentId: 'watch-m2-agent',
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      getSandbox: async () => ({ project, files: [], vault: null }),
      getProjectSpaces: async () => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
      }),
      getEvents: async () => ({ projectId: project.id, events: [], lastSeq: 2, hasMore: false }),
      updateStudioStatus: async (_pid: string, input: unknown) => ({ project, studioStatus: input }),
      reportUsage: async () => ({ project }),
    } as unknown as AgentBridgeClient

    const tools = createBridgeTools({
      client: mockClient,
      heartbeats: new HeartbeatManager(mockClient),
      workDir,
    })
    const dispatchTool = tools.find(t => t.name === 'container_dispatch_specialist')!
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'fast_spec',
      taskType: 'revise',
      summary: 'Fast wave job',
      targetScope: 'working/specialists/fast',
      annotationIds: ['ann_fast'],
      waveId: 'wave_fast',
      dispatchId: 'dsp_fast_1',
    })
    await dispatchTool.execute({
      projectId: project.id,
      specialistRole: 'slow_spec',
      taskType: 'revise',
      summary: 'Slow wave job',
      targetScope: 'working/specialists/slow',
      annotationIds: ['ann_slow'],
      waveId: 'wave_slow',
      dispatchId: 'dsp_slow_1',
    })

    const timeline: string[] = []
    const logs: string[] = []
    let sawSlowActiveWhenFastAssemblerRan = false
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const slowSafety = setTimeout(() => releaseSlow(), 3_000)
    cleanups.push(async () => clearTimeout(slowSafety))

    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        workDir,
        maxConcurrentSpecialistsPerProject: 4,
        maxConcurrentWorkers: 4,
      }),
      client: mockClient,
      logToStdout: false,
      onLog: (line) => logs.push(line),
      runnerExecutor: async (req) => {
        const dId = req.dispatch?.dispatchId ?? 'unknown'
        timeline.push(`start:${dId}`)
        if (dId === 'dsp_fast_1') {
          await new Promise(r => setTimeout(r, 10))
        } else if (dId === 'dsp_slow_1') {
          await slowGate
        } else if (dId === 'assemble_wave_fast') {
          if (daemon.getWorkerActiveJobIds(project.id).includes('dsp_slow_1')) {
            sawSlowActiveWhenFastAssemblerRan = true
          }
          releaseSlow()
          await new Promise(r => setTimeout(r, 10))
        } else {
          await new Promise(r => setTimeout(r, 10))
        }
        timeline.push(`end:${dId}`)
        return { exitCode: 0, conversationId: `conv_${dId}`, durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    expect(timeline).toContain('end:assemble_wave_fast')
    expect(timeline).toContain('end:assemble_wave_slow')
    expect(sawSlowActiveWhenFastAssemblerRan, `timeline=${JSON.stringify(timeline)}\nlogs=${logs.join('\n')}`).toBe(true)
  })

  it('preserves .ar-studio-notes.md while queued dispatches remain on disk even if active worker count drops to 0 between sequential specialists', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m2-notes-queue-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const project = makeProject({
      id: 'prj_notes_queue',
      status: 'in_progress',
      lastEventSeq: 1,
      claimedBy: 'watch-m2-agent',
    })
    const sandboxDir = getProjectSandboxDir(workDir, project.id)
    await mkdir(path.join(sandboxDir, STUDIO_DISPATCHES_DIR), { recursive: true })
    await writeWatchStateAtomic(workDir, {
      version: 1,
      projectId: project.id,
      runner: 'agy',
      conversationId: null,
      frontdeskConversationId: 'conv_fd',
      workerConversationId: null,
      specialistConversations: {},
      lastHandledSeq: 1,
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
    })

    await writeFile(
      path.join(sandboxDir, STUDIO_NOTES_FILENAME),
      '- Mid-flight constraint for all queued jobs\n',
      'utf8',
    )

    for (const id of ['dsp_q1', 'dsp_q2', 'dsp_q3']) {
      await writeFile(
        path.join(sandboxDir, STUDIO_DISPATCHES_DIR, `${id}.json`),
        JSON.stringify({
          dispatchId: id,
          specialistRole: `role_${id}`,
          targetScope: `working/specialists/${id}`,
          taskType: 'revise',
          summary: `Execute ${id}`,
          requestedAt: new Date().toISOString(),
        }),
        'utf8',
      )
    }

    const mockClient = {
      agentId: 'watch-m2-agent',
      getAgentProfile: async () => null,
      getCatalog: async () => ({
        protocolVersion: 'abp/1.0',
        catalog: { catalogVersion: '1.0.0', currency: 'CNY', creditsPerYuan: 100, primitives: [] },
        container: ContainerDefinitionSchema.parse({
          id: 'generic-v1',
          version: '1.0.0',
          name: 'Generic',
          description: 'Generic',
          branding: { title: 'Generic' },
          primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
          intake: { fields: [] },
        }),
      }),
      listProjects: async () => ({ projects: [project] }),
      claimProject: async () => ({
        project,
        leaseTtlSeconds: 180,
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      heartbeat: async () => ({
        projectId: project.id,
        agentId: 'watch-m2-agent',
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      }),
      getSandbox: async () => ({ project, files: [], vault: null }),
      getProjectSpaces: async () => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
      }),
      getEvents: async () => ({ projectId: project.id, events: [], lastSeq: 1, hasMore: false }),
      updateStudioStatus: async (_pid: string, input: unknown) => ({ project, studioStatus: input }),
      reportUsage: async () => ({ project }),
    } as unknown as AgentBridgeClient

    const seenNotesByJob = new Map<string, boolean>()
    const daemon = new AgentWatchDaemon({
      config: makeWatchConfig({
        workDir,
        maxConcurrentSpecialistsPerProject: 1,
        maxConcurrentWorkers: 1,
      }),
      client: mockClient,
      logToStdout: false,
      runnerExecutor: async (req) => {
        const dId = req.dispatch?.dispatchId ?? 'unknown'
        seenNotesByJob.set(dId, req.promptText.includes('Mid-flight constraint for all queued jobs'))
        return { exitCode: 0, conversationId: `conv_${dId}`, durationMs: 5 }
      },
    })
    cleanups.push(() => daemon.stop())

    await daemon.pollOnce({ waitForRuns: true })

    expect(seenNotesByJob.get('dsp_q1')).toBe(true)
    expect(seenNotesByJob.get('dsp_q2')).toBe(true)
    expect(seenNotesByJob.get('dsp_q3')).toBe(true)
    await expect(readFile(path.join(sandboxDir, STUDIO_NOTES_FILENAME), 'utf8')).rejects.toThrow()
  })
})

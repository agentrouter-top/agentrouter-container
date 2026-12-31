import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ProjectSchema,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { TOOL_GROUP_METADATA } from '../src/tool-profiles.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import {
  buildFrontdeskAlignmentRhythmLines,
  buildWorkerDispatchFocusLine,
  DEFAULT_DISPATCH_CUSTOMER_MILESTONE,
  formatDispatchCustomerMilestone,
  sanitizeDispatchFocus,
} from '../src/watch/progressive-alignment.ts'
import { buildFrontdeskPrompt, buildWorkerPrompt } from '../src/watch/prompt-builders.ts'
import { parseStudioDispatchContent } from '../src/watch/state.ts'
import { translateToolCallToCustomerLabel } from '../src/watch/swarm-relay/teamwork-milestones.ts'
import type { PromptSyncResult, StudioStatusFile } from '../src/watch/types.ts'
import {
  CLOUD_WORKSPACE_AGENTS_MD_FILENAME,
  renderCloudWorkspaceAgentsMd,
} from '../src/watch/workspace-agents-md.ts'
import { DEFAULT_WORKSPACE_PACK_DIR } from '../src/watch/workspace-pack.ts'

function makeProject(overrides: Partial<Project> = {}): Project {
  return ProjectSchema.parse({
    id: 'prj_align_01',
    containerId: 'advisory-ops-v1',
    subject: 'sub_customer_01',
    title: '园区数字化改造总体方案',
    status: 'in_progress',
    workflowMode: 'direct',
    uploadUnlocked: true,
    paymentStatus: 'waived',
    intakeData: {},
    lastEventSeq: 12,
    createdAt: '2026-12-29T05:00:00.000Z',
    updatedAt: '2026-12-29T05:05:00.000Z',
    ...overrides,
  })
}

function makeSyncResult(sandboxDir: string): PromptSyncResult {
  return {
    projectId: 'prj_align_01',
    sandboxDir,
    projectMetadataPath: path.join(sandboxDir, 'project.json'),
    vaultProfilePath: null,
    vaultItemsPath: null,
    downloaded: [],
    skipped: [],
    vaultItemsCount: 0,
    lastEventSeq: 12,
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
    updatedAt: '2026-12-29T05:05:00.000Z',
  }
}

function makeCustomerEvent(body: string, seq = 13): ProjectEvent {
  return {
    seq,
    id: `evt_${seq}`,
    projectId: 'prj_align_01',
    actor: { role: 'customer', id: 'sub_customer_01' },
    createdAt: '2026-12-29T05:06:00.000Z',
    payload: { kind: 'text', body, format: 'markdown', attachments: [] },
  }
}

describe('Progressive Modular Alignment & Selective Dispatch', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('guides Frontdesk Lead across cold & warm turns without post-Turn-1 autopilot or warm prompt bloat', () => {
    const project = makeProject()
    const syncResult = makeSyncResult('/tmp/ar-align-test')

    const coldPrompt = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('帮我规划这份园区数字化改造方案')],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })

    expect(coldPrompt).toContain('**Studio Handoff**')
    expect(coldPrompt).toContain('**Progressive Alignment & Selective Dispatch**')
    expect(coldPrompt).toContain('2–3 concrete design options')
    expect(coldPrompt).toContain('never auto-pilot')
    expect(coldPrompt).toContain('`focus`')
    expect(coldPrompt).toContain('直接按推荐全做')

    const warmPrompt = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('第一部分选方案B')],
      conversationId: 'conv_warm_align_01',
      priorHandledSeq: 12,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })

    expect(warmPrompt).toContain('**Alignment Rhythm**')
    expect(warmPrompt).toContain('Do not auto-pilot undecided pieces')
    expect(warmPrompt.length).toBeLessThan(900)

    // Stays cleanly inactive under hard chat_first and unpaid consult pre-payment
    expect(
      buildFrontdeskAlignmentRhythmLines({
        isResuming: false,
        isConsultPrePayment: true,
        isChatFirst: false,
      }),
    ).toEqual([])
    expect(
      buildFrontdeskAlignmentRhythmLines({
        isResuming: false,
        isConsultPrePayment: false,
        isChatFirst: true,
      }),
    ).toEqual([])

    const chatFirstPrompt = buildFrontdeskPrompt({
      container: null,
      project: makeProject({ collaborationMode: 'chat_first' }),
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('我们先聊聊方向')],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(chatFirstPrompt).not.toContain('**Progressive Alignment & Selective Dispatch**')
    expect(chatFirstPrompt).not.toContain('**Alignment Rhythm**')
  })

  it('keeps AGENTS.md under 11,500 bytes with progressive alignment rules, all 72 tools, and existing assertions intact', async () => {
    const rawAgentsMd = await readFile(
      path.join(DEFAULT_WORKSPACE_PACK_DIR, CLOUD_WORKSPACE_AGENTS_MD_FILENAME),
      'utf8',
    )
    const byteSize = Buffer.byteLength(rawAgentsMd, 'utf8')
    expect(byteSize).toBeLessThan(11_500)
    expect(byteSize).toBeLessThan(12_000)

    expect(rawAgentsMd).toContain('Progressive Modular Alignment & Selective Dispatch (No Post-Turn-1 Autopilot)')
    expect(rawAgentsMd).toContain('直接按推荐全做')
    expect(rawAgentsMd).toContain('Multi-Beat Waterfall Rhythm')
    expect(rawAgentsMd).toContain('opaque wall of text')
    expect(rawAgentsMd).toContain('Interactive Genetic Algorithm (IGA)')
    expect(rawAgentsMd).toContain('5-Point Plain-Language & Evaluator Self-Check')

    const strippedBackticks = rawAgentsMd.replace(/`[^`]+`/g, '')
    expect(strippedBackticks).not.toMatch(/<[a-zA-Z_][a-zA-Z0-9_-]*>/)

    const client = new AgentBridgeClient({
      baseUrl: 'http://127.0.0.1:4199',
      token: 'ar_brg_align_check',
      agentId: 'align-check',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir: os.tmpdir(),
      toolProfile: 'full',
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBe(74)
    expect(tools).toHaveLength(74)
    expect(TOOL_GROUP_METADATA.reduce((sum, g) => sum + g.tools.length, 0)).toBe(74)
    for (const tool of tools) {
      expect(rawAgentsMd, `missing tool ${tool.name}`).toContain(`\`${tool.name}\``)
    }

    const rendered = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_align_01',
      projectTitle: '园区数字化改造总体方案',
    })
    expect(rendered).toContain('No Post-Turn-1 Autopilot')
  })

  it('round-trips optional focus across container_dispatch_specialist, parseStudioDispatchContent, and buildWorkerPrompt (backward-compatible when omitted)', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-align-dispatch-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const client = {} as unknown as AgentBridgeClient
    const tools = createBridgeTools({
      client,
      heartbeats: {} as unknown as HeartbeatManager,
      workDir,
      toolProfile: 'full',
    })
    const dispatchTool = tools.find((t) => t.name === 'container_dispatch_specialist')!
    expect(dispatchTool).toBeDefined()

    // 1. With optional plain-language focus
    const resWithFocus = (await dispatchTool.execute({
      projectId: 'prj_align_01',
      specialistRole: 'solution_architect',
      taskType: 'draft',
      targetScope: 'working/sections/01-architecture.md',
      focus: '第1部分：总体架构（方案B）\n不提前展开未定稿章节',
      summary: '按用户选定的方案B起草第1部分总体架构。',
    })) as { queued: boolean; dispatchFile: string; focus?: string }

    expect(resWithFocus.queued).toBe(true)
    expect(resWithFocus.focus).toBe('第1部分：总体架构（方案B） 不提前展开未定稿章节')

    const rawWithFocus = await readFile(resWithFocus.dispatchFile, 'utf8')
    const parsedWithFocus = parseStudioDispatchContent(rawWithFocus)
    expect(parsedWithFocus).not.toBeNull()
    expect(parsedWithFocus!.focus).toBe('第1部分：总体架构（方案B） 不提前展开未定稿章节')

    const project = makeProject()
    const syncResult = makeSyncResult(path.dirname(path.dirname(resWithFocus.dispatchFile)))
    const workerWithFocus = buildWorkerPrompt({
      container: null,
      project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      dispatch: parsedWithFocus!,
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerWithFocus).toContain('- Agreed Focus: 第1部分：总体架构（方案B） 不提前展开未定稿章节')
    expect(workerWithFocus).toContain('**Agreed Focus**')
    expect(workerWithFocus).toContain('avoid jumping ahead on undecided parts')

    // 2. Without focus (100% backward-compatible)
    const resPlain = (await dispatchTool.execute({
      projectId: 'prj_align_01',
      specialistRole: 'solution_architect',
      taskType: 'draft',
      targetScope: 'working/sections/02-plan.md',
      summary: '起草实施路线。',
    })) as { queued: boolean; dispatchFile: string; focus?: string }

    expect(resPlain.queued).toBe(true)
    expect(resPlain.focus).toBeUndefined()

    const parsedPlain = parseStudioDispatchContent(await readFile(resPlain.dispatchFile, 'utf8'))
    expect(parsedPlain).not.toBeNull()
    expect(parsedPlain!.focus).toBeUndefined()
    expect(buildWorkerDispatchFocusLine(parsedPlain!)).toBeNull()

    const workerPlain = buildWorkerPrompt({
      container: null,
      project,
      sandboxDir: syncResult.sandboxDir,
      syncResult,
      dispatch: parsedPlain!,
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerPlain).not.toContain('Agreed Focus')
  })

  it('renders calm plain-Chinese dispatch milestone with focus and scrubs internal jargon back to default', () => {
    expect(sanitizeDispatchFocus('  第1部分：\n\t总体架构  ')).toBe('第1部分： 总体架构')
    expect(sanitizeDispatchFocus('   ')).toBeUndefined()

    expect(
      translateToolCallToCustomerLabel('container_dispatch_specialist', {
        focus: '总体架构（方案B）',
      }),
    ).toBe('已按选定的「总体架构（方案B）」派出后台专才处理…')

    expect(translateToolCallToCustomerLabel('container_dispatch_specialist')).toBe(
      DEFAULT_DISPATCH_CUSTOMER_MILESTONE,
    )
    expect(formatDispatchCustomerMilestone('working/sections/01.md')).toBe(
      DEFAULT_DISPATCH_CUSTOMER_MILESTONE,
    )
    expect(formatDispatchCustomerMilestone('prj_12345 方案')).toBe(
      DEFAULT_DISPATCH_CUSTOMER_MILESTONE,
    )
    expect(formatDispatchCustomerMilestone('container_doc_build 输出')).toBe(
      DEFAULT_DISPATCH_CUSTOMER_MILESTONE,
    )
    expect(formatDispatchCustomerMilestone('01-architecture.md')).toBe(
      DEFAULT_DISPATCH_CUSTOMER_MILESTONE,
    )
    expect(formatDispatchCustomerMilestone('<internal_tag>架构</internal_tag>')).toBe(
      DEFAULT_DISPATCH_CUSTOMER_MILESTONE,
    )
    expect(formatDispatchCustomerMilestone('第1.2节：总体架构与部署')).toBe(
      '已按选定的「第1.2节：总体架构与部署」派出后台专才处理…',
    )
  })
})

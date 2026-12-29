import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assembleDirectoryIndex, type Project, type ProjectEvent, type SandboxFile } from '@agentrouter-top/container-protocol'
import { prepareFrontdeskPromptAndContext } from './frontdesk-turn-prep.ts'
import { isTrivialGreetingTurn } from './greeting-fastpath.ts'
import { ImSenderContextTracker } from './im-context.ts'
import { buildFrontdeskPrompt, buildWatchPrompt } from './prompt-builders.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import type { PromptSyncResult, StudioStatusFile } from './types.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function makeProject(): Project {
  return {
    id: 'prj_xgf5_test',
    containerId: 'miniprogram-devops-v1',
    subject: 'usr_test',
    title: '小工坊 · 应用研发与运维工作区',
    status: 'in_progress',
    workflowMode: 'direct',
    collaborationMode: 'autonomous',
    uploadUnlocked: true,
    paymentStatus: 'paid',
    intakeData: {},
    studioStatus: { state: 'idle', taskType: null, summary: null },
    createdAt: '2026-12-29T10:00:00Z',
    updatedAt: '2026-12-29T10:00:00Z',
  } as unknown as Project
}

function makeCustomerTextEvent(body: string, seq = 1, extra?: Partial<ProjectEvent>): ProjectEvent {
  return {
    id: `evt_${seq}`,
    projectId: 'prj_xgf5_test',
    seq,
    createdAt: '2026-12-29T10:00:00Z',
    actor: { role: 'customer', name: '客户' },
    payload: {
      kind: 'text',
      body,
      format: 'plain',
      attachments: [],
    },
    ...extra,
  } as unknown as ProjectEvent
}

function makeSeededSyncResult(
  sandboxDir: string,
  extraInputs: PromptSyncResult['downloaded'] = [],
): PromptSyncResult {
  const starterFiles: PromptSyncResult['downloaded'] = [
    {
      fileId: 'fil_readme',
      area: 'working',
      remotePath: 'README.md',
      localPath: path.join(sandboxDir, 'working', 'README.md'),
      bytes: 1840,
      sha256: 'a',
    },
    {
      fileId: 'fil_ops',
      area: 'deliverables',
      remotePath: 'ops-decision.json',
      localPath: path.join(sandboxDir, 'deliverables', 'ops-decision.json'),
      bytes: 920,
      sha256: 'b',
    },
    {
      fileId: 'fil_runbook',
      area: 'working',
      remotePath: 'ops/runbook.md',
      localPath: path.join(sandboxDir, 'working', 'ops', 'runbook.md'),
      bytes: 1410,
      sha256: 'c',
    },
    ...extraInputs,
  ]
  return {
    projectId: 'prj_xgf5_test',
    sandboxDir,
    lastEventSeq: 1,
    projectMetadataPath: path.join(sandboxDir, '.ar-project.json'),
    vaultProfilePath: path.join(sandboxDir, '.ar-vault-profile.json'),
    vaultItemsPath: path.join(sandboxDir, '.ar-vault-items.json'),
    cloudMode: true,
    downloaded: starterFiles,
    skipped: [],
    vaultItemsCount: 0,
    directoryIndex: assembleDirectoryIndex({
      files: starterFiles.map(
        (f): SandboxFile => ({
          id: f.fileId,
          projectId: 'prj_xgf5_test',
          subject: 'usr_test',
          area: f.area as 'inputs' | 'working' | 'deliverables',
          path: f.remotePath,
          filename: path.posix.basename(f.remotePath),
          mimeType: 'text/plain',
          bytes: f.bytes,
          sha256: f.sha256,
          uploadedBy: 'agent',
          createdAt: '2026-12-29T10:00:00Z',
          updatedAt: '2026-12-29T10:00:00Z',
        }),
      ),
      filesSignature: 'sig_seeded_xgf5',
      classifyBucket: (f) => (f.area === 'inputs' ? 'input' : f.area === 'deliverables' ? 'output' : 'process'),
    }),
  }
}

const IDLE_STUDIO: StudioStatusFile = {
  state: 'idle',
  currentTaskType: null,
  currentTaskSummary: null,
  startedAt: null,
  updatedAt: '2026-12-29T10:00:00Z',
  lastCompletedAt: null,
  lastCompletedSummary: null,
  lastStatus: null,
  lastError: null,
  queuedDispatch: false,
  workerTurnCount: 0,
}

describe('XGF-5 fast greeting path (zero-read direct reply)', () => {
  it('detects pure conversational greetings on freshly seeded workspaces without false positives', () => {
    const syncSeeded = makeSeededSyncResult('/tmp/sbx')
    for (const text of [
      '你好',
      '你好！',
      '您好，在吗？',
      '你好呀~',
      '👋 你好',
      'hi',
      'Hello!',
      'Good morning',
      'hi there!',
      '测试一下',
      '在不在',
    ]) {
      expect(
        isTrivialGreetingTurn({
          reason: 'customer_events',
          newCustomerEvents: [makeCustomerTextEvent(text)],
          syncResult: syncSeeded,
        }),
        `expected fast greeting for "${text}"`,
      ).toBe(true)
    }

    for (const substantive of [
      '你好，帮我做一个预约小程序',
      '你好，请问怎么收费？',
      '你好，先了解一下',
      '在吗，帮我看看 README.md',
      'hi build a landing page',
      '/swarm 你好',
      '请检查服务器状态',
    ]) {
      expect(
        isTrivialGreetingTurn({
          reason: 'customer_events',
          newCustomerEvents: [makeCustomerTextEvent(substantive)],
          syncResult: syncSeeded,
        }),
        `expected substantive turn for "${substantive}"`,
      ).toBe(false)
    }

    // Customer uploaded a document in inputs/ -> NEVER treat as trivial greeting!
    const syncWithInput = makeSeededSyncResult('/tmp/sbx', [
      {
        fileId: 'fil_pdf',
        area: 'inputs',
        remotePath: 'requirement.pdf',
        localPath: '/tmp/sbx/inputs/requirement.pdf',
        bytes: 42000,
        sha256: 'd',
      },
    ])
    expect(
      isTrivialGreetingTurn({
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerTextEvent('你好')],
        syncResult: syncWithInput,
      }),
    ).toBe(false)

    // Attachment on customer text event -> NEVER trivial greeting
    const withAttachment = makeCustomerTextEvent('你好', 1, {
      payload: {
        kind: 'text',
        body: '你好',
        format: 'plain',
        attachments: [{ fileId: 'fil_1', filename: 'spec.docx', bytes: 1024 }],
      } as ProjectEvent['payload'],
    })
    expect(
      isTrivialGreetingTurn({
        reason: 'customer_events',
        newCustomerEvents: [withAttachment],
        syncResult: syncSeeded,
      }),
    ).toBe(false)

    // Platform reply / mesh event -> NEVER trivial greeting
    expect(
      isTrivialGreetingTurn({
        reason: 'platform_reply',
        newCustomerEvents: [makeCustomerTextEvent('你好')],
        syncResult: syncSeeded,
      }),
    ).toBe(false)
  })

  it('injects Fast Greeting Path and suppresses starter New File Delta in buildFrontdeskPrompt & buildWatchPrompt', () => {
    const syncSeeded = makeSeededSyncResult('/tmp/sbx')
    const project = makeProject()

    const frontdeskGreeting = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/sbx',
      syncResult: syncSeeded,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerTextEvent('你好')],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: IDLE_STUDIO,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskGreeting).toContain('## Fast Greeting Path (Zero-Read Direct Reply)')
    expect(frontdeskGreeting).toContain('DO NOT call `container_space_read`')
    expect(frontdeskGreeting).not.toContain('- New File Delta:')
    expect(frontdeskGreeting).toContain('## Cloud Space Map')

    const singleGreeting = buildWatchPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/sbx',
      syncResult: syncSeeded,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerTextEvent('hi')],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })
    expect(singleGreeting).toContain('## Fast Greeting Path (Zero-Read Direct Reply)')
    expect(singleGreeting).not.toContain('- New File Delta:')

    const frontdeskTask = buildFrontdeskPrompt({
      container: null,
      project,
      sandboxDir: '/tmp/sbx',
      syncResult: syncSeeded,
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerTextEvent('你好，帮我做一个预约小程序')],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: IDLE_STUDIO,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskTask).not.toContain('## Fast Greeting Path')
    expect(frontdeskTask).toContain('- New File Delta:')
  })

  it('skips verbose directoryIndex on turn-1 greeting and attaches it on turn-2 substantive task', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-xgf5-'))
    tempDirs.push(dir)
    const project = makeProject()
    const syncSeeded = makeSeededSyncResult(dir)
    const baseState = {
      projectId: project.id,
      runner: 'agy',
      conversationId: null,
      frontdeskConversationId: null,
      lastHandledSeq: 0,
      lastIndexedFilesSignature: null,
      initialized: false,
      turnCount: 0,
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
    }
    const fakeCtx = {
      config: { runner: 'agy', url: 'http://127.0.0.1:0', token: 't', agentId: 'a', workDir: dir },
      client: {},
      rt: { containerCache: null, agentProfileCache: null },
      imContextTracker: new ImSenderContextTracker(),
      secretsToRedact: [],
      log: () => {},
      getProjectActiveWorkerCount: () => 0,
    } as unknown as WatchDaemonContext

    // Turn 1: "你好" -> directoryIndex deferred, Fast Greeting Path injected
    const turn1 = await prepareFrontdeskPromptAndContext(fakeCtx, {
      params: {
        project,
        state: baseState,
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerTextEvent('你好', 1)],
        targetSeq: 1,
      } as never,
      claimedProject: project,
      lane: 'frontdesk',
      syncResult: syncSeeded,
      turnTempDir: null,
      currentConversationId: null,
      preloadedHandoffContext: null,
      compactSeedPromptText: null,
      slashBatch: { allEventsBlocked: false, blockedCommands: [], controlCommand: null, directiveCommand: null } as never,
      collaborationMode: 'teamwork',
      effectiveSlashDirective: null,
      entitlementNotice: null,
      injectedPlatformReplies: [],
      injectedMeshItems: [],
      effectiveModel: undefined,
    })
    expect(turn1.directoryIndexForPrompt).toBeNull()
    expect(turn1.promptText).toContain('## Fast Greeting Path (Zero-Read Direct Reply)')
    expect(turn1.promptText).not.toContain('<directory_index')

    // Turn 2: real task on warm session (lastIndexedFilesSignature still null) -> directoryIndex attached!
    const turn2 = await prepareFrontdeskPromptAndContext(fakeCtx, {
      params: {
        project,
        state: { ...baseState, lastHandledSeq: 1, conversationId: 'conv_1', frontdeskConversationId: 'conv_1' },
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerTextEvent('帮我做一个预约小程序', 2)],
        targetSeq: 2,
      } as never,
      claimedProject: project,
      lane: 'frontdesk',
      syncResult: syncSeeded,
      turnTempDir: null,
      currentConversationId: 'conv_1',
      preloadedHandoffContext: null,
      compactSeedPromptText: null,
      slashBatch: { allEventsBlocked: false, blockedCommands: [], controlCommand: null, directiveCommand: null } as never,
      collaborationMode: 'teamwork',
      effectiveSlashDirective: null,
      entitlementNotice: null,
      injectedPlatformReplies: [],
      injectedMeshItems: [],
      effectiveModel: undefined,
    })
    expect(turn2.directoryIndexForPrompt).not.toBeNull()
    expect(turn2.promptText).not.toContain('## Fast Greeting Path')
    expect(turn2.promptText).toContain('<directory_index')
  })
})

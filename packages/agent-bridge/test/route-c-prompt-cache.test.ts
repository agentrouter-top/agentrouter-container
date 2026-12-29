import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  HandoffContextResponse,
  Project,
  ProjectEvent,
  SpacesIndexResponse,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError, type AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  MAX_USER_MEMORY_PROMPT_BYTES,
  USER_MEMORY_FILENAME,
  boundUserMemoryForPrompt,
  resolveSpacesIndexForMainTurn,
  resolveUserMemoryForFrontdeskTurn,
} from '../src/watch/memory-envelope.ts'
import {
  buildFrontdeskPrompt,
  buildWatchPrompt,
  buildWorkerPrompt,
} from '../src/watch/prompt-builders.ts'
import { readWatchState, saveWatchState } from '../src/watch/state.ts'
import type { PromptSyncResult, StudioStatusFile } from '../src/watch/types.ts'
import { computeWarmCapabilityFingerprint } from '../src/watch/warm-pool.ts'
import {
  CLOUD_WORKSPACE_AGENTS_MD_FILENAME,
  ensureCloudWorkspaceAgentsMd,
  renderCloudWorkspaceAgentsMd,
} from '../src/watch/workspace-agents-md.ts'

function makeProject(overrides: Partial<Project> & { kind?: 'main' | 'chat' | 'space' } = {}): Project {
  const now = new Date().toISOString()
  return {
    id: 'prj_cache_1',
    containerId: 'bid-delivery-v1',
    subject: 'usr_cache_owner',
    title: '品牌升级专题空间',
    status: 'in_progress',
    workflowMode: 'direct',
    deliveryReleaseMode: 'auto',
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
    lastEventSeq: 3,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Project
}

function makeSyncResult(overrides: Partial<PromptSyncResult> = {}): PromptSyncResult {
  return {
    projectId: 'prj_cache_1',
    sandboxDir: '/tmp/sandbox-cache',
    projectMetadataPath: '/tmp/sandbox-cache/project.json',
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
    externalRefs: [],
    externalFiles: [],
    externalDownloaded: [],
    externalSkipped: [],
    externalMoved: [],
    prunedExternalFiles: [],
    vaultItemsCount: 0,
    lastEventSeq: 3,
    cloudMode: true,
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
    updatedAt: new Date().toISOString(),
  }
}

function makeCustomerEvent(body: string, seq = 4): ProjectEvent {
  return {
    id: `evt_${seq}`,
    projectId: 'prj_cache_1',
    seq,
    actor: { role: 'customer', id: 'usr_cache_owner', name: '老板' },
    payload: { kind: 'text', body, format: 'plain', attachments: [] },
    createdAt: new Date().toISOString(),
  }
}

function makeSpacesIndex(version = 'ver_abc1234567890'): SpacesIndexResponse {
  return {
    schemaVersion: 1,
    readOnly: true,
    source: 'runtime_derived',
    ownerSubject: 'usr_cache_owner',
    forProjectId: 'prj_main_1',
    version,
    generatedAt: new Date().toISOString(),
    totalActiveSpaces: 1,
    truncated: false,
    spaces: [
      {
        projectId: 'prj_space_brand',
        title: '品牌升级方案',
        status: 'delivered',
        stageId: 'review',
        versionTag: 'seq:8:2026-12-30T00:00:00.000Z',
        primaryDraft: { title: '品牌升级主方案.md', version: 'v1.0' },
        runningBackgroundCount: 0,
        unresolvedAnnotationCount: 1,
        updatedAt: '2026-12-30T00:00:00.000Z',
        lines: [
          '**品牌升级方案**',
          '当前：已交付待确认 · 主稿：《品牌升级主方案.md》（v1.0）',
          '待办：1 条批注待处理',
        ],
      },
    ],
  }
}

describe('Route C P0 Part 2: Prompt Cache Discipline, Layered Memory Placement & Warm Stability', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('1. USER_MEMORY and spaces-index NEVER land in AGENTS.md / managed guide and warm capability fingerprint stays byte-stable', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-route-c-agents-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    await ensureCloudWorkspaceAgentsMd({
      sandboxDir: dir,
      projectId: 'prj_main_1',
      projectTitle: '主助理',
    })
    const agentsTextBefore = await readFile(path.join(dir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME), 'utf8')
    const fpBefore = computeWarmCapabilityFingerprint(dir, 72)

    expect(agentsTextBefore).not.toContain('偏好与规范.md')
    expect(agentsTextBefore).not.toContain('User Memory (Read-Only')
    expect(agentsTextBefore).not.toContain('spaces-index.json')
    expect(agentsTextBefore).not.toContain('Active Spaces Index')

    // Re-rendering managed guide across turns after user preference / space updates is byte-identical
    const rendered1 = renderCloudWorkspaceAgentsMd({ projectId: 'prj_main_1', projectTitle: '主助理' })
    const rendered2 = renderCloudWorkspaceAgentsMd({ projectId: 'prj_main_1', projectTitle: '主助理' })
    expect(rendered1).toBe(rendered2)

    await ensureCloudWorkspaceAgentsMd({
      sandboxDir: dir,
      projectId: 'prj_main_1',
      projectTitle: '主助理',
    })
    expect(computeWarmCapabilityFingerprint(dir, 72)).toBe(fpBefore)
  })

  it('2. Positions bounded read-only USER_MEMORY (<=4 KB) AFTER static header and BEFORE spaces-index, SPACE_MEMORY (Handoff), and New Customer Events; isolates Workers & non-main spaces', () => {
    const mainProject = makeProject({ id: 'prj_main_1', title: '主助理', kind: 'main' })
    const hugePrefs = `先给结论再给依据。\n${'固定文风偏好行。'.repeat(500)}`
    const boundedCheck = boundUserMemoryForPrompt({ content: hugePrefs, sha256: 'a'.repeat(64) })
    expect(boundedCheck.truncated).toBe(true)
    expect(Buffer.byteLength(boundedCheck.content, 'utf8')).toBeLessThanOrEqual(MAX_USER_MEMORY_PROMPT_BYTES)

    const handoffContext: HandoffContextResponse = {
      projectId: mainProject.id,
      sessionEpoch: 2,
      preferredExecutorId: 'exec_1',
      handoffSummary: '主助理延续摘要：上周梳理了品牌升级方向。',
      handoffSummarySeq: 3,
      recentTurns: [],
      spaceManifest: [],
      unresolvedAnnotations: [],
      userMemory: {
        fileId: 'spf_pref_1',
        path: USER_MEMORY_FILENAME,
        content: hugePrefs,
        sha256: 'a'.repeat(64),
        bytes: Buffer.byteLength(hugePrefs, 'utf8'),
        truncated: false,
        updatedAt: new Date().toISOString(),
        readOnly: true,
      },
    }

    const frontdeskPrompt = buildFrontdeskPrompt({
      container: null,
      project: mainProject,
      sandboxDir: '/tmp/sandbox-main',
      syncResult: makeSyncResult({ projectId: mainProject.id }),
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('帮我看下品牌升级方案进展')],
      conversationId: null,
      priorHandledSeq: 3,
      customInstructions: null,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      handoffContext,
      spacesIndex: makeSpacesIndex(),
    })

    // Exact four-tier order inside Turn Envelope:
    //   Header -> USER_MEMORY -> Main Spaces Index -> SPACE_MEMORY (Cloud Handoff) -> New Customer Events
    const userMemIdx = frontdeskPrompt.indexOf('## User Memory (Read-Only Personal Preferences')
    const spacesIdxPos = frontdeskPrompt.indexOf('## Active Spaces Index (Read-Only Main Assistant Projection')
    const handoffIdx = frontdeskPrompt.indexOf('## Cloud Handoff Memory (L2 Authoritative Context)')
    const eventsIdx = frontdeskPrompt.indexOf('## New Customer Events')

    expect(userMemIdx).toBeGreaterThan(0)
    expect(spacesIdxPos).toBeGreaterThan(userMemIdx)
    expect(handoffIdx).toBeGreaterThan(spacesIdxPos)
    expect(eventsIdx).toBeGreaterThan(handoffIdx)

    // Deduplicated: USER_MEMORY appears ONCE, readOnly=true, and bounded <=4 KB
    expect(frontdeskPrompt.match(/## User Memory \(Read-Only/g)).toHaveLength(1)
    expect(frontdeskPrompt).toContain('readOnly=true')
    expect(frontdeskPrompt).toContain('truncated=true')
    expect(frontdeskPrompt).toContain('品牌升级方案')

    // Single-lane buildWatchPrompt preserves the exact same ordering
    const watchPrompt = buildWatchPrompt({
      container: null,
      project: mainProject,
      sandboxDir: '/tmp/sandbox-main',
      syncResult: makeSyncResult({ projectId: mainProject.id }),
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('检查所有空间状态')],
      conversationId: null,
      priorHandledSeq: 3,
      customInstructions: null,
      handoffContext,
      spacesIndex: makeSpacesIndex(),
    })
    expect(watchPrompt.indexOf('## User Memory')).toBeGreaterThan(0)
    expect(watchPrompt.indexOf('## Active Spaces Index')).toBeGreaterThan(watchPrompt.indexOf('## User Memory'))
    expect(watchPrompt.indexOf('## New Customer Events')).toBeGreaterThan(watchPrompt.indexOf('## Active Spaces Index'))

    // Non-main projects (`kind='space'` or `kind='chat'`) NEVER render Active Spaces Index even if passed!
    for (const kind of ['space', 'chat', undefined] as const) {
      const nonMainProj = makeProject({ id: 'prj_other', ...(kind ? { kind } : {}) })
      const p = buildFrontdeskPrompt({
        container: null,
        project: nonMainProj,
        sandboxDir: '/tmp/sandbox-other',
        syncResult: makeSyncResult({ projectId: nonMainProj.id }),
        reason: 'customer_events',
        newCustomerEvents: [makeCustomerEvent('继续写第二章')],
        conversationId: null,
        priorHandledSeq: 0,
        customInstructions: null,
        studioStatus: makeIdleStudioStatus(),
        workerRunningNow: false,
        spacesIndex: makeSpacesIndex(),
      })
      expect(p).not.toContain('## Active Spaces Index')
    }

    // Worker prompts NEVER receive full USER_MEMORY or Active Spaces Index by default
    const workerDefault = buildWorkerPrompt({
      container: null,
      project: makeProject({ kind: 'space' }),
      sandboxDir: '/tmp/sandbox-worker',
      syncResult: makeSyncResult(),
      dispatch: {
        taskType: 'draft',
        summary: '撰写技术方案第三章',
        requestedAt: new Date().toISOString(),
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerDefault).not.toContain('## User Memory')
    expect(workerDefault).not.toContain('偏好与规范.md')
    expect(workerDefault).not.toContain('## Active Spaces Index')
    expect(workerDefault).not.toContain('Task-Scoped User Style Preferences')

    // Opt-in scopedUserPreferences for Worker is bounded <= 1 KB
    const workerScoped = buildWorkerPrompt({
      container: null,
      project: makeProject({ kind: 'space' }),
      sandboxDir: '/tmp/sandbox-worker',
      syncResult: makeSyncResult(),
      dispatch: {
        taskType: 'draft',
        summary: '按指定风格润色摘要',
        requestedAt: new Date().toISOString(),
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
      scopedUserPreferences: '简洁克制，先给结论。',
    })
    expect(workerScoped).toContain('## Task-Scoped User Style Preferences (Read-Only Excerpt)')
    expect(workerScoped).toContain('简洁克制，先给结论。')
    expect(workerScoped).not.toContain('## User Memory (Read-Only')
  })

  it('3. Warm Resume only injects USER_MEMORY & Main spaces-index deltas on version change (0 wasted tokens when unchanged) and persists cursors across watch state saves', async () => {
    const readSpaceFileText = vi.fn(async (_pid: string, _fid: string) => ({
      fileId: 'spf_pref_1',
      scope: 'shared_customer' as const,
      readOnly: true,
      area: null,
      path: USER_MEMORY_FILENAME,
      filename: USER_MEMORY_FILENAME,
      mimeType: 'text/markdown; charset=utf-8',
      bytes: 42,
      sha256: 'sha_v1',
      version: null,
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
      content: '先给结论再给依据',
    }))
    const downloadSpaceFile = vi.fn()
    const getSpacesIndex = vi.fn(async () => makeSpacesIndex('ver_idx_1'))

    const syncV1 = makeSyncResult({
      sharedFiles: [
        {
          fileId: 'spf_pref_1',
          scope: 'shared_customer',
          remotePath: USER_MEMORY_FILENAME,
          filename: USER_MEMORY_FILENAME,
          localPath: 'cloud://shared/customer/偏好与规范.md',
          sha256: 'sha_v1',
          bytes: 42,
        },
      ],
    })

    // Cold turn loads USER_MEMORY once
    const coldRes = await resolveUserMemoryForFrontdeskTurn({
      client: { readSpaceFileText, downloadSpaceFile },
      projectId: 'prj_main_1',
      syncResult: syncV1,
      handoffContext: null,
      isResuming: false,
      lastInjectedUserMemorySha256: null,
    })
    expect(coldRes.userMemory?.status).toBe('loaded')
    expect(coldRes.nextSha256).toBe('sha_v1')
    expect(readSpaceFileText).toHaveBeenCalledTimes(1)

    // Warm Resume with UNCHANGED sha256 -> ZERO fetch, ZERO re-injection!
    const warmUnchanged = await resolveUserMemoryForFrontdeskTurn({
      client: { readSpaceFileText, downloadSpaceFile },
      projectId: 'prj_main_1',
      syncResult: syncV1,
      handoffContext: null,
      isResuming: true,
      lastInjectedUserMemorySha256: 'sha_v1',
    })
    expect(warmUnchanged.userMemory).toBeNull()
    expect(warmUnchanged.nextSha256).toBe('sha_v1')
    expect(readSpaceFileText).toHaveBeenCalledTimes(1)

    // Warm Resume with CHANGED sha256 -> injects delta (`status: 'updated'`)
    const syncV2 = makeSyncResult({
      sharedFiles: [{ ...syncV1.sharedFiles![0]!, sha256: 'sha_v2' }],
    })
    const warmChanged = await resolveUserMemoryForFrontdeskTurn({
      client: { readSpaceFileText, downloadSpaceFile },
      projectId: 'prj_main_1',
      syncResult: syncV2,
      handoffContext: null,
      isResuming: true,
      lastInjectedUserMemorySha256: 'sha_v1',
    })
    expect(warmChanged.userMemory?.status).toBe('updated')
    expect(warmChanged.nextSha256).toBe('sha_v2')
    expect(readSpaceFileText).toHaveBeenCalledTimes(2)

    // Main spaces-index: fetched ONLY for `kind='main'`, skipped when unchanged on Warm Resume
    const mainProj = makeProject({ id: 'prj_main_1', kind: 'main' })
    const spaceProj = makeProject({ id: 'prj_space_1', kind: 'space' })

    const nonMainIdx = await resolveSpacesIndexForMainTurn({
      client: { getSpacesIndex },
      project: spaceProj,
      isResuming: false,
      lastInjectedSpacesIndexVersion: null,
    })
    expect(nonMainIdx.spacesIndex).toBeNull()
    expect(getSpacesIndex).not.toHaveBeenCalled()

    const mainCold = await resolveSpacesIndexForMainTurn({
      client: { getSpacesIndex },
      project: mainProj,
      isResuming: false,
      lastInjectedSpacesIndexVersion: null,
    })
    expect(mainCold.spacesIndex?.version).toBe('ver_idx_1')
    expect(mainCold.changed).toBe(true)

    const mainWarmSame = await resolveSpacesIndexForMainTurn({
      client: { getSpacesIndex },
      project: mainProj,
      isResuming: true,
      lastInjectedSpacesIndexVersion: 'ver_idx_1',
    })
    expect(mainWarmSame.spacesIndex).toBeNull()
    expect(mainWarmSame.changed).toBe(false)

    getSpacesIndex.mockResolvedValueOnce(makeSpacesIndex('ver_idx_2'))
    const mainWarmUpdated = await resolveSpacesIndexForMainTurn({
      client: { getSpacesIndex },
      project: mainProj,
      isResuming: true,
      lastInjectedSpacesIndexVersion: 'ver_idx_1',
    })
    expect(mainWarmUpdated.spacesIndex?.version).toBe('ver_idx_2')
    expect(mainWarmUpdated.changed).toBe(true)

    // Watch state persists and resets cleanly
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-route-c-state-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    await saveWatchState(workDir, {
      version: 1,
      projectId: 'prj_main_1',
      runner: 'agy',
      conversationId: 'conv_1',
      frontdeskConversationId: 'conv_1',
      workerConversationId: null,
      lastHandledSeq: 5,
      initialized: true,
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'ok',
      lastError: null,
      turnCount: 1,
      workerTurnCount: 0,
      lastWorkerRunAt: null,
      lastWorkerStatus: null,
      lastWorkerError: null,
      transcriptCursors: {},
      lastInjectedUserMemorySha256: 'sha_v2',
      lastInjectedSpacesIndexVersion: 'ver_idx_2',
    })
    const loaded = await readWatchState(workDir, 'prj_main_1')
    expect(loaded?.lastInjectedUserMemorySha256).toBe('sha_v2')
    expect(loaded?.lastInjectedSpacesIndexVersion).toBe('ver_idx_2')

    await saveWatchState(
      workDir,
      {
        ...loaded!,
        conversationId: null,
        frontdeskConversationId: null,
        lastInjectedUserMemorySha256: null,
        lastInjectedSpacesIndexVersion: null,
      },
      undefined,
      { resetConversation: true },
    )
    const afterReset = await readWatchState(workDir, 'prj_main_1')
    expect(afterReset?.lastInjectedUserMemorySha256).toBeUndefined()
    expect(afterReset?.lastInjectedSpacesIndexVersion).toBeUndefined()
  })

  it('4. Bridge space-io MCP tools surface 403 user_memory_read_only_for_agent cleanly', async () => {
    const tools = createBridgeTools({
      client: {
        writeSpaceFileText: vi.fn(async () => {
          throw new BridgeHttpError(403, 'user_memory_read_only_for_agent', 'read-only')
        }),
      } as unknown as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir: os.tmpdir(),
    })
    const writeTool = tools.find((t) => t.name === 'container_space_write')!
    await expect(
      writeTool.execute({
        projectId: 'prj_1',
        area: 'working',
        path: USER_MEMORY_FILENAME,
        content: 'attempt',
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: 'user_memory_read_only_for_agent',
    })
  })
})

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GENERAL_WORKSPACE_RECIPE_V1,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import {
  buildFrontdeskPrompt,
  buildWatchPrompt,
  isNativeOrchestratorModel,
  type PromptSyncResult,
  type StudioStatusFile,
} from '../src/watch.ts'
import {
  MANAGED_RECIPE_SKILLS_MANIFEST_FILENAME,
  syncRecipeSkillsToWorkDir,
} from '../src/watch/recipe-skills-sync.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'prj_orch_001',
    containerId: 'general-workspace-v1',
    subject: 'usr_creator_01',
    title: '青铜帝国 RTS 扩展空间',
    kind: 'space',
    status: 'open',
    workflowMode: 'direct',
    collaborationMode: 'autonomous',
    deliveryReleaseMode: 'auto',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: null,
    currentStageId: 'plan',
    intakeData: { entry: 'showcase_fork', forkedFromSlug: 'bronze-empire-rts' },
    mountedVaultProfileId: null,
    claimedBy: 'watch_1',
    leaseExpiresAt: null,
    activeHoldId: null,
    lastEventSeq: 1,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
    ...overrides,
  }
}

function makeCustomerEvent(body: string, seq = 1): ProjectEvent {
  return {
    id: `evt_${seq}`,
    projectId: 'prj_orch_001',
    seq,
    actor: { role: 'customer', id: 'usr_creator_01', name: '创作者' },
    payload: { kind: 'text', body, format: 'plain', attachments: [] },
    createdAt: '2027-01-02T00:01:00.000Z',
  }
}

const IDLE_STUDIO: StudioStatusFile = {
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
  updatedAt: '2027-01-02T00:00:00.000Z',
}

function makeSyncResult(sandboxDir: string): PromptSyncResult {
  return {
    projectId: 'prj_orch_001',
    sandboxDir,
    lastEventSeq: 1,
    downloaded: [],
    skipped: [],
    vaultItemsCount: 0,
    projectMetadataPath: path.join(sandboxDir, 'project.json'),
    vaultProfilePath: null,
    vaultItemsPath: null,
    cloudMode: true,
  }
}

describe('Native Orchestrator (Neon) prompt slimming', () => {
  it('detects native Orchestrator models accurately without false positives on plain Gemini/Claude models', () => {
    expect(isNativeOrchestratorModel('Orchestrator (Neon)')).toBe(true)
    expect(isNativeOrchestratorModel('Orchestrator (Neon High)')).toBe(true)
    expect(isNativeOrchestratorModel('gemini-pro-orchestrator')).toBe(true)
    expect(isNativeOrchestratorModel('gemini-pro-orchestrator-neon')).toBe(true)
    expect(isNativeOrchestratorModel('google/gemini-pro-orchestrator-v1')).toBe(true)

    expect(isNativeOrchestratorModel('Gemini Neon (High)')).toBe(false)
    expect(isNativeOrchestratorModel('Gemini Helium (High)')).toBe(false)
    expect(isNativeOrchestratorModel('claude-opus-4')).toBe(false)
    expect(isNativeOrchestratorModel('')).toBe(false)
    expect(isNativeOrchestratorModel(null)).toBe(false)
    expect(isNativeOrchestratorModel(undefined)).toBe(false)
  })

  it('slims coordinator coaching boilerplate for Orchestrator (Neon) while keeping project context, MCP boundaries, USER_MEMORY, and zero-leak rules', async () => {
    const sandboxDir = await mkdtemp(path.join(os.tmpdir(), 'ar-orch-prompt-'))
    tempDirs.push(sandboxDir)
    await mkdir(path.join(sandboxDir, '.agents', 'skills', 'customer-service-guide'), { recursive: true })
    await writeFile(
      path.join(sandboxDir, '.agents', 'skills', 'customer-service-guide', 'SKILL.md'),
      '# Guide\n',
      'utf8',
    )

    const common = {
      container: GENERAL_WORKSPACE_RECIPE_V1,
      project: makeProject(),
      sandboxDir,
      syncResult: makeSyncResult(sandboxDir),
      reason: 'customer_events' as const,
      // Includes "先给我出3个方案" to also prove Soft Alignment Nudge is slimmed for native Orchestrator
      newCustomerEvents: [makeCustomerEvent('帮我先聊清楚，出3个方案给我选：战车工坊该怎么平衡？', 1)],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: IDLE_STUDIO,
      workerRunningNow: false,
      customInstructions: null,
      userMemory: {
        content: '偏好简洁结论先行，所有表格保留单位。',
        sha256: 'a'.repeat(64),
        updatedAt: '2027-01-02T00:00:00.000Z',
        truncated: false,
        bytes: 60,
      },
    }

    const standardPrompt = buildFrontdeskPrompt({ ...common, model: 'Gemini Helium (High)' })
    const orchestratorPrompt = buildFrontdeskPrompt({ ...common, model: 'Orchestrator (Neon)' })
    const orchestratorSlugPrompt = buildFrontdeskPrompt({
      ...common,
      model: 'gemini-pro-orchestrator-v1',
    })

    // Native Orchestrator envelope must be strictly slimmer than standard frontdesk prompt
    expect(orchestratorPrompt.length).toBeLessThan(standardPrompt.length - 400)
    expect(orchestratorSlugPrompt).toBe(orchestratorPrompt)

    // Standard prompt carries coordinator coaching boilerplate; Orchestrator strips it
    expect(standardPrompt).toContain('Progressive Alignment & Selective Dispatch')
    expect(standardPrompt).toContain('## Specialist Team Roster')
    expect(standardPrompt).toContain('Coordinator Role:')
    expect(standardPrompt).toContain('Soft Alignment Nudge')
    expect(standardPrompt).toContain('Service Perspective')

    expect(orchestratorPrompt).not.toContain('Progressive Alignment & Selective Dispatch')
    expect(orchestratorPrompt).not.toContain('## Specialist Team Roster')
    expect(orchestratorPrompt).not.toContain('Coordinator Role:')
    expect(orchestratorPrompt).not.toContain('Soft Alignment Nudge')
    expect(orchestratorPrompt).not.toContain('Service Perspective')
    expect(orchestratorPrompt).not.toContain('Studio Handoff')

    // Thin project context, USER_MEMORY, MCP boundaries, and zero-internal-leak guard MUST remain
    expect(orchestratorPrompt).toContain('prj_orch_001')
    expect(orchestratorPrompt).toContain('偏好简洁结论先行，所有表格保留单位。')
    expect(orchestratorPrompt).toContain('container_dispatch_specialist')
    expect(orchestratorPrompt).toContain('container_mesh_send')
    expect(orchestratorPrompt).toContain('Zero-Internal-Leak')
    expect(orchestratorPrompt).toContain('Specialists:')
    expect(orchestratorPrompt).toContain('Complete this turn and exit immediately without calling `container_wait_reply`.')
  })

  it('slims single-lane buildWatchPrompt for Orchestrator (Neon) and preserves hard chat_first guard', async () => {
    const sandboxDir = await mkdtemp(path.join(os.tmpdir(), 'ar-orch-watch-'))
    tempDirs.push(sandboxDir)
    await mkdir(path.join(sandboxDir, '.agents', 'skills', 'customer-service-guide'), { recursive: true })
    await writeFile(
      path.join(sandboxDir, '.agents', 'skills', 'customer-service-guide', 'SKILL.md'),
      '# Guide\n',
      'utf8',
    )

    const standardWatch = buildWatchPrompt({
      container: GENERAL_WORKSPACE_RECIPE_V1,
      project: makeProject(),
      sandboxDir,
      syncResult: makeSyncResult(sandboxDir),
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('先跟我聊一下这个工具的架构方案', 2)],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
      model: 'Gemini Helium (High)',
    })
    const orchWatch = buildWatchPrompt({
      container: GENERAL_WORKSPACE_RECIPE_V1,
      project: makeProject(),
      sandboxDir,
      syncResult: makeSyncResult(sandboxDir),
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('先跟我聊一下这个工具的架构方案', 2)],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
      model: 'Orchestrator (Neon)',
    })

    expect(standardWatch).toContain('Soft Alignment Nudge')
    expect(standardWatch).toContain('Service Perspective')
    expect(orchWatch).not.toContain('Soft Alignment Nudge')
    expect(orchWatch).not.toContain('Service Perspective')
    expect(orchWatch).toContain('container_dispatch_specialist')
    expect(orchWatch).toContain('container_mesh_send')
    expect(orchWatch).toContain('Zero-Internal-Leak')

    // Hard chat_first mode guard MUST stay active even on Orchestrator (Neon)
    const chatFirstOrch = buildFrontdeskPrompt({
      container: GENERAL_WORKSPACE_RECIPE_V1,
      project: makeProject({ collaborationMode: 'chat_first' }),
      sandboxDir,
      syncResult: makeSyncResult(sandboxDir),
      reason: 'customer_events',
      newCustomerEvents: [makeCustomerEvent('先讨论架构', 3)],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: IDLE_STUDIO,
      workerRunningNow: false,
      customInstructions: null,
      model: 'Orchestrator (Neon)',
    })
    expect(chatFirstOrch).toContain('Hard Dialogue-Only Guard')
    expect(chatFirstOrch).toContain('paused until alignment/confirmation')
  })
})

describe('general-workspace-v1 recipe skills sync', () => {
  it('syncs all 5 universal general-workspace-v1 skills into .agents/skills and preserves custom skills', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-gen-skills-'))
    tempDirs.push(workDir)
    const customSkillDir = path.join(workDir, '.agents', 'skills', 'my-custom-skill')
    await mkdir(customSkillDir, { recursive: true })
    await writeFile(path.join(customSkillDir, 'SKILL.md'), '# Custom\n', 'utf8')

    const res = await syncRecipeSkillsToWorkDir({
      workDir,
      recipeId: 'general-workspace-v1',
    })

    expect(res.recipeId).toBe('general-workspace-v1')
    expect(res.syncedSkills).toEqual([
      'customer-service-guide',
      'independent-quality-review',
      'multi-option-explore',
      'prototype-and-app-craft',
      'structured-deliverable-craft',
    ])
    expect(res.preservedCustomSkills).toEqual(['my-custom-skill'])

    const manifestRaw = await readFile(
      path.join(workDir, '.agents', 'skills', MANAGED_RECIPE_SKILLS_MANIFEST_FILENAME),
      'utf8',
    )
    const manifest = JSON.parse(manifestRaw) as { recipeId: string; managedSkills: string[] }
    expect(manifest.recipeId).toBe('general-workspace-v1')
    expect(manifest.managedSkills).toEqual(res.syncedSkills)
  })
})

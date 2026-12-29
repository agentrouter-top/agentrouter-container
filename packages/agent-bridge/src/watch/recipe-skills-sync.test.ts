import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContainerDefinition, Project } from '@agentrouter-top/container-protocol'
import type { WatchDaemonContext } from './daemon-context.ts'
import { buildFrontdeskPrompt, buildWatchPrompt } from './prompt-builders.ts'
import {
  ensureRecipeSkillsSynced,
  MANAGED_RECIPE_SKILLS_MANIFEST_FILENAME,
  RECIPE_SKILLS_DIR_ENV,
  syncRecipeSkillsToWorkDir,
} from './recipe-skills-sync.ts'
import type { PromptSyncResult, StudioStatusFile } from './types.ts'
import { formatCustomerServiceGuideHintLine } from './workspace-pack.ts'
import { prepareTurnWorkspace } from './workspace-prep-runtime.ts'
import { loadWorkspacePackSkills } from './workspace-skills.ts'

const tempDirs: string[] = []
const savedSkillsEnv = process.env[RECIPE_SKILLS_DIR_ENV]

afterEach(async () => {
  if (savedSkillsEnv === undefined) delete process.env[RECIPE_SKILLS_DIR_ENV]
  else process.env[RECIPE_SKILLS_DIR_ENV] = savedSkillsEnv
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function seedSkill(root: string, recipeId: string, skillName: string, content: string, extraFile?: [string, string]) {
  const dir = path.join(root, recipeId, skillName)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'SKILL.md'), content, 'utf8')
  if (extraFile) {
    const extraPath = path.join(dir, extraFile[0])
    await mkdir(path.dirname(extraPath), { recursive: true })
    await writeFile(extraPath, extraFile[1], 'utf8')
  }
}

function makeContainer(id = 'bid-delivery-v1'): ContainerDefinition {
  return {
    id,
    version: '1.0.0',
    name: '小书桌',
    description: 'Workspace',
    branding: { title: '小书桌', locale: 'zh-CN' },
    primitives: [],
    intake: { fields: [], vaultMount: { enabled: false, profileType: 'default', label: 'Vault', required: false } },
    stages: [],
    pricingPolicy: { currency: 'CNY', creditsPerYuan: 100, holdOnApprovalGate: false, settleOnDeliverablePublish: false, starterGrantCredits: 0, tiers: [] },
  } as unknown as ContainerDefinition
}

function makeProject(): Project {
  return {
    id: 'prj_skills_1',
    containerId: 'bid-delivery-v1',
    subject: 'usr_1',
    title: '测试项目',
    status: 'in_progress',
    workflowMode: 'direct',
    collaborationMode: 'teamwork',
    uploadUnlocked: true,
    paymentStatus: 'paid',
    intakeData: {},
    studioStatus: { state: 'idle', taskType: null, summary: null },
    createdAt: '2026-12-29T10:00:00Z',
    updatedAt: '2026-12-29T10:00:00Z',
  } as unknown as Project
}

const EMPTY_SYNC = (sandboxDir: string): PromptSyncResult => ({
  projectId: 'prj_skills_1',
  sandboxDir,
  lastEventSeq: 1,
  projectMetadataPath: path.join(sandboxDir, '.ar-project.json'),
  vaultProfilePath: null,
  vaultItemsPath: null,
  cloudMode: true,
  downloaded: [],
  skipped: [],
  vaultItemsCount: 0,
})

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
  workerTurnCount: 0,
  queuedDispatch: false,
}

describe('Watch recipe skills auto-sync (skills-only architecture)', () => {
  it('syncs ALL recipe skills (domain + floor + customer-service-guide), stays idempotent, prunes removed managed skills, and preserves custom skills', async () => {
    const skillsRoot = await makeTempDir('ar-recipe-src-')
    const workDir = await makeTempDir('ar-workdir-')

    await seedSkill(skillsRoot, 'bid-delivery-v1', 'customer-service-guide', '---\nname: customer-service-guide\ndescription: Guide\n---\n# Guide v1\n')
    await seedSkill(skillsRoot, 'bid-delivery-v1', 'skeleton-blueprint', '---\nname: skeleton-blueprint\ndescription: Blueprint\n---\n# Body v1\n')
    await seedSkill(skillsRoot, 'bid-delivery-v1', 'swarm-delivery', '---\nname: swarm-delivery\ndescription: Swarm\n---\n# Swarm\n')
    await seedSkill(skillsRoot, 'bid-delivery-v1', 'modular-doc-engineering', '---\nname: modular-doc-engineering\ndescription: Floor\n---\n# Floor\n', ['references/checklist.md', '# Checklist\n'])

    const customSkillDir = path.join(workDir, '.agents', 'skills', 'my-custom-playbook')
    await mkdir(customSkillDir, { recursive: true })
    await writeFile(path.join(customSkillDir, 'SKILL.md'), '# My custom skill\n', 'utf8')

    const first = await syncRecipeSkillsToWorkDir({ workDir, recipeId: 'bid-delivery-v1', recipeSkillsRootDir: skillsRoot })
    expect(first.syncedSkills).toEqual(['customer-service-guide', 'modular-doc-engineering', 'skeleton-blueprint', 'swarm-delivery'])
    expect(first.writtenFiles).toBe(5)
    expect(first.preservedCustomSkills).toEqual(['my-custom-playbook'])
    expect(existsSync(path.join(workDir, '.agents', 'skills', 'modular-doc-engineering', 'references', 'checklist.md'))).toBe(true)

    const second = await syncRecipeSkillsToWorkDir({ workDir, recipeId: 'bid-delivery-v1', recipeSkillsRootDir: skillsRoot })
    expect(second.writtenFiles).toBe(0)
    expect(second.skippedNoOp).toBe(true)

    await seedSkill(skillsRoot, 'bid-delivery-v1', 'skeleton-blueprint', '---\nname: skeleton-blueprint\ndescription: v2\n---\n# Body v2\n')
    await rm(path.join(skillsRoot, 'bid-delivery-v1', 'swarm-delivery'), { recursive: true, force: true })

    const third = await syncRecipeSkillsToWorkDir({ workDir, recipeId: 'bid-delivery-v1', recipeSkillsRootDir: skillsRoot })
    expect(third.writtenFiles).toBe(1)
    expect(third.removedSkills).toEqual(['swarm-delivery'])
    expect(existsSync(path.join(workDir, '.agents', 'skills', 'swarm-delivery'))).toBe(false)
    expect(await readFile(path.join(workDir, '.agents', 'skills', 'skeleton-blueprint', 'SKILL.md'), 'utf8')).toContain('# Body v2')
    expect(await readFile(path.join(customSkillDir, 'SKILL.md'), 'utf8')).toBe('# My custom skill\n')
  })

  it('rejects traversal, source symlinks, target skill symlinks & intermediate target subdir symlinks with exact manifest accounting', async () => {
    const skillsRoot = await makeTempDir('ar-recipe-sec-')
    const workDir = await makeTempDir('ar-workdir-sec-')
    const outsideDir = await makeTempDir('ar-outside-')
    await writeFile(path.join(outsideDir, 'SKILL.md'), '# Secret\n', 'utf8')

    await seedSkill(skillsRoot, 'miniprogram-devops-v1', 'align-iterate', '---\nname: align-iterate\ndescription: Align\n---\n# Align\n')
    await seedSkill(skillsRoot, 'miniprogram-devops-v1', 'symlinked-skill', '---\nname: symlinked-skill\ndescription: Sym\n---\n# Sym\n')
    await seedSkill(skillsRoot, 'miniprogram-devops-v1', 'nested-skill', '---\nname: nested-skill\ndescription: Nested\n---\n# Nested\n', ['references/checklist.md', '# Should Not Escape\n'])
    await symlink(outsideDir, path.join(skillsRoot, 'miniprogram-devops-v1', 'evil-src-link'))

    const targetSkillsDir = path.join(workDir, '.agents', 'skills')
    await mkdir(path.join(targetSkillsDir, 'nested-skill'), { recursive: true })
    await symlink(outsideDir, path.join(targetSkillsDir, 'symlinked-skill'))
    await symlink(outsideDir, path.join(targetSkillsDir, 'nested-skill', 'references'))

    expect((await syncRecipeSkillsToWorkDir({ workDir, recipeId: '../etc', recipeSkillsRootDir: skillsRoot })).syncedSkills).toEqual([])

    const res = await syncRecipeSkillsToWorkDir({ workDir, recipeId: 'miniprogram-devops-v1', recipeSkillsRootDir: skillsRoot })
    expect(res.syncedSkills).toEqual(['align-iterate'])
    expect(existsSync(path.join(outsideDir, 'checklist.md'))).toBe(false)
    expect(existsSync(path.join(targetSkillsDir, 'evil-src-link'))).toBe(false)
    const manifest = JSON.parse(await readFile(path.join(targetSkillsDir, MANAGED_RECIPE_SKILLS_MANIFEST_FILENAME), 'utf8'))
    expect(manifest.managedSkills).toEqual(['align-iterate'])

    process.env[RECIPE_SKILLS_DIR_ENV] = skillsRoot
    expect(loadWorkspacePackSkills({ recipeId: 'miniprogram-devops-v1' }).some((s) => s.name === 'align-iterate')).toBe(true)
  })

  it('syncs recipe skills on Watch boot AND inside prepareTurnWorkspace (<sandboxDir>/.agents/skills/) including under cloud_lock and legacy_sync', async () => {
    const skillsRoot = await makeTempDir('ar-recipe-prep-')
    const workDir = await makeTempDir('ar-workdir-prep-')
    await seedSkill(skillsRoot, 'miniprogram-devops-v1', 'readonly-ops-diagnose', '---\nname: readonly-ops-diagnose\ndescription: RO\n---\n# RO\n', ['docs/runbook.md', '# Runbook\n'])
    process.env[RECIPE_SKILLS_DIR_ENV] = skillsRoot

    const logs: Array<{ level: string; event: string }> = []
    const bootCtx = {
      config: { workDir },
      rt: { agentProfileCache: null, containerCache: { id: 'miniprogram-devops-v1' }, syncedRecipeSkillsId: null },
      log: (level: string, event: string) => logs.push({ level, event }),
    } as unknown as WatchDaemonContext
    expect((await ensureRecipeSkillsSynced(bootCtx))?.syncedSkills).toEqual(['readonly-ops-diagnose'])
    expect(await ensureRecipeSkillsSynced(bootCtx)).toBeNull()
    expect(logs.some((l) => l.event === 'recipe_skills_synced')).toBe(true)

    const cloudWorkDir = await makeTempDir('ar-cloud-lock-')
    const sandboxDir = path.join(cloudWorkDir, 'prj_locked_1')
    await mkdir(path.join(sandboxDir, '.agents', 'skills', 'project-custom'), { recursive: true })
    await writeFile(path.join(sandboxDir, '.agents', 'skills', 'project-custom', 'SKILL.md'), '# Custom\n', 'utf8')
    const cloudCtx = {
      workspaceMode: 'cloud_mcp',
      config: { workDir: cloudWorkDir },
      rt: { containerCache: makeContainer('miniprogram-devops-v1'), agentProfileCache: { recipe: 'miniprogram-devops-v1' } },
      knownProjects: new Map([['prj_locked_1', makeProject()]]),
      getSandboxOptions: () => ({}),
      log: vi.fn(),
      client: {
        baseUrl: 'https://container.test',
        getProjectAssetLock: vi.fn(async () => ({
          lock: { projectId: 'prj_locked_1', lockSha256: 'sha_lock_1', lockedAt: '2026-12-29T10:00:00Z', rules: [], skills: [] },
        })),
        getProjectSpaces: vi.fn(async () => ({ projectFiles: [], sharedStudio: [], sharedCustomer: [], externalRefs: [], directoryIndex: null })),
      },
    } as unknown as WatchDaemonContext

    const prepCloud = await prepareTurnWorkspace(cloudCtx, 'prj_locked_1', [])
    expect(existsSync(path.join(prepCloud.syncResult.sandboxDir, '.agents', 'skills', 'readonly-ops-diagnose', 'SKILL.md'))).toBe(true)
    expect(existsSync(path.join(prepCloud.syncResult.sandboxDir, '.agents', 'skills', 'readonly-ops-diagnose', 'docs', 'runbook.md'))).toBe(true)
    expect(await readFile(path.join(prepCloud.syncResult.sandboxDir, '.agents', 'skills', 'project-custom', 'SKILL.md'), 'utf8')).toBe('# Custom\n')

    const legacyWorkDir = await makeTempDir('ar-legacy-sync-')
    const legacyCtx = {
      workspaceMode: 'legacy_sync',
      config: { workDir: legacyWorkDir },
      rt: { containerCache: { id: 'miniprogram-devops-v1' }, agentProfileCache: null },
      knownProjects: new Map(),
      getSandboxOptions: () => ({}),
      log: vi.fn(),
      client: {
        getProjectSpaces: vi.fn(async () => ({ projectFiles: [], sharedStudio: [], sharedCustomer: [], externalRefs: [], directoryIndex: null })),
        getSandbox: vi.fn(async () => ({
          project: { ...makeProject(), id: 'prj_legacy_1', lastEventSeq: 1 },
          files: [],
          externalRefs: [],
          vault: { profile: null, items: [] },
        })),
      },
    } as unknown as WatchDaemonContext
    const prepLegacy = await prepareTurnWorkspace(legacyCtx, 'prj_legacy_1', [])
    expect(existsSync(path.join(prepLegacy.syncResult.sandboxDir, '.agents', 'skills', 'readonly-ops-diagnose', 'SKILL.md'))).toBe(true)
  })

  it('syncs real checked-in recipe skills and only adds a quiet cold-turn hint when customer-service-guide/SKILL.md exists', async () => {
    delete process.env[RECIPE_SKILLS_DIR_ENV]
    const bidWork = await makeTempDir('ar-real-bid-')
    const mpWork = await makeTempDir('ar-real-mp-')
    const bidRes = await syncRecipeSkillsToWorkDir({ workDir: bidWork, recipeId: 'bid-delivery-v1' })
    const mpRes = await syncRecipeSkillsToWorkDir({ workDir: mpWork, recipeId: 'miniprogram-devops-v1' })
    expect(bidRes.syncedSkills).toContain('modular-doc-engineering')
    expect(bidRes.syncedSkills).toContain('skeleton-blueprint')
    expect(mpRes.syncedSkills).toContain('readonly-ops-diagnose')

    // Absent customer-service-guide -> ZERO extra line
    const sandboxNoGuide = await makeTempDir('ar-no-guide-')
    expect(formatCustomerServiceGuideHintLine(sandboxNoGuide)).toBeNull()
    const coldNoGuide = buildFrontdeskPrompt({
      container: makeContainer(),
      project: makeProject(),
      sandboxDir: sandboxNoGuide,
      syncResult: EMPTY_SYNC(sandboxNoGuide),
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: IDLE_STUDIO,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(coldNoGuide).not.toContain('customer-service-guide/SKILL.md')

    // Present customer-service-guide -> 1 quiet orientation line on cold turn, omitted on warm resume
    const sandboxWithGuide = await makeTempDir('ar-with-guide-')
    const guideDir = path.join(sandboxWithGuide, '.agents', 'skills', 'customer-service-guide')
    await mkdir(guideDir, { recursive: true })
    await writeFile(path.join(guideDir, 'SKILL.md'), '---\nname: customer-service-guide\ndescription: Guide\n---\n', 'utf8')

    const coldWithGuide = buildFrontdeskPrompt({
      container: makeContainer(),
      project: makeProject(),
      sandboxDir: sandboxWithGuide,
      syncResult: EMPTY_SYNC(sandboxWithGuide),
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: IDLE_STUDIO,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(coldWithGuide).toContain('.agents/skills/customer-service-guide/SKILL.md')

    const warmWithGuide = buildFrontdeskPrompt({
      container: makeContainer(),
      project: makeProject(),
      sandboxDir: sandboxWithGuide,
      syncResult: EMPTY_SYNC(sandboxWithGuide),
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: 'conv_1',
      priorHandledSeq: 2,
      studioStatus: IDLE_STUDIO,
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(warmWithGuide).not.toContain('customer-service-guide/SKILL.md')

    const singleWithGuide = buildWatchPrompt({
      container: makeContainer(),
      project: makeProject(),
      sandboxDir: sandboxWithGuide,
      syncResult: EMPTY_SYNC(sandboxWithGuide),
      reason: 'customer_events',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })
    expect(singleWithGuide).toContain('.agents/skills/customer-service-guide/SKILL.md')
  })
})

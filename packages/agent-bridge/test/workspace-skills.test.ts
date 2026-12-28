import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContainerDefinitionSchema,
  ProjectSchema,
  type Project,
  type ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { parseCliArgs } from '../src/cli.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import {
  AgentWatchDaemon,
  BUILT_IN_CLOUD_SKILLS,
  CLOUD_WORKSPACE_AGENTS_END_MARKER,
  CLOUD_WORKSPACE_AGENTS_MD_FILENAME,
  CLOUD_WORKSPACE_AGENTS_START_MARKER,
  CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS,
  CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH,
  CLOUD_WORKSPACE_SKILL_END_MARKER,
  CLOUD_WORKSPACE_SKILL_FILENAME,
  CLOUD_WORKSPACE_SKILL_START_MARKER,
  CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS,
  DEFAULT_WORKSPACE_PACK_DIR,
  WORKSPACE_PACK_DIR_ENV,
  buildAgyWarmFrontdeskCommand,
  buildFrontdeskPrompt,
  buildRunnerCommand,
  buildWatchPrompt,
  buildWorkerPrompt,
  ensureCloudWorkspaceAgentsMd,
  ensureCloudWorkspaceSkills,
  extractPreviewContextFromEvents,
  formatEventForPrompt,
  loadWorkspacePackSkills,
  parseStudioDispatchContent,
  renderCloudWorkspaceAgentsMd,
  sanitizeWatchCustomerSummary,
  type PromptSyncResult,
  type RunnerTurnRequest,
  type StudioStatusFile,
  type WatchConfig,
} from '../src/watch.ts'

const EXPECTED_SKILL_NAMES = [
  'intake-triage',
  'design-before-drafting',
  'domain-knowledge-mining',
  'modular-doc-engineering',
  'doc-build-and-qa',
  'meeting-change-triage',
] as const

const INDUSTRY_HARDCODING_PATTERNS: RegExp[] = [
  /南方电网/,
  /南网/,
  /prj_8b829145-6c2/i,
  /云镜/,
  /大瓦特/,
  /Doc Studio/,
  /bid-delivery-v1/,
]

const AGNOSTIC_RECIPE = ContainerDefinitionSchema.parse({
  id: 'advisory-ops-v1',
  version: '1.0.0',
  name: 'Advisory Ops Container',
  description: 'Industry-agnostic business advisory workspace container.',
  branding: { title: 'Advisory Partner Workspace', locale: 'zh-CN' },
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
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    holdOnApprovalGate: false,
    settleOnDeliverablePublish: false,
    starterGrantCredits: 0,
    tiers: [],
  },
})

function makeProject(overrides: Partial<Project> = {}): Project {
  const now = '2026-12-25T10:00:00.000Z'
  return ProjectSchema.parse({
    id: 'prj_chief_chat_01',
    containerId: 'advisory-ops-v1',
    subject: 'sub_owner_01',
    title: 'Chief Partner Thread',
    status: 'in_progress',
    workflowMode: 'direct',
    uploadUnlocked: true,
    paymentStatus: 'waived',
    intakeData: {},
    lastEventSeq: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  })
}

function makeSyncResult(sandboxDir: string, cloudMode = true): PromptSyncResult {
  return {
    projectId: 'prj_chief_chat_01',
    sandboxDir,
    projectMetadataPath: path.join(sandboxDir, 'project.json'),
    vaultProfilePath: null,
    vaultItemsPath: null,
    downloaded: [],
    skipped: [],
    vaultItemsCount: 0,
    lastEventSeq: 1,
    cloudMode,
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
    updatedAt: '2026-12-25T10:00:00.000Z',
  }
}

function parseSimpleSkillFrontmatter(content: string): { name: string | null; description: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  if (!match) throw new Error('Missing leading YAML frontmatter at line 1')
  const block = match[1]!
  const nameMatch = block.match(/^name:\s*([a-z0-9-]+)\s*$/m)
  const descMatch = block.match(/^description:\s*>-\r?\n((?:[ \t]+.+\r?\n?)+)/m)
  const description = descMatch
    ? descMatch[1]!
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
    : (block.match(/^description:\s*(.+)\s*$/m)?.[1]?.trim() ?? '')
  return { name: nameMatch?.[1] ?? null, description }
}

describe('Native CLI Customization Pack (Plain-File AGENTS.md & .agents/skills.json), Hot-Edit & Thin Prompt Envelopes', () => {
  const cleanups: Array<() => Promise<void>> = []
  const origPackEnv = process.env[WORKSPACE_PACK_DIR_ENV]

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  afterEach(async () => {
    if (origPackEnv === undefined) {
      delete process.env[WORKSPACE_PACK_DIR_ENV]
    } else {
      process.env[WORKSPACE_PACK_DIR_ENV] = origPackEnv
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('loads all 6 plain-file Knowledge Skills from workspace-pack/skills/, wires native .agents/skills.json idempotently, preserves local overrides, and cleans up pure legacy duplicates', async () => {
    const sandboxDir = await makeTempDir('ar-ws-skills-')

    expect(BUILT_IN_CLOUD_SKILLS.map((s) => s.name)).toEqual([...EXPECTED_SKILL_NAMES])

    // 0. Verify all 6 source files exist as plain Markdown on disk (25..44 lines, zero script fences, zero vertical hardcoding)
    for (const skillName of EXPECTED_SKILL_NAMES) {
      const diskPath = path.join(DEFAULT_WORKSPACE_PACK_DIR, 'skills', skillName, CLOUD_WORKSPACE_SKILL_FILENAME)
      const content = await readFile(diskPath, 'utf8')
      const lineCount = content.trimEnd().split(/\r?\n/).length
      expect(content.startsWith('---\n') || content.startsWith('---\r\n')).toBe(true)
      const fm = parseSimpleSkillFrontmatter(content)
      expect(fm.name).toBe(skillName)
      expect(fm.description.length).toBeGreaterThan(60)
      expect(lineCount).toBeGreaterThanOrEqual(25)
      expect(lineCount).toBeLessThanOrEqual(44)
      expect(content).not.toMatch(/```(?:bash|python|sh)/)
      for (const forbidden of INDUSTRY_HARDCODING_PATTERNS) expect(content).not.toMatch(forbidden)
    }

    // 1. Fresh provisioning writes `.agents/workspace-pack/skills/*` + registers `.agents/skills.json`
    const first = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(first).toMatchObject({ createdCount: 6, writtenCount: 6, skillsJsonWritten: true })
    expect(first.skills.map((s) => s.name)).toEqual([...EXPECTED_SKILL_NAMES])

    const skillsJson = JSON.parse(
      await readFile(path.join(sandboxDir, ...CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS), 'utf8'),
    ) as { entries: Array<{ path: string }> }
    expect(skillsJson.entries).toContainEqual({ path: CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH })

    await expect(stat(path.join(sandboxDir, '.agents', 'skills'))).rejects.toThrow()
    for (const item of first.skills) {
      expect(item.filePath).toBe(
        path.join(sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS, item.name, CLOUD_WORKSPACE_SKILL_FILENAME),
      )
      expect(parseSimpleSkillFrontmatter(await readFile(item.filePath, 'utf8')).name).toBe(item.name)
    }

    const designSkillContent = await readFile(
      path.join(sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS, 'design-before-drafting', CLOUD_WORKSPACE_SKILL_FILENAME),
      'utf8',
    )
    expect(designSkillContent).toContain('working/design/')
    expect(designSkillContent).toContain('area: "deliverables", path: "README.md"')
    expect(designSkillContent).toContain('XuZhangArtifact?.selectChoice')
    expect(designSkillContent).toContain('100% with User + AI')
    expect(designSkillContent).not.toMatch(/must give 3 options/i)

    expect(
      await readFile(path.join(sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS, 'intake-triage', CLOUD_WORKSPACE_SKILL_FILENAME), 'utf8'),
    ).toContain('container_space_organize')

    for (const livingSkill of ['domain-knowledge-mining', 'modular-doc-engineering']) {
      const text = await readFile(
        path.join(sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS, livingSkill, CLOUD_WORKSPACE_SKILL_FILENAME),
        'utf8',
      )
      expect(text).toContain('shared_studio')
      expect(text).toContain('shared_customer')
      expect(text).toContain('container_propose_vault')
    }

    // 2. Idempotent second pass is a strict zero-write no-op
    const intakePath = first.skills[0]!.filePath
    const skillsJsonPath = first.skillsJsonPath
    const intakeMtime = (await stat(intakePath)).mtimeMs
    const jsonMtime = (await stat(skillsJsonPath)).mtimeMs
    const second = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(second).toMatchObject({ createdCount: 0, writtenCount: 0, skillsJsonWritten: false })
    expect((await stat(intakePath)).mtimeMs).toBe(intakeMtime)
    expect((await stat(skillsJsonPath)).mtimeMs).toBe(jsonMtime)

    // 3. Preserves custom `.agents/skills.json` entries/inherits, leaves project-local `.agents/skills/*` untouched, migrates pure legacy stamped duplicates
    await writeFile(
      skillsJsonPath,
      JSON.stringify({ inherits: [{ path: 'team/shared-skills.json' }], entries: [{ path: 'custom-skills' }] }, null, 2),
      'utf8',
    )
    const localOverrideDir = path.join(sandboxDir, '.agents', 'skills', 'intake-triage')
    await mkdir(localOverrideDir, { recursive: true })
    const localOverridePath = path.join(localOverrideDir, CLOUD_WORKSPACE_SKILL_FILENAME)
    const customOverrideBody = '---\nname: intake-triage\ndescription: Project-local custom override\n---\n# Custom Override\n'
    await writeFile(localOverridePath, customOverrideBody, 'utf8')

    const legacyPureDir = path.join(sandboxDir, '.agents', 'skills', 'doc-build-and-qa')
    await mkdir(legacyPureDir, { recursive: true })
    const legacyPurePath = path.join(legacyPureDir, CLOUD_WORKSPACE_SKILL_FILENAME)
    await writeFile(
      legacyPurePath,
      `---\nname: doc-build-and-qa\ndescription: legacy\n---\n${CLOUD_WORKSPACE_SKILL_START_MARKER}\n# old stamped\n${CLOUD_WORKSPACE_SKILL_END_MARKER}\n`,
      'utf8',
    )
    const legacyCustomDir = path.join(sandboxDir, '.agents', 'skills', 'meeting-change-triage')
    await mkdir(legacyCustomDir, { recursive: true })
    const legacyCustomPath = path.join(legacyCustomDir, CLOUD_WORKSPACE_SKILL_FILENAME)
    const legacyCustomContent = `---\nname: meeting-change-triage\ndescription: legacy\n---\n${CLOUD_WORKSPACE_SKILL_START_MARKER}\n# old\n${CLOUD_WORKSPACE_SKILL_END_MARKER}\n\n## Custom Addendum\n- Keep verbatim.\n`
    await writeFile(legacyCustomPath, legacyCustomContent, 'utf8')

    const third = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(third).toMatchObject({ skillsJsonWritten: true, preservedCustomCount: 1 })
    const mergedJson = JSON.parse(await readFile(skillsJsonPath, 'utf8')) as {
      inherits: Array<{ path: string }>
      entries: Array<{ path: string }>
    }
    expect(mergedJson.inherits).toEqual([{ path: 'team/shared-skills.json' }])
    expect(mergedJson.entries).toEqual([{ path: 'custom-skills' }, { path: CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH }])
    expect(await readFile(localOverridePath, 'utf8')).toBe(customOverrideBody)
    await expect(stat(legacyPurePath)).rejects.toThrow()
    expect(await readFile(legacyCustomPath, 'utf8')).toBe(legacyCustomContent)

    // 4. Concurrent provisioning calls serialize safely via per-path mutex
    const concurrentDir = await makeTempDir('ar-ws-skills-concurrent-')
    const concurrentResults = await Promise.all([
      ensureCloudWorkspaceSkills({ sandboxDir: concurrentDir }),
      ensureCloudWorkspaceSkills({ sandboxDir: concurrentDir }),
      ensureCloudWorkspaceSkills({ sandboxDir: concurrentDir }),
    ])
    expect(concurrentResults.reduce((acc, r) => acc + r.createdCount, 0)).toBe(6)
  })

  it('supports live hot-editing via AR_WORKSPACE_PACK_DIR and optional recipes/<recipeId>/ overlays with ZERO code changes or restart', async () => {
    const hotPackDir = await makeTempDir('ar-hot-pack-')
    const sandboxDir = await makeTempDir('ar-hot-sandbox-')
    await mkdir(path.join(hotPackDir, 'skills', 'iga-pilot'), { recursive: true })
    await mkdir(path.join(hotPackDir, 'recipes', 'advisory-ops-v1', 'skills', 'recipe-only'), { recursive: true })

    await writeFile(
      path.join(hotPackDir, 'AGENTS.md'),
      '## Hot Pack Rule v1\n- Partner: {{partnerRole}} on {{projectId}}.\n',
      'utf8',
    )
    await writeFile(
      path.join(hotPackDir, 'recipes', 'advisory-ops-v1', 'AGENTS.md'),
      '## Recipe Overlay\n- Apply advisory checklist.\n',
      'utf8',
    )
    await writeFile(
      path.join(hotPackDir, 'skills', 'iga-pilot', 'SKILL.md'),
      '---\nname: iga-pilot\ndescription: Hot-loaded IGA pilot workflow skill v1\n---\n# IGA Pilot v1\n',
      'utf8',
    )
    await writeFile(
      path.join(hotPackDir, 'recipes', 'advisory-ops-v1', 'skills', 'recipe-only', 'SKILL.md'),
      '---\nname: recipe-only\ndescription: Recipe-specific skill overlay\n---\n# Recipe Skill\n',
      'utf8',
    )

    process.env[WORKSPACE_PACK_DIR_ENV] = hotPackDir

    // Turn 1: picks up hot pack + recipe overlay immediately
    await ensureCloudWorkspaceAgentsMd({
      sandboxDir,
      projectId: 'prj_hot_01',
      projectTitle: 'IGA Live Pilot',
      container: AGNOSTIC_RECIPE,
      agentProfile: { recipe: 'advisory-ops-v1', coordinatorLabel: '首席顾问' },
    })
    const skills1 = await ensureCloudWorkspaceSkills({ sandboxDir, recipeId: 'advisory-ops-v1' })
    expect(skills1.skills.map((s) => s.name)).toEqual(['iga-pilot', 'recipe-only'])

    const agentsV1 = await readFile(path.join(sandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME), 'utf8')
    expect(agentsV1).toContain('Hot Pack Rule v1')
    expect(agentsV1).toContain('Partner: 首席顾问 on prj_hot_01.')
    expect(agentsV1).toContain('Apply advisory checklist.')

    const igaV1 = await readFile(
      path.join(sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS, 'iga-pilot', 'SKILL.md'),
      'utf8',
    )
    expect(igaV1).toContain('# IGA Pilot v1')

    // Live edit plain Markdown files on disk — NO Watch restart, NO code change!
    await writeFile(path.join(hotPackDir, 'AGENTS.md'), '## Hot Pack Rule v2\n- Updated live on disk!\n', 'utf8')
    await writeFile(
      path.join(hotPackDir, 'skills', 'iga-pilot', 'SKILL.md'),
      '---\nname: iga-pilot\ndescription: Hot-loaded IGA pilot workflow skill v2\n---\n# IGA Pilot v2\n',
      'utf8',
    )

    // Turn 2: immediately sees v2 edits on disk!
    const agentsRes2 = await ensureCloudWorkspaceAgentsMd({
      sandboxDir,
      projectId: 'prj_hot_01',
      projectTitle: 'IGA Live Pilot',
      container: AGNOSTIC_RECIPE,
      agentProfile: { recipe: 'advisory-ops-v1', coordinatorLabel: '首席顾问' },
    })
    const skills2 = await ensureCloudWorkspaceSkills({ sandboxDir, recipeId: 'advisory-ops-v1' })
    expect(agentsRes2.written).toBe(true)
    expect(skills2.writtenCount).toBe(1)
    expect(await readFile(path.join(sandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME), 'utf8')).toContain(
      'Hot Pack Rule v2',
    )
    expect(
      await readFile(
        path.join(sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS, 'iga-pilot', 'SKILL.md'),
        'utf8',
      ),
    ).toContain('# IGA Pilot v2')

    // Removing a skill from hot pack prunes the stale mirror automatically
    await rm(path.join(hotPackDir, 'skills', 'iga-pilot'), { recursive: true, force: true })
    const skills3 = await ensureCloudWorkspaceSkills({ sandboxDir, recipeId: 'advisory-ops-v1' })
    expect(skills3.removedCount).toBe(1)
    expect(loadWorkspacePackSkills({ recipeId: 'advisory-ops-v1' }).map((s) => s.name)).toEqual(['recipe-only'])
  })

  it('renders lean plain-file Business-Partner AGENTS.md with zero-jargon rules, preview routing, living Cloud docs, and zero vertical hardcoding', async () => {
    const rendered = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_chief_01',
      projectTitle: 'Q4 Compliance Pack',
      container: AGNOSTIC_RECIPE,
      agentProfile: { recipe: 'advisory-ops-v1', coordinatorLabel: '首席项目主顾问' },
    })

    expect(rendered).toContain(CLOUD_WORKSPACE_AGENTS_START_MARKER)
    expect(rendered).toContain(CLOUD_WORKSPACE_AGENTS_END_MARKER)
    expect(rendered).toContain('Advisory Partner Workspace')
    expect(rendered).toContain('首席项目主顾问')
    expect(rendered).toContain('prj_chief_01')

    for (const token of [
      'ZERO Infra / Engineering Jargon in User-Facing Replies',
      '`cloud_mcp`',
      '`MCP`',
      '`未下载本地`',
      '`<workspace_hint>`',
      '`working/`',
      '`inputs/`',
      '`prj_...`',
      '`shared_studio`',
      '`shared_customer`',
      '`container_*`',
      'Deliverable Style Lock (HARD INVARIANT)',
      'Multi-Project Preview Awareness',
      '[previewProjectId]',
      '`moduleId`',
      'deliverables/README.md',
    ]) {
      expect(rendered).toContain(token)
    }

    for (const forbidden of INDUSTRY_HARDCODING_PATTERNS) {
      expect(rendered).not.toMatch(forbidden)
    }

    // Custom operator additions outside managed markers are preserved verbatim
    const dir = await makeTempDir('ar-agents-partner-')
    const agentsPath = path.join(dir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
    await ensureCloudWorkspaceAgentsMd({
      sandboxDir: dir,
      projectId: 'prj_chief_01',
      projectTitle: 'Q4 Compliance Pack',
      container: AGNOSTIC_RECIPE,
    })
    const initial = await readFile(agentsPath, 'utf8')
    await writeFile(agentsPath, `${initial}\n## Local Operator Addendum\n- Keep summaries under 5 bullets.\n`, 'utf8')
    const updated = await ensureCloudWorkspaceAgentsMd({
      sandboxDir: dir,
      projectId: 'prj_chief_01',
      projectTitle: 'Q4 Compliance Pack Rev 2',
      container: AGNOSTIC_RECIPE,
    })
    expect(updated).toMatchObject({ written: true, preservedCustomContent: true })
    const afterText = await readFile(agentsPath, 'utf8')
    expect(afterText).toContain('Q4 Compliance Pack Rev 2')
    expect(afterText).toContain('Keep summaries under 5 bullets.')
  })

  it('auto-provisions plain-file AGENTS.md and native .agents/skills.json in cloud_mcp turns while leaving legacy_sync untouched', async () => {
    const server = new InMemoryContainerServer({
      container: AGNOSTIC_RECIPE,
      bridgeToken: 'ar_brg_skills_daemon_test',
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_skills_user', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Multi-Module Rollout Plan' }),
    })
    expect(createRes.status).toBe(201)
    const project = ((await createRes.json()) as { project: { id: string } }).project

    const cloudWorkDir = await makeTempDir('ar-daemon-cloud-skills-')
    let capturedCloudSandbox = ''
    const cloudConfig: WatchConfig = {
      url: baseUrl,
      token: 'ar_brg_skills_daemon_test',
      agentId: 'agent-skills-cloud-01',
      workDir: cloudWorkDir,
      runner: 'custom',
      mode: 'single',
      workspaceMode: 'cloud_mcp',
      pollIntervalMs: 1000,
      leaseTtlSeconds: 180,
      once: true,
      maxConcurrentRuns: 1,
      runTimeoutMs: 30_000,
      agySkipPermissions: true,
      agyNoServer: true,
      smartStartupSeed: false,
      logFile: '',
    }
    const cloudDaemon = new AgentWatchDaemon({
      config: cloudConfig,
      logToStdout: false,
      runnerExecutor: async (req) => {
        capturedCloudSandbox = req.sandboxDir
        return { exitCode: 0, conversationId: 'conv-skills-cloud', durationMs: 10 }
      },
    })
    cleanups.push(() => cloudDaemon.stop())

    const cloudSummary = await cloudDaemon.pollOnce({ waitForRuns: true })
    expect(cloudSummary.triggered).toEqual([project.id])
    expect(await readFile(path.join(capturedCloudSandbox, CLOUD_WORKSPACE_AGENTS_MD_FILENAME), 'utf8')).toContain(
      'Chief Dispatcher & Cloud-First Operating Discipline',
    )
    const provisionedJson = JSON.parse(
      await readFile(path.join(capturedCloudSandbox, ...CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS), 'utf8'),
    ) as { entries: Array<{ path: string }> }
    expect(provisionedJson.entries).toContainEqual({ path: CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH })
    for (const skillName of EXPECTED_SKILL_NAMES) {
      const skillFile = path.join(
        capturedCloudSandbox,
        ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS,
        skillName,
        CLOUD_WORKSPACE_SKILL_FILENAME,
      )
      expect(parseSimpleSkillFrontmatter(await readFile(skillFile, 'utf8')).name).toBe(skillName)
    }

    // legacy_sync mode does NOT provision cloud_mcp skills.json
    const createLegacyRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'sub_skills_user', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Legacy Sync Mode Project' }),
    })
    expect(createLegacyRes.status).toBe(201)
    const legacyProject = ((await createLegacyRes.json()) as { project: { id: string } }).project

    const legacyWorkDir = await makeTempDir('ar-daemon-legacy-skills-')
    let capturedLegacySandbox = ''
    const legacyDaemon = new AgentWatchDaemon({
      config: {
        ...cloudConfig,
        agentId: 'agent-skills-legacy-01',
        workDir: legacyWorkDir,
        workspaceMode: 'legacy_sync',
      },
      logToStdout: false,
      runnerExecutor: async (req) => {
        if (req.project.id === legacyProject.id) capturedLegacySandbox = req.sandboxDir
        return { exitCode: 0, conversationId: 'conv-skills-legacy', durationMs: 10 }
      },
    })
    cleanups.push(() => legacyDaemon.stop())

    await legacyDaemon.pollOnce({ waitForRuns: true })
    expect(capturedLegacySandbox).not.toBe('')
    await expect(stat(path.join(capturedLegacySandbox, '.agents', 'skills.json'))).rejects.toThrow()
  })

  it('keeps warm resumed prompts ultra-thin (zero MCP tool laundry lists or static prose essays) while preserving preview routing & runtime envelopes', async () => {
    const sandboxDir = await makeTempDir('ar-preview-prompts-')
    const project = makeProject({ id: 'prj_chief_chat_01' })
    const syncResult: PromptSyncResult = {
      ...makeSyncResult(sandboxDir, true),
      skipped: [
        {
          fileId: 'fil_existing_1',
          area: 'inputs',
          remotePath: 'spec.pdf',
          localPath: 'cloud://prj_chief_chat_01/inputs/spec.pdf',
          sha256: 'a'.repeat(64),
          bytes: 4096,
        },
      ],
    }

    const textEventWithPreview: ProjectEvent = {
      seq: 11,
      id: 'evt_11',
      projectId: project.id,
      actor: { role: 'customer', id: 'sub_owner_01' },
      createdAt: '2026-12-25T10:05:00.000Z',
      payload: {
        kind: 'text',
        body: '把这一章里的 SLA 指标和部署架构对齐一下',
        format: 'markdown',
        attachments: [],
        meta: {
          previewProjectId: 'prj_preview_target_99',
          previewProjectTitle: '核心交付方案 B',
          moduleId: 'mod-03-architecture',
          modulePath: '02-modules/03-architecture.md',
          sectionTitle: '第三章 系统架构与部署\n注入测试',
          stagedAnnotationIds: ['ann_42'],
        },
      },
    }

    const annotationEventWithPreview: ProjectEvent = {
      seq: 12,
      id: 'evt_12',
      projectId: project.id,
      actor: { role: 'customer', id: 'sub_owner_01' },
      createdAt: '2026-12-25T10:05:05.000Z',
      payload: {
        kind: 'annotation',
        annotationId: 'ann_42',
        presetId: 'revise',
        presetLabel: '需修订',
        intent: 'revise',
        status: 'open',
        anchor: {
          targetKind: 'file',
          targetId: 'fil_master_01',
          locator: {
            kind: 'text_quote',
            exact: 'RTO <= 30 分钟',
            sectionTitle: '3.2 高可用指标',
            blockPath: '02-modules/03-architecture.md#sla',
            custom: {
              previewProjectId: 'prj_preview_target_99',
              moduleId: 'mod-03-architecture',
            },
          },
        },
        comment: '改为 15 分钟并同步到总览页',
      },
    }

    // 1. Extraction helper deduplicates & sanitizes newlines cleanly
    const extracted = extractPreviewContextFromEvents([textEventWithPreview, annotationEventWithPreview])
    expect(extracted).toHaveLength(2)
    expect(extracted[0]).toMatchObject({
      eventSeq: 11,
      previewProjectId: 'prj_preview_target_99',
      moduleId: 'mod-03-architecture',
      sectionTitle: '第三章 系统架构与部署 注入测试',
    })
    expect(formatEventForPrompt(textEventWithPreview)).toContain('PreviewContext: previewProjectId=prj_preview_target_99')
    expect(formatEventForPrompt(annotationEventWithPreview)).toContain('BlockPath: 02-modules/03-architecture.md#sla')

    // 2. Warm resumed Frontdesk prompt is ultra-thin: NO re-dumped Space Map, NO Specialist Roster, NO 20-tool MCP list!
    const plainEvent: ProjectEvent = {
      seq: 13,
      id: 'evt_13',
      projectId: project.id,
      actor: { role: 'customer', id: 'sub_owner_01' },
      createdAt: '2026-12-25T10:06:00.000Z',
      payload: { kind: 'text', body: '进度怎么样了？', format: 'markdown', attachments: [] },
    }
    const warmFrontdesk = buildFrontdeskPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [plainEvent],
      conversationId: 'conv_warm_01',
      priorHandledSeq: 12,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(warmFrontdesk).toContain('prj_chief_chat_01')
    expect(warmFrontdesk).toContain('Channel: `web`')
    expect(warmFrontdesk).toContain('进度怎么样了？')
    expect(warmFrontdesk).toContain('container_wait_reply')
    expect(warmFrontdesk).not.toContain('## Cloud Space Map')
    expect(warmFrontdesk).not.toContain('## Specialist Team Roster')
    expect(warmFrontdesk).not.toContain('container_space_list')
    expect(warmFrontdesk).not.toContain('container_persona_list')
    expect(warmFrontdesk).not.toContain('搭骨 → 填肉')
    expect(warmFrontdesk.length).toBeLessThan(900)

    const warmWatch = buildWatchPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [plainEvent],
      conversationId: 'conv_warm_01',
      priorHandledSeq: 12,
      customInstructions: null,
    })
    expect(warmWatch).not.toContain('## Cloud Space Map')
    expect(warmWatch).not.toContain('container_space_list')
    expect(warmWatch.length).toBeLessThan(800)

    // 3. Cold & warm prompts still preserve Active Preview Context when events carry preview metadata
    const frontdeskPreview = buildFrontdeskPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [textEventWithPreview, annotationEventWithPreview],
      conversationId: null,
      priorHandledSeq: 10,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskPreview).toContain('## Active Preview Context (Multi-Project Canvas Routing — Internal Only)')
    expect(frontdeskPreview).toContain('`prj_preview_target_99`')
    expect(frontdeskPreview).toContain('differs from persistent chat thread project `prj_chief_chat_01`')
    expect(frontdeskPreview).toContain('`moduleId=mod-03-architecture`')
    expect(frontdeskPreview).not.toContain('Native CLI Workspace & MCP Discipline')

    // 4. Worker dispatch parser + buildWorkerPrompt preserve preview/module anchors & concise QA verdict contract
    const parsedDispatch = parseStudioDispatchContent(
      JSON.stringify({
        taskType: 'revise',
        summary: 'Update architecture SLA targets',
        previewProjectId: 'prj_preview_target_99',
        moduleId: 'mod-03-architecture',
        sectionTitle: '系统架构与部署',
      }),
    )
    const workerPrompt = buildWorkerPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      dispatch: parsedDispatch!,
      studioNotes: '',
      conversationId: 'conv_wk_warm',
      customInstructions: null,
    })
    expect(workerPrompt).toContain('Target Preview Project ID: `prj_preview_target_99`')
    expect(workerPrompt).toContain('Target Module Anchor: `mod-03-architecture` (系统架构与部署)')
    expect(workerPrompt).not.toContain('## Cloud Space Map')

    const qaWorkerPrompt = buildWorkerPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      dispatch: {
        taskType: 'custom',
        waveId: 'wave_qa_01',
        wavePhase: 'qa',
        specialistRole: 'reviewer',
        summary: 'Final pre-delivery independent review',
        requestedAt: '2026-12-25T10:07:00.000Z',
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(qaWorkerPrompt).toContain('Independent Pre-Delivery QA')
    expect(qaWorkerPrompt).toContain('evidence-backed defects')
    expect(qaWorkerPrompt).toContain('zero nitpick loops')

    // 5. Customer summary sanitizer still strips leaked infra terms
    const sanitized = sanitizeWatchCustomerSummary(
      '已在 cloud_mcp 模式完成 prj_preview_target_99 核对（未下载本地），已更新架构章节',
    )
    expect(sanitized).not.toContain('cloud_mcp')
    expect(sanitized).not.toContain('未下载本地')
    expect(sanitized).not.toContain('prj_preview_target_99')
    expect(sanitized).toContain('已更新架构章节')
  })

  it('runs agy non-interactively with --dangerously-skip-permissions by default in both single-turn and warm frontdesk runners while preserving opt-out safety', () => {
    const parsed = parseCliArgs(
      ['watch', '--url', 'https://container.example.com', '--token', 'ar_brg_runner_test'],
      {},
    )
    expect(parsed.mode).toBe('watch')
    if (parsed.mode !== 'watch') return
    expect(parsed.config.agySkipPermissions).toBe(true)
    expect(parsed.config.workspaceMode).toBe('cloud_mcp')

    const req: RunnerTurnRequest = {
      project: makeProject(),
      sandboxDir: '/tmp/ar-work/prj_chief_chat_01',
      promptFile: '/tmp/ar-work/prj_chief_chat_01/.ar-frontdesk-prompt.md',
      promptText: 'Handle user turn cleanly.',
      conversationId: null,
      reason: 'customer_events',
      lane: 'frontdesk',
      newCustomerEvents: [],
      lastEventSeq: 1,
      signal: new AbortController().signal,
    }

    const oneShot = buildRunnerCommand(parsed.config, req)
    expect(oneShot.args).toContain('-p')
    expect(oneShot.args).toContain('--mode')
    expect(oneShot.args).toContain('auto')
    expect(oneShot.args).toContain('--dangerously-skip-permissions')
    expect(oneShot.args).toContain('--output-format')
    expect(oneShot.args).toContain('stream-json')
    expect(oneShot.args).toContain('--add-dir')

    const warm = buildAgyWarmFrontdeskCommand(parsed.config, req)
    expect(warm.args).toContain('--input-format')
    expect(warm.args).toContain('--output-format')
    expect(warm.args).toContain('--dangerously-skip-permissions')
    expect(warm.args).toContain('--add-dir')

    const optOutCfg: WatchConfig = { ...parsed.config, agySkipPermissions: false }
    expect(buildRunnerCommand(optOutCfg, req).args).not.toContain('--dangerously-skip-permissions')
    expect(buildAgyWarmFrontdeskCommand(optOutCfg, req).args).not.toContain('--dangerously-skip-permissions')
  })
})

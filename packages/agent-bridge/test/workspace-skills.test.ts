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
  CLOUD_WORKSPACE_SKILL_END_MARKER,
  CLOUD_WORKSPACE_SKILL_FILENAME,
  CLOUD_WORKSPACE_SKILL_START_MARKER,
  buildAgyWarmFrontdeskCommand,
  buildFrontdeskPrompt,
  buildRunnerCommand,
  buildWatchPrompt,
  buildWorkerPrompt,
  ensureCloudWorkspaceAgentsMd,
  ensureCloudWorkspaceSkills,
  extractPreviewContextFromEvents,
  formatEventForPrompt,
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
  if (!match) {
    throw new Error('Missing leading YAML frontmatter at line 1')
  }
  const block = match[1]!
  const nameMatch = block.match(/^name:\s*([a-z0-9-]+)\s*$/m)
  const descMatch = block.match(/^description:\s*>-\r?\n((?:[ \t]+.+\r?\n?)+)/m)
  const description = descMatch
    ? descMatch[1]!
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
    : ''
  return {
    name: nameMatch?.[1] ?? null,
    description,
  }
}

describe('Built-In Principle-Driven Knowledge Skills, Business-Partner AGENTS.md & Multi-Project Preview Routing', () => {
  const cleanups: Array<() => Promise<void>> = []

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('provisions all 5 concise, industry-agnostic, non-script Knowledge Skills idempotently with valid YAML frontmatter and custom preservation', async () => {
    const sandboxDir = await makeTempDir('ar-ws-skills-')

    expect(BUILT_IN_CLOUD_SKILLS.map((s) => s.name)).toEqual([...EXPECTED_SKILL_NAMES])

    // 1. Fresh provisioning creates all 6 skills
    const first = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(first.createdCount).toBe(6)
    expect(first.writtenCount).toBe(6)
    expect(first.preservedCustomCount).toBe(0)
    expect(first.skills.map((s) => s.name)).toEqual([...EXPECTED_SKILL_NAMES])

    for (const item of first.skills) {
      const content = await readFile(item.filePath, 'utf8')
      const lineCount = content.trimEnd().split(/\r?\n/).length

      // Valid YAML frontmatter at line 1
      expect(content.startsWith('---\n')).toBe(true)
      const fm = parseSimpleSkillFrontmatter(content)
      expect(fm.name).toBe(item.name)
      expect(fm.description.length).toBeGreaterThan(60)

      // Managed markers present
      expect(content).toContain(CLOUD_WORKSPACE_SKILL_START_MARKER)
      expect(content).toContain(CLOUD_WORKSPACE_SKILL_END_MARKER)

      // Concise principle-driven length (25-44 lines, no rigid code/script fences)
      expect(lineCount).toBeGreaterThanOrEqual(25)
      expect(lineCount).toBeLessThanOrEqual(44)
      expect(content).not.toContain('```bash')
      expect(content).not.toContain('```python')
      expect(content).not.toContain('```sh')

      // ZERO industry/customer hardcoding
      for (const forbidden of INDUSTRY_HARDCODING_PATTERNS) {
        expect(content).not.toMatch(forbidden)
      }
    }

    // 5th thin skill `design-before-drafting` encodes the founder-locked 4-stage mindset & anti-premature-adversarial rule
    const designSkillContent = await readFile(
      path.join(sandboxDir, '.agents', 'skills', 'design-before-drafting', CLOUD_WORKSPACE_SKILL_FILENAME),
      'utf8',
    )
    expect(designSkillContent).toContain('搭骨 → 填肉 → 画皮 → 点睛 → 换位拆台')
    expect(designSkillContent).toContain('点睛 — Elevate Beyond Dry Text Walls')
    expect(designSkillContent).toContain('working/design/')
    expect(designSkillContent).toContain('area: "deliverables", path: "README.md"')
    expect(designSkillContent).toContain('Never run premature adversarial critique')
    expect(designSkillContent).toContain('Independent pre-delivery 换位拆台 gate')
    expect(designSkillContent).toContain('evidence-backed defects')
    expect(designSkillContent).not.toMatch(/must give 3 options/i)

    // intake-triage clarifies non-destructive container_space_organize compatibility
    const intakeSkillContent = await readFile(
      path.join(sandboxDir, '.agents', 'skills', 'intake-triage', CLOUD_WORKSPACE_SKILL_FILENAME),
      'utf8',
    )
    expect(intakeSkillContent).toContain('container_space_organize')

    // Living Cloud Knowledge Docs reminders present in domain-knowledge-mining & modular-doc-engineering
    const miningContent = await readFile(
      path.join(sandboxDir, '.agents', 'skills', 'domain-knowledge-mining', CLOUD_WORKSPACE_SKILL_FILENAME),
      'utf8',
    )
    expect(miningContent).toContain('shared_studio')
    expect(miningContent).toContain('shared_customer')
    expect(miningContent).toContain('container_propose_vault')

    const modularContent = await readFile(
      path.join(sandboxDir, '.agents', 'skills', 'modular-doc-engineering', CLOUD_WORKSPACE_SKILL_FILENAME),
      'utf8',
    )
    expect(modularContent).toContain('shared_studio')
    expect(modularContent).toContain('shared_customer')
    expect(modularContent).toContain('container_propose_vault')

    // 2. Idempotent second pass is a strict zero-write no-op
    const intakePath = first.skills[0]!.filePath
    const mtimeBefore = (await stat(intakePath)).mtimeMs
    const second = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(second.createdCount).toBe(0)
    expect(second.writtenCount).toBe(0)
    expect((await stat(intakePath)).mtimeMs).toBe(mtimeBefore)

    // 3. Custom operator additions outside managed markers survive verbatim (and restore modified managed body)
    const intakeOriginal = await readFile(intakePath, 'utf8')
    const editedIntake = `${intakeOriginal.replace('Two-Speed Intake Rhythm', 'Tampered Heading')}\n## Operator Custom Notes\n- Always confirm executive sponsor sign-off.\n`
    await writeFile(intakePath, editedIntake, 'utf8')

    const third = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(third.writtenCount).toBe(1)
    expect(third.preservedCustomCount).toBe(1)
    const healedIntake = await readFile(intakePath, 'utf8')
    expect(healedIntake).toContain('Two-Speed Intake Rhythm')
    expect(healedIntake).not.toContain('Tampered Heading')
    expect(healedIntake).toContain('## Operator Custom Notes')
    expect(healedIntake).toContain('Always confirm executive sponsor sign-off.')

    // Subsequent pass with custom notes intact is again zero-write no-op
    const fourth = await ensureCloudWorkspaceSkills({ sandboxDir })
    expect(fourth.writtenCount).toBe(0)
    expect(fourth.preservedCustomCount).toBe(1)

    // 4. Pre-existing custom SKILL.md without managed markers preserves operator notes & single valid frontmatter
    const customDir = await makeTempDir('ar-ws-skills-custom-')
    const customSkillDir = path.join(customDir, '.agents', 'skills', 'doc-build-and-qa')
    await mkdir(customSkillDir, { recursive: true })
    const customSkillPath = path.join(customSkillDir, CLOUD_WORKSPACE_SKILL_FILENAME)
    await writeFile(
      customSkillPath,
      '---\nname: doc-build-and-qa\ndescription: custom\n---\n\n# Local QA Addendum\n- Require dual-signature table.\n',
      'utf8',
    )
    const merged = await ensureCloudWorkspaceSkills({ sandboxDir: customDir })
    expect(merged.createdCount).toBe(5)
    expect(merged.writtenCount).toBe(6)
    expect(merged.preservedCustomCount).toBe(1)
    const mergedText = await readFile(customSkillPath, 'utf8')
    expect(mergedText.match(/^---$/gm)?.length).toBe(2) // exactly ONE frontmatter fence pair
    expect(mergedText).toContain('# Local QA Addendum')
    expect(mergedText).toContain('Require dual-signature table.')
    expect(mergedText).toContain(CLOUD_WORKSPACE_SKILL_START_MARKER)

    // 5. Concurrent provisioning calls serialize safely via per-path mutex
    const concurrentDir = await makeTempDir('ar-ws-skills-concurrent-')
    const concurrentResults = await Promise.all([
      ensureCloudWorkspaceSkills({ sandboxDir: concurrentDir }),
      ensureCloudWorkspaceSkills({ sandboxDir: concurrentDir }),
      ensureCloudWorkspaceSkills({ sandboxDir: concurrentDir }),
    ])
    const totalCreated = concurrentResults.reduce((acc, r) => acc + r.createdCount, 0)
    expect(totalCreated).toBe(6)
    for (const name of EXPECTED_SKILL_NAMES) {
      const content = await readFile(
        path.join(concurrentDir, '.agents', 'skills', name, CLOUD_WORKSPACE_SKILL_FILENAME),
        'utf8',
      )
      expect(parseSimpleSkillFrontmatter(content).name).toBe(name)
    }
  })

  it('renders founder-approved Business-Partner AGENTS.md with zero-jargon rules, two-speed intake, multi-project preview awareness, living Cloud knowledge docs, and zero vertical hardcoding', async () => {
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

    // Business Partner persona & explicit ZERO infra/engineering jargon ban in user-facing replies
    for (const bannedJargonInstruction of [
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
      '`container_space_*`',
    ]) {
      expect(rendered).toContain(bannedJargonInstruction)
    }

    // Proactive Document Engineering Mindset (5-stage 搭骨 → 填肉 → 画皮 → 点睛 → 换位拆台 + anti-premature-adversarial rule)
    expect(rendered).toContain('Chief Dispatcher, Proactive Engineering Order & Design-Before-Drafting')
    expect(rendered).toContain('Out-of-the-Box Engineering Order')
    expect(rendered).toContain('搭骨 → 填肉 → 画皮 → 点睛 → 换位拆台')
    expect(rendered).toContain('Deliverable Style Lock (HARD INVARIANT)')
    expect(rendered).toContain('Anti-Premature-Adversarial Rule')
    expect(rendered).toContain('area: "deliverables", path: "README.md"')
    expect(rendered).toContain('Respect Situational Soft Hints')

    // Multi-Project Preview Awareness
    expect(rendered).toContain('Multi-Project Preview Awareness')
    expect(rendered).toContain('[previewProjectId]')
    expect(rendered).toContain('`moduleId`')

    // Timeless Skills + Living Cloud Knowledge Docs
    expect(rendered).toContain('Timeless Skills, Living Knowledge Docs')
    expect(rendered).toContain('scope: "shared_studio"')
    expect(rendered).toContain('scope: "shared_customer"')
    expect(rendered).toContain('container_propose_vault')
    for (const skillName of EXPECTED_SKILL_NAMES) {
      expect(rendered).toContain(`.agents/skills/${skillName}/SKILL.md`)
    }

    // ZERO industry hardcoding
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

  it('auto-provisions both Business-Partner AGENTS.md and all 4 Knowledge Skills in cloud_mcp turns while leaving legacy_sync untouched', async () => {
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

    // 1. cloud_mcp mode provisions AGENTS.md + all 4 .agents/skills/*/SKILL.md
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
      'Chief Dispatcher, Proactive Engineering Order & Design-Before-Drafting',
    )
    for (const skillName of EXPECTED_SKILL_NAMES) {
      const skillFile = path.join(
        capturedCloudSandbox,
        '.agents',
        'skills',
        skillName,
        CLOUD_WORKSPACE_SKILL_FILENAME,
      )
      const text = await readFile(skillFile, 'utf8')
      expect(parseSimpleSkillFrontmatter(text).name).toBe(skillName)
    }

    // 2. legacy_sync mode does NOT seed cloud_mcp skills or AGENTS.md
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
        if (req.project.id === legacyProject.id) {
          capturedLegacySandbox = req.sandboxDir
        }
        return { exitCode: 0, conversationId: 'conv-skills-legacy', durationMs: 10 }
      },
    })
    cleanups.push(() => legacyDaemon.stop())

    await legacyDaemon.pollOnce({ waitForRuns: true })
    expect(capturedLegacySandbox).not.toBe('')
    await expect(stat(path.join(capturedLegacySandbox, '.agents', 'skills'))).rejects.toThrow()
  })

  it('passes structured previewProjectId / moduleId / sectionTitle metadata cleanly in Frontdesk, Watch, and Worker prompts without leaking raw IDs to customers', async () => {
    const sandboxDir = await makeTempDir('ar-preview-prompts-')
    const project = makeProject({ id: 'prj_chief_chat_01' })
    const syncResult = makeSyncResult(sandboxDir, true)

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
      previewProjectTitle: '核心交付方案 B',
      moduleId: 'mod-03-architecture',
      modulePath: '02-modules/03-architecture.md',
      sectionTitle: '第三章 系统架构与部署 注入测试',
    })
    expect(extracted[1]).toMatchObject({
      eventSeq: 12,
      annotationId: 'ann_42',
      previewProjectId: 'prj_preview_target_99',
      moduleId: 'mod-03-architecture',
      modulePath: '02-modules/03-architecture.md#sla',
      sectionTitle: '3.2 高可用指标',
    })

    // 2. Per-event formatting includes structured PreviewContext
    const formattedText = formatEventForPrompt(textEventWithPreview)
    expect(formattedText).toContain('PreviewContext: previewProjectId=prj_preview_target_99')
    expect(formattedText).toContain('moduleId=mod-03-architecture')
    expect(formattedText).toContain('StagedAnnotationIds (1)')

    const formattedAnn = formatEventForPrompt(annotationEventWithPreview)
    expect(formattedAnn).toContain('PreviewContext: previewProjectId=prj_preview_target_99 moduleId=mod-03-architecture')
    expect(formattedAnn).toContain('BlockPath: 02-modules/03-architecture.md#sla')

    // 3. Frontdesk and Watch prompts both emit Active Preview Context pointing to previewProjectId
    const frontdeskPrompt = buildFrontdeskPrompt({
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
    expect(frontdeskPrompt).toContain('## Active Preview Context (Multi-Project Canvas Routing — Internal Only)')
    expect(frontdeskPrompt).toContain('`prj_preview_target_99`')
    expect(frontdeskPrompt).toContain('differs from persistent chat thread project `prj_chief_chat_01`')
    expect(frontdeskPrompt).toContain('`moduleId=mod-03-architecture`')
    expect(frontdeskPrompt).toContain('NEVER expose raw `prj_...`, `moduleId`')
    expect(frontdeskPrompt).toContain('`未下载本地`')

    const watchPrompt = buildWatchPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [textEventWithPreview],
      conversationId: null,
      priorHandledSeq: 10,
      customInstructions: null,
    })
    expect(watchPrompt).toContain('## Active Preview Context (Multi-Project Canvas Routing — Internal Only)')
    expect(watchPrompt).toContain('projectId: "prj_preview_target_99"')
    expect(watchPrompt).toContain('`moduleId=mod-03-architecture`')

    // 4. Plain message without preview metadata emits NO preview section (100% backward compatible)
    const plainEvent: ProjectEvent = {
      seq: 13,
      id: 'evt_13',
      projectId: project.id,
      actor: { role: 'customer', id: 'sub_owner_01' },
      createdAt: '2026-12-25T10:06:00.000Z',
      payload: { kind: 'text', body: '进度怎么样了？', format: 'markdown', attachments: [] },
    }
    const plainFrontdesk = buildFrontdeskPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      reason: 'customer_events',
      newCustomerEvents: [plainEvent],
      conversationId: null,
      priorHandledSeq: 12,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(plainFrontdesk).not.toContain('## Active Preview Context')
    expect(formatEventForPrompt(plainEvent)).not.toContain('PreviewContext:')

    // 5. Worker dispatch parser + buildWorkerPrompt preserve optional previewProjectId & moduleId
    const parsedDispatch = parseStudioDispatchContent(
      JSON.stringify({
        taskType: 'revise',
        summary: 'Update architecture SLA targets',
        previewProjectId: 'prj_preview_target_99',
        moduleId: 'mod-03-architecture',
        sectionTitle: '系统架构与部署',
      }),
    )
    expect(parsedDispatch).toMatchObject({
      previewProjectId: 'prj_preview_target_99',
      moduleId: 'mod-03-architecture',
      sectionTitle: '系统架构与部署',
    })
    const workerPrompt = buildWorkerPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      dispatch: parsedDispatch!,
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerPrompt).toContain('Target Preview Project ID: `prj_preview_target_99`')
    expect(workerPrompt).toContain('Target Module Anchor: `mod-03-architecture` (系统架构与部署)')

    // 5b. Worker QA phase aligns with evidence-backed independent 换位拆台 posture (zero nitpick loops)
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
    expect(qaWorkerPrompt).toContain('Independent Pre-Delivery QA (「换位拆台」)')
    expect(qaWorkerPrompt).toContain('evidence-backed defects')
    expect(qaWorkerPrompt).toContain('zero nitpick loops')

    // 5c. Frontdesk new_project prompt avoids blind heavy-dispatch and enforces 4-stage mindset
    const newProjectFrontdesk = buildFrontdeskPrompt({
      container: AGNOSTIC_RECIPE,
      project,
      sandboxDir,
      syncResult,
      reason: 'new_project',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: makeIdleStudioStatus(),
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(newProjectFrontdesk).toContain('搭骨 → 填肉 → 画皮 → 点睛 → 换位拆台')
    expect(newProjectFrontdesk).toContain('never introduce adversarial critique early')
    expect(newProjectFrontdesk).toContain('`<workspace_hint>`')
    expect(newProjectFrontdesk).not.toContain('800-word')
    expect(newProjectFrontdesk).not.toContain('Step 1 (Automatic Triage & Inventory)')

    // 6. Customer summary sanitizer strips leaked infra terms (`cloud_mcp`, `未下载本地`, `prj_...`)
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

    // Explicit opt-out keeps existing safety intact
    const optOutCfg: WatchConfig = { ...parsed.config, agySkipPermissions: false }
    expect(buildRunnerCommand(optOutCfg, req).args).not.toContain('--dangerously-skip-permissions')
    expect(buildAgyWarmFrontdeskCommand(optOutCfg, req).args).not.toContain(
      '--dangerously-skip-permissions',
    )
  })
})

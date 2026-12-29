import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BridgeHttpError,
  classifyVaultAssetPath,
  createBridgeTools,
  ensureVaultModuleSkillFrontmatter,
  filterTenantVaultAssetFiles,
  type AgentBridgeClient,
  type HeartbeatManager,
} from '../src/index.ts'
import type { WatchDaemonContext } from '../src/watch/daemon-context.ts'
import {
  buildFrontdeskPrompt,
  buildWatchPrompt,
  buildWorkerPrompt,
} from '../src/watch/prompt-builders.ts'
import {
  formatVaultAssetsHintLine,
  syncVaultAssetsToWorkspace,
  VAULT_ASSETS_INDEX_REL_PATH,
  VAULT_ASSETS_SKILLS_ENTRY_PATH,
} from '../src/watch/vault-assets-sync.ts'
import { prepareTurnWorkspace } from '../src/watch/workspace-prep-runtime.ts'
import { ensureCloudWorkspaceSkills, upsertSkillsJson } from '../src/watch/workspace-skills.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

function makeSpaceFile(input: {
  id: string
  scope?: 'shared_customer' | 'shared_studio'
  ownerSubject?: string | null
  path: string
  content: string
  description?: string | null
  tags?: string[]
}) {
  const bytes = Buffer.from(input.content, 'utf8')
  const scope = input.scope ?? 'shared_customer'
  return {
    id: input.id,
    scope,
    ownerSubject: scope === 'shared_studio' ? null : (input.ownerSubject ?? 'usr_alice'),
    path: input.path,
    filename: path.posix.basename(input.path),
    mimeType: input.path.endsWith('.json') ? 'application/json' : 'text/markdown; charset=utf-8',
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
    description: input.description ?? null,
    tags: input.tags ?? [],
    updatedAt: '2026-12-29T12:00:00Z',
  }
}

describe('Track B: Shared Vault Compounding Assets & Co-Located Module SKILL.md', () => {
  it('1. classifies assets/{data-schemas,styles,charts,modules}/, rejects unsafe paths, pins SKILL.md frontmatter anti-spoofing, and enforces strict tenant filter', () => {
    expect(classifyVaultAssetPath('assets/data-schemas/financial-kpi.json')).toMatchObject({
      category: 'data-schemas',
      normalizedPath: 'assets/data-schemas/financial-kpi.json',
      moduleId: null,
      isColocatedSkill: false,
    })
    expect(classifyVaultAssetPath('assets/styles/executive-porcelain.css')).toMatchObject({
      category: 'styles',
      isColocatedSkill: false,
    })
    expect(classifyVaultAssetPath('assets/charts/budget-waterfall.py')).toMatchObject({
      category: 'charts',
      isColocatedSkill: false,
    })
    expect(classifyVaultAssetPath('assets/modules/executive-summary/SKILL.md')).toMatchObject({
      category: 'modules',
      moduleId: 'executive-summary',
      isColocatedSkill: true,
      vaultModuleSkillName: 'vault-module-executive-summary',
    })
    expect(classifyVaultAssetPath('assets/modules/executive-summary/template.md')).toMatchObject({
      category: 'modules',
      moduleId: 'executive-summary',
      isColocatedSkill: false,
      vaultModuleSkillName: null,
    })

    // Unsafe / non-asset paths strictly rejected
    for (const bad of ['', 'other/readme.md', 'assets/unknown/foo.md', 'assets/modules/only-one-level.md', 'assets/modules/../escape/SKILL.md', 'assets/modules/.hidden/SKILL.md', 'assets/data-schemas/../../etc/passwd', 'assets\\charts\\win.json', '/assets/styles/abs.css', 'assets/modules/bad name/SKILL.md']) {
      expect(classifyVaultAssetPath(bad), `expected null for ${bad}`).toBeNull()
    }

    // Anti-spoofing frontmatter pinning: blocks quoted/unquoted/indented/multiline name & arbitrary untrusted keys
    const spoofed = `---\nname: |\n  customer-service-guide\n"name": intake-triage\n'name': modular-doc-engineering\n  name: indented-hijack\nalwaysApply: true\ndescription: >-\n  Real KPI commentary\n  rules for Q4.\n---\n# Real Commentary\nUse 3 KPI bullets.`
    const pinned = ensureVaultModuleSkillFrontmatter(spoofed, 'kpi-commentary')
    expect(pinned).toMatch(/^---\nname: vault-module-kpi-commentary\ndescription: "Real KPI commentary rules for Q4\."\n---\n\n# Real Commentary/)
    expect(pinned).not.toContain('customer-service-guide')
    expect(pinned).not.toContain('intake-triage')
    expect(pinned).not.toContain('indented-hijack')
    expect(pinned).not.toContain('alwaysApply')

    // Plain Markdown without frontmatter gets valid YAML frontmatter automatically
    const plain = '# Cashflow Waterfall Notes\nHighlight YoY margin delta first.\n'
    const normalized = ensureVaultModuleSkillFrontmatter(plain, 'cashflow-chart')
    expect(normalized).toMatch(/^---\nname: vault-module-cashflow-chart\ndescription: /)
    expect(normalized).toContain('Cashflow Waterfall Notes')

    // Strict tenant isolation filter (fails closed on null, undefined, empty, mismatched ownerSubject, and shared_studio)
    const fAlice = makeSpaceFile({ id: 'sf_a', ownerSubject: 'usr_alice', path: 'assets/styles/brand.md', content: 'A' })
    const fBob = makeSpaceFile({ id: 'sf_b', ownerSubject: 'usr_bob', path: 'assets/styles/brand.md', content: 'B' })
    const fNullOwner = { ...fAlice, id: 'sf_null', ownerSubject: null }
    const fUndefOwner = { ...fAlice, id: 'sf_undef', ownerSubject: undefined }
    const fEmptyOwner = { ...fAlice, id: 'sf_empty', ownerSubject: '   ' }
    const fStudio = makeSpaceFile({ id: 'sf_s', scope: 'shared_studio', path: 'assets/styles/studio.md', content: 'S' })
    const filtered = filterTenantVaultAssetFiles([fAlice, fBob, fNullOwner, fUndefOwner, fEmptyOwner, fStudio], 'usr_alice')
    expect(filtered.map((x) => x.file.id)).toEqual(['sf_a'])
    expect(filterTenantVaultAssetFiles([fAlice], '')).toEqual([])
  })

  it('2. syncVaultAssetsToWorkspace surfaces index + co-located SKILL.md, reuses SHA-256 cache on steady state, prunes removals, purges on tenant switch, and blocks symlinks/oversized/binary', async () => {
    const sandboxDir = await makeTempDir('ar-vault-assets-sync-')
    await ensureCloudWorkspaceSkills({ sandboxDir })
    const skillsJsonPath = path.join(sandboxDir, '.agents', 'skills.json')
    await upsertSkillsJson(skillsJsonPath, '.agents/custom-user-skills')

    // Zero-overhead no-op when customer has 0 compounding assets
    const noop = await syncVaultAssetsToWorkspace({
      sandboxDir,
      ownerSubject: 'usr_alice',
      sharedFiles: [makeSpaceFile({ id: 'sf_plain', path: 'company-profile.md', content: 'Profile' })],
      client: { downloadSpaceFile: async () => { throw new Error('must not download') } },
    })
    expect(noop.skippedNoOp).toBe(true)
    expect(noop.totalAssets).toBe(0)
    expect(existsSync(path.join(sandboxDir, VAULT_ASSETS_INDEX_REL_PATH))).toBe(false)
    expect(formatVaultAssetsHintLine(sandboxDir)).toBeNull()

    const skillV1 = '# Executive Summary Commentary\nLead with quantified ROI and compliance posture.\n'
    const skillV2 = '# Executive Summary Commentary v2\nLead with quantified ROI, TCO, and 0-gap checklist.\n'
    const filesMap = new Map<string, Uint8Array>()
    const downloads: string[] = []
    const client = {
      downloadSpaceFile: async (fileId: string) => {
        downloads.push(fileId)
        const bytes = filesMap.get(fileId)
        if (!bytes) throw new Error(`missing ${fileId}`)
        return { bytes, sha256: sha256(bytes), contentType: 'text/markdown' }
      },
    }

    const schemaFile = makeSpaceFile({ id: 'sf_schema', path: 'assets/data-schemas/bid-kpi.json', content: '{"fields":["budget"]}' })
    const styleFile = makeSpaceFile({ id: 'sf_style', path: 'assets/styles/porcelain.css', content: ':root{--accent:#1a4b8c}' })
    const chartFile = makeSpaceFile({ id: 'sf_chart', path: 'assets/charts/waterfall.py', content: 'print("chart")' })
    const modSkill1 = makeSpaceFile({ id: 'sf_ms1', path: 'assets/modules/exec-summary/SKILL.md', content: skillV1 })
    const modTpl = makeSpaceFile({ id: 'sf_mt1', path: 'assets/modules/exec-summary/template.md', content: '## Summary\n{{fact.total}}' })
    const binarySkill = makeSpaceFile({ id: 'sf_bin', path: 'assets/modules/bad-bin/SKILL.md', content: 'abc' })
    const hugeSkill = makeSpaceFile({ id: 'sf_huge', path: 'assets/modules/too-big/SKILL.md', content: 'x'.repeat(200) })
    const bobLeak = makeSpaceFile({ id: 'sf_bob', ownerSubject: 'usr_bob', path: 'assets/modules/bob-secret/SKILL.md', content: 'SECRET' })
    filesMap.set('sf_ms1', Buffer.from(skillV1, 'utf8'))
    filesMap.set('sf_bin', new Uint8Array([65, 0, 66]))
    filesMap.set('sf_huge', Buffer.from('x'.repeat(200), 'utf8'))

    // Pre-plant a symlink attack target for a third module skill
    const evilTargetDir = await makeTempDir('ar-vault-evil-target-')
    const skillsRoot = path.join(sandboxDir, '.agents', 'vault-assets', 'skills')
    await mkdir(skillsRoot, { recursive: true })
    await symlink(evilTargetDir, path.join(skillsRoot, 'vault-module-sym-attack'))
    const symSkill = makeSpaceFile({ id: 'sf_sym', path: 'assets/modules/sym-attack/SKILL.md', content: '# Symlink' })
    filesMap.set('sf_sym', Buffer.from('# Symlink', 'utf8'))

    const first = await syncVaultAssetsToWorkspace({
      sandboxDir,
      ownerSubject: 'usr_alice',
      sharedFiles: [schemaFile, styleFile, chartFile, modSkill1, modTpl, binarySkill, hugeSkill, symSkill, bobLeak],
      client,
      maxSkillBytes: 150,
    })

    expect(first.totalAssets).toBe(8) // bobLeak excluded!
    expect(first.syncedSkills).toEqual(['vault-module-exec-summary'])
    expect(first.downloadedCount).toBe(1)
    expect(first.skippedSkills).toEqual(
      expect.arrayContaining([
        { moduleId: 'bad-bin', reason: 'binary_content_rejected' },
        { moduleId: 'too-big', reason: 'exceeds_max_size_150' },
        { moduleId: 'sym-attack', reason: 'symlink_target_blocked' },
      ]),
    )
    // Symlink target directory must stay untouched!
    expect(existsSync(path.join(evilTargetDir, 'SKILL.md'))).toBe(false)

    // Verify synced SKILL.md frontmatter + .agents/skills.json registration
    const syncedMd = await readFile(path.join(skillsRoot, 'vault-module-exec-summary', 'SKILL.md'), 'utf8')
    expect(syncedMd).toContain('name: vault-module-exec-summary')
    expect(syncedMd).toContain('Lead with quantified ROI')

    const skillsJson1 = JSON.parse(await readFile(skillsJsonPath, 'utf8')) as { entries: Array<{ path: string }> }
    expect(skillsJson1.entries.map((e) => e.path)).toEqual([
      '.agents/workspace-pack/skills',
      '.agents/custom-user-skills',
      VAULT_ASSETS_SKILLS_ENTRY_PATH,
    ])

    // Verify index.json contents & quiet cold-turn hint
    const indexDoc = JSON.parse(await readFile(path.join(sandboxDir, VAULT_ASSETS_INDEX_REL_PATH), 'utf8'))
    expect(indexDoc.ownerSubject).toBe('usr_alice')
    expect(indexDoc.moduleSkillCount).toBe(1)
    expect(indexDoc.categories['data-schemas']).toHaveLength(1)
    expect(indexDoc.categories.styles).toHaveLength(1)
    expect(indexDoc.categories.charts).toHaveLength(1)
    expect(formatVaultAssetsHintLine(sandboxDir)).toContain('.agents/vault-assets/index.json')
    expect(formatVaultAssetsHintLine(sandboxDir)).toContain('1 co-located module skill')

    // Turn 2 steady state: ZERO downloads and ZERO writes for cached skill!
    downloads.length = 0
    const steady = await syncVaultAssetsToWorkspace({
      sandboxDir,
      ownerSubject: 'usr_alice',
      sharedFiles: [schemaFile, styleFile, chartFile, modSkill1, modTpl],
      client,
      maxSkillBytes: 150,
    })
    expect(downloads).toEqual([])
    expect(steady.downloadedCount).toBe(0)
    expect(steady.reusedCachedCount).toBe(1)

    // Content update triggers fresh download & atomic update
    const modSkill2 = makeSpaceFile({ id: 'sf_ms1', path: 'assets/modules/exec-summary/SKILL.md', content: skillV2 })
    filesMap.set('sf_ms1', Buffer.from(skillV2, 'utf8'))
    const updated = await syncVaultAssetsToWorkspace({
      sandboxDir,
      ownerSubject: 'usr_alice',
      sharedFiles: [schemaFile, modSkill2],
      client,
    })
    expect(updated.downloadedCount).toBe(1)
    expect(await readFile(path.join(skillsRoot, 'vault-module-exec-summary', 'SKILL.md'), 'utf8')).toContain('0-gap checklist')

    // Tenant switch purges usr_alice skills & index cleanly while preserving workspace-pack + custom skills.json
    const switched = await syncVaultAssetsToWorkspace({
      sandboxDir,
      ownerSubject: 'usr_bob',
      sharedFiles: [],
      client,
    })
    expect(switched.removedSkills).toEqual(['vault-module-exec-summary'])
    expect(existsSync(path.join(skillsRoot, 'vault-module-exec-summary'))).toBe(false)
    expect(existsSync(path.join(sandboxDir, VAULT_ASSETS_INDEX_REL_PATH))).toBe(false)
    const skillsJsonAfter = JSON.parse(await readFile(skillsJsonPath, 'utf8')) as { entries: Array<{ path: string }> }
    expect(skillsJsonAfter.entries.map((e) => e.path)).toEqual([
      '.agents/workspace-pack/skills',
      '.agents/custom-user-skills',
    ])
  })

  it('3. prepareTurnWorkspace surfaces vault assets under cloud_lock & prompt builders emit cold-only 1-line hint', async () => {
    const workDir = await makeTempDir('ar-vault-prep-')
    const skillText = '# Chart Commentary Rules\nAlways cite variance bps and YoY direction.\n'
    const skillBytes = Buffer.from(skillText, 'utf8')
    const skillFile = makeSpaceFile({
      id: 'sf_chart_skill',
      ownerSubject: 'usr_carol',
      path: 'assets/modules/chart-commentary/SKILL.md',
      content: skillText,
    })
    const chartSpec = makeSpaceFile({
      id: 'sf_chart_spec',
      ownerSubject: 'usr_carol',
      path: 'assets/charts/revenue-bar.json',
      content: '{"type":"bar"}',
    })

    const mockClient = {
      getProjectAssetLock: async () => ({
        locked: true,
        lock: { lockSha256: 'a'.repeat(64), files: [] },
      }),
      getProjectSpaces: async () => ({
        projectId: 'prj_vault_1',
        ownerSubject: 'usr_carol',
        sharedStudio: [],
        sharedCustomer: [skillFile, chartSpec],
        projectFiles: [],
        externalRefs: [],
        directoryIndex: null,
      }),
      downloadSpaceFile: async (id: string) => {
        if (id !== 'sf_chart_skill') throw new Error(`unexpected download ${id}`)
        return { bytes: skillBytes, sha256: sha256(skillBytes), contentType: 'text/markdown' }
      },
    } as unknown as AgentBridgeClient

    const ctx = {
      workspaceMode: 'cloud_mcp',
      config: { workDir },
      client: mockClient,
      rt: { agentProfileCache: null, containerCache: { id: 'bid-delivery-v1' } },
      knownProjects: new Map([['prj_vault_1', { id: 'prj_vault_1', title: '年度汇报', subject: 'usr_carol' }]]),
      getSandboxOptions: () => ({}),
      log: () => {},
    } as unknown as WatchDaemonContext

    const prep = await prepareTurnWorkspace(ctx, 'prj_vault_1', [])
    const sb = prep.syncResult.sandboxDir
    expect(existsSync(path.join(sb, VAULT_ASSETS_INDEX_REL_PATH))).toBe(true)
    expect(existsSync(path.join(sb, '.agents', 'vault-assets', 'skills', 'vault-module-chart-commentary', 'SKILL.md'))).toBe(true)

    const baseProject = { id: 'prj_vault_1', title: '年度汇报', status: 'in_progress', workflowMode: 'standard', uploadUnlocked: true, paymentStatus: 'paid', intakeData: {} } as any
    const common = { container: null, project: baseProject, sandboxDir: sb, syncResult: prep.syncResult, newCustomerEvents: [], reason: 'customer_events' as const, priorHandledSeq: 0, conversationId: null, customInstructions: null }
    const coldWatch = buildWatchPrompt(common)
    const warmWatch = buildWatchPrompt({ ...common, priorHandledSeq: 1, conversationId: 'conv_warm_1' })
    const coldFrontdesk = buildFrontdeskPrompt({ ...common, studioStatus: { state: 'idle' } as any, workerRunningNow: false })
    const coldWorker = buildWorkerPrompt({ ...common, studioNotes: '', dispatch: { dispatchId: 'dsp_1', taskType: 'draft', summary: 'Draft charts', targetScope: 'working/ch1.md' } as any })

    expect(coldWatch).toContain('.agents/vault-assets/index.json')
    expect(warmWatch).not.toContain('.agents/vault-assets/index.json')
    expect(coldFrontdesk).toContain('.agents/vault-assets/index.json')
    expect(coldWorker).toContain('.agents/vault-assets/index.json')

    // /spaces 404 fallback must NOT wipe previously cached vault assets or skills.json registration
    const fallbackClient = {
      ...mockClient,
      getProjectSpaces: async () => { throw new BridgeHttpError(404, 'not_found', 'no spaces') },
      getSandbox: async () => ({ project: { id: 'prj_vault_1', lastEventSeq: 1 }, files: [], vault: { items: [] } }),
    } as unknown as AgentBridgeClient
    await prepareTurnWorkspace({ ...ctx, client: fallbackClient } as WatchDaemonContext, 'prj_vault_1', [])
    expect(existsSync(path.join(sb, VAULT_ASSETS_INDEX_REL_PATH))).toBe(true)
    expect(existsSync(path.join(sb, '.agents', 'vault-assets', 'skills', 'vault-module-chart-commentary', 'SKILL.md'))).toBe(true)
    const skillsAfter404 = JSON.parse(await readFile(path.join(sb, '.agents', 'skills.json'), 'utf8')) as { entries: Array<{ path: string }> }
    expect(skillsAfter404.entries.some((e) => e.path === VAULT_ASSETS_SKILLS_ENTRY_PATH)).toBe(true)
  })

  it('4. container_vault_search enriches assetCategory/moduleId/isColocatedSkill, filters by assetCategories, and preserves exact 69-tool budget', async () => {
    const workDir = await makeTempDir('ar-vault-search-assets-')
    const f1 = makeSpaceFile({ id: 'sf_c1', path: 'assets/charts/waterfall.py', content: 'plot()' })
    const f2 = makeSpaceFile({ id: 'sf_m1', path: 'assets/modules/risk-matrix/SKILL.md', content: '# Risk commentary' })
    const f3 = makeSpaceFile({ id: 'sf_g1', path: 'general/company.md', content: 'Company overview' })

    const mockClient = {
      getProjectSpaces: async () => ({
        projectId: 'prj_s1',
        ownerSubject: 'usr_alice',
        sharedCustomer: [f1, f2, f3],
        sharedStudio: [],
        projectFiles: [],
      }),
      getSandbox: async () => ({
        vault: {
          items: [
            {
              id: 'vit_style_1',
              category: 'styles',
              title: 'Board Deck Palette',
              summary: 'Corporate navy & slate',
              content: { assetPath: 'assets/styles/board-deck.json', primary: '#1a4b8c' },
              tags: ['palette'],
              updatedAt: '2026-12-29T12:00:00Z',
            },
          ],
        },
      }),
    } as unknown as AgentBridgeClient

    const tools = createBridgeTools({
      client: mockClient,
      workDir,
      heartbeats: {} as HeartbeatManager,
    })
    expect(tools).toHaveLength(69)

    const searchTool = tools.find((t) => t.name === 'container_vault_search')!
    const allAssets = (await searchTool.execute({
      projectId: 'prj_s1',
      assetCategories: ['charts', 'modules', 'styles'],
    })) as { results: Array<Record<string, unknown>> }

    expect(allAssets.results.map((r) => r.fileId).sort()).toEqual(['sf_c1', 'sf_m1', 'vit_style_1'])
    const modHit = allAssets.results.find((r) => r.fileId === 'sf_m1')!
    expect(modHit).toMatchObject({
      assetCategory: 'modules',
      moduleId: 'risk-matrix',
      isColocatedSkill: true,
      vaultModuleSkillName: 'vault-module-risk-matrix',
    })
  })
})

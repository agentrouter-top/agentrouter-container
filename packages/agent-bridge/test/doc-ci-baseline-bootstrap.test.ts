import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import {
  buildBaselineDocCiConfig,
  initBaselineDocCiConfig,
  runSandboxDocCi,
  type SandboxDocCiResult,
} from '../src/doc-ci.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('One-Call Zero-Blacklist .docci.json Baseline Bootstrap', () => {
  it('bootstraps a clean zero-blacklist starter .docci.json via container_doc_ci_run(initBaseline=true) without changing BRIDGE_MCP_TOOL_COUNT', async () => {
    const workDir = await makeTempDir('ar-docci-init-work-')
    const projectId = 'prj_docci_init_1'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })

    // Neutral enterprise prose (contains terms like "画像"/"依托"/"赋能" -> must NOT be banned by any global blacklist)
    await writeFile(
      path.join(sandboxDir, 'clean.md'),
      '# 项目方案\n\n本方案依托真实业务数据构建客户画像并赋能服务交付。\n\n项目总预算：500万元。\n交付周期：12周。\n',
      'utf8',
    )

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

    const ciTool = tools.find((t) => t.name === 'container_doc_ci_run')!
    expect(ciTool).toBeDefined()

    // 1. One-call bootstrap + evaluation on clean prose
    const firstRes = (await ciTool.execute({
      projectId,
      paths: ['clean.md'],
      initBaseline: true,
    })) as SandboxDocCiResult

    expect(firstRes.ok).toBe(true)
    expect(firstRes.blocked).toBe(false)
    expect(firstRes.configLoaded).toBe(true)
    expect(firstRes.configPath).toBe('.docci.json')
    expect(firstRes.baselineInitialized).toBe(true)
    expect(firstRes.rulesExecuted).toEqual([
      'no-placeholder-tokens',
      'no-duplicate-blocks',
      'numeric-consistency',
      'vault-ref-integrity',
    ])
    expect(firstRes.summary.total).toBe(0)

    // Verify persisted .docci.json is clean, zero-blacklist, and left zero temp files behind
    const persistedRaw = await readFile(path.join(sandboxDir, '.docci.json'), 'utf8')
    const persisted = JSON.parse(persistedRaw) as ReturnType<typeof buildBaselineDocCiConfig>
    expect(persisted.version).toBe(1)
    expect(persisted.prePublishGate).toBe(true)
    expect(persisted.forbiddenTerms).toBeUndefined()
    expect(persisted.rules?.map((r) => r.type)).toEqual([
      'no_placeholder_tokens',
      'no_duplicate_blocks',
      'numeric_consistency',
      'vault_ref_integrity',
    ])
    const entries = await readdir(sandboxDir)
    expect(entries.some((name) => name.includes('.tmp.'))).toBe(false)

    // 2. Verify all 4 baseline rules catch genuine defects on a flawed document
    const repeatedParagraph =
      '本阶段将建立完整的质量核验闭环，覆盖需求确认、里程碑复核、风险台账归档与交付签收全流程，确保每项核心指标均可追溯。'
    await writeFile(
      path.join(sandboxDir, 'flawed.md'),
      [
        '# 交付草案',
        '',
        '负责人：TBD',
        '',
        repeatedParagraph,
        '',
        repeatedParagraph,
        '',
        '项目总预算：500万元',
        '项目总预算：620万元',
        '',
        '依据：ref://vault/nonexistent-ref',
        '',
      ].join('\n'),
      'utf8',
    )

    const flawedRes = (await ciTool.execute({
      projectId,
      paths: ['flawed.md'],
      initBaseline: true,
    })) as SandboxDocCiResult

    expect(flawedRes.baselineInitialized).toBe(false)
    expect(flawedRes.ok).toBe(false)
    expect(flawedRes.blocked).toBe(true)
    const hitRules = new Set(flawedRes.findings.map((f) => f.rule))
    expect(hitRules.has('no_placeholder_tokens')).toBe(true)
    expect(hitRules.has('no_duplicate_blocks')).toBe(true)
    expect(hitRules.has('numeric_consistency')).toBe(true)
    expect(hitRules.has('vault_ref_integrity')).toBe(true)
  })

  it('never overwrites an existing .docci.json or legacy .doc-ci.json and handles concurrent init races atomically', async () => {
    const sandboxA = await makeTempDir('ar-docci-preserve-primary-')
    const customConfig = JSON.stringify(
      {
        version: 1,
        prePublishGate: false,
        rules: [{ id: 'custom-only', type: 'no_placeholder_tokens', severity: 'warn', enabled: true, options: {} }],
      },
      null,
      2,
    )
    await writeFile(path.join(sandboxA, '.docci.json'), customConfig, 'utf8')
    await writeFile(path.join(sandboxA, 'draft.md'), '# Draft\n\nOwner: TBD\n', 'utf8')

    const resA = await runSandboxDocCi({
      sandboxDir: sandboxA,
      paths: ['draft.md'],
      initBaseline: true,
    })
    expect(resA.baselineInitialized).toBe(false)
    expect(resA.rulesExecuted).toEqual(['custom-only'])
    expect(await readFile(path.join(sandboxA, '.docci.json'), 'utf8')).toBe(customConfig)

    // Existing legacy .doc-ci.json must not be shadowed when explicit configPath is omitted
    const sandboxLegacy = await makeTempDir('ar-docci-preserve-legacy-')
    const legacyConfig = JSON.stringify({ forbiddenTerms: ['机密代号X'] }, null, 2)
    await writeFile(path.join(sandboxLegacy, '.doc-ci.json'), legacyConfig, 'utf8')
    await writeFile(path.join(sandboxLegacy, 'note.md'), '# Note\n\n包含机密代号X\n', 'utf8')

    const resLegacy = await runSandboxDocCi({
      sandboxDir: sandboxLegacy,
      paths: ['note.md'],
      initBaseline: true,
    })
    expect(resLegacy.baselineInitialized).toBe(false)
    expect(resLegacy.configPath).toBe('.doc-ci.json')
    expect(await readdir(sandboxLegacy)).not.toContain('.docci.json')
    expect(await readFile(path.join(sandboxLegacy, '.doc-ci.json'), 'utf8')).toBe(legacyConfig)

    // Concurrent calls race safely: exactly one creates, all succeed, valid JSON, zero temp files
    const sandboxRace = await makeTempDir('ar-docci-race-')
    const raceResults = await Promise.all([
      initBaselineDocCiConfig(sandboxRace),
      initBaselineDocCiConfig(sandboxRace),
      initBaselineDocCiConfig(sandboxRace),
      initBaselineDocCiConfig(sandboxRace),
    ])
    expect(raceResults.filter((r) => r.created)).toHaveLength(1)
    expect(raceResults.filter((r) => !r.created && r.reason === 'already_exists')).toHaveLength(3)
    const parsed = JSON.parse(await readFile(path.join(sandboxRace, '.docci.json'), 'utf8'))
    expect(parsed.rules).toHaveLength(4)
    expect((await readdir(sandboxRace)).some((n) => n.includes('.tmp.'))).toBe(false)
  })

  it('enforces assertPathSafelyInsideRoot: rejects traversal/symlinks, supports nested safe configPath, and stays no-op when initBaseline is false', async () => {
    const sandboxDir = await makeTempDir('ar-docci-safety-')
    const outsideDir = await makeTempDir('ar-docci-outside-')
    const outsideTarget = path.join(outsideDir, 'escaped.json')
    await writeFile(outsideTarget, '{"outside":true}\n', 'utf8')

    // 1. Default initBaseline=false creates nothing
    const noInitRes = await runSandboxDocCi({ sandboxDir })
    expect(noInitRes.configLoaded).toBe(false)
    expect(noInitRes.configPath).toBeNull()
    expect(noInitRes.baselineInitialized).toBeUndefined()
    expect(await readdir(sandboxDir)).toEqual([])

    // 2. Traversal path rejected before any write
    await expect(
      runSandboxDocCi({ sandboxDir, configPath: '../escape.docci.json', initBaseline: true }),
    ).rejects.toThrow()

    // 3. Symlinked .docci.json pointing outside sandbox rejected without touching target
    await symlink(outsideTarget, path.join(sandboxDir, '.docci.json'))
    await expect(runSandboxDocCi({ sandboxDir, initBaseline: true })).rejects.toThrow(/unsafe|symlink/i)
    expect(await readFile(outsideTarget, 'utf8')).toBe('{"outside":true}\n')
    await rm(path.join(sandboxDir, '.docci.json'))

    // 4. Symlinked parent directory rejected
    await symlink(outsideDir, path.join(sandboxDir, 'linked-dir'))
    await expect(
      runSandboxDocCi({ sandboxDir, configPath: 'linked-dir/.docci.json', initBaseline: true }),
    ).rejects.toThrow(/symlink|unsafe/i)
    expect(await readdir(outsideDir)).toEqual(['escaped.json'])

    // 5. Valid nested safe configPath works cleanly
    const nestedRes = await runSandboxDocCi({
      sandboxDir,
      configPath: 'ci/starter.docci.json',
      initBaseline: true,
    })
    expect(nestedRes.baselineInitialized).toBe(true)
    expect(nestedRes.configLoaded).toBe(true)
    expect(nestedRes.configPath).toBe('ci/starter.docci.json')
    expect(nestedRes.rulesExecuted).toHaveLength(4)
  })
})

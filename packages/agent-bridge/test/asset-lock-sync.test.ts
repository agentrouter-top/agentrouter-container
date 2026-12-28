import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AssetBlobItem,
  AssetBlobsBatchItemRequest,
  Project,
  ProjectAssetLockResponse,
} from '@agentrouter-top/container-protocol'
import { createCanvasFeedbackTools } from '../src/tools-canvas-feedback.ts'
import { createSignalTools } from '../src/tools-signals.ts'
import { BRIDGE_MCP_TOOL_COUNT } from '../src/tools.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { syncProjectAssetLock } from '../src/watch/asset-lock-sync.ts'
import { AgyWarmFrontdeskPool } from '../src/watch/warm-pool.ts'
import type { WatchConfig } from '../src/watch/types.ts'
import { CLOUD_WORKSPACE_AGENTS_END_MARKER, CLOUD_WORKSPACE_AGENTS_START_MARKER } from '../src/watch/workspace-agents-md.ts'

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

const dummyClient = {
  baseUrl: 'http://127.0.0.1:1',
  token: 'ar_brg_sync_test',
  agentId: 'agent-sync-test',
}

function makeBlob(
  assetId: string,
  kind: 'rule' | 'skill',
  slug: string,
  version: number,
  bodyMd: string,
  meta?: Record<string, unknown>,
): AssetBlobItem {
  return {
    assetId,
    kind,
    slug,
    scope: 'platform',
    version,
    sha256: sha256(bodyMd),
    byteSize: Buffer.byteLength(bodyMd, 'utf8'),
    bodyMd,
    ...(meta ? { meta } : {}),
  }
}

function makeLock(
  projectId: string,
  lockVersion: number,
  blobs: AssetBlobItem[],
): ProjectAssetLockResponse {
  const lockSha256 = sha256(
    JSON.stringify({ projectId, lockVersion, shas: blobs.map((b) => `${b.assetId}@${b.version}:${b.sha256}`) }),
  )
  return {
    ok: true,
    projectId,
    lockVersion,
    lockSha256,
    pack: { id: 'cpk_1234567890ab', slug: 'doc-default', version: lockVersion, packSha256: sha256(`pack-${lockVersion}`) },
    totalRuleBytes: blobs.filter((b) => b.kind === 'rule').reduce((s, b) => s + b.byteSize, 0),
    assets: blobs.map(({ bodyMd: _omit, ...item }) => item),
    updatedAt: '2026-12-28T10:30:00.000Z',
  }
}

function makeBaseProject(id = 'prj_warm_lock_01'): Project {
  const now = '2026-12-28T10:30:00.000Z'
  return {
    id,
    containerId: 'generic-workspace-v1',
    subject: 'acc_warm_lock_owner',
    title: 'Warm Lock Test',
    status: 'in_progress',
    stageId: 'intake',
    intakeData: {},
    lastEventSeq: 1,
    createdAt: now,
    updatedAt: now,
  } as unknown as Project
}

describe('Watch Asset-Lock Sync Adapter, Warm-Pool Recycle & Observability', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('materializes rules & skills atomically on 200, does 0-write no-op on 304, selectively fetches only changed blobs, and preserves custom overrides', async () => {
    const sandboxDir = await mkdtemp(path.join(os.tmpdir(), 'ar-lock-sync-'))
    cleanups.push(() => rm(sandboxDir, { recursive: true, force: true }))
    const projectId = 'prj_sync_01'

    // Pre-existing custom project additions in AGENTS.md & Priority #1 local skill override
    await writeFile(
      path.join(sandboxDir, 'AGENTS.md'),
      `${CLOUD_WORKSPACE_AGENTS_START_MARKER}\nold\n${CLOUD_WORKSPACE_AGENTS_END_MARKER}\n\n## Custom Project Footnote\nKeep this verbatim!\n`,
      'utf8',
    )
    const customSkillDir = path.join(sandboxDir, '.agents', 'skills', 'intake-triage')
    await mkdir(customSkillDir, { recursive: true })
    await writeFile(path.join(customSkillDir, 'SKILL.md'), '---\nname: intake-triage\n---\n# Priority 1 Custom Override\n', 'utf8')

    const ruleA = makeBlob('ast_rule_a', 'rule', 'core-rule', 1, '## Core Rule A\nProject {{projectId}}.', { priority: 10 })
    const ruleB = makeBlob('ast_rule_b', 'rule', 'extra-rule', 1, '## Extra Rule B\nSecond section.', { priority: 20 })
    const skill1 = makeBlob('ast_skill_1', 'skill', 'intake-triage', 1, '---\nname: intake-triage\ndescription: Triage\n---\n# Cloud Triage v1\n')
    const skill2 = makeBlob('ast_skill_2', 'skill', 'old-skill', 1, '---\nname: old-skill\ndescription: Old\n---\n# Old Skill\n')

    const lockV1 = makeLock(projectId, 1, [ruleB, ruleA, skill1, skill2])
    const blobStore = new Map<string, AssetBlobItem>(
      [ruleA, ruleB, skill1, skill2].map((b) => [`${b.assetId}@${b.version}`, b]),
    )
    const fetchedBatches: AssetBlobsBatchItemRequest[][] = []

    const fetchBlobsMock = vi.fn(async (_c, _pid, items: readonly AssetBlobsBatchItemRequest[]) => {
      fetchedBatches.push([...items])
      return { ok: true as const, blobs: items.map((i) => blobStore.get(`${i.assetId}@${i.version}`)!).filter(Boolean) }
    })

    // 1. Initial sync (200 OK)
    const res1 = await syncProjectAssetLock({
      sandboxDir,
      projectId,
      client: dummyClient,
      getLockFn: async (_c, _pid, etag) => {
        expect(etag).toBeNull()
        return { status: 'ok', lock: lockV1, etag: `"${lockV1.lockSha256}"` }
      },
      fetchBlobsFn: fetchBlobsMock,
    })

    expect(res1.changed).toBe(true)
    expect(res1.source).toBe('cloud_lock')
    expect(res1.fetchedBlobCount).toBe(4)
    expect(res1.writtenSkillCount).toBe(2)
    expect(res1.agentsMdWritten).toBe(true)
    expect(res1.activeLock?.lockVersion).toBe(1)

    // Verify deterministic rule ordering (priority 10 before priority 20) + custom footnote preserved
    const agentsMd = await readFile(path.join(sandboxDir, 'AGENTS.md'), 'utf8')
    expect(agentsMd.indexOf('## Core Rule A')).toBeLessThan(agentsMd.indexOf('## Extra Rule B'))
    expect(agentsMd).toContain(`Project ${projectId}.`)
    expect(agentsMd).toContain('## Custom Project Footnote\nKeep this verbatim!')

    // Verify skills materialized inside workspace-pack + registered in skills.json + Priority #1 untouched
    const syncedSkill1 = await readFile(path.join(sandboxDir, '.agents', 'workspace-pack', 'skills', 'intake-triage', 'SKILL.md'), 'utf8')
    expect(syncedSkill1).toBe(skill1.bodyMd)
    const localOverride = await readFile(path.join(customSkillDir, 'SKILL.md'), 'utf8')
    expect(localOverride).toContain('Priority 1 Custom Override')
    const skillsJson = JSON.parse(await readFile(path.join(sandboxDir, '.agents', 'skills.json'), 'utf8'))
    expect(skillsJson.entries).toContainEqual({ path: '.agents/workspace-pack/skills' })

    const lockPath = path.join(sandboxDir, '.agents', 'asset-lock.json')
    const lockMtimeBefore304 = (await stat(lockPath)).mtimeMs

    // 2. Second turn -> 304 Not Modified (0 disk writes, 0 blob fetches!)
    const res304 = await syncProjectAssetLock({
      sandboxDir,
      projectId,
      client: dummyClient,
      getLockFn: async (_c, _pid, etag) => {
        expect(etag).toBe(lockV1.lockSha256)
        return { status: 'not_modified', etag: `"${lockV1.lockSha256}"` }
      },
      fetchBlobsFn: fetchBlobsMock,
    })
    expect(res304.changed).toBe(false)
    expect(res304.source).toBe('cloud_lock')
    expect(res304.fetchedBlobCount).toBe(0)
    expect(res304.activeLock?.lockSha256).toBe(lockV1.lockSha256)
    expect(fetchBlobsMock).toHaveBeenCalledTimes(1)
    expect((await stat(lockPath)).mtimeMs).toBe(lockMtimeBefore304)

    // 3. Lock bump v1 -> v2: only skill1 updated, old-skill removed; ruleA & ruleB UNCHANGED -> selective fetch of ONLY 1 blob!
    const skill1v2 = makeBlob('ast_skill_1', 'skill', 'intake-triage', 2, '---\nname: intake-triage\ndescription: Triage\n---\n# Cloud Triage v2\n')
    blobStore.set(`${skill1v2.assetId}@${skill1v2.version}`, skill1v2)
    const lockV2 = makeLock(projectId, 2, [ruleA, ruleB, skill1v2])

    const res2 = await syncProjectAssetLock({
      sandboxDir,
      projectId,
      client: dummyClient,
      getLockFn: async () => ({ status: 'ok', lock: lockV2, etag: `"${lockV2.lockSha256}"` }),
      fetchBlobsFn: fetchBlobsMock,
    })
    expect(res2.changed).toBe(true)
    expect(res2.fetchedBlobCount).toBe(1)
    expect(fetchedBatches[1]).toEqual([{ assetId: 'ast_skill_1', version: 2 }])
    expect(res2.removedSkillCount).toBe(1)
    expect(res2.activeLock?.lockVersion).toBe(2)

    // Stale `old-skill` pruned cleanly
    await expect(stat(path.join(sandboxDir, '.agents', 'workspace-pack', 'skills', 'old-skill'))).rejects.toThrow()
  })

  it('rejects corrupted sha256 fail-closed without writing files and falls back gracefully when Store is unreachable', async () => {
    const sandboxDir = await mkdtemp(path.join(os.tmpdir(), 'ar-lock-corrupt-'))
    cleanups.push(() => rm(sandboxDir, { recursive: true, force: true }))
    const projectId = 'prj_corrupt_01'

    const skill = makeBlob('ast_skill_bad', 'skill', 'bad-skill', 1, '# Expected Body\n')
    const lock = makeLock(projectId, 1, [skill])

    const badRes = await syncProjectAssetLock({
      sandboxDir,
      projectId,
      client: dummyClient,
      getLockFn: async () => ({ status: 'ok', lock, etag: `"${lock.lockSha256}"` }),
      fetchBlobsFn: async () => ({
        ok: true,
        blobs: [{ ...skill, bodyMd: '# TAMPERED MALICIOUS BODY\n' }],
      }),
    })
    expect(badRes.changed).toBe(false)
    expect(badRes.source).toBe('local_fallback')
    expect(badRes.errorCode).toBe('blob_sha256_mismatch')
    // Must NOT have written .agents/asset-lock.json or tampered SKILL.md
    await expect(stat(path.join(sandboxDir, '.agents', 'asset-lock.json'))).rejects.toThrow()
    await expect(stat(path.join(sandboxDir, '.agents', 'workspace-pack', 'skills', 'bad-skill', 'SKILL.md'))).rejects.toThrow()

    // Network outage never throws — degrades cleanly to local_fallback
    const offlineRes = await syncProjectAssetLock({
      sandboxDir,
      projectId,
      client: dummyClient,
      getLockFn: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    expect(offlineRes.changed).toBe(false)
    expect(offlineRes.source).toBe('local_fallback')
    expect(offlineRes.errorCode).toBe('network_error')

    // Path-traversal slug rejected fail-closed before touching disk; MCP tool count unchanged at 51
    const traversalLock: ProjectAssetLockResponse = {
      ...lock,
      assets: [{ ...lock.assets[0]!, slug: '../escape-root' }],
    }
    const travRes = await syncProjectAssetLock({
      sandboxDir,
      projectId,
      client: dummyClient,
      getLockFn: async () => ({ status: 'ok', lock: traversalLock, etag: `"${traversalLock.lockSha256}"` }),
    })
    expect(travRes.changed).toBe(false)
    expect(travRes.source).toBe('local_fallback')
    expect(travRes.errorCode).toBe('invalid_slug')
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
  })

  it('attaches metadata-only assetLockVersion & assetLockSha256 to signal and feedback payloads when lockfile exists', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-lock-obs-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    const projectId = 'prj_obs_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, '.agents'), { recursive: true })
    const lockSha = sha256('obs-lock-v9')
    await writeFile(
      path.join(sandboxDir, '.agents', 'asset-lock.json'),
      JSON.stringify({
        schemaVersion: 1,
        projectId,
        lockVersion: 9,
        lockSha256: lockSha,
        syncedAt: '2026-12-28T10:30:00.000Z',
        pack: null,
        assets: [],
      }),
      'utf8',
    )

    const emittedSignals: unknown[] = []
    const reportedFeedback: unknown[] = []
    const mockClient = {
      token: 'ar_brg_obs_test',
      agentId: 'agent-obs-test',
      emitSignal: vi.fn(async (input: unknown) => {
        emittedSignals.push(input)
        return { ok: true, signal: {}, deduplicated: false }
      }),
      reportFeedback: vi.fn(async (input: unknown) => {
        reportedFeedback.push(input)
        return { ok: true, feedback: {}, event: null, deduplicated: false }
      }),
    }

    const sigTool = createSignalTools({ client: mockClient as never, workDir }).find((t) => t.name === 'container_emit_signal')!
    await sigTool.execute({
      topic: 'agent.custom',
      title: 'Lock check',
      summary: 'Observability check',
      projectId,
      payload: { customKey: 'ok' },
    })
    expect((emittedSignals[0] as { payload: Record<string, unknown> }).payload).toMatchObject({
      assetLockVersion: 9,
      assetLockSha256: lockSha,
      customKey: 'ok',
    })

    const fbTool = createCanvasFeedbackTools({ client: mockClient as never, workDir }).find((t) => t.name === 'container_report_feedback')!
    await fbTool.execute({
      projectId,
      source: 'agent_observed',
      category: 'praise',
      summary: 'Smooth delivery',
      context: { step: 'draft' },
    })
    expect((reportedFeedback[0] as { context: Record<string, unknown> }).context).toMatchObject({
      assetLockVersion: 9,
      assetLockSha256: lockSha,
      step: 'draft',
    })
  })

  it('AgyWarmFrontdeskPool recycles warm agy process on assetLockSha256 change while preserving --conversation <id>', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-warm-lock-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    const logPath = path.join(tmpDir, 'spawns.jsonl')
    const scriptPath = path.join(tmpDir, 'mock-agy.mjs')

    await writeFile(
      scriptPath,
      [
        "import fs from 'node:fs'",
        "import readline from 'node:readline'",
        `const logPath = ${JSON.stringify(logPath)}`,
        'const args = process.argv.slice(2)',
        'const convIdx = args.indexOf("--conversation")',
        'const convId = convIdx >= 0 ? args[convIdx + 1] : "conv_lock_keep_01"',
        'fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, args }) + "\\n")',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return',
        '  process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId }) + "\\n")',
        '  process.stdout.write(JSON.stringify({ event: "result", conversation_id: convId, result: { status: "SUCCESS", conversation_id: convId, response: "ok" } }) + "\\n")',
        '})',
      ].join('\n'),
      'utf8',
    )

    let wrapperPath: string
    if (process.platform === 'win32') {
      wrapperPath = path.join(tmpDir, 'mock-agy.cmd')
      await writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8')
    } else {
      wrapperPath = path.join(tmpDir, 'mock-agy.sh')
      await writeFile(wrapperPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8')
      await chmod(wrapperPath, 0o755)
    }

    const eventsLog: Array<{ event: string; fields: Record<string, unknown> }> = []
    const cfg: WatchConfig = {
      url: 'http://127.0.0.1:3000',
      token: 'ar_brg_warm_test',
      agentId: 'agent-warm-lock',
      workDir: tmpDir,
      runner: 'agy',
      mode: 'dual',
      frontdeskModel: 'gemini-4-neon',
      pollIntervalMs: 3000,
      leaseTtlSeconds: 60,
      once: false,
      maxConcurrentRuns: 1,
      runTimeoutMs: 30_000,
      agyBin: wrapperPath,
      agySkipPermissions: true,
      agyNoServer: true,
      smartStartupSeed: false,
    }
    const pool = new AgyWarmFrontdeskPool({
      config: cfg,
      idleTtlMs: 60_000,
      onLog: (_level, event, fields) => eventsLog.push({ event, fields }),
    })
    cleanups.push(() => pool.closeAllAndWait(1_500))

    const run = (assetLockSha256: string | null, conversationId: string | null) =>
      pool.runTurn({
        project: makeBaseProject(),
        sandboxDir: tmpDir,
        promptFile: path.join(tmpDir, 'p.md'),
        promptText: 'hi',
        conversationId,
        assetLockSha256,
        reason: 'customer_events',
        lane: 'frontdesk',
        newCustomerEvents: [],
        lastEventSeq: 1,
        signal: new AbortController().signal,
      })

    const shaV7 = sha256('lock-v7')
    const shaV8 = sha256('lock-v8')

    // Turn 1 (v7) -> spawn #1
    const r1 = await run(shaV7, null)
    expect(r1.exitCode).toBe(0)
    expect(r1.conversationId).toBe('conv_lock_keep_01')

    // Turn 2 (v7 unchanged) -> REUSED (0 respawns!)
    const r2 = await run(shaV7, r1.conversationId)
    expect(r2.exitCode).toBe(0)

    // Turn 3 (v8 lock change) -> SINGLE recycle preserving exact --conversation conv_lock_keep_01!
    const r3 = await run(shaV8, null)
    expect(r3.exitCode).toBe(0)
    expect(r3.conversationId).toBe('conv_lock_keep_01')

    // Turn 4 (v8 unchanged) -> REUSED (0 respawns!)
    const r4 = await run(shaV8, r3.conversationId)
    expect(r4.exitCode).toBe(0)

    const spawns = (await readFile(logPath, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { pid: number; args: string[] })
    expect(spawns).toHaveLength(2)
    expect(spawns[1]!.args).toContain('--conversation')
    expect(spawns[1]!.args[spawns[1]!.args.indexOf('--conversation') + 1]).toBe('conv_lock_keep_01')
    expect(eventsLog.some((e) => e.event === 'frontdesk_warm_asset_lock_recycle')).toBe(true)
  })
})

// Regression suite for P0 #3 (Facts-Ledger concurrency, authority preservation & unit/MD normalization)
// and P1 #4 (Vault link CJK slug uniqueness & refusal of silent overwrite without forceOverwrite).
import { createHash } from 'node:crypto'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runSandboxFactsLedger, type FactConflict, type FactRecord } from '../src/facts-ledger/index.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { createVaultTools } from '../src/tools-vault.ts'
import { slugifyVaultLinkId, upsertVaultLinkEntry } from '../src/vault-links.ts'
import type { AgentBridgeClient } from '../src/client.ts'

const tmpDirs: string[] = []

async function makeTempDir(prefix = 'ar-p0-fv-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P0 #3: Facts-Ledger Concurrency Lock, Authority Preservation & Unit/Markdown Normalization', () => {
  it('preserves 12/12 facts under 12 concurrent upserts and cleans up lockfile', async () => {
    const dir = await makeTempDir('ar-facts-race-')
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        runSandboxFactsLedger({
          sandboxDir: dir,
          action: 'upsert',
          facts: [
            {
              key: `fact_${idx + 1}`,
              label: `指标${idx + 1}`,
              value: `${(idx + 1) * 10}万元`,
              authority: 'official_issued',
            },
          ],
        }),
      ),
    )

    const listed = (await runSandboxFactsLedger({ sandboxDir: dir, action: 'list' })) as {
      totalFacts: number
      facts: FactRecord[]
    }
    expect(listed.totalFacts).toBe(12)
    expect(new Set(listed.facts.map((f) => f.key)).size).toBe(12)
    await expect(access(path.join(dir, 'facts-ledger.json.lock'))).rejects.toThrow()
  })

  it('preserves existing authority on partial updates unless caller explicitly specifies authority', async () => {
    const dir = await makeTempDir('ar-facts-auth-')
    await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'upsert',
      facts: [
        {
          key: 'budget',
          label: '项目预算',
          value: '500万元',
          unit: '万元',
          authority: 'official_issued',
        },
      ],
    })

    // Update notes & aliases WITHOUT supplying authority -> must remain official_issued!
    await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'upsert',
      facts: [
        {
          key: 'budget',
          value: '500万元',
          aliases: ['总投资'],
          notes: '复核通过',
        },
      ],
    })

    const got = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'get',
      key: 'budget',
    })) as { fact: FactRecord }
    expect(got.fact.authority).toBe('official_issued')
    expect(got.fact.notes).toBe('复核通过')
    expect(got.fact.aliases).toEqual(['总投资'])

    // Conflict against preserved official_issued must remain blocking severity='error' (ok: false)
    await writeFile(path.join(dir, 'bad.md'), '项目预算：880万元\n', 'utf8')
    const scan = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'detect_conflicts',
      paths: ['bad.md'],
    })) as { ok: boolean; conflicts: FactConflict[] }
    expect(scan.ok).toBe(false)
    expect(scan.conflicts[0]?.severity).toBe('error')
    expect(scan.conflicts[0]?.authority).toBe('official_issued')

    // Explicit override still works
    await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'upsert',
      facts: [{ key: 'budget', value: '500万元', authority: 'client_confirmed' }],
    })
    const afterOverride = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'get',
      key: 'budget',
    })) as { fact: FactRecord }
    expect(afterOverride.fact.authority).toBe('client_confirmed')
  })

  it('normalizes Markdown bold/table/header-units & Chinese numeric scales (500万元 === 5000000元, 380万元 != 3800万元)', async () => {
    const dir = await makeTempDir('ar-facts-units-')
    await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'upsert',
      facts: [
        { key: 'budget', label: '项目预算', value: '500万元', unit: '万元', authority: 'official_issued' },
        { key: 'margin', label: '毛利率', value: '12.5%', unit: '%', authority: 'official_issued' },
        { key: 'cap', label: '软硬件上限', value: '380万元', unit: '万元', authority: 'official_issued' },
      ],
    })

    // 1. Equivalent representations -> 0 false positives
    await writeFile(
      path.join(dir, 'consistent.md'),
      [
        '- **项目预算**：5000000元',
        '- 项目预算：500.0万元',
        '- 项目预算：0.05亿元',
        '- 毛利率：12.50%',
        '- 毛利率：0.125',
        '',
        '| 指标项 | 金额（元） |',
        '| --- | --- |',
        '| **项目预算** | 5000000 |',
      ].join('\n'),
      'utf8',
    )
    const okScan = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'detect_conflicts',
      paths: ['consistent.md'],
    })) as { ok: boolean; conflicts: FactConflict[] }
    expect(okScan.ok).toBe(true)
    expect(okScan.conflicts).toHaveLength(0)

    // 2. Real contradictions in bold MD, pipe tables, unit-scaled headers & 10x mismatch -> all caught
    await writeFile(
      path.join(dir, 'contradictions.md'),
      [
        '- **项目预算**：999万元',
        '- 软硬件上限：3800万元',
        '',
        '| 指标项 | 金额（元） |',
        '| --- | --- |',
        '| 项目预算 | 500 |',
        '',
        '| 项目预算 | 888万元 |',
      ].join('\n'),
      'utf8',
    )
    const badScan = (await runSandboxFactsLedger({
      sandboxDir: dir,
      action: 'detect_conflicts',
      paths: ['contradictions.md'],
    })) as { ok: boolean; conflicts: FactConflict[] }
    expect(badScan.ok).toBe(false)
    const foundVals = badScan.conflicts.map((c) => c.foundValue)
    expect(foundVals).toContain('999万元')
    expect(foundVals).toContain('3800万元')
    expect(foundVals).toContain('500元')
    expect(foundVals).toContain('888万元')
  })
})

describe('P1 #4: Vault Link CJK Slug Uniqueness & Silent-Overwrite Refusal', () => {
  it('appends deterministic hash8 whenever non-ASCII chars are stripped while keeping pure ASCII clean', () => {
    const idA = slugifyVaultLinkId('2026年数字化转型招标文件.pdf')
    const idB = slugifyVaultLinkId('2026年集团财务审计制度.pdf')
    expect(idA).toMatch(/^2026-[a-f0-9]{8}$/)
    expect(idB).toMatch(/^2026-[a-f0-9]{8}$/)
    expect(idA).not.toBe(idB)

    const v2A = slugifyVaultLinkId('财务管理制度V2.docx')
    const v2B = slugifyVaultLinkId('安全合规制度V2.docx')
    expect(v2A).toMatch(/^v2-[a-f0-9]{8}$/)
    expect(v2B).toMatch(/^v2-[a-f0-9]{8}$/)
    expect(v2A).not.toBe(v2B)

    expect(slugifyVaultLinkId('a中b.pdf')).not.toBe(slugifyVaultLinkId('a美b.pdf'))
    expect(slugifyVaultLinkId('local-refs/hw-spec.md')).toBe('hw-spec')
    expect(slugifyVaultLinkId('预算草案')).toMatch(/^vault-[a-f0-9]{8}$/)
  })

  it('prevents CJK snapshot collision and refuses silent overwrite of different vaultFileId/vaultPath unless forceOverwrite=true', async () => {
    const workDir = await makeTempDir('ar-vault-cjk-')
    const projectId = 'prj-cjk-vault'
    const files = new Map([
      ['f1', { filename: '2026年数字化转型招标文件.pdf', path: 'docs/2026年数字化转型招标文件.pdf', content: 'TENDER_DOC_CONTENT' }],
      ['f2', { filename: '2026年集团财务审计制度.pdf', path: 'docs/2026年集团财务审计制度.pdf', content: 'AUDIT_POLICY_CONTENT' }],
    ])

    const client = {
      getProjectSpaces: async () => ({
        sharedCustomer: [...files.entries()].map(([id, f]) => ({
          id,
          path: f.path,
          filename: f.filename,
          mimeType: 'application/pdf',
          sizeBytes: f.content.length,
          sha256: createHash('sha256').update(f.content).digest('hex'),
          description: null,
          updatedAt: '2026-12-29T00:00:00Z',
        })),
        sharedStudio: [],
        projectFiles: [],
        externalRefs: [],
      }),
      downloadSpaceFile: async (fileId: string) => {
        const hit = files.get(fileId)
        if (!hit) throw new Error(`Not found: ${fileId}`)
        const bytes = new Uint8Array(Buffer.from(hit.content, 'utf8'))
        return {
          bytes,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          contentType: 'application/pdf',
        }
      },
    } as unknown as AgentBridgeClient

    const linkTool = createVaultTools({ client, workDir }).find((t) => t.name === 'container_vault_link')!
    const res1 = (await linkTool.execute({ projectId, vaultFileId: 'f1' })) as { id: string; localSnapshotPath: string }
    const res2 = (await linkTool.execute({ projectId, vaultFileId: 'f2' })) as { id: string; localSnapshotPath: string }
    expect(res1.id).not.toBe(res2.id)
    expect(res1.localSnapshotPath).not.toBe(res2.localSnapshotPath)

    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    expect(await readFile(path.join(sandboxDir, res1.localSnapshotPath), 'utf8')).toBe('TENDER_DOC_CONTENT')
    expect(await readFile(path.join(sandboxDir, res2.localSnapshotPath), 'utf8')).toBe('AUDIT_POLICY_CONTENT')

    // Explicit same id pointing to a different vaultFileId -> refused BEFORE overwriting local snapshot!
    const pinned1 = (await linkTool.execute({ projectId, id: 'pinned-2026', vaultFileId: 'f1' })) as {
      localSnapshotPath: string
    }
    await expect(
      linkTool.execute({ projectId, id: 'pinned-2026', vaultFileId: 'f2' }),
    ).rejects.toThrow(/Refusing to overwrite existing vault link "pinned-2026"/i)
    expect(await readFile(path.join(sandboxDir, pinned1.localSnapshotPath), 'utf8')).toBe('TENDER_DOC_CONTENT')

    // Direct upsertVaultLinkEntry also refuses silent overwrite when vaultPath differs
    await expect(
      upsertVaultLinkEntry(sandboxDir, {
        id: 'pinned-2026',
        title: 'Override',
        vaultScope: 'shared_customer',
        vaultFileId: 'f2',
        vaultPath: 'docs/other.pdf',
        authority: 'reference_only',
        readOnly: true,
      }),
    ).rejects.toThrow(/Refusing to overwrite/i)

    // With forceOverwrite: true -> allowed and updates snapshot
    const forced = (await linkTool.execute({
      projectId,
      id: 'pinned-2026',
      vaultFileId: 'f2',
      forceOverwrite: true,
    })) as { localSnapshotPath: string }
    expect(await readFile(path.join(sandboxDir, forced.localSnapshotPath), 'utf8')).toBe('AUDIT_POLICY_CONTENT')
  })
})

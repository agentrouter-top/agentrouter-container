import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runSandboxDocAssemble } from '../src/doc-assembler.ts'
import { runSandboxDocCi } from '../src/doc-ci.ts'
import { loadSandboxDataBindings } from '../src/doc-data-sources.ts'
import { runSandboxDocLint } from '../src/doc-linter.ts'
import { runSandboxFactsLedger } from '../src/facts-ledger/index.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('PR #264 Red-Team P1 Regressions (#1713)', () => {
  it('P1-1: failOnUnresolvedData=true fails doc_assemble on unresolved {{data.*}}/{{data_table:*}} and complianceMatrixOutputPath writes matrix to disk', async () => {
    const sandboxDir = await makeTempDir('ar-rt-p1-1-')
    await mkdir(path.join(sandboxDir, 'working', 'chapters'), { recursive: true })
    await writeFile(
      path.join(sandboxDir, 'working', 'chapters', '01.md'),
      '# 报价\n\n工期：{{data.schedule.missingDays}}。\n{{data_table:nonexistent_table}}\n',
      'utf8',
    )
    await runSandboxFactsLedger({
      sandboxDir,
      action: 'upsert_requirements',
      requirements: [
        {
          reqId: 'REQ-RT-01',
          title: '交付工期',
          sourceRef: 'rfp#p1',
          mandatory: true,
          ownerModule: 'working/chapters/01.md',
          status: 'addressed',
          evidenceRef: 'working/chapters/01.md#REQ-RT-01',
        },
      ],
    })

    const res = await runSandboxDocAssemble({
      sandboxDir,
      sources: [{ path: 'working/chapters/01.md' }],
      outputPath: 'deliverables/out.md',
      failOnUnresolvedData: true,
      complianceMatrixOutputPath: 'deliverables/matrix.md',
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.includes('{{data.schedule.missingDays}}'))).toBe(true)
    expect(res.errors.some((e) => e.includes('{{data_table:nonexistent_table}}'))).toBe(true)
    const matrixText = await readFile(path.join(sandboxDir, 'deliverables', 'matrix.md'), 'utf8')
    expect(matrixText).toContain('## 指标响应对照表 / 偏离表')
    expect(matrixText).toContain('REQ-RT-01')
  })

  it('P1-2: stub ownerModule STILL fails requirement verification even when assembled doc embeds {{compliance_matrix}} listing every reqId', async () => {
    const sandboxDir = await makeTempDir('ar-rt-p1-2-')
    await mkdir(path.join(sandboxDir, 'working', 'chapters'), { recursive: true })
    // Stub chapter: does NOT contain REQ-STAR-STUB or keywords!
    await writeFile(
      path.join(sandboxDir, 'working', 'chapters', '01-stub.md'),
      '# 安全章节\n\n待补充具体合规细节。\n',
      'utf8',
    )
    // Sibling / assembled deliverable includes the auto-generated compliance matrix (which lists REQ-STAR-STUB!)
    await writeFile(
      path.join(sandboxDir, 'working', 'chapters', '99-matrix.md'),
      '{{compliance_matrix}}\n',
      'utf8',
    )
    await runSandboxFactsLedger({
      sandboxDir,
      action: 'upsert_requirements',
      requirements: [
        {
          reqId: 'REQ-STAR-STUB',
          title: '等保三级认证',
          sourceRef: 'rfp#p8',
          mandatory: true,
          ownerModule: 'working/chapters/01-stub.md',
          status: 'addressed',
          evidenceRef: 'working/chapters/01-stub.md#等保三级',
          keywords: ['等保三级'],
        },
      ],
    })

    const assembled = await runSandboxDocAssemble({
      sandboxDir,
      sources: [
        { path: 'working/chapters/01-stub.md' },
        { path: 'working/chapters/99-matrix.md' },
      ],
      outputPath: 'deliverables/assembled.md',
    })
    expect(assembled.ok).toBe(true)
    const assembledText = await readFile(path.join(sandboxDir, 'deliverables', 'assembled.md'), 'utf8')
    expect(assembledText).toContain('REQ-STAR-STUB') // Matrix lists it!

    // BOTH lint and doc_ci MUST still catch the empty stub ownerModule!
    const lintRes = await runSandboxDocLint({ sandboxDir, paths: ['deliverables/assembled.md'] })
    expect(lintRes.ok).toBe(false)
    expect(lintRes.requirementCoverage?.gaps.some((g) => g.reqId === 'REQ-STAR-STUB' && g.reason === 'evidence_not_verified_in_doc')).toBe(true)

    const ciRes = await runSandboxDocCi({ sandboxDir, paths: ['deliverables/assembled.md'] })
    expect(ciRes.ok).toBe(false)
    expect(ciRes.findings.some((f) => f.rule === 'requirement_coverage' && f.matched === 'REQ-STAR-STUB')).toBe(true)
  })

  it('P1-4: explicit data_link_integrity in .docci.json produces ZERO duplicate findings AND untrusted __proto__/constructor headers never pollute prototypes', async () => {
    const sandboxDir = await makeTempDir('ar-rt-p1-4-')
    await mkdir(path.join(sandboxDir, 'working', 'data'), { recursive: true })
    await writeFile(
      path.join(sandboxDir, '.docci.json'),
      JSON.stringify({
        version: 1,
        prePublishGate: true,
        rules: [{ id: 'custom-data-links', type: 'data_link_integrity', severity: 'error', enabled: true, options: {} }],
      }),
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, 'working', 'draft.md'),
      '# 草案\n\n金额：{{data.budget.missing}}。\n',
      'utf8',
    )

    const ciRes = await runSandboxDocCi({ sandboxDir, paths: ['working/draft.md'] })
    expect(ciRes.ok).toBe(false)
    const dataFindings = ciRes.findings.filter((f) => f.rule === 'data_link_integrity')
    expect(dataFindings).toHaveLength(1) // Strictly 1 finding — ZERO duplication!

    // Prototype pollution check on JSON & CSV
    await writeFile(
      path.join(sandboxDir, 'working', 'data', 'evil.json'),
      '[{"__proto__":{"polluted":"yes"},"constructor":"bad","safe":"ok"}]',
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, 'working', 'data', 'evil.csv'),
      '__proto__,constructor,name\nbad1,bad2,alice\n',
      'utf8',
    )
    const loaded = await loadSandboxDataBindings({ sandboxRoot: sandboxDir })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(loaded.tables.get('evil')?.columns).toEqual(['safe'])
  })
})

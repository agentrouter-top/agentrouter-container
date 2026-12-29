import { describe, expect, it, vi } from 'vitest'
import { buildDefaultDocCiConfig, type RequirementRecord } from '@agentrouter-top/container-protocol'
import { runInMemoryDocCi } from '../server/domains/projects/doc-governance-engine.ts'
import { runProjectDocCi } from '../server/domains/projects/doc-governance-service.ts'
import { loadCloudMasterDocDataBindings } from '../server/domains/spaces/master-doc/data-binding.ts'
import { stitchMasterDocSections } from '../server/domains/spaces/master-doc/stitcher.ts'
import type { SpaceFileRecord } from '../server/domains/spaces/master-doc/types.ts'
import type { ContainerStore } from '../server/store.ts'

function makeMockGovernanceStore(files: Array<{ id: string; area: string; path: string; content: string }>) {
  const byRel = new Map<string, string>()
  const rows = files.map((f, idx) => {
    const rel = `blob_${idx}`
    byRel.set(rel, f.content)
    const parts = f.path.split('/')
    return {
      id: f.id,
      area: f.area,
      path: f.path,
      filename: parts[parts.length - 1]!,
      mime_type: f.path.endsWith('.json') ? 'application/json' : 'text/markdown',
      bytes: Buffer.byteLength(f.content, 'utf8'),
      sha256: `sha_${idx}`,
      storage_rel_path: rel,
      effective_updated_at: '2026-12-29T12:00:00Z',
    }
  })

  return {
    getProjectOrThrow: vi.fn(async () => ({
      id: 'prj_cloud_gov_1',
      subject: 'usr_1',
      title: '云端项目',
      deliveryReleaseMode: 'auto_release',
    })),
    pool: {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM sandbox_files')) return { rows }
        return { rows: [] }
      }),
    },
    storage: {
      readStoredFile: vi.fn(async (rel: string) => Buffer.from(byRel.get(rel) ?? '', 'utf8')),
      buildProjectPrefix: () => 'p',
      writeRawFile: vi.fn(async () => {}),
      writeRawObject: vi.fn(async () => {}),
      provider: { putFile: vi.fn(async () => {}), readFile: vi.fn(async () => null) },
    },
    uploadFile: vi.fn(async () => ({ id: 'fil_ci_cache' })),
  } as unknown as ContainerStore
}

describe('Cloud MasterDocCompiler & Doc Governance — Data-Linked Compilation + 0-Gap Requirement Gate', () => {
  it('expands {{data.*}}, {{data_table:*}}, and {{compliance_matrix}} directly inside MasterDocCompilerDomain stitcher from Cloud working/data/*', async () => {
    const files: SpaceFileRecord[] = [
      { id: 'f1', area: 'working', path: 'data/schedule.json', filename: 'schedule.json', mimeType: 'application/json', sha256: 'a', storageRelPath: 's1', updatedAtMs: 1 },
      { id: 'f2', area: 'working', path: 'data/team.csv', filename: 'team.csv', mimeType: 'text/csv', sha256: 'b', storageRelPath: 's2', updatedAtMs: 1 },
      { id: 'f3', area: 'working', path: 'data/requirements.json', filename: 'requirements.json', mimeType: 'application/json', sha256: 'c', storageRelPath: 's3', updatedAtMs: 1 },
    ]
    const contents: Record<string, string> = {
      s1: JSON.stringify({ totalDays: 45, sla: '15分钟' }),
      s2: '姓名,角色\n张工,项目经理\n李工,主架构师\n',
      s3: JSON.stringify({
        version: 1,
        updatedAt: '2026-12-29T12:00:00Z',
        requirements: [
          {
            reqId: 'REQ-STAR-01',
            title: 'SLA响应',
            sourceRef: 'rfp#p10',
            mandatory: true,
            ownerModule: 'working/chapters/01.md',
            status: 'addressed',
            evidenceRef: 'working/chapters/01.md#REQ-STAR-01',
            updatedAt: '2026-12-29T12:00:00Z',
          },
        ],
      }),
    }

    const cloudData = await loadCloudMasterDocDataBindings(files, async (f) => contents[f.storageRelPath]!)
    const unresolved = new Set<string>()
    const stitched = stitchMasterDocSections({
      docTitle: '云端主文档测试',
      facts: { owner: '星辰科技' },
      unresolvedRefs: unresolved,
      dataScalars: cloudData.dataScalars,
      dataTables: cloudData.dataTables,
      requirements: cloudData.requirements,
      sections: [
        {
          decl: { moduleId: 'sec1', title: '总览', path: 'chapters/01.md' },
          file: { id: 'fc1', area: 'working', path: 'chapters/01.md', filename: '01.md', mimeType: 'text/markdown', sha256: 'd', storageRelPath: 'sc1', updatedAtMs: 1 },
          rawText: '## 总览（REQ-STAR-01）\n\n承建方：{{fact.owner}}，工期：{{data.schedule.totalDays}}天，SLA：{{data.schedule.sla}}。\n\n{{data_table:team}}\n\n{{compliance_matrix}}\n',
        },
      ],
    })

    expect([...unresolved]).toEqual([])
    expect(stitched.markdown).toContain('承建方：星辰科技，工期：45天，SLA：15分钟')
    expect(stitched.markdown).toContain('| 张工 | 项目经理 |')
    expect(stitched.markdown).toContain('## 指标响应对照表 / 偏离表')
    expect(stitched.markdown).toContain('REQ-STAR-01')
  })

  it('enforces requirement_coverage (0 missed ★ indicators) & data_link_integrity identically in Cloud runInMemoryDocCi', () => {
    const reqs: RequirementRecord[] = [
      {
        reqId: 'REQ-STAR-99',
        title: '核心废标指标',
        sourceRef: 'rfp#p19',
        mandatory: true,
        status: 'unmapped',
        updatedAt: '2026-12-29T12:00:00Z',
      },
    ]
    const cfg = buildDefaultDocCiConfig()
    const res = runInMemoryDocCi({
      configLoaded: true,
      configPath: '.docci.json',
      config: cfg,
      rulesOverride: [
        ...(cfg.rules ?? []),
        { id: 'requirement-coverage', type: 'requirement_coverage', severity: 'error', enabled: true, options: {} },
        { id: 'data-link-integrity', type: 'data_link_integrity', severity: 'error', enabled: true, options: {} },
      ],
      vaultLinksLoaded: false,
      vaultById: new Map(),
      documents: [
        {
          fileId: 'fil_1',
          label: 'deliverables/draft.md',
          content: '# 方案\n\n周期：{{data.schedule.missing}}。\n',
          lines: ['# 方案', '', '周期：{{data.schedule.missing}}。', ''],
        },
      ],
      requirements: reqs,
      requirementsPath: 'working/data/requirements.json',
    })

    expect(res.ok).toBe(false)
    expect(res.blocked).toBe(true)
    expect(res.findings.some((f) => f.rule === 'requirement_coverage' && f.matched === 'REQ-STAR-99')).toBe(true)
    expect(res.findings.some((f) => f.rule === 'data_link_integrity' && f.matched === '{{data.schedule.missing}}')).toBe(true)
  })

  it('P1-3 Cloud runProjectDocCi: catches missing ownerModule file, fails closed on malformed requirements.json, and catches {{data.*}} even without requirements.json', async () => {
    const access = { subject: 'usr_1' } as never

    // 1. Missing ownerModule file in Cloud space -> MUST fail (not pass due to undefined in fileExistsMap!)
    const missingOwnerStore = makeMockGovernanceStore([
      {
        id: 'f_req',
        area: 'working',
        path: 'data/requirements.json',
        content: JSON.stringify({
          version: 1,
          updatedAt: '2026-12-29T12:00:00Z',
          requirements: [
            {
              reqId: 'REQ-CLOUD-MISSING',
              title: '缺失章节校验',
              sourceRef: 'rfp#p5',
              mandatory: true,
              ownerModule: 'working/chapters/nonexistent.md',
              status: 'addressed',
              evidenceRef: 'working/chapters/nonexistent.md#REQ-CLOUD-MISSING',
              updatedAt: '2026-12-29T12:00:00Z',
            },
          ],
        }),
      },
      { id: 'f_doc', area: 'deliverables', path: 'draft.md', content: '# 正文\n\n干净正文。\n' },
    ])
    const missingOwnerRes = await runProjectDocCi(missingOwnerStore, 'prj_cloud_gov_1', access, {})
    expect(missingOwnerRes.ok).toBe(false)
    expect(missingOwnerRes.findings.some((f) => f.rule === 'requirement_coverage' && f.matched === 'REQ-CLOUD-MISSING' && /missing/i.test(f.message))).toBe(true)

    // 2. Malformed working/data/requirements.json -> MUST fail closed!
    const malformedStore = makeMockGovernanceStore([
      { id: 'f_req_bad', area: 'working', path: 'data/requirements.json', content: '{not-valid-json' },
      { id: 'f_doc2', area: 'deliverables', path: 'draft.md', content: '# 正文\n\n干净正文。\n' },
    ])
    const malformedRes = await runProjectDocCi(malformedStore, 'prj_cloud_gov_1', access, {})
    expect(malformedRes.ok).toBe(false)
    expect(malformedRes.findings.some((f) => f.rule === 'requirement_coverage' && /Malformed requirements ledger/i.test(f.message))).toBe(true)

    // 3. Unresolved {{data.*}} without any requirements.json -> MUST fail via data_link_integrity!
    const noReqDataStore = makeMockGovernanceStore([
      { id: 'f_data', area: 'working', path: 'data/schedule.json', content: '{"totalDays":45}' },
      { id: 'f_doc3', area: 'deliverables', path: 'draft.md', content: '# 排期\n\n工期：{{data.schedule.typoKey}}天。\n' },
    ])
    const noReqDataRes = await runProjectDocCi(noReqDataStore, 'prj_cloud_gov_1', access, {})
    expect(noReqDataRes.ok).toBe(false)
    expect(noReqDataRes.findings.some((f) => f.rule === 'data_link_integrity' && f.matched === '{{data.schedule.typoKey}}')).toBe(true)
  })
})

import { describe, expect, it } from 'vitest'
import { buildDefaultDocCiConfig, type RequirementRecord } from '@agentrouter-top/container-protocol'
import { runInMemoryDocCi } from '../server/domains/projects/doc-governance-engine.ts'
import { loadCloudMasterDocDataBindings } from '../server/domains/spaces/master-doc/data-binding.ts'
import { stitchMasterDocSections } from '../server/domains/spaces/master-doc/stitcher.ts'
import type { SpaceFileRecord } from '../server/domains/spaces/master-doc/types.ts'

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
})

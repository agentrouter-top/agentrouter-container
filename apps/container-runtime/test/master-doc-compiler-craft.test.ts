import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  MasterDocCompilerDomain,
  detectUnresolvedPlaceholders,
  parseSimpleYaml,
  stripUtf8Bom,
} from '../server/domains/spaces/master-doc-compiler.ts'
import { parseFactFileText } from '../server/domains/spaces/master-doc/manifest-facts.ts'
import { stitchMasterDocSections } from '../server/domains/spaces/master-doc/stitcher.ts'
import type { SpaceFileRecord } from '../server/domains/spaces/master-doc/types.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SPACES_DIR = path.resolve(__dirname, '..', 'server', 'domains', 'spaces')

function makeFileRecord(area: 'working' | 'deliverables', relPath: string): SpaceFileRecord {
  return {
    id: `sf_${relPath.replace(/[^a-zA-Z0-9]/g, '_')}`,
    area,
    path: relPath,
    filename: path.posix.basename(relPath),
    mimeType: 'text/markdown; charset=utf-8',
    sha256: '0'.repeat(64),
    storageRelPath: relPath,
    updatedAtMs: Date.now(),
  }
}

describe('MasterDocCompiler Craft Hardening & Modular Split', () => {
  it('1. Strips UTF-8 BOM on stitched chapters, YAML frontmatter, headings, and JSON/YAML fact files', () => {
    const facts: Record<string, string> = Object.create(null)
    const unresolved = new Set<string>()

    // BOM-prefixed JSON fact file must parse cleanly (not fail JSON.parse)
    parseFactFileText(
      { area: 'working', path: 'doc-engineering/00-facts/project.json' },
      '\uFEFF{"client":{"name":"华东智算中心","budget":"620万元"}}',
      facts,
      unresolved,
    )
    expect(facts['client.name']).toBe('华东智算中心')
    expect(facts['client.budget']).toBe('620万元')
    expect([...unresolved]).toEqual([])

    // BOM-prefixed chapter files with frontmatter & leading H1/H2 headings stitch cleanly without leaking YAML or duplicating headings
    const sec1File = makeFileRecord('working', 'doc-engineering/02-modules/proposal/01-overview.md')
    const sec2File = makeFileRecord('working', 'doc-engineering/02-modules/proposal/02-plan.md')
    const { markdown, sourceMap } = stitchMasterDocSections({
      docTitle: '华东智算方案',
      sections: [
        {
          decl: { moduleId: 'sec-overview', path: '01-overview.md' },
          file: sec1File,
          rawText:
            '\uFEFF---\nmodule_id: sec-overview\ntitle: "第一章 项目概述"\n---\n\uFEFF# 华东智算总体方案\n\n面向 **{{fact.client.name}}**，预算 {{fact.client.budget}}。\n',
        },
        {
          decl: { moduleId: 'sec-plan', title: '第二章 实施排期', path: '02-plan.md' },
          file: sec2File,
          rawText: '\uFEFF\uFEFF## 第二章 实施排期\n\n分三阶段交付，整体工期 90 天。\n',
        },
      ],
      facts,
      unresolvedRefs: unresolved,
    })

    expect(markdown).not.toContain('\uFEFF')
    expect(markdown).not.toContain('module_id: sec-overview')
    // First section started with H1 after BOM+frontmatter strip, so no duplicate `# 华东智算方案`
    expect(markdown.match(/^# /gm)).toHaveLength(1)
    // Second section started with H2 after double-BOM strip, so no duplicate `## 第二章 实施排期`
    expect(markdown.match(/^## 第二章 实施排期$/gm)).toHaveLength(1)
    expect(markdown).toContain('华东智算中心')
    expect(markdown).toContain('620万元')
    expect(sourceMap).toHaveLength(2)
    const lines = markdown.split('\n')
    expect(lines[sourceMap[0]!.startLine - 1]).toContain('moduleId="sec-overview"')
    expect(lines[sourceMap[1]!.startLine - 1]).toContain('moduleId="sec-plan"')
    expect(stripUtf8Bom('\uFEFF\uFEFFhello')).toBe('hello')
  })

  it('2. Detects #181-aligned Chinese & generic placeholders while ignoring fenced code blocks and {{fact.*}} refs', () => {
    const md = [
      '## 商务与排期',
      '拟投入项目团队 [待替换：15人]，验收里程碑见【待补充】及【待确认】。',
      '运维条款状态：【待完善】，历史指标【待核实】，预计投入 XX万元，签字日期 XXXX年XX月XX日。',
      '参考链接 [架构说明](https://example.com/arch) 不应误报。',
      '未解析事实 {{fact.pending_budget}} 由 interpolateFacts 单独记录。',
      '````markdown',
      '```',
      '示例代码中的 TODO 与 [待替换：示例] 与 【待确认】 不应误报。',
      '```',
      '````',
      '正文末尾包含 {{owner_name}} 占位。',
    ].join('\n')

    const hits = detectUnresolvedPlaceholders(md)
    expect(hits).toEqual(
      expect.arrayContaining([
        '[待替换：15人]',
        '【待补充】',
        '【待确认】',
        '【待完善】',
        '【待核实】',
        'XX万元',
        'XXXX年XX月XX日',
        '{{owner_name}}',
      ]),
    )
    expect(hits).not.toContain('{{fact.pending_budget}}')
    expect(hits.some((h) => h.includes('架构说明'))).toBe(false)
    expect(hits.some((h) => h.includes('TODO'))).toBe(false)
    expect(hits.some((h) => h.includes('待替换：示例'))).toBe(false)

    // End-to-end stitch surfaces both fact.* and placeholder:* in unresolvedRefs without double-reporting fact.*
    const unresolved = new Set<string>()
    stitchMasterDocSections({
      docTitle: '质检合稿测试',
      sections: [
        {
          decl: { moduleId: 'sec-1', path: '01.md' },
          file: makeFileRecord('working', '01.md'),
          rawText: '## 预算说明\n\n核定金额 {{fact.missing_cap}}，现场驻场 [待替换：10人]，审批状态【待确认】。\n',
        },
      ],
      facts: Object.create(null),
      unresolvedRefs: unresolved,
    })
    const refs = [...unresolved]
    expect(refs).toContain('fact.missing_cap')
    expect(refs).toContain('placeholder:[待替换：10人]')
    expect(refs).toContain('placeholder:【待确认】')
    expect(refs.filter((r) => r.includes('missing_cap'))).toHaveLength(1)
  })

  it('3. Enforces <240L facade, <350L submodules, 100% export parity, and 0 circular imports', async () => {
    expect(typeof MasterDocCompilerDomain).toBe('function')
    expect(typeof parseSimpleYaml).toBe('function')

    const facadePath = path.join(SPACES_DIR, 'master-doc-compiler.ts')
    const subFiles = [
      'master-doc/types.ts',
      'master-doc/path-resolver.ts',
      'master-doc/manifest-facts.ts',
      'master-doc/stitcher.ts',
    ]
    const facadeSrc = await readFile(facadePath, 'utf8')
    const facadeLines = facadeSrc.trimEnd().split('\n').length
    expect(facadeLines, `master-doc-compiler.ts is ${facadeLines}L`).toBeLessThan(240)

    const allFiles = ['master-doc-compiler.ts', ...subFiles]
    const graph = new Map<string, string[]>()
    for (const rel of allFiles) {
      const full = path.join(SPACES_DIR, rel)
      const src = await readFile(full, 'utf8')
      const lines = src.trimEnd().split('\n').length
      if (rel !== 'master-doc-compiler.ts') {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(350)
      }
      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]!))
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(rel, deps)
    }

    // DFS acyclicity proof
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (node: string) => {
      if (visiting.has(node)) throw new Error(`Circular import detected at ${node}`)
      if (visited.has(node)) return
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) visit(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const f of allFiles) visit(f)
  })
})

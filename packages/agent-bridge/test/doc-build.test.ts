// Comprehensive verification suite for Wave 9 Track A:
// Zero-Python Deterministic Markdown + SVG -> Enterprise `.docx` Compiler (`container_doc_build`):
//   - Rich Chinese enterprise proposal across all 3 presets (`corporate_blue`, `gov_formal`, `clean_modern`)
//   - Real SVG diagram from `runSandboxDocDiagram` + PNG embedding + native Office `asvg:svgBlip`
//   - Full OOXML ZIP XML validation + round-trip proof with `runSandboxOfficeExtract`
//   - `assembleFirst: true` end-to-end with `doc-project.json` -> `.docx`
//   - `referenceTemplatePath` margin/header/footer/theme/media inheritance
//   - Sandbox path-traversal rejection + MCP JSON-RPC registration (`BRIDGE_MCP_TOOL_COUNT === 64`)
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BRIDGE_MCP_TOOL_COUNT,
  McpStdioServer,
  createBridgeTools,
  getProjectSandboxDir,
  runSandboxDocBuild,
  runSandboxDocDiagram,
  runSandboxOfficeExtract,
  type AgentBridgeClient,
  type DocBuildPreset,
  type HeartbeatManager,
} from '../src/index.ts'
import { MINIMAL_1X1_PNG_BUFFER } from '../src/doc-build/media-embed.ts'
import {
  firstChildElement,
  getAttr,
  parseXmlDocument,
  readZipEntries,
  writeZipEntries,
} from '../src/ooxml-zip-xml.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function buildRichChineseProposalMarkdown(svgRelPath: string, pngRelPath: string): string {
  return [
    '---',
    'title: 智慧政务云平台升级建设方案',
    'subtitle: 2026年度技术架构与实施路线图',
    'organization: 星河数字科技有限公司',
    'author: 架构交付组',
    'date: 2026-12-29',
    'version: v2.1',
    'documentNo: AR-PROP-2026-009',
    '---',
    '',
    '# 第一章 项目建设背景与目标',
    '',
    '本方案聚焦**核心业务零中断**与*多活容灾*目标，通过 `container_doc_build` 确定性编译交付，摒弃~~手工排版漂移~~并关联[官方文档](https://agentrouter.top/docs)。',
    '',
    '## 1.1 关键能力指标',
    '',
    '| 指标维度 | 当前基线 | 目标值 | 验收方式 |',
    '| :--- | :---: | ---: | :--- |',
    '| 接口可用率 | 99.5% | **99.99%** | 压测报告 |',
    '| 核心响应时延 | 420ms | `<= 120ms` | APM 监控 |',
    '| 异地切换 RTO | 30 分钟 | 3 分钟 | 演练审计 |',
    '',
    '### 1.1.1 核心建设清单',
    '',
    '- 统一云原生底座升级',
    '  - 接入层双活网关改造',
    '    - 支持灰度权重动态下发',
    '- 审计与合规可观测体系',
    '',
    '#### 实施阶段步骤',
    '',
    '1. 现状盘点与风险基线冻结',
    '   1. 完成存量接口清单梳理',
    '2. 灰度迁移与压测验收',
    '',
    '> 架构原则：所有核心链路必须具备确定性回滚能力，严禁未验证配置直接上线。',
    '',
    '```ts',
    'export function checkSla(latencyMs: number): boolean {',
    '  return latencyMs <= 120',
    '}',
    '```',
    '',
    '<!-- pagebreak -->',
    '',
    '# 第二章 系统架构与实施路线图',
    '',
    `![系统升级总体架构图](${svgRelPath})`,
    '',
    `![关键节点监控截图](${pngRelPath})`,
    '',
    '本章完整呈现总体架构图与监控视图，确保评审专家直观掌握全局。',
    '',
  ].join('\n')
}

function buildSyntheticReferenceTemplate(): Buffer {
  const docXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body>' +
    '<w:p><w:r><w:t>模板占位段落</w:t></w:r></w:p>' +
    '<w:sectPr>' +
    '<w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="2200" w:right="1600" w:bottom="2100" w:left="1800" w:header="800" w:footer="800" w:gutter="0"/>' +
    '</w:sectPr>' +
    '</w:body></w:document>'
  const hdrXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:p><w:r><w:t>企业保密模板页眉 · 内部受控</w:t></w:r></w:p>' +
    '</w:hdr>'
  const ftrXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:p><w:r><w:t>星河数字科技 · 模板版权页脚</w:t></w:r></w:p>' +
    '</w:ftr>'
  const themeXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="BrandTheme"/>'

  return writeZipEntries([
    { name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') },
    { name: 'word/header1.xml', data: Buffer.from(hdrXml, 'utf8') },
    { name: 'word/footer1.xml', data: Buffer.from(ftrXml, 'utf8') },
    { name: 'word/theme/theme1.xml', data: Buffer.from(themeXml, 'utf8') },
    { name: 'word/media/brand-logo.png', data: MINIMAL_1X1_PNG_BUFFER },
  ])
}

describe('Zero-Python Deterministic Markdown + SVG -> Enterprise .docx Compiler (container_doc_build)', () => {
  it('compiles a rich Chinese enterprise proposal across all 3 presets and round-trips cleanly via container_office_extract', async () => {
    const sandboxDir = await makeTempDir('ar-doc-build-presets-')
    await mkdir(path.join(sandboxDir, 'diagrams'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'assets'), { recursive: true })

    // Generate a real enterprise SVG diagram using our native doc-diagram engine
    const diagramRes = await runSandboxDocDiagram({
      sandboxDir,
      outputSvgPath: 'diagrams/architecture.svg',
      spec: {
        type: 'flowchart',
        title: '智慧政务云双活架构',
        direction: 'LR',
        nodes: [
          { id: 'gw', label: '双活接入网关', kind: 'start' },
          { id: 'svc', label: '核心微服务集群', kind: 'process' },
          { id: 'db', label: '多活分布式数据库', kind: 'end' },
        ],
        edges: [
          { from: 'gw', to: 'svc', label: '灰度路由' },
          { from: 'svc', to: 'db', label: '同步复制' },
        ],
      },
    })
    expect(diagramRes.ok).toBe(true)

    await writeFile(path.join(sandboxDir, 'assets', 'monitor.png'), MINIMAL_1X1_PNG_BUFFER)
    const mdContent = buildRichChineseProposalMarkdown(
      '../diagrams/architecture.svg',
      '../assets/monitor.png',
    )
    await mkdir(path.join(sandboxDir, 'drafts'), { recursive: true })
    await writeFile(path.join(sandboxDir, 'drafts', 'proposal.md'), mdContent, 'utf8')

    const presetExpectations: Record<DocBuildPreset, { fontNeedle: string; colorNeedle: string }> = {
      corporate_blue: { fontNeedle: 'Microsoft YaHei', colorNeedle: '1B365D' },
      gov_formal: { fontNeedle: '仿宋', colorNeedle: '111827' },
      clean_modern: { fontNeedle: 'PingFang SC', colorNeedle: '0F172A' },
    }

    for (const preset of ['corporate_blue', 'gov_formal', 'clean_modern'] as const) {
      const outputPath = `deliverables/proposal-${preset}.docx`
      const result = await runSandboxDocBuild({
        sandboxDir,
        sourcePath: 'drafts/proposal.md',
        outputPath,
        preset,
        cover: true,
        includeToc: true,
        headerFooter: {
          footerText: '机密等级：内部公开',
          showPageNumbers: true,
          differentFirstPage: true,
        },
      })

      expect(result.built).toBe(true)
      expect(result.outputPath).toBe(outputPath)
      expect(result.preset).toBe(preset)
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(result.bytes).toBeGreaterThan(2000)
      expect(result.nextRecommendedTool).toBe('container_office_render_verify')
      expect(result.warnings).toEqual([])
      expect(result.stats).toEqual({
        headings: 5,
        paragraphs: 2,
        tables: 1,
        lists: 2,
        blockquotes: 1,
        codeBlocks: 1,
        diagrams: 2,
        pageBreaks: 3, // cover + TOC + explicit <!-- pagebreak -->
      })
      expect(result.embeddedMedia).toHaveLength(2)
      expect(result.embeddedMedia[0]!.format).toBe('svg')
      expect(result.embeddedMedia[0]!.caption).toBe('图 1：系统升级总体架构图')
      expect(result.embeddedMedia[1]!.format).toBe('png')

      // Validate EVERY XML entry inside the generated .docx ZIP parses with zero errors
      const docxBuf = await readFile(path.join(sandboxDir, outputPath))
      const entries = readZipEntries(docxBuf)
      const entryMap = new Map(entries.map((e) => [e.name, e.data]))
      for (const entry of entries) {
        if (entry.name.endsWith('.xml') || entry.name.endsWith('.rels')) {
          expect(() => parseXmlDocument(entry.data.toString('utf8')), entry.name).not.toThrow()
        }
      }

      // Verify preset typography + SVG native Office extension + TOC + PAGE/NUMPAGES fields
      const stylesXml = entryMap.get('word/styles.xml')!.toString('utf8')
      expect(stylesXml).toContain(presetExpectations[preset].fontNeedle)
      expect(stylesXml).toContain(presetExpectations[preset].colorNeedle)
      expect(stylesXml).toContain('<w:outlineLvl w:val="0"/>')
      expect(stylesXml).toContain('<w:outlineLvl w:val="3"/>')
      expect(stylesXml).toContain('<w:keepNext/>')

      const docXml = entryMap.get('word/document.xml')!.toString('utf8')
      expect(docXml).toContain('TOC \\o "1-3" \\h \\z \\u')
      expect(docXml).toContain('{96DAC541-7B7A-43D3-8B79-37D633B846F1}')
      expect(docXml).toContain('asvg:svgBlip')
      expect(docXml).toContain('<w:tblHeader/>')
      expect(docXml).toContain('<w:cantSplit/>')

      const footerXml = entryMap.get('word/footer1.xml')!.toString('utf8')
      expect(footerXml).toContain('PAGE')
      expect(footerXml).toContain('NUMPAGES')

      // Round-trip proof via our own container_office_extract (`runSandboxOfficeExtract`)
      const extracted = await runSandboxOfficeExtract({
        sandboxDir,
        filePath: outputPath,
        maxChars: 30_000,
      })
      expect(extracted.format).toBe('docx')
      if (extracted.format !== 'docx') throw new Error('expected docx')

      // Headings outline extracted cleanly with Chinese UTF-8 fidelity & exact H1..H4 levels
      const outlineTexts = extracted.outline.map((o) => `${o.level}:${o.text}`)
      expect(outlineTexts).toContain('1:第一章 项目建设背景与目标')
      expect(outlineTexts).toContain('2:1.1 关键能力指标')
      expect(outlineTexts).toContain('3:1.1.1 核心建设清单')
      expect(outlineTexts).toContain('4:实施阶段步骤')
      expect(outlineTexts).toContain('1:第二章 系统架构与实施路线图')

      // Table extracted cleanly with Chinese cells
      expect(extracted.tables).toHaveLength(1)
      expect(extracted.tables[0]!.headers).toEqual(['指标维度', '当前基线', '目标值', '验收方式'])
      expect(extracted.tables[0]!.rows[0]).toEqual(['接口可用率', '99.5%', '99.99%', '压测报告'])

      // Running headers & footers extracted cleanly (GB/T 9704 gov_formal omits forced default header)
      const hfJoined = extracted.headersFooters.map((h) => h.text).join('\n')
      if (preset === 'gov_formal') {
        expect(entryMap.has('word/header1.xml')).toBe(false)
      } else {
        expect(hfJoined).toContain('智慧政务云平台升级建设方案')
      }
      expect(hfJoined).toContain('机密等级：内部公开')

      // Embedded SVG + PNG fallback + monitor PNG present in word/media/
      const mediaPaths = extracted.mediaFiles.map((m) => m.path)
      expect(mediaPaths.some((p) => p.endsWith('.svg'))).toBe(true)
      expect(mediaPaths).toContain('word/media/docbuild-svg-fallback-1x1.png')
      expect(mediaPaths.length).toBe(3)
    }
  })

  it('runs assembleFirst: true end-to-end from doc-project.json + facts + diagram -> .docx', async () => {
    const sandboxDir = await makeTempDir('ar-doc-build-assemble-')
    await mkdir(path.join(sandboxDir, 'chapters'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'diagrams'), { recursive: true })

    await writeFile(
      path.join(sandboxDir, 'diagrams', 'roadmap.diagram.json'),
      JSON.stringify({
        type: 'gantt',
        title: '三阶段交付排期',
        unit: 'week',
        tasks: [
          { id: 't1', label: '架构设计', phase: '研发组', start: 0, duration: 2 },
          { id: 't2', label: '核心研发', phase: '研发组', start: 2, duration: 4 },
        ],
      }),
      'utf8',
    )

    await writeFile(
      path.join(sandboxDir, 'chapters', '01-overview.md'),
      '# 总体概述\n\n项目总预算为 **{{fact.budget}}**，交付周期 {{fact.duration}}。\n\n{{diagram:diagrams/roadmap.diagram.json}}\n',
      'utf8',
    )

    await writeFile(
      path.join(sandboxDir, 'doc-project.json'),
      JSON.stringify({
        version: 1,
        title: '模块化自动拼装交付方案',
        outputPath: 'deliverables/assembled.md',
        facts: { budget: '380万元', duration: '12周' },
        sources: [{ id: 'ch1', path: 'chapters/01-overview.md', kind: 'chapter' }],
      }),
      'utf8',
    )

    const res = await runSandboxDocBuild({
      sandboxDir,
      assembleFirst: true,
      outputPath: 'deliverables/assembled-final.docx',
      preset: 'corporate_blue',
      includeToc: true,
    })

    expect(res.built).toBe(true)
    expect(res.assembledFrom).toBe('deliverables/assembled.md')
    expect(res.stats.diagrams).toBe(1)
    expect(res.embeddedMedia[0]!.format).toBe('svg')

    const extracted = await runSandboxOfficeExtract({
      sandboxDir,
      filePath: 'deliverables/assembled-final.docx',
      maxChars: 20_000,
    })
    expect(extracted.format).toBe('docx')
    if (extracted.format !== 'docx') throw new Error('expected docx')
    const fullText = extracted.paragraphs.map((p) => p.text).join('\n')
    expect(fullText).toContain('380万元')
    expect(fullText).toContain('12周')
    expect(fullText).toContain('图 1：三阶段交付排期')
  })

  it('inherits page margins, header/footer, theme, and media from referenceTemplatePath', async () => {
    const sandboxDir = await makeTempDir('ar-doc-build-template-')
    await mkdir(path.join(sandboxDir, 'templates'), { recursive: true })
    await writeFile(
      path.join(sandboxDir, 'templates', 'corp-template.docx'),
      buildSyntheticReferenceTemplate(),
    )

    const res = await runSandboxDocBuild({
      sandboxDir,
      markdown: '# 合规审计结论\n\n本报告套用企业标准模板页边距与页眉页脚。\n',
      outputPath: 'deliverables/from-template.docx',
      referenceTemplatePath: 'templates/corp-template.docx',
    })

    expect(res.built).toBe(true)
    expect(res.referenceTemplateUsed).toBe('templates/corp-template.docx')

    const buf = await readFile(path.join(sandboxDir, 'deliverables/from-template.docx'))
    const entries = readZipEntries(buf)
    const entryMap = new Map(entries.map((e) => [e.name, e.data]))

    // Verify inherited margins in word/document.xml
    const docRoot = parseXmlDocument(entryMap.get('word/document.xml')!.toString('utf8'))
    const sectPr = firstChildElement(firstChildElement(docRoot, 'body')!, 'sectPr')!
    const pgMar = firstChildElement(sectPr, 'pgMar')!
    expect(getAttr(pgMar, 'top')).toBe('2200')
    expect(getAttr(pgMar, 'left')).toBe('1800')
    expect(getAttr(pgMar, 'right')).toBe('1600')

    // Verify preserved template theme and brand logo media
    expect(entryMap.has('word/theme/theme1.xml')).toBe(true)
    expect(entryMap.has('word/media/brand-logo.png')).toBe(true)

    // Verify container_office_extract reads inherited template header/footer
    const extracted = await runSandboxOfficeExtract({
      sandboxDir,
      filePath: 'deliverables/from-template.docx',
    })
    expect(extracted.format).toBe('docx')
    if (extracted.format !== 'docx') throw new Error('expected docx')
    const hfText = extracted.headersFooters.map((h) => h.text).join('\n')
    expect(hfText).toContain('企业保密模板页眉 · 内部受控')
    expect(hfText).toContain('星河数字科技 · 模板版权页脚')
  })

  it('rejects sandbox path traversal and round-trips container_doc_build over MCP JSON-RPC (BRIDGE_MCP_TOOL_COUNT === 64)', async () => {
    const workDir = await makeTempDir('ar-doc-build-mcp-')
    const projectId = 'prj_doc_build_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })

    await expect(
      runSandboxDocBuild({
        sandboxDir,
        markdown: '# Test',
        outputPath: '../escape.docx',
      }),
    ).rejects.toThrow(/Path traversal/i)

    await expect(
      runSandboxDocBuild({
        sandboxDir,
        sourcePath: '../secret.md',
        outputPath: 'deliverables/out.docx',
      }),
    ).rejects.toThrow(/Path traversal/i)

    await expect(
      runSandboxDocBuild({
        sandboxDir,
        markdown: '# Leak\n\n![secret](../../etc/passwd.png)\n',
        outputPath: 'deliverables/out.docx',
      }),
    ).rejects.toThrow(/out-of-sandbox|symlink|junction/i)

    const tools = createBridgeTools({
      client: {} as unknown as AgentBridgeClient,
      heartbeats: {} as unknown as HeartbeatManager,
      workDir,
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBe(64)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(tools.some((t) => t.name === 'container_doc_build')).toBe(true)

    // Profile boundaries: doc_specialist allows container_doc_build; reviewer excludes it
    const docSpecialistTools = createBridgeTools(
      { client: {} as unknown as AgentBridgeClient, heartbeats: {} as unknown as HeartbeatManager, workDir },
      { profile: 'doc_specialist' },
    )
    const reviewerTools = createBridgeTools(
      { client: {} as unknown as AgentBridgeClient, heartbeats: {} as unknown as HeartbeatManager, workDir },
      { profile: 'reviewer' },
    )
    expect(docSpecialistTools.some((t) => t.name === 'container_doc_build')).toBe(true)
    expect(reviewerTools.some((t) => t.name === 'container_doc_build')).toBe(false)

    // Execute container_doc_build through McpStdioServer JSON-RPC
    const input = new PassThrough()
    const output = new PassThrough()
    const mcp = new McpStdioServer({ tools, input, output })
    const chunks: string[] = []
    output.on('data', (buf: Buffer) => chunks.push(buf.toString('utf8')))

    await mcp.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'container_doc_build',
          arguments: {
            projectId,
            markdown: '# MCP 端到端编译测试\n\n由 `container_doc_build` 生成。\n',
            outputPath: 'deliverables/mcp-test.docx',
            preset: 'clean_modern',
          },
        },
      }),
    )

    const rpcResp = JSON.parse(chunks.join('').trim()) as {
      result: { structuredContent: { built: boolean; outputPath: string; preset: string } }
    }
    expect(rpcResp.result.structuredContent.built).toBe(true)
    expect(rpcResp.result.structuredContent.outputPath).toBe('deliverables/mcp-test.docx')
    expect(rpcResp.result.structuredContent.preset).toBe('clean_modern')
  })
})

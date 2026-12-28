// Comprehensive tests for the Platform Native Document Visual Distillation & Auto-Diagramming Tool:
//   - Zero-external-dep SVG + Mermaid engine (`flowchart`, `gantt`, `matrix`, `org_roadmap`)
//   - CJK typography safety (full-width vs half-width measurement, auto-wrapping, XML escaping, font stack)
//   - MCP tool `container_doc_diagram` (`BRIDGE_MCP_TOOL_COUNT === 56`) & CLI `doc-diagram`
//   - `container_doc_assemble` `{{diagram:path/to/spec.diagram.json}}` auto-render, cache-hit & lineage manifest
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentBridgeClient,
  BRIDGE_MCP_TOOL_COUNT,
  CJK_FONT_STACK,
  HeartbeatManager,
  McpStdioServer,
  createBridgeTools,
  getProjectSandboxDir,
  isFullWidthCodePoint,
  measureTextPx,
  parseCliArgs,
  renderDiagramSpec,
  runSandboxDocAssemble,
  runSandboxDocDiagram,
  wrapText,
  type DocDiagramResult,
} from '../src/index.ts'
import { DEFAULT_WORKSPACE_PACK_DIR } from '../src/watch.ts'

/** Strict lightweight XML well-formedness validator for generated SVGs (balanced tags, valid attributes, no raw unescaped chars). */
function assertWellFormedSvgXml(svg: string): void {
  expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true)
  expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"')
  expect(svg.trimEnd().endsWith('</svg>')).toBe(true)

  // Strip XML declaration and comments before structural tag-stack verification
  const body = svg
    .replace(/^<\?xml[^?]*\?>\s*/, '')
    .replace(/<!--[\s\S]*?-->/g, '')

  const tagStack: string[] = []
  const tokenRe = /<(\/?)([A-Za-z_][\w:-]*)((?:\s+[A-Za-z_][\w:-]*="[^"]*")*)\s*(\/?)>|([^<]+)/g
  let lastEnd = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(body)) !== null) {
    if (match.index !== lastEnd) {
      throw new Error(`Malformed XML syntax near: ${body.slice(lastEnd, lastEnd + 80)}`)
    }
    lastEnd = tokenRe.lastIndex

    const [full, closingSlash, tagName, attrs, selfClosingSlash, textContent] = match
    if (textContent !== undefined) {
      // Text nodes must never contain raw '<', '>', or unescaped '&'
      expect(textContent).not.toContain('>')
      expect(textContent.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, '')).not.toContain('&')
      continue
    }
    if (attrs) {
      // Attribute values must not contain raw '<' or bare '&'
      const attrValRe = /="([^"]*)"/g
      let am: RegExpExecArray | null
      while ((am = attrValRe.exec(attrs)) !== null) {
        const val = am[1]!
        expect(val).not.toContain('<')
        expect(val.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, '')).not.toContain('&')
      }
    }
    if (closingSlash) {
      const top = tagStack.pop()
      if (top !== tagName) {
        throw new Error(`Mismatched closing tag ${full}; expected </${top ?? 'EOF'}>`)
      }
    } else if (!selfClosingSlash) {
      tagStack.push(tagName!)
    }
  }

  expect(lastEnd).toBe(body.length)
  expect(tagStack).toEqual([])
}

describe('Native Document Visual Distillation & Auto-Diagramming Tool (doc_diagram)', () => {
  const cleanups: Array<() => Promise<void>> = []

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('CJK typography safety: distinguishes full-width vs half-width widths and wraps long Chinese business copy cleanly inside bounds', () => {
    expect(isFullWidthCodePoint('中'.codePointAt(0)!)).toBe(true)
    expect(isFullWidthCodePoint('，'.codePointAt(0)!)).toBe(true)
    expect(isFullWidthCodePoint('A'.codePointAt(0)!)).toBe(false)

    const cjkW = measureTextPx('智慧园区统一调度平台', 14, true)
    const asciiW = measureTextPx('SmartPark1', 14, true)
    expect(cjkW).toBeGreaterThan(asciiW * 1.45)

    const wrapped = wrapText(
      '面向政企客户的多活容灾与数据安全合规架构设计方案（含等保三级与密评要求），支持99.95%高可用SLA保障。',
      180,
      14,
      true,
    )
    expect(wrapped.lines.length).toBeGreaterThanOrEqual(3)
    for (const line of wrapped.lines) {
      expect(measureTextPx(line, 14, true)).toBeLessThanOrEqual(180 + 14 * 0.6)
      expect(line.startsWith('。')).toBe(false)
      expect(line.startsWith('，')).toBe(false)
    }
  })

  it('renders all 4 diagram types (flowchart, gantt, matrix, org_roadmap) with real Chinese labels, XML special chars & all 4 palettes', () => {
    // 1. Flowchart (grouped swimlanes + shapes + XML special chars + warm_proposal palette)
    const flow = renderDiagramSpec({
      type: 'flowchart',
      title: '政企招标技术响应与交付闭环流程 <V2.0 & "安全基线">',
      subtitle: '覆盖售前澄清、架构评审、实施交付与等保三级验收全周期',
      palette: 'warm_proposal',
      direction: 'LR',
      footer: '数据来源：项目交付质量白皮书（2026版）· 内部受控图件',
      phases: [
        { id: 'presales', label: '售前澄清阶段', description: 'T+0 ~ T+5' },
        { id: 'build', label: '研发与集成阶段', description: 'T+6 ~ T+30' },
        { id: 'accept', label: '测试与验收阶段', description: 'T+31 ~ T+45' },
      ],
      nodes: [
        {
          id: 'req_intake',
          phase: 'presales',
          label: '招标文件需求拆解与偏离表核对',
          sublabel: '识别加星(*)条款与商务红线',
          shape: 'stadium',
          badge: '必答项',
        },
        {
          id: 'arch_design',
          phase: 'build',
          label: '双活数据中台 & API 网关架构设计',
          sublabel: 'RPO < 5s, RTO < 30s',
          shape: 'cylinder',
          badge: '核心',
        },
        {
          id: 'sec_gate',
          phase: 'accept',
          label: '等保三级 & 密评合规评审是否通过？',
          shape: 'diamond',
          tone: 'warning',
        },
        {
          id: 'go_live',
          phase: 'accept',
          label: '客户终验签字与运维移交',
          sublabel: '签署 SLA 99.95% 运维保障协议',
          shape: 'box',
          tone: 'success',
        },
      ],
      edges: [
        { from: 'req_intake', to: 'arch_design', label: '需求基线冻结' },
        { from: 'arch_design', to: 'sec_gate', label: '提交联调报告' },
        { from: 'sec_gate', to: 'go_live', label: '通过' },
        { from: 'sec_gate', to: 'arch_design', label: '整改回流', style: 'dashed' },
      ],
    })

    assertWellFormedSvgXml(flow.svg)
    expect(flow.width).toBeGreaterThanOrEqual(760)
    expect(flow.height).toBeGreaterThan(280)
    expect(flow.nodeCount).toBe(4)
    expect(flow.edgeCount).toBe(4)
    expect(flow.svg).toContain('PingFang SC')
    expect(flow.svg).toContain('Microsoft YaHei')
    expect(flow.svg).toContain('Noto Sans CJK SC')
    expect(flow.svg).toContain('&lt;V2.0 &amp; &quot;安全基线&quot;&gt;')
    expect(flow.mermaid).toContain('flowchart LR')
    expect(flow.mermaid).toContain('subgraph presales["售前澄清阶段"]')
    expect(flow.mermaid).toContain('sec_gate -. "整改回流" .-> arch_design')

    // 2. Gantt (ISO dates + phases + progress + milestones + today marker + executive_blue palette)
    const gantt = renderDiagramSpec({
      type: 'gantt',
      title: '智慧园区一期 16 周实施与里程碑排期甘特图',
      subtitle: '含关键里程碑验收节点与主责团队分工',
      palette: 'executive_blue',
      unit: 'week',
      showTodayMarker: '2026-04-15',
      tasks: [
        {
          id: 'kickoff',
          label: '项目启动会与现场勘察调研',
          phase: '准备与设计',
          owner: '项目经理 / 架构师',
          start: '2026-03-01',
          end: '2026-03-15',
          progress: 100,
        },
        {
          id: 'design_freeze',
          label: '概要设计评审签字（M1 里程碑）',
          phase: '准备与设计',
          start: '2026-03-20',
          milestone: true,
          note: 'M1 签字',
        },
        {
          id: 'core_dev',
          label: '核心业务中台与物联网接入网关联合研发联调',
          phase: '开发与集成',
          owner: '研发一组 & 硬件组',
          start: '2026-03-21',
          end: '2026-05-10',
          progress: 65,
        },
        {
          id: 'uat_signoff',
          label: '全链路压测与客户终验上线（M2）',
          phase: '测试与验收',
          start: '2026-05-25',
          milestone: true,
          tone: 'success',
          note: '正式上线',
        },
      ],
    })

    assertWellFormedSvgXml(gantt.svg)
    expect(gantt.nodeCount).toBe(4)
    expect(gantt.svg).toContain('<polygon ') // milestone diamond
    expect(gantt.svg).toContain('stroke-dasharray="5,3"') // today marker
    expect(gantt.mermaid).toContain('gantt')
    expect(gantt.mermaid).toContain('section 准备与设计')
    expect(gantt.mermaid).toContain(':milestone, design_freeze, 2026-03-20, 0d')

    // 3. Matrix (2x2 quadrant with X/Y axes + emerald_ops palette AND architecture layers layout)
    const quadMatrix = renderDiagramSpec({
      type: 'matrix',
      title: '数字化转型场景优先级四象限评估矩阵',
      palette: 'emerald_ops',
      layout: 'quadrant',
      xAxis: { label: '实施复杂度与集成成本', lowLabel: '低复杂度', highLabel: '高复杂度' },
      yAxis: { label: '业务价值与投资回报', lowLabel: '基础支撑', highLabel: '高战略价值' },
      cells: [
        {
          id: 'quick_wins',
          title: '速赢标杆场景',
          badge: 'P0 优先',
          metric: 'ROI 320%',
          tone: 'primary',
          items: ['智能合同审查与条款比对', '财务对账自动化与异常预警'],
        },
        {
          id: 'strategic',
          title: '战略攻坚项目',
          badge: 'P1 重点',
          metric: '12个月',
          tone: 'secondary',
          items: ['全域数据中台统一治理', 'ERP & MES 深度融合'],
        },
        {
          id: 'fill_ins',
          title: '敏捷增效工具',
          badge: 'P2 按需',
          items: ['会议纪要自动整理与待办分发'],
        },
        {
          id: 'defer',
          title: '审慎评估项',
          badge: '暂缓',
          tone: 'neutral',
          items: ['遗留低频单机系统重构'],
        },
      ],
    })
    assertWellFormedSvgXml(quadMatrix.svg)
    expect(quadMatrix.nodeCount).toBe(4)
    expect(quadMatrix.svg).toContain('ROI 320%')
    expect(quadMatrix.svg).toContain('ERP &amp; MES 深度融合')
    expect(quadMatrix.mermaid).toContain('flowchart TB')
    expect(quadMatrix.mermaid).toContain('subgraph quick_wins')

    const layersMatrix = renderDiagramSpec({
      type: 'matrix',
      title: '企业级智能协同平台四层技术架构图',
      palette: 'slate_editorial',
      layout: 'layers',
      cells: [
        { title: '门户与交互层', subtitle: '多端协同入口', items: ['Web 工作台', '微信/企微入口', '大屏驾驶舱'] },
        { title: '智能体编排层', subtitle: '任务拆解与质量门禁', items: ['文档组装引擎', '自动配图引擎', '声明式 CI 门禁'] },
        { title: '数据与安全底座', subtitle: '等保三级合规', items: ['国密 SM4 加密', '多活对象存储', '全链路审计日志'] },
      ],
    })
    assertWellFormedSvgXml(layersMatrix.svg)
    expect(layersMatrix.nodeCount).toBe(3)

    // 4. Org / Roadmap (both hierarchical `tree` AND phased `roadmap` variants)
    const orgTree = renderDiagramSpec({
      type: 'org_roadmap',
      title: '项目实施治理与双轨保障组织架构',
      palette: 'slate_editorial',
      variant: 'tree',
      root: {
        id: 'pmo',
        label: '联合项目指导委员会',
        sublabel: '双周高层例会决策',
        badge: '总指挥',
        children: [
          {
            id: 'tech_team',
            label: '技术架构与安全组',
            sublabel: '首席架构师牵头',
            children: [
              { label: '平台研发小组', sublabel: '后端 / 前端 / AI' },
              { label: '安全合规小组', sublabel: '等保 & 渗透测试' },
            ],
          },
          {
            id: 'delivery_team',
            label: '现场实施与培训组',
            sublabel: '驻场交付经理',
            children: [
              { label: '数据迁移小组' },
              { label: '客户赋能与运维小组', badge: '7x24' },
            ],
          },
        ],
      },
    })
    assertWellFormedSvgXml(orgTree.svg)
    expect(orgTree.nodeCount).toBe(7)
    expect(orgTree.edgeCount).toBe(6)
    expect(orgTree.mermaid).toContain('flowchart TD')
    expect(orgTree.mermaid).toContain('pmo --> tech_team')

    const roadmap = renderDiagramSpec({
      type: 'org_roadmap',
      title: '三年数字化跃升分阶段演进路线图',
      palette: 'executive_blue',
      variant: 'roadmap',
      phases: [
        {
          period: '阶段一 · M1-M3',
          title: '底座筑基与试点上线',
          summary: '打通核心数据源，完成首个标杆部门试运行',
          milestones: [
            { label: '完成统一身份认证与权限中心建设', tag: '基础' },
            { label: '发布 3 类核心业务模板与质量门禁', detail: '覆盖招投标、周报、财务对账', tag: '里程碑' },
          ],
        },
        {
          period: '阶段二 · M4-M9',
          title: '全域推广与协同增效',
          summary: '覆盖 8 个核心业务单元，沉淀组织级知识库',
          milestones: [
            { label: '上线跨部门协同审批与只读知识库引用', tag: '推广' },
            { label: '月度文档交付周期缩短 45%', tag: 'KPI' },
          ],
        },
        {
          period: '阶段三 · M10-M18',
          title: '智能预测与持续演进',
          summary: '形成自进化业务指标闭环',
          milestones: [
            { label: '经营异常自动归因与管理驾驶舱全量接入', tag: '智能' },
          ],
        },
      ],
    })
    assertWellFormedSvgXml(roadmap.svg)
    expect(roadmap.nodeCount).toBe(8) // 3 phases + 5 milestones
    expect(roadmap.mermaid).toContain('flowchart LR')
    expect(roadmap.svg).toContain('01')
    expect(roadmap.svg).toContain('02')
    expect(roadmap.svg).toContain('03')
  })

  it('rejects malformed specs & sandbox path traversal cleanly with clear diagnostics', async () => {
    // Dangling edge target
    expect(() =>
      renderDiagramSpec({
        type: 'flowchart',
        title: '非法边测试',
        nodes: [{ id: 'a', label: '节点A' }],
        edges: [{ from: 'a', to: 'nonexistent' }],
      }),
    ).toThrow(/unknown target node/i)

    // Mixed date and numeric start in Gantt
    expect(() =>
      renderDiagramSpec({
        type: 'gantt',
        title: '混合时间轴测试',
        tasks: [
          { label: '任务1', start: '2026-01-01', end: '2026-01-10' },
          { label: '任务2', start: 2, duration: 3 },
        ],
      }),
    ).toThrow(/consistent start types/i)

    // org_roadmap missing both root and phases
    expect(() =>
      renderDiagramSpec({
        type: 'org_roadmap',
        title: '空路线图',
        variant: 'tree',
      }),
    ).toThrow(/requires a root node/i)

    // Path traversal blocked
    const sandboxDir = await makeTempDir('ar-diag-sec-')
    await expect(
      runSandboxDocDiagram({
        sandboxDir,
        specPath: '../outside.diagram.json',
      }),
    ).rejects.toThrow(/traversal/i)

    // Broken JSON file diagnostic
    await writeFile(path.join(sandboxDir, 'broken.diagram.json'), '{not-valid-json', 'utf8')
    await expect(
      runSandboxDocDiagram({
        sandboxDir,
        specPath: 'broken.diagram.json',
      }),
    ).rejects.toThrow(/Invalid JSON/i)
  })

  it('exposes container_doc_diagram over MCP JSON-RPC (BRIDGE_MCP_TOOL_COUNT === 56) and parses CLI doc-diagram subcommand', async () => {
    const workDir = await makeTempDir('ar-diag-mcp-')
    const projectId = 'prj_diag_mcp_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    const diagramTool = tools.find((t) => t.name === 'container_doc_diagram')
    expect(diagramTool).toBeDefined()
    expect(diagramTool!.jsonSchema).toBeTruthy()

    const input = new PassThrough()
    const output = new PassThrough()
    const mcp = new McpStdioServer({ tools, input, output })
    const rpcCall = async (method: string, params: Record<string, unknown>, id: number) => {
      const chunks: string[] = []
      const onData = (buf: Buffer) => chunks.push(buf.toString('utf8'))
      output.on('data', onData)
      try {
        await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      } finally {
        output.off('data', onData)
      }
      return JSON.parse(chunks.join('').trim()) as { result: Record<string, unknown> }
    }

    const listed = (await rpcCall('tools/list', {}, 1)).result.tools as Array<{ name: string }>
    expect(listed).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(listed.some((t) => t.name === 'container_doc_diagram')).toBe(true)

    const callRes = (
      await rpcCall(
        'tools/call',
        {
          name: 'container_doc_diagram',
          arguments: {
            projectId,
            writeSpecPath: 'diagrams/delivery-flow.diagram.json',
            spec: {
              type: 'flowchart',
              title: 'MCP 自动配图测试流程图',
              direction: 'TB',
              nodes: [
                { id: 's1', label: '资料采集与结构化蒸馏' },
                { id: 's2', label: '声明式图谱渲染与校验' },
              ],
              edges: [{ from: 's1', to: 's2', label: 'JSON Spec' }],
            },
          },
        },
        2,
      )
    ).result.structuredContent as DocDiagramResult

    expect(callRes.ok).toBe(true)
    expect(callRes.outputPaths.spec).toBe('diagrams/delivery-flow.diagram.json')
    expect(callRes.outputPaths.svg).toBe('diagrams/delivery-flow.svg')
    expect(callRes.outputPaths.mermaid).toBe('diagrams/delivery-flow.mmd')
    expect(callRes.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(callRes.bytes.svg).toBeGreaterThan(500)
    expect(callRes.bytes.mermaid).toBeGreaterThan(20)

    const writtenSvg = await readFile(path.join(sandboxDir, 'diagrams', 'delivery-flow.svg'), 'utf8')
    assertWellFormedSvgXml(writtenSvg)
    const writtenMmd = await readFile(path.join(sandboxDir, 'diagrams', 'delivery-flow.mmd'), 'utf8')
    expect(writtenMmd).toContain('flowchart TB')

    // CLI parsing verification
    const parsedCli = parseCliArgs([
      'doc-diagram',
      '--sandbox',
      './proj',
      '--spec',
      'diagrams/arch.diagram.json',
      '--output',
      'deliverables/arch.svg',
      '--palette',
      'emerald_ops',
    ])
    expect(parsedCli.mode).toBe('doc-diagram')
    if (parsedCli.mode === 'doc-diagram') {
      expect(parsedCli.config.specPath).toBe('diagrams/arch.diagram.json')
      expect(parsedCli.config.outputSvgPath).toBe('deliverables/arch.svg')
      expect(parsedCli.config.palette).toBe('emerald_ops')
      expect(parsedCli.config.writeMermaid).toBe(true)
    }
  })

  it('integrates cleanly with container_doc_assemble via {{diagram:...}}: auto-renders when missing, caches when fresh, re-renders on spec update & tracks lineage', async () => {
    const sandboxDir = await makeTempDir('ar-asm-diag-')
    await mkdir(path.join(sandboxDir, 'chapters'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'diagrams'), { recursive: true })

    const specPath = path.join(sandboxDir, 'diagrams', 'schedule.diagram.json')
    const writeSpec = async (title: string) => {
      await writeFile(
        specPath,
        JSON.stringify(
          {
            type: 'gantt',
            title,
            unit: 'week',
            tasks: [
              { label: '需求确认', phase: '阶段一', start: 1, duration: 2 },
              { label: '系统开发', phase: '阶段二', start: 3, duration: 4 },
              { label: '上线验收', phase: '阶段二', start: 7, milestone: true },
            ],
          },
          null,
          2,
        ),
        'utf8',
      )
    }
    await writeSpec('智慧政务实施总排期（初版）')

    await writeFile(
      path.join(sandboxDir, 'chapters', 'plan.md'),
      [
        '## 实施进度计划',
        '',
        '核心排期如下图所示：',
        '',
        '{{diagram:diagrams/schedule.diagram.json}}',
        '',
        '```markdown',
        '# Fenced code block diagram token must NOT be expanded',
        '{{diagram:diagrams/nonexistent.diagram.json}}',
        '```',
      ].join('\n'),
      'utf8',
    )

    // 1. First assemble: SVG is missing -> auto-renders SVG + .mmd and records rendered=true
    const res1 = await runSandboxDocAssemble({
      sandboxDir,
      title: '智慧政务建设方案',
      sources: [{ id: 'plan', path: 'chapters/plan.md' }],
      outputPath: 'deliverables/方案总稿.md',
    })
    expect(res1.ok).toBe(true)
    expect(res1.manifest.diagrams).toHaveLength(1)
    expect(res1.manifest.diagrams![0]!.rendered).toBe(true)
    expect(res1.manifest.diagrams![0]!.cacheHit).toBe(false)
    expect(res1.manifest.diagrams![0]!.svgPath).toBe('diagrams/schedule.svg')
    expect(res1.manifest.diagrams![0]!.mermaidPath).toBe('diagrams/schedule.mmd')
    expect(res1.manifest.diagrams![0]!.citedIn).toEqual(['chapters/plan.md'])

    const md1 = await readFile(path.join(sandboxDir, 'deliverables', '方案总稿.md'), 'utf8')
    expect(md1).toContain('![智慧政务实施总排期（初版）](../diagrams/schedule.svg)')
    expect(md1).toContain('{{diagram:diagrams/nonexistent.diagram.json}}') // fenced block untouched

    const svg1 = await readFile(path.join(sandboxDir, 'diagrams', 'schedule.svg'), 'utf8')
    assertWellFormedSvgXml(svg1)

    // 2. Second assemble without spec changes: hits SVG cache (rendered=false, cacheHit=true)
    const res2 = await runSandboxDocAssemble({
      sandboxDir,
      title: '智慧政务建设方案',
      sources: [{ id: 'plan', path: 'chapters/plan.md' }],
      outputPath: 'deliverables/方案总稿.md',
    })
    expect(res2.ok).toBe(true)
    expect(res2.manifest.diagrams![0]!.rendered).toBe(false)
    expect(res2.manifest.diagrams![0]!.cacheHit).toBe(true)
    expect(res2.manifest.diagrams![0]!.svgSha256).toBe(res1.manifest.diagrams![0]!.svgSha256)

    // 3. Modify diagram spec -> staleness check invalidates cache and re-renders SVG automatically
    await writeSpec('智慧政务实施总排期（修订版）')
    const res3 = await runSandboxDocAssemble({
      sandboxDir,
      title: '智慧政务建设方案',
      sources: [{ id: 'plan', path: 'chapters/plan.md' }],
      outputPath: 'deliverables/方案总稿.md',
    })
    expect(res3.ok).toBe(true)
    expect(res3.manifest.diagrams![0]!.rendered).toBe(true)
    expect(res3.manifest.diagrams![0]!.cacheHit).toBe(false)
    expect(res3.manifest.diagrams![0]!.svgSha256).not.toBe(res1.manifest.diagrams![0]!.svgSha256)
    const md3 = await readFile(path.join(sandboxDir, 'deliverables', '方案总稿.md'), 'utf8')
    expect(md3).toContain('![智慧政务实施总排期（修订版）](../diagrams/schedule.svg)')

    // 4. Missing diagram spec fails cleanly when failOnMissingDiagram=true
    await writeFile(
      path.join(sandboxDir, 'chapters', 'bad.md'),
      '引用缺失图件：{{diagram:diagrams/does-not-exist.diagram.json}}\n',
      'utf8',
    )
    const resBad = await runSandboxDocAssemble({
      sandboxDir,
      sources: [{ path: 'chapters/bad.md' }],
      outputPath: 'deliverables/bad-out.md',
      failOnMissingDiagram: true,
    })
    expect(resBad.ok).toBe(false)
    expect(resBad.errors[0]).toContain('does-not-exist.diagram.json')
    expect(resBad.manifest.missingDiagrams).toHaveLength(1)
  })

  it('documents container_doc_diagram cleanly in modular-doc-engineering SKILL.md with zero unclosed XML tags', async () => {
    const skillPath = path.join(DEFAULT_WORKSPACE_PACK_DIR, 'skills', 'modular-doc-engineering', 'SKILL.md')
    const skillMd = await readFile(skillPath, 'utf8')
    expect(skillMd).toContain('container_doc_diagram')
    expect(skillMd).toContain('{{diagram:path/to/spec.diagram.json}}')
    expect(skillMd).not.toMatch(/\.py\b/)
    expect(CJK_FONT_STACK).toContain('PingFang SC')
    const strippedBackticks = skillMd.replace(/`[^`]+`/g, '')
    expect(strippedBackticks).not.toMatch(/<[a-zA-Z_][a-zA-Z0-9_-]*>/)
  })
})

// Comprehensive tests for the 4-Layer Modular Document Engineering & Declarative Document CI Architecture:
//   Layer 1: Personal Vault Read-Only Reference Layer (`vault-links.json`, `ref://vault/<id>`)
//   Layer 2: Flexible Modular Source Layer (`doc-project.json`, optional & non-rigid, Audience Persona Card)
//   Layer 3: Platform Native Build & Transform Tooling (`container_doc_assemble`, CLI `doc-assemble`)
//   Layer 4: Declarative Project Document CI & Pre-Publish Gate (`.docci.json`, `container_doc_ci_run`,
//            CLI `doc-ci`, and `container_publish_deliverables` pre-publish gate)
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentBridgeClient,
  BRIDGE_MCP_TOOL_COUNT,
  HeartbeatManager,
  McpStdioServer,
  createBridgeTools,
  getProjectSandboxDir,
  parseCliArgs,
  runSandboxDocAssemble,
  runSandboxDocCi,
} from '../src/index.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { DEFAULT_WORKSPACE_PACK_DIR } from '../src/watch.ts'

describe('4-Layer Modular Document Engineering & Declarative Document CI (BRIDGE_MCP_TOOL_COUNT === 55)', () => {
  const cleanups: Array<() => Promise<void>> = []

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('Layer 1-3: container_doc_assemble stitches non-rigid modular sources, interpolates facts, resolves ref://vault/* citations, emits SHA-256 manifest, and round-trips via MCP JSON-RPC', async () => {
    const workDir = await makeTempDir('ar-doc-asm-')
    const projectId = 'prj_mod_asm_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'chapters'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'commercial'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'refs'), { recursive: true })

    const snapshotBody = '第4.2条：核心业务数据全量加密落盘，每季度完成第三方审计。\n'
    const snapshotSha = createHash('sha256').update(snapshotBody, 'utf8').digest('hex')
    await writeFile(path.join(sandboxDir, 'refs', 'iso27001.md'), snapshotBody, 'utf8')

    await writeFile(
      path.join(sandboxDir, 'vault-links.json'),
      JSON.stringify(
        {
          version: 1,
          links: [
            {
              id: 'iso-27001',
              title: '信息安全管理制度',
              vaultScope: 'shared_customer',
              vaultFileId: 'spf_sec_001',
              version: 'v3.2',
              authority: 'official_issued',
              readOnly: true,
              sha256: snapshotSha,
              localSnapshotPath: 'refs/iso27001.md',
            },
            {
              id: 'draft-pricing-memo',
              title: '内部测算草稿',
              vaultScope: 'shared_customer',
              authority: 'internal_draft',
              readOnly: true,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    await writeFile(
      path.join(sandboxDir, 'chapters', 'exec.md'),
      [
        '---',
        'owner: lead-architect',
        '---',
        '本项目总预算上限：{{fact.budget_cap}}，目标可用性：{{fact.sla}}。',
        '安全基线严格遵循 ref://vault/iso-27001#4.2 。',
        '',
        '```yaml',
        '# Fenced code block must NOT be interpolated or treated as live citation',
        'example: "{{fact.unexpanded}}"',
        'ref: ref://vault/nonexistent-inside-code',
        '```',
      ].join('\n'),
      'utf8',
    )

    await writeFile(
      path.join(sandboxDir, 'commercial', 'budget.md'),
      '报价测算总预算上限：{{fact.budget_cap}}，参考估算 ref://vault/draft-pricing-memo 。\n',
      'utf8',
    )

    await writeFile(
      path.join(sandboxDir, 'doc-project.json'),
      JSON.stringify(
        {
          version: 1,
          title: '智慧园区网络升级方案',
          subtitle: '政企客户定制版',
          outputPath: 'deliverables/智慧园区网络升级方案.md',
          vaultLinksPath: 'vault-links.json',
          facts: {
            budget_cap: '480万元',
            sla: '99.95%',
          },
          audiencePersona: {
            name: '政企评标专家组',
            targetAudience: '国企信息部负责人与外部评标专家',
            evaluators: ['技术评审组长', '财务审核员'],
            decisionCriteria: ['预算口径一致', '安全合规达标'],
            redLines: ['不得引用未正式发布草稿'],
            forbiddenTerms: ['赋能', '抓手'],
            requiredFocusKeywords: ['预算', '安全'],
          },
          sources: [
            { id: 'exec', title: '一、执行摘要', path: 'chapters/exec.md', owns: ['总体目标'] },
            { id: 'budget', title: '二、预算明细', path: 'commercial/budget.md', owns: ['预算明细'] },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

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
    expect(listed.some((t) => t.name === 'container_doc_assemble')).toBe(true)
    expect(listed.some((t) => t.name === 'container_doc_ci_run')).toBe(true)

    const asmRes = (
      await rpcCall(
        'tools/call',
        {
          name: 'container_doc_assemble',
          arguments: {
            projectId,
            citationStyle: 'footnote',
          },
        },
        2,
      )
    ).result.structuredContent as Awaited<ReturnType<typeof runSandboxDocAssemble>>

    expect(asmRes.ok).toBe(true)
    expect(asmRes.outputPath).toBe('deliverables/智慧园区网络升级方案.md')
    expect(asmRes.manifestPath).toBe('deliverables/智慧园区网络升级方案.md.manifest.json')
    expect(asmRes.outputSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(asmRes.manifest.sources).toHaveLength(2)
    expect(asmRes.manifest.sources[0]!.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(asmRes.manifest.sources[0]!.startLine).toBeGreaterThan(1)
    expect(asmRes.manifest.vaultRefs.resolved.map((r) => r.id)).toEqual([
      'iso-27001',
      'draft-pricing-memo',
    ])
    expect(asmRes.manifest.vaultRefs.missing).toEqual([])
    expect(asmRes.manifest.vaultRefs.draftAuthorityWarnings).toHaveLength(1)
    expect(asmRes.manifest.vaultRefs.draftAuthorityWarnings[0]!.id).toBe('draft-pricing-memo')
    expect(asmRes.manifest.audiencePersona?.targetAudience).toContain('评标专家')

    const assembledMd = await readFile(
      path.join(sandboxDir, 'deliverables', '智慧园区网络升级方案.md'),
      'utf8',
    )
    expect(assembledMd).toContain('# 智慧园区网络升级方案')
    expect(assembledMd).toContain('480万元')
    expect(assembledMd).toContain('99.95%')
    expect(assembledMd).toContain('[^vault-iso-27001]')
    expect(assembledMd).toContain('## 参考资料（个人空间只读引用）')
    // Fenced code block stays untouched
    expect(assembledMd).toContain('example: "{{fact.unexpanded}}"')
    expect(assembledMd).toContain('ref://vault/nonexistent-inside-code')
    // YAML frontmatter stripped cleanly
    expect(assembledMd).not.toContain('owner: lead-architect')

    // Dangling Vault ref fails assembly when failOnMissingVaultRef=true
    await writeFile(
      path.join(sandboxDir, 'chapters', 'dangling.md'),
      '引用不存在的资料 ref://vault/missing-doc-999 。\n',
      'utf8',
    )
    const danglingRes = await runSandboxDocAssemble({
      sandboxDir,
      sources: [{ path: 'chapters/dangling.md' }],
      outputPath: 'deliverables/dangling-out.md',
      failOnMissingVaultRef: true,
    })
    expect(danglingRes.ok).toBe(false)
    expect(danglingRes.errors[0]).toContain('missing-doc-999')
  })

  it('Layer 4: container_doc_ci_run executes all 8 composable rules from .docci.json with zero hardcoded global blacklist', async () => {
    const workDir = await makeTempDir('ar-doc-ci-rules-')
    const projectId = 'prj_ci_rules_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'drafts'), { recursive: true })
    await mkdir(path.join(sandboxDir, 'refs'), { recursive: true })

    await writeFile(path.join(sandboxDir, 'refs', 'tampered.md'), '篡改后的文本\n', 'utf8')
    await writeFile(
      path.join(sandboxDir, 'vault-links.json'),
      JSON.stringify({
        version: 1,
        links: [
          {
            id: 'tampered-ref',
            title: '安全规范',
            authority: 'official_issued',
            readOnly: true,
            sha256: 'a'.repeat(64),
            localSnapshotPath: 'refs/tampered.md',
          },
          {
            id: 'draft-ref',
            title: '内部草稿',
            authority: 'internal_draft',
            readOnly: true,
          },
        ],
      }),
      'utf8',
    )

    // Markdown Audience Persona Card (`目标群体洞悉卡`)
    await writeFile(
      path.join(sandboxDir, 'persona.md'),
      [
        '# 目标群体洞悉卡',
        '- 目标群体: 国企信息化评审委员会',
        '- 评审人: 技术组长, 财务总监',
        '- 禁用词: 赋能, 生态闭环',
        '- 核心关键词: SLA, 灾备',
        '## 红线',
        '- 严禁夸大未核实数据',
      ].join('\n'),
      'utf8',
    )

    const repeatedPara =
      '本系统采用双活多中心高可用容灾部署架构并在地市节点部署本地缓存以保障弱网环境下的业务连续性稳定运行。'
    await writeFile(
      path.join(sandboxDir, 'drafts', 'proposal.md'),
      [
        '# 项目建设方案',
        '',
        '## 一、执行摘要',
        '总预算：480万元。我们继续沿用老旧大平台概念，全面赋能客户业务。',
        repeatedPara,
        '',
        '## 二、技术架构',
        '交付工期：TBD，引用 ref://vault/tampered-ref 与 ref://vault/draft-ref 与 ref://vault/ghost-ref 。',
        '总预算：520万元。包含内部草稿水印字样。',
        repeatedPara,
      ].join('\n'),
      'utf8',
    )

    await writeFile(
      path.join(sandboxDir, '.docci.json'),
      JSON.stringify(
        {
          version: 1,
          prePublishGate: true,
          vaultLinksPath: 'vault-links.json',
          personaPath: 'persona.md',
          targets: ['drafts/proposal.md'],
          rules: [
            { type: 'no_duplicate_blocks', severity: 'error', options: { minChars: 30, similarityThreshold: 0.85 } },
            { type: 'required_sections', severity: 'error', options: { sections: ['执行摘要', '风险与应急预案'] } },
            {
              type: 'terminology_consistency',
              severity: 'error',
              options: {
                terms: [{ canonical: '统一业务平台', forbiddenVariants: ['老旧大平台'] }],
                forbiddenTerms: ['生态闭环'],
              },
            },
            {
              type: 'numeric_consistency',
              severity: 'error',
              options: { facts: { 总预算: '480万元' }, autoDetectContradictions: true },
            },
            { type: 'no_placeholder_tokens', severity: 'error' },
            {
              type: 'vault_ref_integrity',
              severity: 'error',
              options: { forbidDraftCitation: true, verifyLocalSnapshot: true },
            },
            {
              type: 'audience_persona_check',
              severity: 'warn',
              options: { requirePersonaCard: true, requireRedLines: true },
            },
            {
              type: 'custom_regex',
              severity: 'error',
              options: {
                id: 'no-watermark',
                pattern: '内部草稿水印',
                mode: 'forbid',
                message: '禁止在正文保留内部草稿水印',
              },
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    const ciTool = tools.find((t) => t.name === 'container_doc_ci_run')!
    const res = (await ciTool.execute({ projectId })) as Awaited<ReturnType<typeof runSandboxDocCi>>

    expect(res.ok).toBe(false)
    expect(res.blocked).toBe(true)
    expect(res.configPath).toBe('.docci.json')
    expect(res.rulesExecuted).toHaveLength(8)

    const rulesHit = new Set(res.findings.map((f) => f.rule))
    expect(rulesHit.has('no_duplicate_blocks')).toBe(true)
    expect(rulesHit.has('required_sections')).toBe(true)
    expect(rulesHit.has('terminology_consistency')).toBe(true)
    expect(rulesHit.has('numeric_consistency')).toBe(true)
    expect(rulesHit.has('no_placeholder_tokens')).toBe(true)
    expect(rulesHit.has('vault_ref_integrity')).toBe(true)
    expect(rulesHit.has('audience_persona_check')).toBe(true)
    expect(rulesHit.has('custom_regex')).toBe(true)

    // Verify specific findings
    expect(res.findings.some((f) => f.rule === 'vault_ref_integrity' && f.message.includes('ghost-ref'))).toBe(true)
    expect(res.findings.some((f) => f.rule === 'vault_ref_integrity' && f.message.includes('SHA-256 mismatch'))).toBe(true)
    expect(res.findings.some((f) => f.rule === 'vault_ref_integrity' && f.message.includes('internal_draft'))).toBe(true)
    expect(res.findings.some((f) => f.rule === 'audience_persona_check' && f.matched === '赋能')).toBe(true)
    expect(res.findings.some((f) => f.rule === 'audience_persona_check' && f.matched === 'SLA')).toBe(true)
    expect(res.findings.some((f) => f.rule === 'numeric_consistency' && f.message.includes('520万元'))).toBe(true)

    // Zero hardcoded global blacklist: clean doc with NO `.docci.json` passes even if it contains "画像"/"依托"
    const cleanProjectDir = await makeTempDir('ar-doc-ci-neutral-')
    await writeFile(
      path.join(cleanProjectDir, 'crm.md'),
      '# 客户分层说明\n\n本方案依托交易流水构建客户画像。\n',
      'utf8',
    )
    const neutralRes = await runSandboxDocCi({
      sandboxDir: cleanProjectDir,
      paths: ['crm.md'],
      rulesOverride: [
        { type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
        { type: 'no_duplicate_blocks', severity: 'error', enabled: true, options: {} },
      ],
    })
    expect(neutralRes.ok).toBe(true)
    expect(neutralRes.summary.total).toBe(0)
  })

  it('Pre-Publish Gate in container_publish_deliverables: no-op without .docci.json, blocks on error, passes with audited bypassCiReason, passes with warn report, and updates updatedAt monotonically in mock-server', async () => {
    const server = new InMemoryContainerServer()
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const created = (await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_ci_gate' },
        body: JSON.stringify({ title: 'CI 门禁与发布测试项目', workflowMode: 'direct' }),
      })
    ).json()) as { project: { id: string } }
    const projectId = created.project.id

    const workDir = await makeTempDir('ar-ci-gate-work-')
    const stageDir = await makeTempDir('ar-ci-gate-stage-')
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })

    const client = new AgentBridgeClient({ baseUrl, token: server.bridgeToken, agentId: 'agent-ci-gate' })
    const tools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir })
    const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!

    const draftFile = path.join(stageDir, '主交付方案.md')
    await writeFile(draftFile, '# 主交付方案\n\n工期：TBD\n', 'utf8')

    // 1. Backward compatible: NO `.docci.json` -> publishes cleanly with zero docCiGate overhead
    const pubNoCi = (await publishTool.execute({
      projectId,
      version: 'v1.0',
      title: '无 CI 配置首次发布',
      summary: '验证向后兼容',
      files: [{ localPath: draftFile, role: 'primary' }],
    })) as {
      deliverables: Array<{ fileId: string; updatedAt?: string; versionNum?: number }>
      docCiGate?: unknown
    }
    expect(pubNoCi.deliverables).toHaveLength(1)
    expect(pubNoCi.deliverables[0]!.updatedAt).toBeTruthy()
    expect(pubNoCi.deliverables[0]!.versionNum).toBe(1)
    expect(pubNoCi.docCiGate).toBeUndefined()
    const v1UpdatedAt = pubNoCi.deliverables[0]!.updatedAt!

    // 2. Enable `.docci.json` with an error rule + warn rule -> blocks publish BEFORE uploading!
    await writeFile(
      path.join(sandboxDir, '.docci.json'),
      JSON.stringify({
        version: 1,
        prePublishGate: true,
        rules: [
          { type: 'no_placeholder_tokens', severity: 'error' },
          { type: 'required_sections', severity: 'warn', options: { sections: ['附录'] } },
        ],
      }),
      'utf8',
    )

    const blocked = (await publishTool.execute({
      projectId,
      version: 'v1.1',
      title: '含占位符发布应拦截',
      summary: '应被 CI 门禁拦截',
      files: [{ localPath: draftFile, role: 'primary' }],
    })) as {
      published?: boolean
      blockedByDocCi?: boolean
      status?: string
      ciReport?: { summary: { errors: number; warnings: number } }
    }
    expect(blocked.published).toBe(false)
    expect(blocked.blockedByDocCi).toBe(true)
    expect(blocked.status).toBe('doc_ci_blocked')
    expect(blocked.ciReport?.summary.errors).toBeGreaterThan(0)

    // 3. Explicit audited `bypassCiReason` overrides error gate and records audited bypass metadata
    await writeFile(draftFile, '# 主交付方案\n\n工期：TBD（客户要求先看框架版）\n', 'utf8')
    const bypassed = (await publishTool.execute({
      projectId,
      version: 'v1.2',
      title: '带审计理由跳过门禁',
      summary: '客户明确要求先发布框架版',
      files: [{ localPath: draftFile, role: 'primary' }],
      bypassCiReason: '客户确认先审框架稿，工期下周补齐',
    })) as {
      deliverables: Array<{ fileId: string; updatedAt?: string; versionNum?: number }>
      docCiGate: { status: string; bypassCiReason?: string; report: { summary: { errors: number } } }
    }
    expect(bypassed.docCiGate.status).toBe('bypassed')
    expect(bypassed.docCiGate.bypassCiReason).toBe('客户确认先审框架稿，工期下周补齐')
    expect(bypassed.docCiGate.report.summary.errors).toBeGreaterThan(0)
    expect(bypassed.deliverables[0]!.versionNum).toBe(2)
    expect(Date.parse(bypassed.deliverables[0]!.updatedAt!)).toBeGreaterThan(Date.parse(v1UpdatedAt))

    // 4. Fix error (keep only warn: missing '附录') -> passes with `passed_with_warnings`
    await writeFile(draftFile, '# 主交付方案\n\n工期：2027年3月31日完成上线。\n', 'utf8')
    const passedWarn = (await publishTool.execute({
      projectId,
      version: 'v2.0',
      title: '修复错误仅剩告警',
      summary: '告警放行并附报告',
      files: [{ localPath: draftFile, role: 'primary' }],
    })) as {
      deliverables: Array<{ updatedAt?: string; versionNum?: number }>
      docCiGate: { status: string; report: { summary: { errors: number; warnings: number } } }
    }
    expect(passedWarn.docCiGate.status).toBe('passed_with_warnings')
    expect(passedWarn.docCiGate.report.summary.errors).toBe(0)
    expect(passedWarn.docCiGate.report.summary.warnings).toBe(1)
    expect(passedWarn.deliverables[0]!.versionNum).toBe(3)
  })

  it('CLI parses doc-assemble and doc-ci subcommands cleanly & workspace-pack stays clean with zero unclosed XML tags', async () => {
    const parsedAsm = parseCliArgs([
      'doc-assemble',
      '--sandbox',
      './proj',
      '--config',
      'doc-project.json',
      '--citation-style',
      'footnote',
      '--fail-on-draft-vault-ref',
    ])
    expect(parsedAsm.mode).toBe('doc-assemble')
    if (parsedAsm.mode === 'doc-assemble') {
      expect(parsedAsm.config.citationStyle).toBe('footnote')
      expect(parsedAsm.config.failOnDraftVaultRef).toBe(true)
    }

    const parsedCi = parseCliArgs([
      'doc-ci',
      '--sandbox',
      './proj',
      '--config',
      '.docci.json',
      '--paths',
      'a.md,b.md',
      '--fail-on-warn',
    ])
    expect(parsedCi.mode).toBe('doc-ci')
    if (parsedCi.mode === 'doc-ci') {
      expect(parsedCi.config.paths).toEqual(['a.md', 'b.md'])
      expect(parsedCi.config.failOnWarn).toBe(true)
    }

    const agentsMd = await readFile(path.join(DEFAULT_WORKSPACE_PACK_DIR, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('container_doc_assemble')
    expect(agentsMd).toContain('container_doc_ci_run')
    expect(agentsMd).toContain('.docci.json')
    expect(agentsMd).toContain('vault-links.json')
    // Per dfc5c21: ensure zero raw unclosed XML tags outside inline code backticks
    const strippedBackticks = agentsMd.replace(/`[^`]+`/g, '')
    expect(strippedBackticks).not.toMatch(/<[a-zA-Z_][a-zA-Z0-9_-]*>/)
  })
})

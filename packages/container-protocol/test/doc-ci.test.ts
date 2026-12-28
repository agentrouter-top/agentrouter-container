// Unit & Purity Tests for the Shared Document Engineering & 8-Rule Document CI Core
// (`@agentrouter-top/container-protocol/src/doc-ci/*`).
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  DocCiFileConfigSchema,
  DocCiRuleConfigSchema,
  DocProjectConfigSchema,
  DocProjectFileSchema,
  DocSourceEntrySchema,
  SafeDocRelPathSchema,
  VaultLinksFileSchema,
  buildDefaultDocCiConfig,
  evaluateDocCi,
  parseMarkdownAudiencePersonaCard,
  synthesizeLegacyDocCiRules,
  type DocCiVaultSnapshotInfo,
  type VaultLinkEntry,
} from '../src/index.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DOC_CI_SRC_DIR = path.resolve(__dirname, '..', 'src', 'doc-ci')

describe('Shared Document CI Protocol Core (@agentrouter-top/container-protocol)', () => {
  it('enforces 100% purity: zero node:* imports and every module cleanly under 500 lines', async () => {
    const entries = await readdir(DOC_CI_SRC_DIR)
    const tsFiles = entries.filter((f) => f.endsWith('.ts'))
    expect(tsFiles.length).toBeGreaterThanOrEqual(5)

    for (const file of tsFiles) {
      const src = await readFile(path.join(DOC_CI_SRC_DIR, file), 'utf8')
      const lines = src.split(/\r?\n/).length
      expect(lines, `${file} exceeds 500 lines (${lines})`).toBeLessThan(500)
      expect(src, `${file} must not import Node built-ins`).not.toMatch(/from\s+['"]node:/)
      expect(src, `${file} must not use require()`).not.toMatch(/\brequire\s*\(/)
    }
  })

  it('validates SafeDocRelPathSchema, JSON Schema compatibility, DocProjectFileSchema vs DocProjectConfigSchema, and legacy .doc-ci.json synthesis', () => {
    expect(SafeDocRelPathSchema.parse('chapters/01-intro.md')).toBe('chapters/01-intro.md')
    expect(() => SafeDocRelPathSchema.parse('../secrets/env.txt')).toThrow()
    expect(() => SafeDocRelPathSchema.parse('/etc/passwd')).toThrow()
    expect(() => SafeDocRelPathSchema.parse('C:\\Windows\\win.ini')).toThrow()
    expect(() => SafeDocRelPathSchema.parse('./a.md')).toThrow()

    // MCP tool input schemas MUST compile cleanly with Zod v4 z.toJSONSchema (zero .transform() inside MCP schemas)
    expect(z.toJSONSchema(DocSourceEntrySchema, { target: 'draft-2020-12' })).toBeTruthy()
    expect(z.toJSONSchema(DocCiRuleConfigSchema, { target: 'draft-2020-12' })).toBeTruthy()

    // DocProjectFileSchema allows optional sources; DocProjectConfigSchema requires min 1 source
    const noSources = DocProjectFileSchema.parse({ version: 1, title: '仅受众画像项目' })
    expect(noSources.sources).toBeUndefined()
    expect(() => DocProjectConfigSchema.parse({ version: 1, title: '缺源配置' })).toThrow()
    expect(
      DocProjectConfigSchema.parse({
        version: 1,
        sources: [{ path: 'chapters/ch1.md' }],
      }).sources,
    ).toHaveLength(1)

    const legacyCfg = DocCiFileConfigSchema.parse({
      version: 1,
      forbiddenTerms: ['赋能'],
      allowedTerms: ['画像'],
      glossary: [{ canonical: '统一业务平台', forbidden_variants: ['老旧平台'] }],
      maxAdjacentOverlap: 0.8,
    })
    const synth = synthesizeLegacyDocCiRules(legacyCfg)
    expect(synth).toHaveLength(2)
    expect(synth[0]?.type).toBe('terminology_consistency')
    expect(synth[1]?.type).toBe('no_duplicate_blocks')

    const defaults = buildDefaultDocCiConfig()
    expect(defaults.rules?.length).toBeGreaterThanOrEqual(3)
  })

  it('parses Markdown Audience Persona cards accurately', () => {
    const md = [
      '# 目标群体洞悉卡',
      '- 目标群体: 国企信息化评审委员会',
      '- 评审人: 技术组长, 财务总监',
      '- 语气: 务实克制、数据驱动',
      '- 禁用词: 赋能, 生态闭环',
      '- 核心关键词: SLA, 灾备',
      '## 评审标准',
      '- 预算口径前后一致',
      '## 红线',
      '- 严禁引用未发布草稿',
    ].join('\n')

    const card = parseMarkdownAudiencePersonaCard(md)
    expect(card.targetAudience).toBe('国企信息化评审委员会')
    expect(card.evaluators).toEqual(['技术组长', '财务总监'])
    expect(card.tone).toBe('务实克制、数据驱动')
    expect(card.forbiddenTerms).toEqual(['赋能', '生态闭环'])
    expect(card.requiredFocusKeywords).toEqual(['SLA', '灾备'])
    expect(card.decisionCriteria).toEqual(['预算口径前后一致'])
    expect(card.redLines).toEqual(['严禁引用未发布草稿'])
  })

  it('evaluates all 8 composable rules identically in both en (bridge) and zh (runtime) locales', () => {
    const repeatedPara =
      '本方案基于双活核心交换架构与零信任边界隔离策略实现全园区高可用网络接入服务与统一安全审计管理。'

    const docContent = [
      '# 一、执行摘要',
      '',
      repeatedPara,
      '',
      '本方案预算上限：520万元，沿用老园区网历史表述并全面赋能客户业务。',
      '引用 ref://vault/tampered-ref、ref://vault/unsafe-ref、ref://vault/draft-ref 与 ref://vault/ghost-ref（TODO 补齐）。',
      '此处包含内部草稿水印。',
      '',
      '```md',
      '# Fenced code block must be ignored',
      'TODO ref://vault/ignored-ghost 老园区网 赋能 内部草稿水印',
      '```',
      '',
      '## 二、重复段落',
      '',
      repeatedPara,
    ].join('\n')

    const vaultFile = VaultLinksFileSchema.parse({
      version: 1,
      links: [
        {
          id: 'tampered-ref',
          title: '安全规范',
          authority: 'official_issued',
          readOnly: true,
          sha256: 'a'.repeat(64),
          localSnapshotPath: 'refs/sec.md',
        },
        {
          id: 'unsafe-ref',
          title: '越界快照',
          authority: 'official_issued',
          readOnly: true,
          localSnapshotPath: 'refs/symlink.md',
        },
        {
          id: 'draft-ref',
          title: '内部测算草稿',
          authority: 'internal_draft',
          readOnly: false,
        },
      ],
    })
    const vaultById = new Map<string, VaultLinkEntry>(vaultFile.links.map((l) => [l.id, l]))
    const vaultSnapshotInfo = new Map<string, DocCiVaultSnapshotInfo>([
      ['tampered-ref', { exists: true, sha256: 'b'.repeat(64) }],
      ['unsafe-ref', { exists: false, sha256: null, unsafe: true }],
    ])

    const config = DocCiFileConfigSchema.parse({
      version: 1,
      rules: [
        { id: 'dup', type: 'no_duplicate_blocks', severity: 'error', options: { minChars: 30, similarityThreshold: 0.85 } },
        { id: 'sec', type: 'required_sections', severity: 'error', options: { sections: ['执行摘要', '风险与应急预案'] } },
        {
          id: 'term',
          type: 'terminology_consistency',
          severity: 'warn',
          options: { terms: [{ canonical: '智慧园区网', forbiddenVariants: ['老园区网'] }] },
        },
        { id: 'num', type: 'numeric_consistency', severity: 'error', options: { facts: { 预算上限: '480万元' } } },
        { id: 'ph', type: 'no_placeholder_tokens', severity: 'error', options: {} },
        {
          id: 'vault',
          type: 'vault_ref_integrity',
          severity: 'error',
          options: { forbidDraftCitation: true, verifyLocalSnapshot: true },
        },
        {
          id: 'persona',
          type: 'audience_persona_check',
          severity: 'warn',
          options: { requirePersonaCard: true, requireRedLines: true, personaPath: 'custom/persona.md' },
        },
        {
          id: 'regex',
          type: 'custom_regex',
          severity: 'error',
          options: { pattern: '内部草稿水印', mode: 'forbid' },
        },
      ],
    })

    const personaByPath = new Map([
      [
        'custom/persona.md',
        {
          source: 'custom/persona.md',
          card: {
            name: '国企评审委员会',
            targetAudience: '信息化评审专家',
            evaluators: ['技术专家'],
            redLines: ['严禁未核实数据'],
            forbiddenTerms: ['赋能'],
            requiredFocusKeywords: ['SLA'],
          },
        },
      ],
    ])

    const baseInput = {
      configLoaded: true,
      configPath: '.docci.json',
      config,
      vaultLinksLoaded: true,
      vaultById,
      vaultSnapshotInfo,
      personaByPath,
      documents: [{ label: 'deliverables/proposal.md', fileId: 'fil_123', content: docContent }],
    }

    const enRes = evaluateDocCi({ ...baseInput, locale: 'en' })
    const zhRes = evaluateDocCi({ ...baseInput, locale: 'zh' })

    expect(enRes.ok).toBe(false)
    expect(zhRes.ok).toBe(false)
    expect(enRes.rulesExecuted).toEqual(zhRes.rulesExecuted)
    expect(enRes.rulesExecuted).toHaveLength(8)
    expect(enRes.summary).toEqual(zhRes.summary)
    expect(enRes.findings.map((f) => `${f.rule}:${f.line}:${f.matched ?? ''}`)).toEqual(
      zhRes.findings.map((f) => `${f.rule}:${f.line}:${f.matched ?? ''}`),
    )

    // Verify all 8 rules fired
    const hitRules = new Set(enRes.findings.map((f) => f.rule))
    expect(hitRules.size).toBe(8)

    // Verify fenced code block was skipped
    expect(enRes.findings.some((f) => f.matched?.includes('ignored-ghost'))).toBe(false)

    // Verify en vs zh formatting & fileId/suggestion contracts
    expect(enRes.findings.some((f) => f.message.includes('SHA-256 mismatch'))).toBe(true)
    expect(enRes.findings.some((f) => f.message.includes('unsafe symlink'))).toBe(true)
    expect(enRes.findings.every((f) => f.suggestion === undefined)).toBe(true)

    expect(zhRes.findings.every((f) => f.fileId === 'fil_123')).toBe(true)
    expect(zhRes.findings.every((f) => typeof f.suggestion === 'string' && f.suggestion.length > 5)).toBe(true)
  })

  it('handles missingTargets, skippedTargets, and failOnWarn accurately', () => {
    const res = evaluateDocCi({
      configLoaded: true,
      configPath: '.docci.json',
      config: { version: 1, rules: [{ type: 'required_sections', severity: 'warn', enabled: true, options: { sections: ['附录'] } }] },
      failOnWarn: true,
      locale: 'zh',
      documents: [{ label: 'a.md', fileId: 'fil_a', content: '# 正文\n' }],
      missingTargets: ['missing.md'],
      skippedTargets: [{ label: 'huge.md', bytes: 3_000_000, maxBytes: 2_097_152 }],
    })

    expect(res.ok).toBe(false)
    expect(res.blocked).toBe(true)
    expect(res.summary.errors).toBe(1)
    expect(res.summary.warnings).toBe(2)
    expect(res.findings.some((f) => f.rule === 'file-not-found' && f.file === 'missing.md')).toBe(true)
    expect(res.findings.some((f) => f.rule === 'file-skipped' && f.file === 'huge.md')).toBe(true)

    // Warning-only with failOnWarn=true -> ok=false, blocked=false
    const warnOnly = evaluateDocCi({
      configLoaded: true,
      configPath: '.docci.json',
      config: { version: 1, rules: [{ type: 'required_sections', severity: 'warn', enabled: true, options: { sections: ['附录'] } }] },
      failOnWarn: true,
      documents: [{ label: 'a.md', content: '# 正文\n' }],
    })
    expect(warnOnly.ok).toBe(false)
    expect(warnOnly.blocked).toBe(false)
    expect(warnOnly.summary.errors).toBe(0)
    expect(warnOnly.summary.warnings).toBe(1)
  })
})

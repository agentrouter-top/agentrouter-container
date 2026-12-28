// Deterministic 0-Token Document CI Rule Engine for XuZhang Studio Runtime.
// Works directly over in-memory project sandbox files (compatible with both LocalDisk and S3/COS/OSS/R2 storage)
// while maintaining 100% behavioral & schema parity with PR #135 (`packages/agent-bridge/src/doc-ci.ts`).
import { createHash } from 'node:crypto'
import {
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocCiRuleConfig,
  type GovernanceDocCiFinding,
  type GovernanceDocCiRunResult,
  type VaultLinkEntry,
} from './doc-governance-types.ts'
import {
  parseMarkdownAudiencePersonaCard,
  runAudiencePersonaCheck,
  runCustomRegex,
  runVaultRefIntegrity,
  VAULT_REF_URI_RE,
  type PolicyCiDocument,
  type PolicySnapshotInfo,
} from './doc-governance-rules-policy.ts'

export { parseMarkdownAudiencePersonaCard, VAULT_REF_URI_RE }
export type InMemoryCiDocument = PolicyCiDocument
export type InMemorySnapshotInfo = PolicySnapshotInfo

const FENCE_RE = /^\s*(```|~~~)/
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
const DEFAULT_PLACEHOLDER_RE =
  /(?:\{\{[^}\r\n]{1,80}\}\}|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|\[待补充\]|【待补充】|\[TBD\])/g
const NORM_KEEP_RE = /[\u4e00-\u9fffA-Za-z0-9]+/g
const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
const NUMERIC_ASSERTION_RE =
  /([\u4e00-\u9fffA-Za-z][A-Za-z0-9_\-\u4e00-\u9fff]{1,24})\s*[:：=为是]\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万元|亿元|元|%|个|台|套|项|天|小时|ms|s|GB|TB|MB|Mbps|Gbps|年|月|人)?)/g

export interface RunInMemoryDocCiInput {
  configLoaded: boolean
  configPath: string | null
  config: DocCiFileConfig
  rulesOverride?: readonly DocCiRuleConfig[]
  failOnWarn?: boolean
  projectFacts?: Record<string, string | number | boolean>
  audiencePersona?: Partial<AudiencePersonaCard> | null
  audiencePersonaSource?: string | null
  vaultLinksLoaded: boolean
  vaultById: ReadonlyMap<string, VaultLinkEntry>
  vaultSnapshotInfo?: ReadonlyMap<string, InMemorySnapshotInfo>
  documents: readonly InMemoryCiDocument[]
  missingTargets?: readonly string[]
  skippedTargets?: ReadonlyArray<{ label: string; bytes: number; maxBytes: number }>
}

function makeSnippet(text: string, maxLen = 96): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

function normalizeBlockText(text: string): string {
  const matches = text.replace(MD_LINK_RE, '$1').match(NORM_KEEP_RE)
  return matches ? matches.join('').toLowerCase() : ''
}

function charNgrams(norm: string, n: number): Set<string> {
  const out = new Set<string>()
  for (let i = 0; i <= norm.length - n; i += 1) {
    out.add(norm.slice(i, i + n))
  }
  return out
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) if (b.has(item)) inter += 1
  return inter / (a.size + b.size - inter)
}

function normalizeNumericValue(raw: string): string {
  return raw.replace(/,/g, '').replace(/\s+/g, '').trim()
}

export function synthesizeLegacyDocCiRules(cfg: DocCiFileConfig): DocCiRuleConfig[] {
  const rules: DocCiRuleConfig[] = []
  const hasLegacyTerminology = Boolean(cfg.forbiddenTerms?.length) || Boolean(cfg.glossary?.length)
  if (hasLegacyTerminology) {
    const terms = (cfg.glossary ?? []).map((item) =>
      typeof item === 'string'
        ? { canonical: item }
        : {
            canonical: item.canonical,
            aliases: item.aliases,
            forbiddenVariants: item.forbiddenVariants ?? item.forbidden_variants,
          },
    )
    rules.push({
      id: 'legacy-terminology',
      type: 'terminology_consistency',
      severity: 'error',
      enabled: true,
      options: {
        terms,
        forbiddenTerms: cfg.forbiddenTerms ?? [],
        allowedTerms: cfg.allowedTerms ?? [],
      },
    })
  }
  if (cfg.maxAdjacentOverlap !== undefined) {
    rules.push({
      id: 'legacy-duplicate-blocks',
      type: 'no_duplicate_blocks',
      severity: 'warn',
      enabled: true,
      options: { similarityThreshold: cfg.maxAdjacentOverlap },
    })
  }
  return rules
}

interface ExtractedBlock {
  file: string
  fileId: string | null
  line: number
  text: string
  norm: string
  hash: string
  ngrams: Set<string>
}

function extractParagraphBlocks(
  file: InMemoryCiDocument,
  minChars: number,
  ngramSize: number,
): ExtractedBlock[] {
  const blocks: ExtractedBlock[] = []
  let inFence = false
  let curLines: Array<{ line: number; text: string }> = []

  const pushBlock = (line: number, text: string) => {
    const norm = normalizeBlockText(text)
    if (norm.length >= minChars) {
      blocks.push({
        file: file.label,
        fileId: file.fileId,
        line,
        text,
        norm,
        hash: createHash('sha256').update(norm).digest('hex'),
        ngrams: charNgrams(norm, ngramSize),
      })
    }
  }

  const flush = () => {
    if (curLines.length === 0) return
    if (curLines.length === 1) {
      pushBlock(curLines[0]!.line, curLines[0]!.text)
    } else {
      const fullText = curLines.map((l) => l.text).join(' ').trim()
      const lineBlocks = curLines.filter((l) => normalizeBlockText(l.text).length >= minChars)
      if (lineBlocks.length === curLines.length) {
        for (const item of curLines) pushBlock(item.line, item.text)
      } else {
        pushBlock(curLines[0]!.line, fullText)
        for (const item of lineBlocks) pushBlock(item.line, item.text)
      }
    }
    curLines = []
  }

  for (let i = 0; i < file.lines.length; i += 1) {
    const lineNo = i + 1
    const raw = file.lines[i]!
    if (FENCE_RE.test(raw)) {
      flush()
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const trimmed = raw.trim()
    if (!trimmed || HEADING_RE.test(raw) || /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(raw)) {
      flush()
      continue
    }
    curLines.push({ line: lineNo, text: trimmed })
  }
  flush()
  return blocks
}

function runNoDuplicateBlocks(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly InMemoryCiDocument[],
  findings: GovernanceDocCiFinding[],
): void {
  const minChars =
    typeof options.minChars === 'number' && options.minChars >= 10
      ? Math.floor(options.minChars)
      : 40
  const ngramSize =
    typeof options.ngramSize === 'number' && options.ngramSize >= 2 && options.ngramSize <= 6
      ? Math.floor(options.ngramSize)
      : 3
  const threshold =
    typeof options.similarityThreshold === 'number' &&
    options.similarityThreshold > 0 &&
    options.similarityThreshold <= 1
      ? options.similarityThreshold
      : 0.85
  const crossFile = options.crossFile !== false

  const allBlocks: ExtractedBlock[] = []
  for (const f of files) {
    allBlocks.push(...extractParagraphBlocks(f, minChars, ngramSize))
  }

  const seenExact = new Map<string, ExtractedBlock>()
  const acceptedBlocks: ExtractedBlock[] = []

  for (const block of allBlocks) {
    const exactMatch = seenExact.get(block.hash)
    if (exactMatch && (crossFile || exactMatch.file === block.file)) {
      findings.push({
        ruleId,
        rule: 'no_duplicate_blocks',
        severity,
        file: block.file,
        fileId: block.fileId,
        line: block.line,
        relatedFile: exactMatch.file,
        relatedLine: exactMatch.line,
        similarity: 1,
        message: `检测到完全重复段落（与 ${exactMatch.file}:${exactMatch.line} 重复）`,
        suggestion: `删除冗余重复段落，或改写为对 ${exactMatch.file}:${exactMatch.line} 的交叉引用。`,
        snippet: makeSnippet(block.text),
      })
      continue
    }
    seenExact.set(block.hash, block)

    if (threshold < 1) {
      let bestMatch: ExtractedBlock | null = null
      let bestSim = 0
      for (const prev of acceptedBlocks) {
        if (!crossFile && prev.file !== block.file) continue
        const lenRatio =
          Math.min(prev.norm.length, block.norm.length) /
          Math.max(prev.norm.length, block.norm.length)
        if (lenRatio < threshold * 0.6) continue
        const sim = jaccard(prev.ngrams, block.ngrams)
        if (sim >= threshold && sim > bestSim) {
          bestSim = sim
          bestMatch = prev
        }
      }
      if (bestMatch) {
        findings.push({
          ruleId,
          rule: 'no_duplicate_blocks',
          severity,
          file: block.file,
          fileId: block.fileId,
          line: block.line,
          relatedFile: bestMatch.file,
          relatedLine: bestMatch.line,
          similarity: Number(bestSim.toFixed(3)),
          message: `检测到高度相似段落（与 ${bestMatch.file}:${bestMatch.line} 相似度 ${(bestSim * 100).toFixed(0)}%）`,
          suggestion: `核对并精简与 ${bestMatch.file}:${bestMatch.line} 重叠的论述，保留单一事实来源。`,
          snippet: makeSnippet(block.text),
        })
        continue
      }
    }
    acceptedBlocks.push(block)
  }
}

function runRequiredSections(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly InMemoryCiDocument[],
  findings: GovernanceDocCiFinding[],
): void {
  const sections = Array.isArray(options.sections)
    ? options.sections.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : []
  if (sections.length === 0) return

  const matchMode =
    options.matchMode === 'exact' || options.matchMode === 'regex' ? options.matchMode : 'contains'
  const scope = options.scope === 'each' ? 'each' : 'any'

  const extractHeadings = (f: InMemoryCiDocument): string[] => {
    const out: string[] = []
    let inFence = false
    for (const line of f.lines) {
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const m = HEADING_RE.exec(line)
      if (m?.[2]) out.push(m[2].trim())
    }
    return out
  }

  const matchesHeading = (heading: string, expected: string): boolean => {
    if (matchMode === 'exact') return heading.toLowerCase() === expected.toLowerCase()
    if (matchMode === 'regex') {
      try {
        return new RegExp(expected, 'i').test(heading)
      } catch {
        return false
      }
    }
    return heading.toLowerCase().includes(expected.toLowerCase())
  }

  if (scope === 'each') {
    for (const f of files) {
      const headings = extractHeadings(f)
      for (const req of sections) {
        if (!headings.some((h) => matchesHeading(h, req))) {
          findings.push({
            ruleId,
            rule: 'required_sections',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: 1,
            matched: req,
            message: `缺少必备章节标题：「${req}」`,
            suggestion: `请在 ${f.label} 中补充包含「${req}」的 Markdown 标题章节。`,
          })
        }
      }
    }
  } else {
    const allHeadings = files.flatMap(extractHeadings)
    const anchor = files[0]
    for (const req of sections) {
      if (!allHeadings.some((h) => matchesHeading(h, req))) {
        findings.push({
          ruleId,
          rule: 'required_sections',
          severity,
          file: anchor?.label ?? '(项目)',
          fileId: anchor?.fileId ?? null,
          line: 1,
          matched: req,
          message: `已检查交付文档中缺少必备章节：「${req}」`,
          suggestion: `请在主交付文档中补充「${req}」章节，或在 CI 规则中调整必备章节清单。`,
        })
      }
    }
  }
}

function runTerminologyConsistency(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly InMemoryCiDocument[],
  findings: GovernanceDocCiFinding[],
): void {
  const allowedSet = new Set(
    (Array.isArray(options.allowedTerms) ? options.allowedTerms : [])
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim()),
  )
  const forbiddenTerms = (Array.isArray(options.forbiddenTerms) ? options.forbiddenTerms : [])
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.trim())
    .filter((x) => !allowedSet.has(x))

  const enforceCanonical = Boolean(options.enforceCanonical)
  const forbiddenVariants: Array<{ variant: string; canonical: string }> = []
  const aliasChecks: Array<{ alias: string; canonical: string }> = []

  if (Array.isArray(options.terms)) {
    for (const raw of options.terms) {
      if (!raw || typeof raw !== 'object') continue
      const rec = raw as Record<string, unknown>
      const canonical = typeof rec.canonical === 'string' ? rec.canonical.trim() : ''
      if (!canonical) continue
      const fvs = Array.isArray(rec.forbiddenVariants ?? rec.forbidden_variants)
        ? ((rec.forbiddenVariants ?? rec.forbidden_variants) as unknown[])
        : []
      for (const v of fvs) {
        if (typeof v === 'string' && v.trim() && !allowedSet.has(v.trim())) {
          forbiddenVariants.push({ variant: v.trim(), canonical })
        }
      }
      if (enforceCanonical && Array.isArray(rec.aliases)) {
        for (const a of rec.aliases) {
          if (typeof a === 'string' && a.trim() && a.trim() !== canonical && !allowedSet.has(a.trim())) {
            aliasChecks.push({ alias: a.trim(), canonical })
          }
        }
      }
    }
  }

  for (const f of files) {
    let inFence = false
    for (let i = 0; i < f.lines.length; i += 1) {
      const lineNo = i + 1
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue

      for (const term of forbiddenTerms) {
        if (line.includes(term)) {
          findings.push({
            ruleId,
            rule: 'terminology_consistency',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: term,
            message: `命中项目禁用词：「${term}」`,
            suggestion: `替换或删除「${term}」以符合项目术语规范；若属正当专业词，可加入允许词白名单。`,
            snippet: makeSnippet(line),
          })
        }
      }
      for (const { variant, canonical } of forbiddenVariants) {
        if (line.includes(variant)) {
          findings.push({
            ruleId,
            rule: 'terminology_consistency',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: variant,
            message: `检测到非标准术语变体「${variant}」，建议统一为「${canonical}」`,
            suggestion: `将「${variant}」替换为规范术语「${canonical}」。`,
            snippet: makeSnippet(line),
          })
        }
      }
      for (const { alias, canonical } of aliasChecks) {
        if (line.includes(alias)) {
          findings.push({
            ruleId,
            rule: 'terminology_consistency',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: alias,
            message: `使用了别名「${alias}」，建议统一为规范术语「${canonical}」`,
            suggestion: `统一替换为「${canonical}」以保持全文术语一致。`,
            snippet: makeSnippet(line),
          })
        }
      }
    }
  }
}

function runNumericConsistency(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  projectFacts: Record<string, string | number | boolean>,
  files: readonly InMemoryCiDocument[],
  findings: GovernanceDocCiFinding[],
): void {
  const canonicalFacts = new Map<string, string>()
  for (const [k, v] of Object.entries(projectFacts)) {
    const valStr = String(v).trim()
    if (/\d/.test(valStr)) canonicalFacts.set(k.trim(), valStr)
  }
  if (options.facts && typeof options.facts === 'object' && !Array.isArray(options.facts)) {
    for (const [k, v] of Object.entries(options.facts as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number') {
        canonicalFacts.set(k.trim(), String(v).trim())
      }
    }
  }

  const autoDetect = options.autoDetectContradictions !== false
  const trackedMetrics = Array.isArray(options.metrics)
    ? new Set(
        options.metrics
          .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          .map((m) => m.trim()),
      )
    : null

  const seenMetricValues = new Map<
    string,
    { rawValue: string; normValue: string; file: string; line: number }
  >()

  for (const f of files) {
    let inFence = false
    for (let i = 0; i < f.lines.length; i += 1) {
      const lineNo = i + 1
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue

      for (const m of line.matchAll(NUMERIC_ASSERTION_RE)) {
        const label = (m[1] ?? '').trim()
        const rawVal = (m[2] ?? '').trim()
        if (!label || !rawVal) continue
        const normVal = normalizeNumericValue(rawVal)

        let matchedFactKey = label
        let expected = canonicalFacts.get(label)
        if (expected === undefined) {
          for (const [k, v] of canonicalFacts) {
            if (label.endsWith(k)) {
              matchedFactKey = k
              expected = v
              break
            }
          }
        }

        if (expected !== undefined) {
          const normExpected = normalizeNumericValue(expected)
          if (normVal !== normExpected) {
            findings.push({
              ruleId,
              rule: 'numeric_consistency',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: lineNo,
              matched: `${matchedFactKey}: ${rawVal}`,
              message: `指标「${matchedFactKey}」写作「${rawVal}」，与项目基准事实「${expected}」冲突`,
              suggestion: `请核对并将「${matchedFactKey}」统一修正为基准值「${expected}」。`,
              snippet: makeSnippet(line),
            })
          }
          continue
        }

        if (!autoDetect) continue
        if (trackedMetrics && !trackedMetrics.has(label)) continue

        const prior = seenMetricValues.get(label)
        if (!prior) {
          seenMetricValues.set(label, { rawValue: rawVal, normValue: normVal, file: f.label, line: lineNo })
        } else if (prior.normValue !== normVal) {
          findings.push({
            ruleId,
            rule: 'numeric_consistency',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            relatedFile: prior.file,
            relatedLine: prior.line,
            matched: `${label}: ${rawVal}`,
            message: `指标「${label}」前后数值不一致：「${rawVal}」与 ${prior.file}:${prior.line} 中的「${prior.rawValue}」冲突`,
            suggestion: `请确认「${label}」的唯一口径，并同步修正两处数值。`,
            snippet: makeSnippet(line),
          })
        }
      }
    }
  }
}

function runNoPlaceholderTokens(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly InMemoryCiDocument[],
  findings: GovernanceDocCiFinding[],
): void {
  const customTokens = Array.isArray(options.tokens)
    ? options.tokens.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : []
  const ignorePatterns: RegExp[] = []
  if (Array.isArray(options.ignorePatterns)) {
    for (const raw of options.ignorePatterns) {
      if (typeof raw === 'string' && raw.trim()) {
        try {
          ignorePatterns.push(new RegExp(raw))
        } catch {
          // ignore invalid optional pattern
        }
      }
    }
  }

  for (const f of files) {
    let inFence = false
    for (let i = 0; i < f.lines.length; i += 1) {
      const lineNo = i + 1
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue

      for (const m of line.matchAll(DEFAULT_PLACEHOLDER_RE)) {
        const token = m[0]
        if (ignorePatterns.some((re) => re.test(token))) continue
        findings.push({
          ruleId,
          rule: 'no_placeholder_tokens',
          severity,
          file: f.label,
          fileId: f.fileId,
          line: lineNo,
          matched: token,
          message: `检测到未替换占位符：「${token}」`,
          suggestion: `请补齐具体业务内容并移除「${token}」后再交付。`,
          snippet: makeSnippet(line),
        })
      }

      for (const tok of customTokens) {
        if (line.includes(tok) && !ignorePatterns.some((re) => re.test(tok))) {
          findings.push({
            ruleId,
            rule: 'no_placeholder_tokens',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: tok,
            message: `检测到自定义占位符：「${tok}」`,
            suggestion: `请补齐「${tok}」对应的真实数据或文字说明。`,
            snippet: makeSnippet(line),
          })
        }
      }
    }
  }
}

export function runInMemoryDocCi(input: RunInMemoryDocCiInput): GovernanceDocCiRunResult {
  const startedAt = Date.now()
  const explicitRules = input.config.rules ?? []
  const effectiveRules: DocCiRuleConfig[] =
    input.rulesOverride && input.rulesOverride.length > 0
      ? [...input.rulesOverride]
      : explicitRules.length > 0
        ? explicitRules
        : synthesizeLegacyDocCiRules(input.config)

  const findings: GovernanceDocCiFinding[] = []

  for (const missing of input.missingTargets ?? []) {
    findings.push({
      ruleId: 'target-resolution',
      rule: 'file-not-found',
      severity: 'error',
      file: missing,
      fileId: null,
      line: 1,
      message: `配置的目标文档不存在：${missing}`,
      suggestion: '请检查 .docci.json 中的目标文档路径，或留空以自动检查项目内全部交付文档。',
    })
  }

  for (const skipped of input.skippedTargets ?? []) {
    findings.push({
      ruleId: 'target-resolution',
      rule: 'file-skipped',
      severity: 'warn',
      file: skipped.label,
      fileId: null,
      line: 1,
      message: `已跳过超大文本文件（${skipped.bytes} 字节 > ${skipped.maxBytes} 字节上限）`,
      suggestion: '建议拆分过长的单文档以便模块化维护与质检。',
    })
  }

  const rulesExecuted: string[] = []
  const snapshotMap = input.vaultSnapshotInfo ?? new Map<string, InMemorySnapshotInfo>()

  for (let idx = 0; idx < effectiveRules.length; idx += 1) {
    const rule = effectiveRules[idx]!
    if (!rule.enabled || rule.severity === 'off') continue
    const ruleId = rule.id ?? `${rule.type}#${idx + 1}`
    rulesExecuted.push(ruleId)
    const sev: 'error' | 'warn' = rule.severity === 'warn' ? 'warn' : 'error'

    switch (rule.type) {
      case 'no_duplicate_blocks':
        runNoDuplicateBlocks(ruleId, sev, rule.options, input.documents, findings)
        break
      case 'required_sections':
        runRequiredSections(ruleId, sev, rule.options, input.documents, findings)
        break
      case 'terminology_consistency':
        runTerminologyConsistency(ruleId, sev, rule.options, input.documents, findings)
        break
      case 'numeric_consistency':
        runNumericConsistency(ruleId, sev, rule.options, input.projectFacts ?? {}, input.documents, findings)
        break
      case 'no_placeholder_tokens':
        runNoPlaceholderTokens(ruleId, sev, rule.options, input.documents, findings)
        break
      case 'vault_ref_integrity':
        runVaultRefIntegrity(
          ruleId,
          sev,
          rule.options,
          input.vaultById,
          input.vaultLinksLoaded,
          snapshotMap,
          input.documents,
          findings,
        )
        break
      case 'audience_persona_check':
        runAudiencePersonaCheck(
          ruleId,
          sev,
          rule.options,
          input.audiencePersona ?? null,
          input.audiencePersonaSource ?? null,
          input.documents,
          findings,
        )
        break
      case 'custom_regex':
        runCustomRegex(ruleId, sev, rule.options, input.documents, findings)
        break
    }
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length
  const warnCount = findings.filter((f) => f.severity === 'warn').length
  const failOnWarn = Boolean(input.failOnWarn)
  const ok = errorCount === 0 && (!failOnWarn || warnCount === 0)

  return {
    passed: ok,
    ok,
    blocked: errorCount > 0,
    failOnWarn,
    configLoaded: input.configLoaded,
    configPath: input.configPath,
    errorCount,
    warnCount,
    summary: {
      errors: errorCount,
      warnings: warnCount,
      total: findings.length,
    },
    filesChecked: input.documents.map((d) => d.label),
    rulesExecuted,
    findings,
    durationMs: Date.now() - startedAt,
    ranAt: new Date().toISOString(),
  }
}

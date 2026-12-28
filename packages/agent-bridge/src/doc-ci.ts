// Layer 4: Declarative Project-Level Document CI Engine (`.docci.json`, backward-compatible with `.doc-ci.json`).
// Zero heavy global platform blacklists: every rule is opt-in, composable, project-customizable,
// deterministic (0 LLM tokens), and safe for use both via `container_doc_ci_run` / CLI `doc-ci`
// AND as the pre-publish gate in `container_publish_deliverables`.
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  AudiencePersonaCardSchema,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  DocCiFileConfigSchema,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocCiFinding,
  type DocCiResult,
  type DocCiRuleConfig,
  type VaultLinkEntry,
} from './doc-engineering-types.ts'
import {
  VAULT_REF_URI_RE,
  loadDocProjectConfig,
  loadVaultLinks,
  resolveSafeSandboxFile,
} from './doc-assembler.ts'
import { isPathSafelyInsideRoot } from './path-safety.ts'

const FENCE_RE = /^\s*(```|~~~)/
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
const DEFAULT_PLACEHOLDER_RE =
  /(?:\{\{[^}\r\n]{1,80}\}\}|(?<![A-Za-z0-9_])(?:TODO|TBD|FIXME|XXX)(?![A-Za-z0-9_])|\[待补充\]|【待补充】|\[TBD\])/g
const NORM_KEEP_RE = /[\u4e00-\u9fffA-Za-z0-9]+/g
const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
const NUMERIC_ASSERTION_RE =
  /([\u4e00-\u9fffA-Za-z][A-Za-z0-9_\-\u4e00-\u9fff]{1,24})\s*[:：=为是]\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万元|亿元|元|%|个|台|套|项|天|小时|ms|s|GB|TB|MB|Mbps|Gbps|年|月|人)?)/g

const CHECKABLE_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])
const MAX_CI_FILES = 200
const MAX_CI_FILE_BYTES = 2 * 1024 * 1024

interface LoadedTargetFile {
  label: string
  content: string
  lines: string[]
}

export interface LoadedDocCiConfig {
  configPath: string
  isPrimaryDocci: boolean
  config: DocCiFileConfig
  effectiveRules: DocCiRuleConfig[]
  prePublishGateEnabled: boolean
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

function synthesizeLegacyRules(cfg: DocCiFileConfig): DocCiRuleConfig[] {
  const rules: DocCiRuleConfig[] = []
  const hasLegacyTerminology =
    Boolean(cfg.forbiddenTerms?.length) || Boolean(cfg.glossary?.length)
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
      options: {
        similarityThreshold: cfg.maxAdjacentOverlap,
      },
    })
  }
  return rules
}

/**
 * Load optional project CI config:
 *   1. Explicit `configPath` if provided (throws if missing).
 *   2. `<sandboxDir>/.docci.json` (primary Layer 4 config; prePublishGate defaults to `true`).
 *   3. `<sandboxDir>/.doc-ci.json` (PR #129 legacy config; prePublishGate defaults to `true` only if
 *      explicitly enabled or if declarative `rules[]` are present).
 */
export async function loadDocCiConfig(
  sandboxDir: string,
  explicitConfigPath?: string,
): Promise<LoadedDocCiConfig | null> {
  const root = path.resolve(sandboxDir)
  const candidates = explicitConfigPath
    ? [{ rel: explicitConfigPath, primary: true, required: true }]
    : [
        { rel: DOC_CI_PRIMARY_FILENAME, primary: true, required: false },
        { rel: DOC_CI_LEGACY_FILENAME, primary: false, required: false },
      ]

  for (const cand of candidates) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(root, cand.rel)
    let st
    try {
      st = await lstat(absPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (cand.required) throw new Error(`Document CI config not found: ${cleanRel}`)
        continue
      }
      throw err
    }
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
      throw new Error(`Refusing unsafe CI config outside sandbox: ${cleanRel}`)
    }
    const raw = JSON.parse(await readFile(absPath, 'utf8')) as unknown
    const parsed = DocCiFileConfigSchema.parse(raw)
    const explicitRules = parsed.rules ?? []
    const effectiveRules =
      explicitRules.length > 0 ? explicitRules : synthesizeLegacyRules(parsed)

    const prePublishGateEnabled =
      parsed.prePublishGate !== undefined
        ? parsed.prePublishGate
        : cand.primary || explicitRules.length > 0

    return {
      configPath: cleanRel,
      isPrimaryDocci: cand.primary,
      config: parsed,
      effectiveRules,
      prePublishGateEnabled,
    }
  }
  return null
}

async function collectFilesInDir(
  sandboxRoot: string,
  dirPath: string,
  out: string[],
  seen: Set<string>,
): Promise<void> {
  if (out.length >= MAX_CI_FILES) return
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    if (out.length >= MAX_CI_FILES) break
    if (entry.name.startsWith('.')) continue
    const full = path.join(dirPath, entry.name)
    if (!(await isPathSafelyInsideRoot(sandboxRoot, full))) continue
    if (entry.isDirectory()) {
      await collectFilesInDir(sandboxRoot, full, out, seen)
    } else if (entry.isFile() && CHECKABLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      if (!seen.has(full)) {
        seen.add(full)
        out.push(full)
      }
    }
  }
}

function parseMarkdownPersonaCard(md: string): Partial<AudiencePersonaCard> {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const readSectionBullets = (headingPattern: RegExp): string[] => {
    const items: string[] = []
    let active = false
    for (const line of lines) {
      const hm = HEADING_RE.exec(line)
      if (hm) {
        active = headingPattern.test(hm[2] ?? '')
        continue
      }
      if (!active) continue
      const bm = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)
      if (bm?.[1]?.trim()) items.push(bm[1].trim())
    }
    return items
  }
  const readKeyValue = (keyPattern: RegExp): string | undefined => {
    for (const line of lines) {
      const m = line.match(/^\s*(?:[-*+]\s+)?(?:\*\*)?([^:*：]+)(?:\*\*)?\s*[:：]\s*(.+)$/)
      if (m && keyPattern.test(m[1]!.trim()) && m[2]!.trim()) {
        return m[2]!.trim()
      }
    }
    return undefined
  }
  const splitTerms = (raw: string | undefined): string[] =>
    raw
      ? raw
          .split(/[,，、;；]/)
          .map((s) => s.replace(/[`"'“”]/g, '').trim())
          .filter(Boolean)
      : []

  const targetAudience =
    readKeyValue(/^(?:目标群体|目标读者|受众|Target Audience|Audience)$/i) ??
    readSectionBullets(/目标群体|目标读者|受众|Target Audience/i).join('；')
  const evaluators = [
    ...splitTerms(readKeyValue(/^(?:评审人|审批人|决策者|Evaluators|Approvers)$/i)),
    ...readSectionBullets(/评审|审批|决策者|Evaluators|Approvers/i),
  ]
  const decisionCriteria = readSectionBullets(/评审标准|决策标准|关注点|Decision Criteria/i)
  const redLines = readSectionBullets(/红线|禁忌|底线|Red Lines/i)
  const forbiddenTerms = [
    ...splitTerms(readKeyValue(/^(?:禁用词|避免词汇|Forbidden Terms)$/i)),
    ...readSectionBullets(/禁用词|避免词汇|Forbidden Terms/i),
  ]
  const requiredFocusKeywords = splitTerms(
    readKeyValue(/^(?:核心关键词|必答关键词|Required Keywords|Focus Keywords)$/i),
  )
  const tone = readKeyValue(/^(?:语气|风格|表达偏好|Tone)$/i)

  return {
    ...(targetAudience ? { targetAudience } : {}),
    ...(evaluators.length > 0 ? { evaluators: [...new Set(evaluators)] } : {}),
    ...(decisionCriteria.length > 0 ? { decisionCriteria } : {}),
    ...(redLines.length > 0 ? { redLines } : {}),
    ...(forbiddenTerms.length > 0 ? { forbiddenTerms: [...new Set(forbiddenTerms)] } : {}),
    ...(requiredFocusKeywords.length > 0 ? { requiredFocusKeywords } : {}),
    ...(tone ? { tone } : {}),
  }
}

async function resolveAudiencePersona(params: {
  sandboxRoot: string
  inlinePersona?: unknown
  personaPath?: string
  projectConfigPersona?: AudiencePersonaCard
  projectConfigPersonaPath?: string
}): Promise<{ card: Partial<AudiencePersonaCard> | null; source: string | null }> {
  if (params.inlinePersona && typeof params.inlinePersona === 'object') {
    const parsed = AudiencePersonaCardSchema.partial().safeParse(params.inlinePersona)
    if (parsed.success) return { card: parsed.data, source: 'inline' }
  }
  const candidatePath = params.personaPath ?? params.projectConfigPersonaPath
  if (candidatePath) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(params.sandboxRoot, candidatePath)
    try {
      const st = await lstat(absPath)
      if (!st.isSymbolicLink() && (await isPathSafelyInsideRoot(params.sandboxRoot, absPath))) {
        const raw = await readFile(absPath, 'utf8')
        if (cleanRel.toLowerCase().endsWith('.json') || raw.trim().startsWith('{')) {
          const parsed = AudiencePersonaCardSchema.partial().safeParse(JSON.parse(raw))
          if (parsed.success) return { card: parsed.data, source: cleanRel }
        } else {
          return { card: parseMarkdownPersonaCard(raw), source: cleanRel }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
  }
  if (params.projectConfigPersona) {
    return { card: params.projectConfigPersona, source: 'doc-project.json' }
  }
  return { card: null, source: null }
}

interface ExtractedBlock {
  file: string
  line: number
  text: string
  norm: string
  hash: string
  ngrams: Set<string>
}

function extractParagraphBlocks(
  file: LoadedTargetFile,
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
      // Emit individual long lines (handles CJK single-newline paragraphs) as well as the full multi-line block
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
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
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
        line: block.line,
        relatedFile: exactMatch.file,
        relatedLine: exactMatch.line,
        similarity: 1,
        message: `Duplicate block detected (matches ${exactMatch.file}:${exactMatch.line})`,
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
          line: block.line,
          relatedFile: bestMatch.file,
          relatedLine: bestMatch.line,
          similarity: Number(bestSim.toFixed(3)),
          message: `Near-duplicate block detected (${(bestSim * 100).toFixed(0)}% >= ${(threshold * 100).toFixed(0)}% similar to ${bestMatch.file}:${bestMatch.line})`,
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
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): void {
  const sections = Array.isArray(options.sections)
    ? options.sections.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : []
  if (sections.length === 0) return

  const matchMode =
    options.matchMode === 'exact' || options.matchMode === 'regex' ? options.matchMode : 'contains'
  const scope = options.scope === 'each' ? 'each' : 'any'

  const extractHeadings = (f: LoadedTargetFile): string[] => {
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
            line: 1,
            matched: req,
            message: `Missing required section heading matching '${req}'`,
          })
        }
      }
    }
  } else {
    const allHeadings = files.flatMap(extractHeadings)
    const anchorFile = files[0]?.label ?? '(project)'
    for (const req of sections) {
      if (!allHeadings.some((h) => matchesHeading(h, req))) {
        findings.push({
          ruleId,
          rule: 'required_sections',
          severity,
          file: anchorFile,
          line: 1,
          matched: req,
          message: `Missing required section heading matching '${req}' across checked deliverables`,
        })
      }
    }
  }
}

function runTerminologyConsistency(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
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
            line: lineNo,
            matched: term,
            message: `Project-disallowed term '${term}' detected`,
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
            line: lineNo,
            matched: variant,
            message: `Non-standard term variant '${variant}' detected; use canonical '${canonical}'`,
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
            line: lineNo,
            matched: alias,
            message: `Alias '${alias}' used instead of canonical term '${canonical}'`,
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
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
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
    ? new Set(options.metrics.filter((m): m is string => typeof m === 'string' && m.trim().length > 0).map((m) => m.trim()))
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

        // Check against declared canonical facts first
        const expected = canonicalFacts.get(label)
        if (expected !== undefined) {
          const normExpected = normalizeNumericValue(expected)
          if (normVal !== normExpected) {
            findings.push({
              ruleId,
              rule: 'numeric_consistency',
              severity,
              file: f.label,
              line: lineNo,
              matched: `${label}: ${rawVal}`,
              message: `Numeric value for '${label}' is '${rawVal}', contradicting canonical fact '${expected}'`,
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
            line: lineNo,
            relatedFile: prior.file,
            relatedLine: prior.line,
            matched: `${label}: ${rawVal}`,
            message: `Numeric contradiction for '${label}': '${rawVal}' conflicts with '${prior.rawValue}' at ${prior.file}:${prior.line}`,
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
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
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
          // ignore malformed optional pattern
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
          line: lineNo,
          matched: token,
          message: `Unresolved placeholder token detected: '${token}'`,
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
            line: lineNo,
            matched: tok,
            message: `Unresolved custom placeholder token detected: '${tok}'`,
            snippet: makeSnippet(line),
          })
        }
      }
    }
  }
}

async function runVaultRefIntegrity(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  sandboxRoot: string,
  vaultById: ReadonlyMap<string, VaultLinkEntry>,
  vaultManifestLoaded: boolean,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): Promise<void> {
  const forbidDraftCitation = Boolean(options.forbidDraftCitation)
  const verifyLocalSnapshot = options.verifyLocalSnapshot !== false
  const verifiedSnapshots = new Set<string>()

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

      for (const m of line.matchAll(VAULT_REF_URI_RE)) {
        const uri = m[0]
        const id = m[1]!
        const entry = vaultById.get(id)
        if (!entry) {
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            line: lineNo,
            matched: uri,
            message: vaultManifestLoaded
              ? `Dangling Vault reference '${uri}': id '${id}' not found in vault-links.json`
              : `Dangling Vault reference '${uri}': vault-links.json is missing`,
            snippet: makeSnippet(line),
          })
          continue
        }
        if (entry.readOnly === false) {
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            line: lineNo,
            matched: uri,
            message: `Vault link '${id}' must remain readOnly=true to preserve Personal Vault boundary`,
          })
        }
        if (forbidDraftCitation && entry.authority === 'internal_draft') {
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            line: lineNo,
            matched: uri,
            message: `Vault reference '${uri}' (${entry.title}) is an unissued internal_draft and cannot be cited as official basis`,
            snippet: makeSnippet(line),
          })
        }
        if (verifyLocalSnapshot && entry.localSnapshotPath && !verifiedSnapshots.has(entry.id)) {
          verifiedSnapshots.add(entry.id)
          const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, entry.localSnapshotPath)
          try {
            const st = await lstat(absPath)
            if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
              findings.push({
                ruleId,
                rule: 'vault_ref_integrity',
                severity,
                file: f.label,
                line: lineNo,
                matched: cleanRel,
                message: `Vault link '${id}' localSnapshotPath '${cleanRel}' is an unsafe symlink or escapes sandbox`,
              })
            } else if (entry.sha256) {
              const actualSha = createHash('sha256').update(await readFile(absPath)).digest('hex')
              if (actualSha !== entry.sha256) {
                findings.push({
                  ruleId,
                  rule: 'vault_ref_integrity',
                  severity,
                  file: f.label,
                  line: lineNo,
                  matched: cleanRel,
                  message: `Vault snapshot '${cleanRel}' SHA-256 mismatch (expected ${entry.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
                })
              }
            }
          } catch {
            findings.push({
              ruleId,
              rule: 'vault_ref_integrity',
              severity,
              file: f.label,
              line: lineNo,
              matched: cleanRel,
              message: `Vault link '${id}' localSnapshotPath '${cleanRel}' does not exist`,
            })
          }
        }
      }
    }
  }
}

async function runAudiencePersonaCheck(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  sandboxRoot: string,
  projectPersona: AudiencePersonaCard | undefined,
  projectPersonaPath: string | undefined,
  configPersonaPath: string | undefined,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): Promise<void> {
  const requirePersonaCard = options.requirePersonaCard !== false
  const enforceForbiddenTerms = options.enforceForbiddenTerms !== false
  const enforceRequiredKeywords = options.enforceRequiredKeywords !== false
  const requireRedLines = Boolean(options.requireRedLines)

  const resolved = await resolveAudiencePersona({
    sandboxRoot,
    inlinePersona: options.persona,
    personaPath:
      typeof options.personaPath === 'string' && options.personaPath.trim()
        ? options.personaPath.trim()
        : configPersonaPath,
    projectConfigPersona: projectPersona,
    projectConfigPersonaPath: projectPersonaPath,
  })

  const anchorFile = files[0]?.label ?? '(project)'
  if (!resolved.card || !resolved.card.targetAudience?.trim()) {
    if (requirePersonaCard) {
      findings.push({
        ruleId,
        rule: 'audience_persona_check',
        severity,
        file: anchorFile,
        line: 1,
        message:
          'Audience & Evaluator Persona card (目标群体洞悉卡) is missing or lacks targetAudience; define audiencePersona in doc-project.json or personaPath before final delivery',
      })
    }
    return
  }

  const card = resolved.card
  const hasEvaluatorsOrCriteria =
    (card.evaluators?.length ?? 0) > 0 || (card.decisionCriteria?.length ?? 0) > 0
  if (requirePersonaCard && !hasEvaluatorsOrCriteria) {
    findings.push({
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: resolved.source ?? anchorFile,
      line: 1,
      message:
        'Audience Persona card should declare at least one evaluator or decisionCriteria item so review criteria stay objective',
    })
  }
  if (requireRedLines && (card.redLines?.length ?? 0) === 0) {
    findings.push({
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: resolved.source ?? anchorFile,
      line: 1,
      message: 'Audience Persona card is missing required business redLines',
    })
  }

  const allowedSet = new Set((card.allowedTerms ?? []).map((t) => t.trim()).filter(Boolean))
  if (enforceForbiddenTerms && (card.forbiddenTerms?.length ?? 0) > 0) {
    const terms = (card.forbiddenTerms ?? []).map((t) => t.trim()).filter((t) => t && !allowedSet.has(t))
    for (const f of files) {
      let inFence = false
      for (let i = 0; i < f.lines.length; i += 1) {
        const line = f.lines[i]!
        if (FENCE_RE.test(line)) {
          inFence = !inFence
          continue
        }
        if (inFence) continue
        for (const term of terms) {
          if (line.includes(term)) {
            findings.push({
              ruleId,
              rule: 'audience_persona_check',
              severity,
              file: f.label,
              line: i + 1,
              matched: term,
              message: `Audience Persona (${card.name ?? card.targetAudience}) disallows term '${term}'`,
              snippet: makeSnippet(line),
            })
          }
        }
      }
    }
  }

  if (enforceRequiredKeywords && (card.requiredFocusKeywords?.length ?? 0) > 0 && files.length > 0) {
    const combinedText = files.map((f) => f.content).join('\n').toLowerCase()
    for (const kw of card.requiredFocusKeywords ?? []) {
      const clean = kw.trim()
      if (!clean) continue
      if (!combinedText.includes(clean.toLowerCase())) {
        findings.push({
          ruleId,
          rule: 'audience_persona_check',
          severity,
          file: anchorFile,
          line: 1,
          matched: clean,
          message: `Deliverables do not address Audience Persona required focus keyword '${clean}'`,
        })
      }
    }
  }
}

function runCustomRegex(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): void {
  const pattern = typeof options.pattern === 'string' ? options.pattern : ''
  if (!pattern) {
    findings.push({
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: '(config)',
      line: 1,
      message: `custom_regex rule '${ruleId}' requires a non-empty 'pattern' string`,
    })
    return
  }
  const flags = typeof options.flags === 'string' ? options.flags : ''
  const mode = options.mode === 'require' ? 'require' : 'forbid'
  const customMessage =
    typeof options.message === 'string' && options.message.trim()
      ? options.message.trim()
      : mode === 'require'
        ? `Required pattern /${pattern}/${flags} was not found`
        : `Forbidden pattern /${pattern}/${flags} matched`

  let re: RegExp
  try {
    re = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`)
  } catch (err) {
    findings.push({
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: '(config)',
      line: 1,
      message: `Invalid regex in custom_regex rule '${ruleId}': ${err instanceof Error ? err.message : String(err)}`,
    })
    return
  }

  let fileFilter: RegExp | null = null
  if (typeof options.filePattern === 'string' && options.filePattern.trim()) {
    try {
      fileFilter = new RegExp(options.filePattern.trim())
    } catch {
      fileFilter = null
    }
  }

  const scopedFiles = fileFilter ? files.filter((f) => fileFilter!.test(f.label)) : files
  if (mode === 'require') {
    const anyMatched = scopedFiles.some((f) => {
      re.lastIndex = 0
      return re.test(f.content)
    })
    if (!anyMatched && scopedFiles.length > 0) {
      findings.push({
        ruleId,
        rule: 'custom_regex',
        severity,
        file: scopedFiles[0]!.label,
        line: 1,
        matched: pattern,
        message: customMessage,
      })
    }
    return
  }

  for (const f of scopedFiles) {
    let inFence = false
    for (let i = 0; i < f.lines.length; i += 1) {
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      re.lastIndex = 0
      const m = re.exec(line)
      if (m) {
        findings.push({
          ruleId,
          rule: 'custom_regex',
          severity,
          file: f.label,
          line: i + 1,
          matched: m[0],
          message: customMessage,
          snippet: makeSnippet(line),
        })
      }
    }
  }
}

export interface ExternalCiTextTarget {
  label: string
  content: string
}

export interface DocCiRunOptions {
  sandboxDir: string
  configPath?: string
  paths?: readonly string[]
  externalTargets?: readonly ExternalCiTextTarget[]
  rulesOverride?: readonly DocCiRuleConfig[]
  failOnWarn?: boolean
}

export async function runSandboxDocCi(options: DocCiRunOptions): Promise<DocCiResult> {
  const startedAt = Date.now()
  const sandboxRoot = path.resolve(options.sandboxDir)
  const loadedCfg = await loadDocCiConfig(sandboxRoot, options.configPath)

  const projectConfigPath = loadedCfg?.config.projectConfigPath
  const loadedProject = await loadDocProjectConfig(sandboxRoot, projectConfigPath).catch(() => null)
  const vaultLinksPath =
    loadedCfg?.config.vaultLinksPath ?? loadedProject?.config.vaultLinksPath
  const loadedVault = await loadVaultLinks(sandboxRoot, vaultLinksPath).catch(() => null)

  const effectiveRules: DocCiRuleConfig[] =
    options.rulesOverride && options.rulesOverride.length > 0
      ? [...options.rulesOverride]
      : loadedCfg?.effectiveRules ?? []

  const findings: DocCiFinding[] = []
  const targetFiles: LoadedTargetFile[] = []
  const seenAbs = new Set<string>()

  const relPathsToCheck: string[] =
    options.paths && options.paths.length > 0
      ? [...options.paths]
      : loadedCfg?.config.targets && loadedCfg.config.targets.length > 0
        ? [...loadedCfg.config.targets]
        : loadedProject?.config.outputPath
          ? [loadedProject.config.outputPath]
          : []

  const collectedAbs: string[] = []
  for (const rel of relPathsToCheck) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, rel)
    let st
    try {
      st = await lstat(absPath)
    } catch {
      findings.push({
        ruleId: 'target-resolution',
        rule: 'file-not-found',
        severity: 'error',
        file: cleanRel,
        line: 1,
        message: `Target path does not exist: ${cleanRel}`,
      })
      continue
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink target is not allowed: ${cleanRel}`)
    }
    if (st.isDirectory()) {
      await collectFilesInDir(sandboxRoot, absPath, collectedAbs, seenAbs)
    } else if (st.isFile() && !seenAbs.has(absPath)) {
      seenAbs.add(absPath)
      collectedAbs.push(absPath)
    }
  }

  for (const absFile of collectedAbs) {
    const label = path.relative(sandboxRoot, absFile).replace(/\\/g, '/')
    const st = await lstat(absFile)
    if (st.size > MAX_CI_FILE_BYTES) {
      findings.push({
        ruleId: 'target-resolution',
        rule: 'file-skipped',
        severity: 'warn',
        file: label,
        line: 1,
        message: `Skipped oversized file (${st.size} bytes > ${MAX_CI_FILE_BYTES} bytes)`,
      })
      continue
    }
    const content = await readFile(absFile, 'utf8')
    targetFiles.push({
      label,
      content,
      lines: content.replace(/\r\n/g, '\n').split('\n'),
    })
  }

  for (const ext of options.externalTargets ?? []) {
    if (Buffer.byteLength(ext.content, 'utf8') > MAX_CI_FILE_BYTES) {
      findings.push({
        ruleId: 'target-resolution',
        rule: 'file-skipped',
        severity: 'warn',
        file: ext.label,
        line: 1,
        message: `Skipped oversized publish target (${ext.label})`,
      })
      continue
    }
    targetFiles.push({
      label: ext.label,
      content: ext.content,
      lines: ext.content.replace(/\r\n/g, '\n').split('\n'),
    })
  }

  const rulesExecuted: string[] = []
  for (let idx = 0; idx < effectiveRules.length; idx += 1) {
    const rule = effectiveRules[idx]!
    if (!rule.enabled || rule.severity === 'off') continue
    const ruleId = rule.id ?? `${rule.type}#${idx + 1}`
    rulesExecuted.push(ruleId)
    const sev: 'error' | 'warn' = rule.severity === 'warn' ? 'warn' : 'error'

    switch (rule.type) {
      case 'no_duplicate_blocks':
        runNoDuplicateBlocks(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'required_sections':
        runRequiredSections(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'terminology_consistency':
        runTerminologyConsistency(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'numeric_consistency':
        runNumericConsistency(
          ruleId,
          sev,
          rule.options,
          loadedProject?.config.facts ?? {},
          targetFiles,
          findings,
        )
        break
      case 'no_placeholder_tokens':
        runNoPlaceholderTokens(ruleId, sev, rule.options, targetFiles, findings)
        break
      case 'vault_ref_integrity':
        await runVaultRefIntegrity(
          ruleId,
          sev,
          rule.options,
          sandboxRoot,
          loadedVault?.byId ?? new Map(),
          loadedVault !== null,
          targetFiles,
          findings,
        )
        break
      case 'audience_persona_check':
        await runAudiencePersonaCheck(
          ruleId,
          sev,
          rule.options,
          sandboxRoot,
          loadedProject?.config.audiencePersona,
          loadedProject?.config.personaPath,
          loadedCfg?.config.personaPath,
          targetFiles,
          findings,
        )
        break
      case 'custom_regex':
        runCustomRegex(ruleId, sev, rule.options, targetFiles, findings)
        break
    }
  }

  const errors = findings.filter((f) => f.severity === 'error').length
  const warnings = findings.filter((f) => f.severity === 'warn').length
  const failOnWarn = Boolean(options.failOnWarn)

  return {
    ok: errors === 0 && (!failOnWarn || warnings === 0),
    blocked: errors > 0,
    failOnWarn,
    configLoaded: loadedCfg !== null,
    configPath: loadedCfg?.configPath ?? null,
    filesChecked: targetFiles.map((f) => f.label),
    rulesExecuted,
    summary: {
      errors,
      warnings,
      total: findings.length,
    },
    findings,
    durationMs: Date.now() - startedAt,
  }
}

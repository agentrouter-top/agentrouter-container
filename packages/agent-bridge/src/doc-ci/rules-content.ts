// Content-level deterministic rules for the Layer 4 Document CI Engine:
//   - `no_duplicate_blocks`
//   - `required_sections`
//   - `terminology_consistency`
//   - `no_placeholder_tokens`
import { createHash } from 'node:crypto'
import type { DocCiFinding } from '../doc-engineering-types.ts'
import {
  DEFAULT_PLACEHOLDER_RE,
  FENCE_RE,
  HEADING_RE,
  charNgrams,
  jaccard,
  makeSnippet,
  normalizeBlockText,
  type LoadedTargetFile,
} from './shared.ts'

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

export function runNoDuplicateBlocks(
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

export function runRequiredSections(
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

export function runTerminologyConsistency(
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

export function runNoPlaceholderTokens(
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

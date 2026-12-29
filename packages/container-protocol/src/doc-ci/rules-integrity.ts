// Pure Data & Reference Integrity Rules for the Shared Document CI Core:
//   - `numeric_consistency`
//   - `vault_ref_integrity`
// ZERO Node-FS / Node-only dependencies — adapters pre-load Vault snapshots as pure maps.
import {
  VAULT_REF_URI_RE,
  type DocCiFinding,
  type DocCiVaultSnapshotInfo,
  type VaultLinkEntry,
} from './types.ts'
import { docCiMessages as msg } from './messages.ts'
import {
  FENCE_RE,
  NUMERIC_ASSERTION_RE,
  extractUnitHintFromLabel,
  makeSnippet,
  normalizeNumericValue,
  numericValuesEqual,
  pushDocCiFinding,
  stripMarkdownInlineForScan,
  stripPlaceholderTokens,
  type DocCiRuleContext,
  type NormalizedDocCiDocument,
} from './shared.ts'

const MD_TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/
const MD_TABLE_SEP_RE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/
const BARE_NUMBER_RE = /^-?\d+(?:,\d{3})*(?:\.\d+)?$/
const SINGLE_NUMERIC_CELL_RE =
  /^-?\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万元|亿元|人民币元|元|%|个?工作日|自然日|个月|个|台|套|项|天|小时|ms|s|GB|TB|MB|Mbps|Gbps|年|月|人)?$/

function extractLineAssertions(
  scanLine: string,
  tableHeaders: readonly string[] | null,
): Array<{ label: string; rawVal: string }> {
  const pairs: Array<{ label: string; rawVal: string }> = []

  const tableMatch = MD_TABLE_ROW_RE.exec(scanLine)
  if (tableMatch) {
    const cells = tableMatch[1]!.split('|').map((c) => c.trim())
    for (let c = 0; c < cells.length; c += 1) {
      const cell = cells[c]!
      if (!cell) continue
      for (const m of cell.matchAll(NUMERIC_ASSERTION_RE)) {
        const label = (m[1] ?? '').trim()
        const parenHint = m[2] ? extractUnitHintFromLabel(`(${m[2]})`) : null
        let rawVal = (m[3] ?? '').trim()
        if (parenHint && BARE_NUMBER_RE.test(rawVal)) rawVal = `${rawVal}${parenHint}`
        if (label && rawVal) pairs.push({ label, rawVal })
      }
      if (c + 1 < cells.length) {
        const nextCell = cells[c + 1]!
        if (
          /^[\u4e00-\u9fffA-Za-z][A-Za-z0-9_\-\u4e00-\u9fff（）()\s]{1,28}$/.test(cell) &&
          SINGLE_NUMERIC_CELL_RE.test(nextCell)
        ) {
          const cleanLabel = cell.replace(/[（(][^）)]*[）)]/g, '').trim()
          const labelUnit = extractUnitHintFromLabel(cell)
          const colUnit = tableHeaders?.[c + 1] ? extractUnitHintFromLabel(tableHeaders[c + 1]!) : null
          const unitHint = labelUnit ?? colUnit
          const effectiveVal =
            unitHint && BARE_NUMBER_RE.test(nextCell) ? `${nextCell}${unitHint}` : nextCell
          if (cleanLabel) pairs.push({ label: cleanLabel, rawVal: effectiveVal })
        }
      }
    }
    return pairs
  }

  for (const m of scanLine.matchAll(NUMERIC_ASSERTION_RE)) {
    const label = (m[1] ?? '').trim()
    const parenHint = m[2] ? extractUnitHintFromLabel(`(${m[2]})`) : null
    let rawVal = (m[3] ?? '').trim()
    if (parenHint && BARE_NUMBER_RE.test(rawVal)) rawVal = `${rawVal}${parenHint}`
    if (label && rawVal) pairs.push({ label, rawVal })
  }
  return pairs
}

export function runNumericConsistency(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  projectFacts: Record<string, string | number | boolean>,
  files: readonly NormalizedDocCiDocument[],
  findings: DocCiFinding[],
  ctx: DocCiRuleContext = { locale: 'en', includeSuggestions: false },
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
    let activeTableHeaders: string[] | null = null

    for (let i = 0; i < f.lines.length; i += 1) {
      const lineNo = i + 1
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        activeTableHeaders = null
        continue
      }
      if (inFence) continue

      // Strip placeholders BEFORE numeric scanning so `[待替换：15人]` vs `[待替换：2026年]`
      // never triggers hallucinated contradictions, and normalize Markdown bold/emphasis.
      const scanLine = stripMarkdownInlineForScan(stripPlaceholderTokens(line))

      if (MD_TABLE_SEP_RE.test(scanLine)) continue
      const rowMatch = MD_TABLE_ROW_RE.exec(scanLine)
      if (rowMatch) {
        const nextLine = f.lines[i + 1]
        if (nextLine !== undefined && MD_TABLE_SEP_RE.test(nextLine)) {
          activeTableHeaders = rowMatch[1]!.split('|').map((c) => c.trim())
          continue
        }
      } else {
        activeTableHeaders = null
      }

      const assertions = extractLineAssertions(scanLine, activeTableHeaders)
      for (const { label, rawVal } of assertions) {
        const normVal = normalizeNumericValue(rawVal)

        // Exact key match first, then suffix match for CJK prose without spaces (e.g. "本方案预算上限：520万元")
        let matchedFactKey = label
        let expected = canonicalFacts.get(label)
        if (expected === undefined) {
          for (const [k, v] of canonicalFacts) {
            if (k.length > 0 && label.endsWith(k)) {
              matchedFactKey = k
              expected = v
              break
            }
          }
        }

        if (expected !== undefined) {
          if (!numericValuesEqual(rawVal, expected)) {
            pushDocCiFinding(findings, ctx, {
              ruleId,
              rule: 'numeric_consistency',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: lineNo,
              matched: `${matchedFactKey}: ${rawVal}`,
              ...msg.numericFactMismatch(ctx.locale, matchedFactKey, rawVal, expected),
              snippet: makeSnippet(line),
            })
          }
          continue
        }

        if (!autoDetect) continue
        if (trackedMetrics && !trackedMetrics.has(label)) continue

        const prior = seenMetricValues.get(label)
        if (!prior) {
          seenMetricValues.set(label, {
            rawValue: rawVal,
            normValue: normVal,
            file: f.label,
            line: lineNo,
          })
        } else if (!numericValuesEqual(prior.rawValue, rawVal)) {
          pushDocCiFinding(findings, ctx, {
            ruleId,
            rule: 'numeric_consistency',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            relatedFile: prior.file,
            relatedLine: prior.line,
            matched: `${label}: ${rawVal}`,
            ...msg.numericContradiction(
              ctx.locale,
              label,
              rawVal,
              prior.rawValue,
              prior.file,
              prior.line,
            ),
            snippet: makeSnippet(line),
          })
        }
      }
    }
  }
}

export function runVaultRefIntegrity(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  vaultById: ReadonlyMap<string, VaultLinkEntry>,
  vaultManifestLoaded: boolean,
  snapshotInfo: ReadonlyMap<string, DocCiVaultSnapshotInfo>,
  files: readonly NormalizedDocCiDocument[],
  findings: DocCiFinding[],
  ctx: DocCiRuleContext = { locale: 'en', includeSuggestions: false },
): void {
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
          pushDocCiFinding(findings, ctx, {
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: uri,
            ...msg.vaultDangling(ctx.locale, uri, id, vaultManifestLoaded),
            snippet: makeSnippet(line),
          })
          continue
        }
        if (entry.readOnly === false) {
          pushDocCiFinding(findings, ctx, {
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: uri,
            ...msg.vaultNotReadOnly(ctx.locale, id),
          })
        }
        if (forbidDraftCitation && entry.authority === 'internal_draft') {
          pushDocCiFinding(findings, ctx, {
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: uri,
            ...msg.vaultDraftCitation(ctx.locale, uri, entry.title),
            snippet: makeSnippet(line),
          })
        }
        if (verifyLocalSnapshot && entry.localSnapshotPath && !verifiedSnapshots.has(entry.id)) {
          verifiedSnapshots.add(entry.id)
          const snap = snapshotInfo.get(entry.id)
          if (snap?.unsafe) {
            pushDocCiFinding(findings, ctx, {
              ruleId,
              rule: 'vault_ref_integrity',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: lineNo,
              matched: entry.localSnapshotPath,
              ...msg.vaultSnapshotUnsafe(ctx.locale, id, entry.localSnapshotPath),
            })
          } else if (!snap || !snap.exists) {
            pushDocCiFinding(findings, ctx, {
              ruleId,
              rule: 'vault_ref_integrity',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: lineNo,
              matched: entry.localSnapshotPath,
              ...msg.vaultSnapshotMissing(ctx.locale, id, entry.localSnapshotPath),
            })
          } else if (
            entry.sha256 &&
            snap.sha256 &&
            snap.sha256.toLowerCase() !== entry.sha256.toLowerCase()
          ) {
            pushDocCiFinding(findings, ctx, {
              ruleId,
              rule: 'vault_ref_integrity',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: lineNo,
              matched: entry.localSnapshotPath,
              ...msg.vaultSnapshotShaMismatch(
                ctx.locale,
                entry.localSnapshotPath,
                entry.sha256,
                snap.sha256,
              ),
            })
          }
        }
      }
    }
  }
}

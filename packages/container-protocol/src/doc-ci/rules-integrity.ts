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
  makeSnippet,
  normalizeNumericValue,
  pushDocCiFinding,
  type DocCiRuleContext,
  type NormalizedDocCiDocument,
} from './shared.ts'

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
          if (normVal !== normalizeNumericValue(expected)) {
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
        } else if (prior.normValue !== normVal) {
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

// Pure Deterministic Requirement Coverage Gate ("0 漏指标"), Compliance Matrix Renderer,
// RFC-4180 CSV Table Parser, Markdown Data-Table Renderer & Data-Link Scanner.
// ZERO Node-FS / Node-only dependencies — SSOT shared by agent-bridge & container-runtime server.
import type {
  RequirementCoverageGap,
  RequirementGapReason,
  RequirementRecord,
  RequirementStatus,
  RequirementSummaryStats,
} from './data-types.ts'

const STATUS_LABEL_ZH: Record<RequirementStatus, string> = {
  addressed: '完全响应',
  partial: '部分响应',
  deviated: '负偏离',
  waived: '已豁免/不适用',
  in_progress: '编制中',
  unmapped: '未映射',
}

function escapeMdCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
}

export function splitRefFileAndAnchor(ref: string): { filePart: string; anchorPart: string | null } {
  const hashIdx = ref.indexOf('#')
  if (hashIdx === -1) return { filePart: ref.trim(), anchorPart: null }
  return {
    filePart: ref.slice(0, hashIdx).trim(),
    anchorPart: ref.slice(hashIdx + 1).trim() || null,
  }
}

export function isLocalWorkspaceFileRef(ref: string): boolean {
  const trimmed = ref.trim()
  if (!trimmed) return false
  if (/^(?:ref:\/\/|https?:\/\/|vault:\/\/)/i.test(trimmed)) return false
  const { filePart } = splitRefFileAndAnchor(trimmed)
  return Boolean(filePart) && (filePart.includes('/') || /\.[a-z0-9]{1,8}$/i.test(filePart))
}

export function summarizeRequirements(records: readonly RequirementRecord[]): RequirementSummaryStats {
  let mandatoryTotal = 0
  let mandatoryAddressed = 0
  let optionalTotal = 0
  let optionalAddressed = 0
  for (const r of records) {
    const ok = r.status === 'addressed' || r.status === 'waived'
    if (r.mandatory) {
      mandatoryTotal += 1
      if (ok && Boolean(r.ownerModule) && (r.status === 'waived' || Boolean(r.evidenceRef))) {
        mandatoryAddressed += 1
      }
    } else {
      optionalTotal += 1
      if (ok) optionalAddressed += 1
    }
  }
  const total = records.length
  const totalOk = mandatoryAddressed + optionalAddressed
  return {
    total,
    mandatoryTotal,
    mandatoryAddressed,
    mandatoryGaps: mandatoryTotal - mandatoryAddressed,
    optionalTotal,
    optionalAddressed,
    coveragePct: total === 0 ? 100 : Math.round((totalOk / total) * 100),
    mandatoryCoveragePct:
      mandatoryTotal === 0 ? 100 : Math.round((mandatoryAddressed / mandatoryTotal) * 100),
  }
}

/** Auto-generate publication-grade 《指标响应对照表 / 偏离表》 directly from structured requirements. */
export function renderComplianceMatrixMarkdown(
  records: readonly RequirementRecord[],
  opts?: { title?: string; mandatoryOnly?: boolean; category?: string },
): string {
  let list = [...records]
  if (opts?.mandatoryOnly) list = list.filter((r) => r.mandatory)
  if (opts?.category) list = list.filter((r) => r.category === opts.category)
  list.sort((a, b) => {
    if (a.mandatory !== b.mandatory) return a.mandatory ? -1 : 1
    return a.reqId.localeCompare(b.reqId)
  })

  const stats = summarizeRequirements(list)
  const heading = opts?.title?.trim() || '指标响应对照表 / 偏离表'
  const lines: string[] = [
    `## ${heading}`,
    '',
    `> 共计 **${stats.total}** 项指标（其中 **★ 实质性/废标项 ${stats.mandatoryTotal} 项**，已完整响应 **${stats.mandatoryAddressed} 项**，缺口 **${stats.mandatoryGaps} 项**）。`,
    '',
    '| 编号 | 级别 / 分值 | 指标要求与来源 | 响应状态 | 偏离说明 | 响应章节 / 佐证 |',
    '| --- | --- | --- | --- | --- | --- |',
  ]

  if (list.length === 0) {
    lines.push('| - | - | 暂无登记指标 | - | - | - |')
    return `${lines.join('\n')}\n`
  }

  for (const r of list) {
    const level = `${r.mandatory ? '★ 废标/必响应' : '一般指标'}${r.weight !== undefined ? ` (${r.weight}分)` : ''}`
    const descParts = [r.title, r.requirement].filter(Boolean)
    const descText = `${descParts.join('：') || r.reqId}（来源：${r.sourceRef}）`
    const statusText = STATUS_LABEL_ZH[r.status]
    const devText =
      r.deviationNote?.trim() ||
      (r.status === 'addressed' ? '无偏离' : r.status === 'deviated' ? '存在偏离（需核查）' : '待确认')
    const evidenceParts = [
      r.ownerModule ? `章节：${r.ownerModule}` : null,
      r.evidenceRef ? `佐证：${r.evidenceRef}` : null,
      r.responseSummary ? r.responseSummary : null,
    ].filter(Boolean)
    lines.push(
      `| ${escapeMdCell(r.reqId)} | ${escapeMdCell(level)} | ${escapeMdCell(descText)} | ${escapeMdCell(statusText)} | ${escapeMdCell(devText)} | ${escapeMdCell(evidenceParts.join('；') || '待补全')} |`,
    )
  }

  return `${lines.join('\n')}\n`
}

export interface EvaluateRequirementCoveragePureInput {
  requirements: readonly RequirementRecord[]
  documents?: ReadonlyArray<{ label: string; content: string }>
  fileExistsMap?: ReadonlyMap<string, boolean>
  fileContentMap?: ReadonlyMap<string, string>
  failOnNonMandatoryGaps?: boolean
}

function normRelKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').trim()
}

function lookupMapFlexible<T>(map: ReadonlyMap<string, T> | undefined, key: string): T | undefined {
  if (!map) return undefined
  const norm = normRelKey(key)
  if (map.has(norm)) return map.get(norm)
  const stripped = norm.replace(/^(?:working|deliverables|inputs)\//i, '')
  if (map.has(stripped)) return map.get(stripped)
  for (const area of ['working', 'deliverables', 'inputs']) {
    const candidate = `${area}/${stripped}`
    if (map.has(candidate)) return map.get(candidate)
  }
  return undefined
}

function stripComplianceMatrixSection(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,2})\s+(.*)$/)
    if (headingMatch) {
      const headingText = headingMatch[2] ?? ""
      if (/指标响应对照表|偏离表/.test(headingText)) {
        skipping = true
        continue
      }
      if (skipping) skipping = false
    }
    if (!skipping) out.push(line)
  }
  return out.join("\n")
}

function verifyTextEvidence(
  req: RequirementRecord,
  candidateTexts: readonly string[],
  anchorPart: string | null,
): boolean {
  if (candidateTexts.length === 0) return true
  const corpus = candidateTexts.join('\n').toLowerCase()
  if (corpus.includes(req.reqId.toLowerCase())) return true
  if (anchorPart && anchorPart.length >= 2 && corpus.includes(anchorPart.toLowerCase())) return true
  if (req.keywords && req.keywords.length > 0) {
    if (req.keywords.some((kw) => kw.trim().length >= 2 && corpus.includes(kw.trim().toLowerCase()))) {
      return true
    }
  }
  if (req.responseSummary && req.responseSummary.trim().length >= 6) {
    const probe = req.responseSummary.trim().slice(0, 16).toLowerCase()
    if (corpus.includes(probe)) return true
  }
  return false
}

/** Pure zero-FS Requirement Coverage evaluator shared by local agent-bridge AND cloud doc-governance. */
export function evaluateRequirementCoveragePure(input: EvaluateRequirementCoveragePureInput): {
  ok: boolean
  summary: RequirementSummaryStats
  mandatoryGapCount: number
  optionalGapCount: number
  gaps: RequirementCoverageGap[]
} {
  const records = input.requirements
  const baseSummary = summarizeRequirements(records)
  const docTexts = (input.documents ?? []).map((d) => d.content)
  const gaps: RequirementCoverageGap[] = []

  const pushGap = (
    req: RequirementRecord,
    reason: RequirementGapReason,
    severity: 'error' | 'warn',
    message: string,
  ) => {
    gaps.push({
      reqId: req.reqId,
      ...(req.title ? { title: req.title } : {}),
      sourceRef: req.sourceRef,
      mandatory: req.mandatory,
      ...(req.weight !== undefined ? { weight: req.weight } : {}),
      ...(req.ownerModule ? { ownerModule: req.ownerModule } : {}),
      ...(req.evidenceRef ? { evidenceRef: req.evidenceRef } : {}),
      status: req.status,
      severity,
      reason,
      message,
    })
  }

  for (const req of records) {
    const label = req.title ? `${req.reqId} (${req.title})` : req.reqId
    if (req.status === 'waived') {
      if (req.mandatory && !req.deviationNote?.trim()) {
        pushGap(
          req,
          'waived_mandatory_without_note',
          'error',
          `Mandatory (★) requirement ${label} is marked "waived" without a recorded deviationNote.`,
        )
      }
      continue
    }

    if (!req.ownerModule?.trim()) {
      pushGap(
        req,
        req.mandatory ? 'unmapped_mandatory' : 'unmapped_optional',
        req.mandatory ? 'error' : input.failOnNonMandatoryGaps ? 'error' : 'warn',
        `${req.mandatory ? 'Mandatory (★) ' : ''}requirement ${label} [${req.sourceRef}] has no assigned ownerModule.`,
      )
      continue
    }

    if (req.status === 'unmapped' || req.status === 'in_progress' || req.status === 'deviated') {
      pushGap(
        req,
        req.mandatory ? 'unaddressed_mandatory' : 'unaddressed_optional',
        req.mandatory ? 'error' : input.failOnNonMandatoryGaps ? 'error' : 'warn',
        `${req.mandatory ? 'Mandatory (★) ' : ''}requirement ${label} [${req.sourceRef}] is not addressed (status="${req.status}", owner="${req.ownerModule}").`,
      )
      continue
    }

    if (req.mandatory && req.status === 'partial') {
      pushGap(
        req,
        'unaddressed_mandatory',
        'error',
        `Mandatory (★) requirement ${label} [${req.sourceRef}] is only partially addressed (status="partial") — must be fully addressed to pass 0-gap gate.`,
      )
      continue
    }

    if (req.mandatory && !req.evidenceRef?.trim()) {
      pushGap(
        req,
        'missing_evidence_mandatory',
        'error',
        `Mandatory (★) requirement ${label} [${req.sourceRef}] is marked "${req.status}" but has no evidenceRef.`,
      )
      continue
    }

    let ownerContent: string | undefined
    if (isLocalWorkspaceFileRef(req.ownerModule)) {
      const ownerFile = splitRefFileAndAnchor(req.ownerModule).filePart
      const exists = lookupMapFlexible(input.fileExistsMap, ownerFile)
      if (input.fileExistsMap !== undefined && exists !== true) {
        pushGap(
          req,
          'missing_owner_module_file',
          req.mandatory ? 'error' : 'warn',
          `${req.mandatory ? 'Mandatory (★) ' : ''}requirement ${label} references missing/unsafe ownerModule file "${req.ownerModule}".`,
        )
        continue
      }
      ownerContent = lookupMapFlexible(input.fileContentMap, ownerFile)
    }

    let evidenceAnchor: string | null = null
    let evidenceContent: string | undefined
    if (req.evidenceRef && isLocalWorkspaceFileRef(req.evidenceRef)) {
      const { filePart, anchorPart } = splitRefFileAndAnchor(req.evidenceRef)
      evidenceAnchor = anchorPart
      const exists = lookupMapFlexible(input.fileExistsMap, filePart)
      if (input.fileExistsMap !== undefined && exists !== true) {
        pushGap(
          req,
          'missing_evidence_file',
          req.mandatory ? 'error' : 'warn',
          `${req.mandatory ? 'Mandatory (★) ' : ''}requirement ${label} references missing/unsafe evidenceRef file "${filePart}".`,
        )
        continue
      }
      evidenceContent = lookupMapFlexible(input.fileContentMap, filePart)
    } else if (req.evidenceRef) {
      evidenceAnchor = splitRefFileAndAnchor(req.evidenceRef).anchorPart
    }

    if (req.mandatory) {
      const specificTexts = [
        ...(ownerContent !== undefined ? [ownerContent] : []),
        ...(evidenceContent !== undefined ? [evidenceContent] : []),
      ]
      const textsToVerify =
        specificTexts.length > 0
          ? specificTexts
          : docTexts.map((d) => stripComplianceMatrixSection(d))
      if (textsToVerify.length > 0 && !verifyTextEvidence(req, textsToVerify, evidenceAnchor)) {
        pushGap(
          req,
          'evidence_not_verified_in_doc',
          'error',
          `Mandatory (★) requirement ${label} [${req.sourceRef}] claims status="${req.status}" (${req.ownerModule}), but neither reqId nor evidenceRef anchor/keywords appear in the target document.`,
        )
      }
    }
  }

  const mandatoryGapCount = gaps.filter((g) => g.mandatory && g.severity === 'error').length
  const optionalGapCount = gaps.filter((g) => !g.mandatory).length
  const hasErrorGap = gaps.some((g) => g.severity === 'error')
  const mandatoryAddressed = Math.max(0, baseSummary.mandatoryTotal - mandatoryGapCount)

  return {
    ok: !hasErrorGap,
    summary: {
      ...baseSummary,
      mandatoryGaps: mandatoryGapCount,
      mandatoryAddressed,
      mandatoryCoveragePct:
        baseSummary.mandatoryTotal === 0
          ? 100
          : Math.round((mandatoryAddressed / baseSummary.mandatoryTotal) * 100),
    },
    mandatoryGapCount,
    optionalGapCount,
    gaps,
  }
}

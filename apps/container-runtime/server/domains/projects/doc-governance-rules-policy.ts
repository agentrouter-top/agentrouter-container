// Policy-oriented Document CI Rules & Markdown Persona Parser:
//   - `vault_ref_integrity`
//   - `audience_persona_check`
//   - `custom_regex`
//   - `parseMarkdownAudiencePersonaCard`
import {
  AudiencePersonaCardSchema,
  type AudiencePersonaCard,
  type GovernanceDocCiFinding,
  type VaultLinkEntry,
} from './doc-governance-types.ts'

const FENCE_RE = /^\s*(```|~~~)/
const HEADING_RE = /^\s*(#{1,6})\s+(.*)$/
export const VAULT_REF_URI_RE =
  /ref:\/\/vault\/([A-Za-z0-9._-]+)(?:#([A-Za-z0-9._\-\u4e00-\u9fff/]+))?/g

export interface PolicyCiDocument {
  fileId: string | null
  label: string
  content: string
  lines: string[]
}

export interface PolicySnapshotInfo {
  exists: boolean
  sha256: string | null
}

function makeSnippet(text: string, maxLen = 96): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

export function parseMarkdownAudiencePersonaCard(md: string): Partial<AudiencePersonaCard> {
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

export function runVaultRefIntegrity(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  vaultById: ReadonlyMap<string, VaultLinkEntry>,
  vaultManifestLoaded: boolean,
  snapshotInfo: ReadonlyMap<string, PolicySnapshotInfo>,
  files: readonly PolicyCiDocument[],
  findings: GovernanceDocCiFinding[],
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
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: uri,
            message: vaultManifestLoaded
              ? `个人空间悬空引用「${uri}」：未在 vault-links.json 中找到 ID「${id}」`
              : `个人空间悬空引用「${uri}」：当前项目尚未配置 vault-links.json`,
            suggestion: `请在 vault-links.json 中登记「${id}」的只读引用，或修正正文引用标识。`,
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
            fileId: f.fileId,
            line: lineNo,
            matched: uri,
            message: `个人空间引用「${id}」必须保持只读（readOnly=true）`,
            suggestion: `请将 vault-links.json 中「${id}」的 readOnly 设为 true 以维持个人空间边界。`,
          })
        }
        if (forbidDraftCitation && entry.authority === 'internal_draft') {
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            fileId: f.fileId,
            line: lineNo,
            matched: uri,
            message: `引用「${uri}」（${entry.title}）属于内部草稿（internal_draft），不可作为正式依据`,
            suggestion: `请替换为已正式发布的个人空间资料（official_issued），或移除该依据引用。`,
            snippet: makeSnippet(line),
          })
        }
        if (verifyLocalSnapshot && entry.localSnapshotPath && !verifiedSnapshots.has(entry.id)) {
          verifiedSnapshots.add(entry.id)
          const snap = snapshotInfo.get(entry.id)
          if (!snap || !snap.exists) {
            findings.push({
              ruleId,
              rule: 'vault_ref_integrity',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: lineNo,
              matched: entry.localSnapshotPath,
              message: `个人空间引用「${id}」声明的本地快照「${entry.localSnapshotPath}」不存在`,
              suggestion: `请重新同步个人空间只读快照或修正 localSnapshotPath。`,
            })
          } else if (entry.sha256 && snap.sha256 && snap.sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
            findings.push({
              ruleId,
              rule: 'vault_ref_integrity',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: lineNo,
              matched: entry.localSnapshotPath,
              message: `个人空间快照「${entry.localSnapshotPath}」校验和不匹配（期望 ${entry.sha256.slice(0, 12)}，实际 ${snap.sha256.slice(0, 12)}）`,
              suggestion: `请确认只读快照未被手动篡改，或更新 vault-links.json 中的版本校验和。`,
            })
          }
        }
      }
    }
  }
}

export function runAudiencePersonaCheck(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  resolvedPersona: Partial<AudiencePersonaCard> | null,
  personaSource: string | null,
  files: readonly PolicyCiDocument[],
  findings: GovernanceDocCiFinding[],
): void {
  const requirePersonaCard = options.requirePersonaCard !== false
  const enforceForbiddenTerms = options.enforceForbiddenTerms !== false
  const enforceRequiredKeywords = options.enforceRequiredKeywords !== false
  const requireRedLines = Boolean(options.requireRedLines)

  let card: Partial<AudiencePersonaCard> | null = resolvedPersona
  let source = personaSource
  if (options.persona && typeof options.persona === 'object') {
    const parsed = AudiencePersonaCardSchema.partial().safeParse(options.persona)
    if (parsed.success) {
      card = parsed.data
      source = 'inline'
    }
  }

  const anchor = files[0]
  if (!card || !card.targetAudience?.trim()) {
    if (requirePersonaCard) {
      findings.push({
        ruleId,
        rule: 'audience_persona_check',
        severity,
        file: anchor?.label ?? '(项目)',
        fileId: anchor?.fileId ?? null,
        line: 1,
        message: '尚未配置目标受众洞悉卡（或缺少目标受众描述）',
        suggestion: '请在「目标受众洞悉卡」标签页补充目标读者/审批者画像，或从个人空间一键导入模板。',
      })
    }
    return
  }

  const hasEvaluatorsOrCriteria =
    (card.evaluators?.length ?? 0) > 0 || (card.decisionCriteria?.length ?? 0) > 0
  if (requirePersonaCard && !hasEvaluatorsOrCriteria) {
    findings.push({
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: source ?? anchor?.label ?? '(项目)',
      fileId: null,
      line: 1,
      message: '目标受众洞悉卡缺少审批/评审角色或核心决策标准',
      suggestion: '请在洞悉卡中至少补充一项评审人或核心评审标准，确保成稿评审有客观依据。',
    })
  }
  if (requireRedLines && (card.redLines?.length ?? 0) === 0) {
    findings.push({
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: source ?? anchor?.label ?? '(项目)',
      fileId: null,
      line: 1,
      message: '目标受众洞悉卡缺少业务红线声明',
      suggestion: '请在洞悉卡中明确业务红线与禁忌项。',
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
              fileId: f.fileId,
              line: i + 1,
              matched: term,
              message: `命中目标受众洞悉卡（${card.name ?? card.targetAudience}）忌讳词汇：「${term}」`,
              suggestion: `结合目标群体审美风格，删除或用更贴合行业语境的表达替换「${term}」。`,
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
          file: anchor?.label ?? '(项目)',
          fileId: anchor?.fileId ?? null,
          line: 1,
          matched: clean,
          message: `交付文档未覆盖目标受众关注的核心关键词：「${clean}」`,
          suggestion: `请在交付正文中正面回应目标群体关注的「${clean}」要点。`,
        })
      }
    }
  }
}

export function runCustomRegex(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly PolicyCiDocument[],
  findings: GovernanceDocCiFinding[],
): void {
  const pattern = typeof options.pattern === 'string' ? options.pattern : ''
  if (!pattern) {
    findings.push({
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: '.docci.json',
      fileId: null,
      line: 1,
      message: `自定义正则规则「${ruleId}」缺少有效的 pattern 表达式`,
      suggestion: '请在 CI 规则配置中填写非空正则表达式，或关闭该规则。',
    })
    return
  }
  const flags = typeof options.flags === 'string' ? options.flags : ''
  const mode = options.mode === 'require' ? 'require' : 'forbid'
  const customMessage =
    typeof options.message === 'string' && options.message.trim()
      ? options.message.trim()
      : mode === 'require'
        ? `未匹配到必备正则模式 /${pattern}/${flags}`
        : `命中禁止正则模式 /${pattern}/${flags}`

  let re: RegExp
  try {
    re = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`)
  } catch (err) {
    findings.push({
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: '.docci.json',
      fileId: null,
      line: 1,
      message: `自定义正则规则「${ruleId}」语法无效：${err instanceof Error ? err.message : String(err)}`,
      suggestion: '请修正该规则的正则表达式语法后重新运行质检。',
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
        fileId: scopedFiles[0]!.fileId,
        line: 1,
        matched: pattern,
        message: customMessage,
        suggestion: `请在目标文档中补充符合 /${pattern}/${flags} 的内容。`,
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
          fileId: f.fileId,
          line: i + 1,
          matched: m[0],
          message: customMessage,
          suggestion: `请修改或移除命中的「${m[0]}」文本。`,
          snippet: makeSnippet(line),
        })
      }
    }
  }
}

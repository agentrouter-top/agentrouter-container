// Bilingual (`en` / `zh`) Finding Message & Actionable Suggestion Formatters
// for the Shared Document CI Core (`@agentrouter-top/container-protocol`).
// ZERO Node-FS / Node-only dependencies.
import type { DocCiLocale } from './types.ts'

export interface LocalizedFindingText {
  message: string
  suggestion: string
}

export const docCiMessages = {
  targetNotFound(locale: DocCiLocale, file: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `配置的目标文档不存在：${file}`,
          suggestion: '请检查 .docci.json 中的目标文档路径，或留空以自动检查项目内全部交付文档。',
        }
      : {
          message: `Target path does not exist: ${file}`,
          suggestion: 'Check the configured target path in .docci.json or omit targets for auto-discovery.',
        }
  },
  targetSkipped(
    locale: DocCiLocale,
    label: string,
    bytes?: number,
    maxBytes?: number,
    detail?: string,
  ): LocalizedFindingText {
    const enMsg =
      detail ??
      (bytes !== undefined && maxBytes !== undefined
        ? `Skipped oversized file (${bytes} bytes > ${maxBytes} bytes)`
        : `Skipped oversized target (${label})`)
    const zhMsg =
      bytes !== undefined && maxBytes !== undefined
        ? `已跳过超大文本文件（${bytes} 字节 > ${maxBytes} 字节上限）`
        : `已跳过超大文本文件（${label}）`
    return locale === 'zh'
      ? { message: zhMsg, suggestion: '建议拆分过长的单文档以便模块化维护与质检。' }
      : {
          message: enMsg,
          suggestion: 'Split oversized documents into modular chapters for maintainability and CI checks.',
        }
  },
  exactDuplicate(locale: DocCiLocale, refFile: string, refLine: number): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `检测到完全重复段落（与 ${refFile}:${refLine} 重复）`,
          suggestion: `删除冗余重复段落，或改写为对 ${refFile}:${refLine} 的交叉引用。`,
        }
      : {
          message: `Duplicate block detected (matches ${refFile}:${refLine})`,
          suggestion: `Remove the redundant block or replace it with a cross-reference to ${refFile}:${refLine}.`,
        }
  },
  nearDuplicate(
    locale: DocCiLocale,
    refFile: string,
    refLine: number,
    pct: string,
    thrPct: string,
  ): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `检测到高度相似段落（与 ${refFile}:${refLine} 相似度 ${pct}%）`,
          suggestion: `核对并精简与 ${refFile}:${refLine} 重叠的论述，保留单一事实来源。`,
        }
      : {
          message: `Near-duplicate block detected (${pct}% >= ${thrPct}% similar to ${refFile}:${refLine})`,
          suggestion: `Consolidate overlapping content with ${refFile}:${refLine} to maintain a single source of truth.`,
        }
  },
  missingSectionEach(locale: DocCiLocale, req: string, fileLabel: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `缺少必备章节标题：「${req}」`,
          suggestion: `请在 ${fileLabel} 中补充包含「${req}」的 Markdown 标题章节。`,
        }
      : {
          message: `Missing required section heading matching '${req}'`,
          suggestion: `Add a Markdown heading matching '${req}' in ${fileLabel}.`,
        }
  },
  missingSectionAny(locale: DocCiLocale, req: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `已检查交付文档中缺少必备章节：「${req}」`,
          suggestion: `请在主交付文档中补充「${req}」章节，或在 CI 规则中调整必备章节清单。`,
        }
      : {
          message: `Missing required section heading matching '${req}' across checked deliverables`,
          suggestion: `Add a heading matching '${req}' to the deliverable or update required_sections.`,
        }
  },
  forbiddenTerm(locale: DocCiLocale, term: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `命中项目禁用词：「${term}」`,
          suggestion: `替换或删除「${term}」以符合项目术语规范；若属正当专业词，可加入允许词白名单。`,
        }
      : {
          message: `Project-disallowed term '${term}' detected`,
          suggestion: `Replace or remove '${term}', or add it to allowedTerms if intentional.`,
        }
  },
  forbiddenVariant(locale: DocCiLocale, variant: string, canonical: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `检测到非标准术语变体「${variant}」，建议统一为「${canonical}」`,
          suggestion: `将「${variant}」替换为规范术语「${canonical}」。`,
        }
      : {
          message: `Non-standard term variant '${variant}' detected; use canonical '${canonical}'`,
          suggestion: `Replace '${variant}' with canonical term '${canonical}'.`,
        }
  },
  aliasTerm(locale: DocCiLocale, alias: string, canonical: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `使用了别名「${alias}」，建议统一为规范术语「${canonical}」`,
          suggestion: `统一替换为「${canonical}」以保持全文术语一致。`,
        }
      : {
          message: `Alias '${alias}' used instead of canonical term '${canonical}'`,
          suggestion: `Standardize on canonical term '${canonical}'.`,
        }
  },
  placeholderToken(locale: DocCiLocale, token: string, custom: boolean): LocalizedFindingText {
    if (custom) {
      return locale === 'zh'
        ? {
            message: `检测到自定义占位符：「${token}」`,
            suggestion: `请补齐「${token}」对应的真实数据或文字说明。`,
          }
        : {
            message: `Unresolved custom placeholder token detected: '${token}'`,
            suggestion: `Replace custom placeholder '${token}' with finalized content.`,
          }
    }
    return locale === 'zh'
      ? {
          message: `检测到未替换占位符：「${token}」`,
          suggestion: `请补齐具体业务内容并移除「${token}」后再交付。`,
        }
      : {
          message: `Unresolved placeholder token detected: '${token}'`,
          suggestion: `Replace placeholder '${token}' with finalized content before delivery.`,
        }
  },
  numericFactMismatch(
    locale: DocCiLocale,
    key: string,
    rawVal: string,
    expected: string,
  ): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `指标「${key}」写作「${rawVal}」，与项目基准事实「${expected}」冲突`,
          suggestion: `请核对并将「${key}」统一修正为基准值「${expected}」。`,
        }
      : {
          message: `Numeric value for '${key}' is '${rawVal}', contradicting canonical fact '${expected}'`,
          suggestion: `Align '${key}' with canonical fact '${expected}'.`,
        }
  },
  numericContradiction(
    locale: DocCiLocale,
    label: string,
    rawVal: string,
    priorVal: string,
    priorFile: string,
    priorLine: number,
  ): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `指标「${label}」前后数值不一致：「${rawVal}」与 ${priorFile}:${priorLine} 中的「${priorVal}」冲突`,
          suggestion: `请确认「${label}」的唯一口径，并同步修正两处数值。`,
        }
      : {
          message: `Numeric contradiction for '${label}': '${rawVal}' conflicts with '${priorVal}' at ${priorFile}:${priorLine}`,
          suggestion: `Reconcile '${label}' so both locations report the same value.`,
        }
  },
  vaultDangling(locale: DocCiLocale, uri: string, id: string, manifestLoaded: boolean): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: manifestLoaded
            ? `个人空间悬空引用「${uri}」：未在 vault-links.json 中找到 ID「${id}」`
            : `个人空间悬空引用「${uri}」：当前项目尚未配置 vault-links.json`,
          suggestion: `请在 vault-links.json 中登记「${id}」的只读引用，或修正正文引用标识。`,
        }
      : {
          message: manifestLoaded
            ? `Dangling Vault reference '${uri}': id '${id}' not found in vault-links.json`
            : `Dangling Vault reference '${uri}': vault-links.json is missing`,
          suggestion: `Register '${id}' in vault-links.json or fix the citation URI.`,
        }
  },
  vaultNotReadOnly(locale: DocCiLocale, id: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `个人空间引用「${id}」必须保持只读（readOnly=true）`,
          suggestion: `请将 vault-links.json 中「${id}」的 readOnly 设为 true 以维持个人空间边界。`,
        }
      : {
          message: `Vault link '${id}' must remain readOnly=true to preserve Personal Vault boundary`,
          suggestion: `Set readOnly=true for '${id}' in vault-links.json.`,
        }
  },
  vaultDraftCitation(locale: DocCiLocale, uri: string, title: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `引用「${uri}」（${title}）属于内部草稿（internal_draft），不可作为正式依据`,
          suggestion: `请替换为已正式发布的个人空间资料（official_issued），或移除该依据引用。`,
        }
      : {
          message: `Vault reference '${uri}' (${title}) is an unissued internal_draft and cannot be cited as official basis`,
          suggestion: `Replace with an official_issued Vault reference or remove the citation.`,
        }
  },
  vaultSnapshotUnsafe(locale: DocCiLocale, id: string, snapPath: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `个人空间引用「${id}」声明的本地快照「${snapPath}」路径不安全或超出项目边界`,
          suggestion: `请将 localSnapshotPath 修正为项目内安全相对路径。`,
        }
      : {
          message: `Vault link '${id}' localSnapshotPath '${snapPath}' is an unsafe symlink or escapes sandbox`,
          suggestion: `Update localSnapshotPath to a safe relative file inside the workspace.`,
        }
  },
  vaultSnapshotMissing(locale: DocCiLocale, id: string, snapPath: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `个人空间引用「${id}」声明的本地快照「${snapPath}」不存在`,
          suggestion: `请重新同步个人空间只读快照或修正 localSnapshotPath。`,
        }
      : {
          message: `Vault link '${id}' localSnapshotPath '${snapPath}' does not exist`,
          suggestion: `Re-sync the Vault snapshot or fix localSnapshotPath.`,
        }
  },
  vaultSnapshotShaMismatch(
    locale: DocCiLocale,
    snapPath: string,
    expectedSha: string,
    actualSha: string,
  ): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `个人空间快照「${snapPath}」校验和不匹配（期望 ${expectedSha.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`,
          suggestion: `请确认只读快照未被手动篡改，或更新 vault-links.json 中的版本校验和。`,
        }
      : {
          message: `Vault snapshot '${snapPath}' SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
          suggestion: `Verify the read-only snapshot has not been modified or update its sha256 in vault-links.json.`,
        }
  },
  personaMissing(locale: DocCiLocale): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: '尚未配置目标受众洞悉卡（或缺少目标受众描述）',
          suggestion: '请在「目标受众洞悉卡」标签页补充目标读者/审批者画像，或从个人空间一键导入模板。',
        }
      : {
          message:
            'Audience & Evaluator Persona card (目标群体洞悉卡) is missing or lacks targetAudience; define audiencePersona in doc-project.json or personaPath before final delivery',
          suggestion: 'Define audiencePersona in doc-project.json or configure personaPath before final delivery.',
        }
  },
  personaMissingCriteria(locale: DocCiLocale): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: '目标受众洞悉卡缺少审批/评审角色或核心决策标准',
          suggestion: '请在洞悉卡中至少补充一项评审人或核心评审标准，确保成稿评审有客观依据。',
        }
      : {
          message:
            'Audience Persona card should declare at least one evaluator or decisionCriteria item so review criteria stay objective',
          suggestion: 'Add at least one evaluator or decisionCriteria item to the Audience Persona card.',
        }
  },
  personaMissingRedLines(locale: DocCiLocale): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: '目标受众洞悉卡缺少业务红线声明',
          suggestion: '请在洞悉卡中明确业务红线与禁忌项。',
        }
      : {
          message: 'Audience Persona card is missing required business redLines',
          suggestion: 'Declare business redLines in the Audience Persona card.',
        }
  },
  personaForbiddenTerm(locale: DocCiLocale, personaLabel: string, term: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `命中目标受众洞悉卡（${personaLabel}）忌讳词汇：「${term}」`,
          suggestion: `结合目标群体审美风格，删除或用更贴合行业语境的表达替换「${term}」。`,
        }
      : {
          message: `Audience Persona (${personaLabel}) disallows term '${term}'`,
          suggestion: `Remove or rephrase '${term}' to fit the target audience tone.`,
        }
  },
  personaMissingKeyword(locale: DocCiLocale, keyword: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `交付文档未覆盖目标受众关注的核心关键词：「${keyword}」`,
          suggestion: `请在交付正文中正面回应目标群体关注的「${keyword}」要点。`,
        }
      : {
          message: `Deliverables do not address Audience Persona required focus keyword '${keyword}'`,
          suggestion: `Address the required audience focus keyword '${keyword}' in the deliverable.`,
        }
  },
  regexMissingPattern(locale: DocCiLocale, ruleId: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `自定义正则规则「${ruleId}」缺少有效的 pattern 表达式`,
          suggestion: '请在 CI 规则配置中填写非空正则表达式，或关闭该规则。',
        }
      : {
          message: `custom_regex rule '${ruleId}' requires a non-empty 'pattern' string`,
          suggestion: `Provide a non-empty regex pattern for rule '${ruleId}' or disable it.`,
        }
  },
  regexInvalid(locale: DocCiLocale, ruleId: string, errMsg: string): LocalizedFindingText {
    return locale === 'zh'
      ? {
          message: `自定义正则规则「${ruleId}」语法无效：${errMsg}`,
          suggestion: '请修正该规则的正则表达式语法后重新运行质检。',
        }
      : {
          message: `Invalid regex in custom_regex rule '${ruleId}': ${errMsg}`,
          suggestion: `Fix the regular expression syntax in rule '${ruleId}'.`,
        }
  },
  regexDefault(locale: DocCiLocale, mode: 'require' | 'forbid', pattern: string, flags: string): string {
    return locale === 'zh'
      ? mode === 'require'
        ? `未匹配到必备正则模式 /${pattern}/${flags}`
        : `命中禁止正则模式 /${pattern}/${flags}`
      : mode === 'require'
        ? `Required pattern /${pattern}/${flags} was not found`
        : `Forbidden pattern /${pattern}/${flags} matched`
  },
  regexSuggestion(locale: DocCiLocale, mode: 'require' | 'forbid', patternOrMatch: string, flags = ''): string {
    return locale === 'zh'
      ? mode === 'require'
        ? `请在目标文档中补充符合 /${patternOrMatch}/${flags} 的内容。`
        : `请修改或移除命中的「${patternOrMatch}」文本。`
      : mode === 'require'
        ? `Include content matching /${patternOrMatch}/${flags} in the target document.`
        : `Modify or remove the matched text '${patternOrMatch}'.`
  },
}

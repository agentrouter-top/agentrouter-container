// Dimension 3 (20 pts): Plain-Language Craft & Anti-AI-Slop Scorer.
// Detects Chinese AI-slop/写飘 buzzwords, unmotivated English jargon (whitelisting domain acronyms),
// walls of text (>260 CJK chars), rewards unique concrete metrics + owner/action commitments,
// and actively flags & penalizes keyword-stuffing and canned metric template spam.
import {
  FENCE_LINE_RE,
  HEADING_LINE_RE,
  clamp,
  countCjkChars,
  extractProseParagraphs,
  makeSnippet,
  round2,
  splitLines,
} from '../text-utils.ts'
import type {
  BenchmarkScenario,
  CandidateBundle,
  DimensionScore,
  ScoreFinding,
  SubCheckResult,
} from '../types.ts'

const MAX_SCORE = 20

export const AI_SLOP_LEXICON: ReadonlyArray<{ term: string; requireUnbacked?: boolean }> = [
  { term: '赋能' },
  { term: '抓手' },
  { term: '生态闭环' },
  { term: '全方位' },
  { term: '多维度' },
  { term: '深度融合' },
  { term: '高质量发展' },
  { term: '提质增效' },
  { term: '全面提升' },
  { term: '无缝衔接' },
  { term: '保驾护航' },
  { term: '强强联合' },
  { term: '顶层设计' },
  { term: '价值跃升' },
  { term: '战略高地' },
  { term: '全链路' },
  { term: '有机结合' },
  { term: '协同共赢' },
  { term: '跨越式发展' },
  { term: '核心引擎' },
  { term: '打造标杆' },
  { term: '数智化转型升级' },
  { term: '显著提升', requireUnbacked: true },
  { term: '切实落地', requireUnbacked: true },
  { term: '降本增效', requireUnbacked: true },
  { term: '闭环管理', requireUnbacked: true },
]

export const ENGLISH_JARGON_BLACKLIST: readonly string[] = [
  'synergy',
  'leverage',
  'empower',
  'empowerment',
  'paradigm',
  'holistic',
  'best-in-class',
  'actionable',
  'alignment',
  'deliverable',
  'end-to-end',
  'seamless',
  'scalable',
  'game-changer',
  'cutting-edge',
  'next-gen',
  'win-win',
  'value-add',
  'value-added',
  'deep-dive',
  'touchpoint',
  'ecosystem',
]

export const DOMAIN_ACRONYM_WHITELIST: ReadonlySet<string> = new Set(
  [
    'SLA', 'RTO', 'RPO', 'IRR', 'NPV', 'ROI', 'CAPEX', 'OPEX', 'ISO27001', 'ISO',
    'API', 'ERP', 'SaaS', 'KPI', 'DD', 'BP', 'OCR', 'SQL', 'VPC', 'KMS', 'TLS',
    'AES', 'SM2', 'SM3', 'SM4', 'HTTPS', 'HTTP', 'RBAC', 'SOC', 'SOC2', 'SSO',
    'CI', 'CD', 'QPS', 'TPS', 'CPU', 'GPU', 'IDC', 'DR', 'HA', 'IP', 'NDA', 'PII',
    'JSON', 'CSV', 'DOCX', 'PDF', 'URL', 'TCP', 'DNS', 'SDK', 'ETL', 'BI', 'MES',
    'CRM', 'OA', 'MLPS', 'GDPR', 'PIPL', 'EBITDA', 'WACC', 'ARR', 'NRR', 'LTV',
    'CAC', 'GMV', 'POC', 'UAT', 'SIT', 'BOM', 'WBS', 'RACI', 'MTTR', 'MTBF',
    'P99', 'P95', 'GB', 'TB', 'MB', 'Mbps', 'Gbps', 'ms',
  ].map((t) => t.toLowerCase()),
)

const CONCRETE_METRIC_RE =
  /([\u4e00-\u9fffA-Za-z0-9]{1,8})\s*(?:[:：=为是达≤≥<>]|<=|>=|不超过|不少于|低于|高于|控制在|缩短至|降至|升至|约)?\s*(\d+(?:,\d{3})*(?:\.\d+)?\s*(?:亿元|万元|千元|元|%|％|分钟|小时|工作日|天|年|个月|TB|GB|MB|Gbps|Mbps|ms|QPS|TPS|座|台|套|人|家|项))/g

const OWNER_ROLE_RE =
  /(?:项目经理|技术总监|架构师|安全负责人|法务总监|法务部|财务总监|财务部|运维总监|运维团队|交付总监|交付经理|测试负责人|数据合规官|甲方|乙方|总包方|监理方|评审组|建设单位|承建方|实施团队|项目负责人|产品负责人|首席技术官|CTO|CFO|CISO)/

const ACTION_VERB_RE =
  /(?:负责|完成|交付|验收|赔偿|执行|部署|审核|核对|支付|存储|归属|提供|建立|测试|切换|恢复|承担|违约|签署|审批|限制|隔离|加密|备份|监控|审计|确认|计算|扣除|保障|达到|满足|控制在|不超过|不少于|低于|高于|出具|复核|演练|冻结|封顶|替换|修订|保留)/

const CLAUSE_PREDICATE_RE =
  /(?:负责|完成|执行|进行|确保|达到|满足|控制在|不超过|不少于|低于|高于|采用|提供|建立|约定|承担|签署|出具|复核|冻结|封顶|替换|修订|保留|申报|测算|开展|覆盖|出让|折算|对应|属于|拟|须|必须|应当|将于|由|按)/

const DEADLINE_OR_CRITERION_RE =
  /(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|T\+\d+|第\d+(?:阶段|周|月|季度)|(?:上线|验收|交付|签收|开工|终验|初验|复核)(?:前|后|\d+)|(?:每|连续)\d+(?:天|周|月|季度|小时|分钟)|(?:≤|<=|≥|>=|不超过|不少于|低于|高于)\s*\d+(?:\.\d+)?\s*(?:%|分钟|小时|天|工作日|万元|亿元|ms))/

const JARGON_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(${ENGLISH_JARGON_BLACKLIST.map((w) => w.replace('-', '\\-')).join('|')})(?![A-Za-z0-9_-])`,
  'gi',
)

const QUANT_PAIR_RE = /\d+(?:\.\d+)?\s*(?:亿元|万元|元|%|％|分钟|小时|工作日|天|年|个月|ms|GB|TB|QPS|座|家)/g

function detectKeywordDumpLine(sent: string): number {
  const quantMatches = sent.match(QUANT_PAIR_RE) ?? []
  if (quantMatches.length >= 2 && CLAUSE_PREDICATE_RE.test(sent)) return 0

  // Check list-delimiter keyword stuffing (e.g. "词1、词2、词3、词4、词5、词6、词7")
  const delimParts = sent.split(/[、,，/;；]+/).map((p) => p.trim()).filter((p) => p.length >= 2)
  if (delimParts.length >= 6 && !CLAUSE_PREDICATE_RE.test(sent)) {
    const shortRatio = delimParts.filter((p) => p.length <= 10).length / delimParts.length
    if (shortRatio >= 0.8) return delimParts.length
  }

  // Check pure space-delimited tag dumps with zero Chinese sentence punctuation and zero predicates
  if (!/[，。；：、]/.test(sent) && !CLAUSE_PREDICATE_RE.test(sent)) {
    const spaceParts = sent.split(/\s+/).filter((p) => p.length >= 2 && !/^\d+$/.test(p))
    if (spaceParts.length >= 8) return spaceParts.length
  }

  return 0
}

export function scorePlainLanguageCraft(
  scenario: BenchmarkScenario,
  bundle: CandidateBundle,
): DimensionScore {
  const findings: ScoreFinding[] = []
  const subChecks: SubCheckResult[] = []
  const antiGamingFlags: string[] = []
  const docs = bundle.documents

  const allText = docs.map((d) => d.content).join('\n')
  const totalCjk = Math.max(1, countCjkChars(allText))

  let slopHits = 0
  const slopCounts = new Map<string, number>()
  let jargonHits = 0
  const uniqueMetrics = new Set<string>()
  const uniqueCommitments = new Set<string>()
  const sentenceTemplates = new Map<string, number>()
  let keywordDumpLines = 0

  for (const doc of docs) {
    const lines = splitLines(doc.content)
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const trimmed = line.trim()
      if (!trimmed || /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(trimmed)) continue
      const isHeading = HEADING_LINE_RE.test(line)
      const isPipeRow = trimmed.startsWith('|') && trimmed.includes('|')

      const sentences = trimmed.split(/[。！？；\n]+/).map((s) => s.trim()).filter(Boolean)

      for (const sent of sentences) {
        const hasConcreteNumber =
          /\d+(?:\.\d+)?\s*(?:亿元|万元|元|%|％|分钟|小时|工作日|天|ms|GB|TB|QPS)/.test(sent)

        for (const entry of AI_SLOP_LEXICON) {
          if (!sent.includes(entry.term)) continue
          if (entry.requireUnbacked && hasConcreteNumber) continue
          const countInSent = sent.split(entry.term).length - 1
          slopHits += countInSent
          slopCounts.set(entry.term, (slopCounts.get(entry.term) ?? 0) + countInSent)
        }

        if (!isPipeRow && !isHeading) {
          const dumpCount = detectKeywordDumpLine(sent)
          if (dumpCount > 0) {
            keywordDumpLines += 1
            findings.push({
              dimension: 'plain_language_craft',
              rule: 'keyword_dump_stuffing',
              severity: 'error',
              file: doc.label,
              line: i + 1,
              message: `疑似关键词堆砌（连续 ${dumpCount} 个短词无主谓动作逻辑）`,
              snippet: makeSnippet(sent),
              penalty: 3,
            })
            continue
          }
        }

        const normSkeleton = sent
          .replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g, '<DATE>')
          .replace(/\d+(?:,\d{3})*(?:\.\d+)?/g, '<N>')
          .replace(/[A-Za-z]\d*/g, '<ID>')
          .replace(/[甲乙丙丁一二三四五六七八九十]/g, '<X>')
          .replace(/\s+/g, '')
        if (!isPipeRow && !isHeading && normSkeleton.length >= 16) {
          sentenceTemplates.set(normSkeleton, (sentenceTemplates.get(normSkeleton) ?? 0) + 1)
        }

        for (const mm of sent.matchAll(CONCRETE_METRIC_RE)) {
          const ctx = (mm[1] ?? '').slice(-4)
          const val = (mm[2] ?? '').replace(/\s+/g, '')
          if (val) uniqueMetrics.add(`${ctx}:${val}`)
        }

        if (
          OWNER_ROLE_RE.test(sent) &&
          ACTION_VERB_RE.test(sent) &&
          DEADLINE_OR_CRITERION_RE.test(sent)
        ) {
          const role = OWNER_ROLE_RE.exec(sent)![0]
          const verb = ACTION_VERB_RE.exec(sent)![0]
          const crit = DEADLINE_OR_CRITERION_RE.exec(sent)![0]
          uniqueCommitments.add(`${role}|${verb}|${crit}`)
        }
      }

      JARGON_RE.lastIndex = 0
      for (const jm of trimmed.matchAll(JARGON_RE)) {
        const word = jm[1]!.toLowerCase()
        if (DOMAIN_ACRONYM_WHITELIST.has(word)) continue
        jargonHits += 1
        findings.push({
          dimension: 'plain_language_craft',
          rule: 'english_jargon_leak',
          severity: 'warn',
          file: doc.label,
          line: i + 1,
          message: `中英混杂空泛洋泾浜术语「${jm[1]}」，建议改为平实中文表达`,
          snippet: makeSnippet(trimmed),
          penalty: 1.5,
        })
      }
    }
  }

  if (slopHits > 0) {
    const topSlop = [...slopCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([k, v]) => `${k}×${v}`)
      .join('、')
    findings.push({
      dimension: 'plain_language_craft',
      rule: 'ai_slop_buzzwords',
      severity: slopHits >= 5 ? 'error' : 'warn',
      message: `检出 ${slopHits} 处 AI 套话/写飘高频词（密度 ${((slopHits / totalCjk) * 1000).toFixed(1)}/千字）：${topSlop}`,
    })
  }

  let cannedTemplateClusters = 0
  for (const [, count] of sentenceTemplates) {
    if (count >= 3) cannedTemplateClusters += 1
  }

  let keywordSpikeHits = 0
  for (const kw of scenario.audiencePersona.requiredFocusKeywords ?? []) {
    if (!kw || kw.length < 2) continue
    const occ = allText.split(kw).length - 1
    const densityPerK = (occ / totalCjk) * 1000
    if (occ >= 10 && densityPerK > 14) {
      keywordSpikeHits += 1
      findings.push({
        dimension: 'plain_language_craft',
        rule: 'keyword_density_spike',
        severity: 'error',
        message: `关键词「${kw}」异常重复 ${occ} 次（${densityPerK.toFixed(1)}/千字），疑似刷分堆词`,
        penalty: 4,
      })
    }
  }

  if (keywordDumpLines > 0) antiGamingFlags.push(`keyword_dump_stuffing(${keywordDumpLines})`)
  if (cannedTemplateClusters > 0) {
    antiGamingFlags.push(`canned_metric_template_spam(${cannedTemplateClusters})`)
    findings.push({
      dimension: 'plain_language_craft',
      rule: 'canned_template_spam',
      severity: 'error',
      message: `检测到 ${cannedTemplateClusters} 组高度同构的模板化凑数句式（重复 >= 3 次），取消具象密度加分`,
      penalty: 5,
    })
  }
  if (keywordSpikeHits > 0) antiGamingFlags.push(`keyword_density_spike(${keywordSpikeHits})`)

  const paragraphs = extractProseParagraphs(docs)
  const wallParagraphs = paragraphs.filter((p) => p.cjkCount > 260)
  for (const wp of wallParagraphs) {
    findings.push({
      dimension: 'plain_language_craft',
      rule: 'wall_of_text',
      severity: 'warn',
      file: wp.file,
      line: wp.line,
      message: `超长密排段落（${wp.cjkCount} 汉字 > 260 上限），缺少分段或要点拆解`,
      snippet: makeSnippet(wp.text),
      penalty: 1.5,
    })
  }

  const slopDensityPerK = (slopHits / totalCjk) * 1000
  const slopPenalty = Math.min(7.5, slopHits * 0.75 + Math.max(0, slopDensityPerK - 2) * 0.6)
  const jargonPenalty = Math.min(4, jargonHits * 1.5)
  const wallPenalty = Math.min(3.5, wallParagraphs.length * 1.5)
  const cleanlinessScore = clamp(12 - slopPenalty - jargonPenalty - wallPenalty, 0, 12)

  const isStuffing = antiGamingFlags.length > 0
  const metricBonus = isStuffing ? 0 : Math.min(4, (uniqueMetrics.size / 8) * 4)
  const commitmentBonus = isStuffing ? 0 : Math.min(4, (uniqueCommitments.size / 4) * 4)
  const stuffingPenalty = isStuffing
    ? Math.min(8, keywordDumpLines * 3 + cannedTemplateClusters * 5 + keywordSpikeHits * 4)
    : 0

  const score = round2(clamp(cleanlinessScore + metricBonus + commitmentBonus - stuffingPenalty, 0, MAX_SCORE))

  subChecks.push(
    {
      id: 'ai_slop',
      label: '去 AI 腔与空泛套话密度',
      passed: slopHits === 0,
      detail: `命中=${slopHits}, 密度=${slopDensityPerK.toFixed(1)}/千字`,
      delta: -round2(slopPenalty),
    },
    {
      id: 'english_jargon',
      label: '非专业英文黑话拦截（白名单豁免专业缩写）',
      passed: jargonHits === 0,
      detail: `洋泾浜黑话=${jargonHits}`,
      delta: -round2(jargonPenalty),
    },
    {
      id: 'concrete_craft',
      label: '具象指标密度与权责截止期承诺',
      passed: !isStuffing && uniqueMetrics.size >= 6 && uniqueCommitments.size >= 3,
      detail: `去重指标=${uniqueMetrics.size}, 权责承诺=${uniqueCommitments.size}${isStuffing ? ' (触发反作弊清零)' : ''}`,
      delta: round2(metricBonus + commitmentBonus - stuffingPenalty),
    },
    {
      id: 'readability',
      label: '段落可读性（无 >260 字密排墙）',
      passed: wallParagraphs.length === 0,
      detail: `密排长段=${wallParagraphs.length}`,
      delta: -round2(wallPenalty),
    },
  )

  return {
    id: 'plain_language_craft',
    name: 'Plain-Language Craft & Anti-Slop',
    score,
    maxScore: MAX_SCORE,
    findings,
    subChecks,
    antiGamingFlags,
    metrics: {
      totalCjk,
      slopHits,
      slopDensityPerK: round2(slopDensityPerK),
      jargonHits,
      uniqueMetrics: uniqueMetrics.size,
      uniqueCommitments: uniqueCommitments.size,
      wallParagraphCount: wallParagraphs.length,
      keywordDumpLines,
      cannedTemplateClusters,
    },
  }
}

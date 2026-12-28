// Swarm post sanitization, agent label formatting, mention extraction,
// semantic tag classification, and safe swarm directory resolution.
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { SpecialistRoleProfile } from '@agentrouter-top/container-protocol'
import { sanitizeEdgeText } from '../../edge-filter.ts'
import { isSafeConversationId, resolveAgyAppDataDir } from '../../subagent-tree.ts'
import { sanitizeWatchCustomerSummary } from '../prompt-safety.ts'
import { DEFAULT_MAX_SUMMARY_CHARS, type SwarmBoardPostTag } from './types.ts'

const GENERIC_AGENT_LABELS: Readonly<Record<string, string>> = {
  coordinator: '项目总控',
  monitor: '进度巡检',
  all: '全体专才',
  team: '协作团队',
  analyst: '需求分析专员',
  drafter: '主笔专员',
  writer: '主笔撰稿',
  reviewer: '合规复核官',
  verifier: '质量验收官',
  qa: '质量核验官',
  compliance: '合规审查官',
  assembler: '交付负责人',
  lead: '交付负责人',
  designer: '视觉设计师',
  architect: '方案架构师',
  researcher: '资料调研员',
  worker: '协作专员',
  agent: '协作专员',
}

const SHELL_COMMAND_LINE_RE =
  /^\s*(?:\$|PS\s+[^>]+>|>\s*)?(?:git|npm|npx|node|pnpm|yarn|kubectl|docker|ssh|scp|curl|wget|pwsh|powershell|bash|sh|cmd|chmod|chown|mkdir|rm|cp|mv|ls|cat|grep|rg|sed|awk|python|python3|pip|vitest|tsc|gh|Get-ChildItem|Get-Content|Set-Location|Select-String|Remove-Item|Copy-Item)\b.*$/gim

const INLINE_SHELL_CMD_RE =
  /`(?:git|npm|npx|node|kubectl|docker|ssh|curl|pwsh|powershell|rm\s+-rf|cd\s+|gh\s+|vitest|tsc)[^`\n]{0,240}`/gi

const EXTRA_SECRET_RES: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:DATABASE_URL|API_KEY|ACCESS_TOKEN|SECRET_KEY|PASSWORD|PRIVATE_KEY|AR_[A-Z0-9_]*(?:TOKEN|SECRET|KEY))\s*[:=]\s*[^\s"'`,;)}\]]+/gi,
]

const INTERNAL_SWARM_JARGON_RES: readonly RegExp[] = [
  /\b(?:worktree|origin\/main|origin\/dev|HEAD|SHA|sha256:[a-f0-9]+)\b/gi,
  /\b(?:Vitest|typecheck|tsc|ESLint|Playwright|Chromium|JSDOM|Zod|JSONL|SSE|DOM|HTTP\s*\d{3})\b/gi,
  /\b(?:check-module-ownership(?:\.mjs)?|MODULE_OWNERSHIP\.json|package-lock\.json|tsconfig\.json)\b/gi,
  /\b(?:board\.jsonl|members\.json|plan\.json|swarm\.json|transcript\.jsonl|watch\.log|settings\.json)\b/gi,
  /\b(?:cloud_mcp|MCP|innerHTML|outerHTML|insertAdjacentHTML|k3s|GHCR|PVC|PID|coolify|ghcr\.io\/[^\s)]+)\b/gi,
  /\b(?:prj|fil|ann|crd|hld|loc|gst|wave|dispatch|node)_[A-Za-z0-9_-]{3,}\b/gi,
  /\bcontainer_[a-z_]+\b/gi,
  /\bPR\s*#\d+\b/gi,
  /\b(?:feat|fix|chore|refactor)\/[a-z0-9._/-]+\b/gi,
  /@\s*`?[a-f0-9]{7,40}`?/gi,
  /`[a-f0-9]{7,40}`/gi,
  /\(\s*#\d+\s*\)/g,
  /(?:^|(?<=\s))#\d{1,5}(?=\s|[，。、,.：:;；)）]|$)/g,
]

export function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function stableHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

/**
 * Safely resolve `<appDataDir>/brain/<conversationId>/.system_generated/swarm`.
 * Strictly rejects path-traversal or multi-segment `conversationId` values.
 */
export function getAgySwarmDir(
  conversationId: string,
  options: { appDataDir?: string; env?: Record<string, string | undefined> } = {},
): string {
  const cleanId = conversationId.trim()
  if (!isSafeConversationId(cleanId)) {
    throw new Error(`Invalid conversationId for swarm directory: ${conversationId}`)
  }
  const baseDir = options.appDataDir
    ? path.resolve(options.appDataDir)
    : resolveAgyAppDataDir(options.env)
  return path.join(baseDir, 'brain', cleanId, '.system_generated', 'swarm')
}

/**
 * Convert an internal agent roster name into a friendly customer-facing label.
 */
export function formatSwarmAgentLabel(
  rawName: string | null | undefined,
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[],
): string {
  const clean = String(rawName ?? '')
    .replace(/^@+/, '')
    .trim()
  if (!clean) return '协作专员'

  const lower = clean.toLowerCase()
  if (specialists && specialists.length > 0) {
    for (const s of specialists) {
      if (s.id.toLowerCase() === lower && s.label.trim()) {
        return s.label.trim()
      }
    }
  }

  if (GENERIC_AGENT_LABELS[lower]) {
    return GENERIC_AGENT_LABELS[lower]!
  }

  // If already contains CJK characters, sanitize and keep readable display name
  if (/[\u4e00-\u9fff]/.test(clean)) {
    return sanitizeEdgeText(clean, { maxChars: 24 }) || '协作专员'
  }

  // Heuristic friendly role mapping for hyphenated/underscored swarm worker names
  if (/(?:verify|verifier|audit|check)/.test(lower)) return '质量验收官'
  if (/(?:compliance|review|qa|guard)/.test(lower)) return '合规复核官'
  if (/(?:writer|draft|copy|doc|masterdoc|content)/.test(lower)) return '主笔撰稿'
  if (/(?:analyst|research|triage|intake|mining)/.test(lower)) return '需求分析师'
  if (/(?:ui|polish|design|visual|style|frontend|preview|board)/.test(lower)) return '界面体验专员'
  if (/(?:entitlement|billing|commerce|pricing|quota)/.test(lower)) return '权益方案专员'
  if (/(?:deploy|ops|infra|relay|bridge|server)/.test(lower)) return '交付协同专员'
  if (/(?:lead|assemble|coordinator|chief)/.test(lower)) return '交付负责人'

  // Safe humanized fallback (no raw underscores/hyphens)
  const parts = clean
    .split(/[-_]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
  return parts.join(' ').slice(0, 24) || '协作专员'
}

/**
 * Extract deduplicated `@agent` target names mentioned in a board message.
 */
export function extractSwarmMentions(rawText: string, fromAgent?: string): string[] {
  if (!rawText) return []
  const selfLower = (fromAgent ?? '').trim().toLowerCase()
  const found: string[] = []
  const seen = new Set<string>()
  const re = /(?:^|[\s(（【\[,:：;；])@([a-zA-Z0-9\u4e00-\u9fff][a-zA-Z0-9_\-\u4e00-\u9fff]{0,31})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rawText)) !== null) {
    const candidate = m[1]!.trim()
    const lower = candidate.toLowerCase()
    if (!candidate || lower === selfLower || seen.has(lower)) continue
    // Skip email-like or hex-SHA mentions
    if (/^[a-f0-9]{7,40}$/i.test(candidate)) continue
    seen.add(lower)
    found.push(candidate)
    if (found.length >= 6) break
  }
  return found
}

/**
 * Classify a swarm board post into one of the 6 UI semantic tags.
 */
export function classifySwarmPostTag(
  rawText: string,
  kind?: string,
  toAgents: readonly string[] = [],
): SwarmBoardPostTag {
  const text = String(rawText || '').trim()
  if (!text) return 'update'

  // Explicit [done] marker (standard swarm completion convention)
  if (/(?:^|\s)\[done\]/i.test(text)) {
    return 'done'
  }

  // Verification / QA PASS (must not be a failure/rejection notice)
  const hasPassSignal =
    /(?:\*\*PASS\*\*|\bPASS\b|验收通过|复核通过|审核通过|质检通过|校验通过|已通过验收|cleared\s+to\s+(?:open\s+pr|merge))/i.test(
      text,
    )
  const hasRejectSignal =
    /(?:\*\*FAIL\*\*|\bFAIL\b|\bREJECT(?:ED)?\b|挑刺|打回|退回|发现.{0,24}(?:冲突|偏差|问题|缺陷|漏洞|不一致|错误|疏漏|遗漏|漏项)|需(?:要)?(?:修复|修改|修订|整改|补充)|请(?:修订|修正|整改|修改)|blocking|blocker|fixes?\s+needed|mismatch|regression\s+found)/i.test(
      text,
    )

  if (hasRejectSignal) {
    return 'challenge'
  }
  if (hasPassSignal) {
    return 'verified'
  }

  // Fix / resolved response
  if (
    /(?:已修复|修复完成|已修正|已解决|已按.{0,12}(?:修改|修订|修复)|both\s+fixes|fixes?\s+(?:from|are)\s+applied|\bfixed\b|resolved\s+(?:all|the)\s+(?:issues?|findings?))/i.test(
      text,
    )
  ) {
    return 'fix'
  }

  // Explicit completion prose without [done]
  if (/(?:已完工|全部完成|交付完成|任务已完成|all\s+\d+\/\d+\s+.*(?:complete|passed))/i.test(text)) {
    return 'done'
  }

  // Handoff / brief / delegation / review request targeting another specialist
  if (
    kind === 'brief' ||
    (toAgents.length > 0 &&
      /(?:交接|请.{0,12}(?:核验|验收|复核|接手|继续|处理|审阅)|已分派|handoff|ready\s+for\s+(?:review|verification)|please\s+(?:verify|review)|ping\s+@|owned\s+by)/i.test(
        text,
      ))
  ) {
    return 'handoff'
  }

  if (toAgents.length > 0 && !toAgents.every((a) => a.toLowerCase() === 'coordinator')) {
    return 'handoff'
  }

  return 'update'
}

function defaultSummaryForTag(
  tag: SwarmBoardPostTag,
  toLabels: readonly string[],
  kind?: string,
): string {
  const target = toLabels.length > 0 ? `@${toLabels[0]}` : ''
  if (kind === 'brief') {
    return target ? `已分派专项任务给 ${target} 并启动协同处理` : '已分派专项任务并启动协同处理'
  }
  switch (tag) {
    case 'handoff':
      return target ? `已完成当前环节并交接给 ${target} 继续推进` : '已完成当前环节并进入下一协同阶段'
    case 'challenge':
      return target ? `发现待完善项，已反馈给 ${target} 补充修订` : '复核发现待完善项，正在安排修订'
    case 'fix':
      return '已根据复核意见完成修订并同步更新'
    case 'verified':
      return '质量复核与一致性校验已通过'
    case 'done':
      return '本阶段专项任务已全部完成并同步成果'
    default:
      return '已同步最新协同进展并持续推进'
  }
}

/**
 * Strictly sanitize & de-jargonize raw swarm board text before it leaves the local bridge NIC.
 * Strips local OS paths, UNC paths, tokens/secrets, raw fenced code/shell commands, and internal jargon.
 */
export function sanitizeSwarmPostText(
  raw: string | null | undefined,
  options: {
    maxChars?: number
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
    kind?: string
    tag?: SwarmBoardPostTag
    toLabels?: readonly string[]
  } = {},
): string {
  const maxChars = Math.max(24, options.maxChars ?? DEFAULT_MAX_SUMMARY_CHARS)
  if (!raw || !String(raw).trim()) {
    return options.tag ? defaultSummaryForTag(options.tag, options.toLabels ?? [], options.kind) : ''
  }

  let text = String(raw)

  // 1. For lengthy coordinator briefs, extract only the headline / first clean title line
  if (options.kind === 'brief') {
    const firstNonEmpty = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('###') && !l.startsWith('---'))
    text = firstNonEmpty ?? text.slice(0, 260)
  }

  // 2. Strip fenced code blocks completely (often shell commands, JSON dumps, diffs)
  text = text.replace(/```[\s\S]*?```/g, ' ')

  // 3. Strip explicit shell command lines and backticked shell commands
  text = text.replace(SHELL_COMMAND_LINE_RE, ' ')
  text = text.replace(INLINE_SHELL_CMD_RE, ' ')

  // 4. Redact additional credentials/tokens before general edge sanitization
  for (const re of EXTRA_SECRET_RES) {
    text = text.replace(re, '[REDACTED]')
  }

  // 5. Run core edge sanitizer FIRST so full Windows/POSIX paths (`C:\Users\...\secret.env`,
  //    `D:\AgentTeam\...\db.ts`, `/Users/.../key.pem`), <think>/<thought>, Bearer/ar_brg_/art_/sk-,
  //    and forbidden jargon are cleanly removed as whole paths before stripping bare filenames.
  text = sanitizeEdgeText(text, { secrets: options.secrets })

  // 6. Strip remaining UNC paths, .system_generated, .gemini, relative repo/code paths, and code filenames
  text = text.replace(/\\\\[A-Za-z0-9._-]+\\[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]+/g, '')
  text = text.replace(/`?[A-Za-z0-9_./\\-]*\.system_generated[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]*`?/gi, '')
  text = text.replace(/`?[A-Za-z0-9_./\\-]*\.gemini[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]*`?/gi, '')
  text = text.replace(
    /`?(?:apps|packages|docs|scripts|server|web|src|test)\/[A-Za-z0-9_./\\*-]+`?/gi,
    '',
  )
  text = text.replace(
    /`?[A-Za-z0-9_.-]+\.(?:jsonl|json|tsx|jsx|ts|js|mjs|cjs|css|html|yaml|yml|sh|ps1|bat|cmd|log|env)`?(?=$|[\s"'`<>()[\]（）【】《》，,。.;；！？!?])/gi,
    '',
  )

  // 7. Strip [路径已隐藏] / [REDACTED] and leftover Bearer prefixes cleanly so user copy reads naturally
  text = text.replace(/\[路径已隐藏\]/g, '')
  text = text.replace(/\bBearer\s+\[REDACTED\]/gi, '')
  text = text.replace(/\[REDACTED\]/g, '')
  text = text.replace(/\bBearer\b/gi, '')

  // 8. Strip leading @mentions and [done] tags from summary body (structured fields already carry them!)
  text = text.replace(/^(?:@[a-zA-Z0-9_\-\u4e00-\u9fff]+\s*)+/g, '')
  text = text.replace(/^\[done\]\s*/i, '')
  text = text.replace(/^\*\*PASS\*\*\s*(?:on\b)?\s*/i, '验收通过：')
  text = text.replace(/^\*\*FAIL\*\*\s*(?:on\b)?\s*/i, '发现待修复问题：')

  // 9. Strip markdown headings, bold/code markup, URLs, and internal engineering jargon
  text = text.replace(/https?:\/\/[^\s)）\]>]+/gi, '')
  text = text.replace(/^#{1,6}\s+/gm, '')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/`([^`]+)`/g, '$1')
  for (const re of INTERNAL_SWARM_JARGON_RES) {
    text = text.replace(re, '')
  }

  // 10. Run watch customer summary normalizer for specialist role labels & internal dispatch cleanup
  text = sanitizeWatchCustomerSummary(text, undefined, options.specialists)

  // 11. Collapse multi-line bullet dumps into a clean human summary, skipping lines emptied by redaction
  const cleanLines = text
    .split(/\r?\n+/)
    .map((line) =>
      line
        .replace(/^[-*•\d.)\s]+/, '')
        .replace(/\s{2,}/g, ' ')
        .trim(),
    )
    .filter((line) => {
      if (line.length < 4) return false
      if (/^[^\p{L}\p{N}]+$/u.test(line)) return false
      // Skip fragment lines that were merely path/secret preambles ("读取 和 与", "凭据")
      if (/^(?:读取|查看|凭据|密钥|路径|文件|命令|执行|在|和|与|及|的|了|[:：，,。\s])+$/.test(line)) {
        return false
      }
      return true
    })
  let compact = cleanLines.slice(0, 4).join('；')
  compact = compact
    .replace(/\(\s*[,;·•\s-]*\)/g, '')
    .replace(/（\s*[,;，；·•\s-]*）/g, '')
    .replace(/[，,、；;：:]\s*[，,、；;：:]+/g, '，')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·•—–\-:：，,；;]+|[\s·•—–\-:：，,；;]+$/g, '')
    .trim()

  if (!compact || compact.length < 4 || /^[^\p{L}\p{N}]+$/u.test(compact)) {
    return options.tag ? defaultSummaryForTag(options.tag, options.toLabels ?? [], options.kind) : ''
  }

  const chars = Array.from(compact)
  if (chars.length > maxChars) {
    return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
  }
  return compact
}

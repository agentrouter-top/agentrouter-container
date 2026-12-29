// Chat-First (95% Alignment Mode) Watch enforcement, soft intent detection & Frontdesk prompt contract.
import { isChatFirstProject, type Project, type ProjectEvent } from '@agentrouter-top/container-protocol'

export const CHAT_FIRST_ALIGNMENT_HOLD_REASON = 'chat_first_alignment_hold' as const

export interface ChatFirstIntentSignal {
  detected: boolean
  matchedPhrases: string[]
  triggerExcerpt: string | null
}

const CHAT_FIRST_INTENT_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: '先跟我聊', pattern: /(?:先|逐步|一步步|慢慢)(?:跟|和|与)我聊/ },
  { label: '先聊清楚', pattern: /先聊(?:一聊|聊|清楚|透|明白|一下)/ },
  { label: '先对齐', pattern: /先(?:对齐|沟通|讨论|定方向|定框架|敲定(?:方向|思路|框架))/ },
  { label: '出多方案选择', pattern: /(?:出|给|列|提供)\s*(?:[2-5二两三四五]|几个|多个)\s*个?(?:具体)?(?:方案|思路|方向|选项)(?:给我|让我|供)?选?/ },
  { label: '方案给我选', pattern: /(?:几个|多个|[2-5二两三四五]个?)(?:方案|选项|方向).{0,8}(?:给我选|让我选|选一下|挑一个)/ },
  { label: '先别出成品', pattern: /(?:先别|别急着|不要急着|暂不|暂时别|先不要)(?:出成品|出稿|出正文|动文件|改文件|写正文|直接(?:生成|改|写|出))/ },
  { label: 'chat_first_en', pattern: /\b(?:chat first|align first|discuss first|don'?t draft yet|hold off on drafting|give me (?:2[-–]3|two or three|3|three|a few) options)\b/i },
]

const DIRECT_EXECUTION_OVERRIDE_RE =
  /(?:不用先聊|别聊了|跳过对齐|确认对齐[，,]?\s*开始执行|直接出成品|直接开始执行|直接生成(?:最终|正式|Word|PPT|PDF|文档)?)/i

function extractCustomerMessageTexts(
  customerMessages: readonly (string | ProjectEvent)[],
): string[] {
  const texts: string[] = []
  for (const item of customerMessages) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed && !trimmed.startsWith('/')) texts.push(trimmed)
      continue
    }
    if (item.actor.role !== 'customer') continue
    if (item.payload.kind !== 'text') continue
    const trimmed = item.payload.body.trim()
    if (trimmed && !trimmed.startsWith('/')) texts.push(trimmed)
  }
  return texts
}

/**
 * Pure heuristic detector for explicit customer alignment / "chat first" phrases on an
 * `autonomous` project. Strictly read-only & non-coercive: returns a signal used to inject
 * a gentle Layer-3 soft nudge without mutating server `collaborationMode`.
 */
export function detectChatFirstIntentSignal(
  customerMessages: readonly (string | ProjectEvent)[],
): ChatFirstIntentSignal {
  const texts = extractCustomerMessageTexts(customerMessages)
  if (texts.length === 0) {
    return { detected: false, matchedPhrases: [], triggerExcerpt: null }
  }

  const matched = new Set<string>()
  let triggerExcerpt: string | null = null

  for (const text of texts) {
    if (DIRECT_EXECUTION_OVERRIDE_RE.test(text)) continue
    let textMatched = false
    for (const rule of CHAT_FIRST_INTENT_PATTERNS) {
      const hit = text.match(rule.pattern)
      if (hit) {
        matched.add(hit[0].trim() || rule.label)
        textMatched = true
      }
    }
    if (textMatched && triggerExcerpt === null) {
      const compact = text.replace(/\s+/g, ' ').trim()
      triggerExcerpt = compact.length > 100 ? `${compact.slice(0, 99)}…` : compact
    }
  }

  return {
    detected: matched.size > 0,
    matchedPhrases: [...matched],
    triggerExcerpt,
  }
}

export function isChatFirstAlignmentActive(
  project: Pick<Project, 'collaborationMode'> | null | undefined,
): boolean {
  return isChatFirstProject(project)
}

export function buildChatFirstAlignmentPromptLines(
  project: Pick<Project, 'collaborationMode'> | null | undefined,
): string[] {
  if (!isChatFirstAlignmentActive(project)) return []
  return [
    '## 聊天模式（先聊清楚 / 95% 对齐）— Hard Dialogue-Only Guard',
    '- **Active Collaboration Mode**: `chat_first`（聊天模式 · 先聊清楚）。在需求对齐度达到 **≥95%** 且用户明确点击 **「确认对齐，开始执行」**（或切换至 `自主推进`）之前，严格保持**仅对话澄清**：',
    '  1. **禁止改动文件与派发执行**：本模式下**严禁**写入/修改任何工作区或交付文件、**严禁**调用 `container_dispatch_specialist` 或触发后台制作/构建任务；可只读查看已有参考材料以辅助澄清。',
    '  2. **每轮必须给出 3 个具体方案并标注「推荐」**：每次澄清回复都必须提供 **3 个具体可落地的选项/建议**（如 `方案 1`、`方案 2`、`方案 3`），并在最合适的一项上清晰标注 **`推荐`**，简明说明推荐理由与权衡。',
    '  3. **≥95% 对齐收口引导**：在回复中自然同步当前对齐判断；当核心目标、范围边界、关键约束与交付口径已清晰（对齐度 **≥95%**）时，整理一份简明的结构化「需求对齐摘要」，并明确邀请用户点击输入框上方的 **「确认对齐，开始执行」** 按钮（或切回 `自主推进`）以正式启动执行。',
  ]
}

export function appendChatFirstAlignmentSection(
  lines: string[],
  project: Pick<Project, 'collaborationMode'> | null | undefined,
): void {
  const section = buildChatFirstAlignmentPromptLines(project)
  if (section.length === 0) return
  lines.push('', ...section)
}

/**
 * Build a gentle, non-coercive Layer-3 soft nudge when the customer asks to align or compare
 * options first on an `autonomous` project. Returns empty array when `chat_first` mode is
 * already active or when no intent signal was detected.
 */
export function buildDynamicChatFirstNudgeLines(
  signal: ChatFirstIntentSignal,
  project?: Pick<Project, 'collaborationMode'> | null,
): string[] {
  if (!signal.detected || isChatFirstAlignmentActive(project)) return []
  const cue = signal.matchedPhrases.slice(0, 3).join(' / ')
  return [
    '## Soft Alignment Nudge (Customer Requested Discussion First)',
    `- **Intent Cue**: Customer signaled alignment-first preference (${cue}).`,
    '- **Gentle Guidance**: Pause heavy drafting or bulk file edits for this turn — respond in plain business language with **2–3 concrete directional options** (clearly marking one **推荐** with concise trade-offs) and confirm direction before executing.',
    '- **Proportionality**: Soft reminder only (never alters project mode or blocks read-only inspection / explicit trivial 1-line tweaks).',
  ]
}

export function appendDynamicChatFirstNudgeSection(
  lines: string[],
  project: Pick<Project, 'collaborationMode'> | null | undefined,
  customerMessages: readonly (string | ProjectEvent)[],
): boolean {
  if (isChatFirstAlignmentActive(project)) return false
  const signal = detectChatFirstIntentSignal(customerMessages)
  const section = buildDynamicChatFirstNudgeLines(signal, project)
  if (section.length === 0) return false
  lines.push('', ...section)
  return true
}

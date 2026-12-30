// Pure deterministic concise title derivation for zero-form chats (0 LLM calls).

const DEFAULT_CHAT_PLACEHOLDER_TITLES = new Set<string>([
  '新对话',
  '未命名对话',
  '未命名项目',
  'new chat',
  'untitled chat',
  'untitled',
])

const LEADING_SLASH_RE = /^\/[a-zA-Z][a-zA-Z0-9_:-]{0,31}\s+/

export function isDefaultChatPlaceholderTitle(title: string | null | undefined): boolean {
  const clean = String(title ?? '').trim().toLowerCase()
  if (!clean) return true
  return DEFAULT_CHAT_PLACEHOLDER_TITLES.has(clean)
}

export function deriveConciseChatTitle(rawMessage: string, maxChars = 36): string | null {
  const raw = String(rawMessage ?? '').trim()
  if (!raw) return null

  // Drop leading quote-reply blockquote lines (`> ...`) so the title reflects the user's actual prompt.
  const lines = raw.split(/\r?\n/)
  const nonQuoteLines: string[] = []
  let skippingLeadingQuotes = true
  for (const line of lines) {
    const trimmedLine = line.trim()
    if (skippingLeadingQuotes && (!trimmedLine || trimmedLine.startsWith('>'))) {
      continue
    }
    skippingLeadingQuotes = false
    if (trimmedLine) nonQuoteLines.push(trimmedLine)
  }

  let candidate = (nonQuoteLines[0] ?? raw).trim()
  candidate = candidate.replace(LEADING_SLASH_RE, '').trim()

  // Strip common Markdown syntax cleanly without mangling Chinese/English prose.
  candidate = candidate
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!candidate || candidate === '[语音消息]') {
    return null
  }

  const limit = Math.max(8, Math.floor(maxChars))
  const codePoints = Array.from(candidate)
  let concise =
    codePoints.length > limit
      ? `${codePoints.slice(0, limit - 1).join('').trimEnd()}…`
      : candidate

  concise = concise.replace(/[，。、；：,.!?;:]+$/u, '').trim()
  if (!concise) return null
  return concise
}

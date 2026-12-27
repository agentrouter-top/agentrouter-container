// Server-side sanitization & anti-prompt-injection guardrails for Platform Feedback & Rating Inbox.
//
// Security invariants (V5_MODULE_CONTRACTS.md §3.2):
//   - NEVER persist raw secrets/tokens (`sk-*`, `Bearer`, JWT, `ar_brg_*`, `art_*`, `ghp_*`, DSN, private keys).
//   - NEVER persist PII (emails, phone numbers, 18-char CN national IDs) or host filesystem paths.
//   - NEVER persist long raw customer document excerpts or fenced code/document dumps.
//   - ALWAYS strip control/bidi-override chars and pseudo-system prompt tags.
//   - ALWAYS stamp `untrustedTelemetry: true` on every persisted record (non-overridable).

export interface SanitizeTextOptions {
  maxChars?: number
  preserveNewlines?: boolean
}

export interface SanitizeTextResult {
  text: string
  redactions: string[]
  scrubbed: boolean
  truncated: boolean
}

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g

const PROMPT_SPOOF_TAG_RE =
  /<\/?(?:system|system_message|user_request|instructions|assistant|developer|tool_call|tool_result|prompt|platform_ops_reply)\b[^>]*>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]/gi

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi

const FENCED_BLOCK_RE = /```[\s\S]*?```/g

const SECRET_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'private_key', re: PRIVATE_KEY_BLOCK_RE },
  {
    label: 'dsn',
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s"'`<>)}\]]+/gi,
  },
  { label: 'auth_header', re: /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi },
  { label: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi },
  { label: 'basic_auth', re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi },
  {
    label: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  { label: 'api_key', re: /\bsk-[A-Za-z0-9._-]{4,}\b/gi },
  { label: 'stripe_key', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g },
  { label: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g },
  { label: 'github_pat', re: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g },
  { label: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: 'aws_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { label: 'platform_token', re: /\b(?:ar_brg|ar_adm|ar_op|art|nap|whsec)_[A-Za-z0-9._-]{4,}\b/gi },
  { label: 'delegation_token', re: /\bard1\.[A-Za-z0-9._-]{12,}\b/g },
  {
    label: 'env_secret',
    re: /\b(?:DATABASE_URL|API_KEY|X-API-KEY|X-ADMIN-TOKEN|X-OPERATOR-TOKEN|X-BRIDGE-TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|SESSION_SECRET|BRIDGE_TOKEN|OPERATOR_TOKEN|ADMIN_TOKEN|WEBHOOK_SECRET|PASSWORD|PASSWD|PRIVATE_KEY|AUTHORIZATION|COOKIE|TOKEN|SECRET|AR_[A-Z0-9_]*(?:TOKEN|SECRET|KEY))\s*[:=]\s*[^\s"'`,;)}\]]+/gi,
  },
]

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g

// 18-char CN national IDs (matches before phones so 18 digits never partially match phone regex)
const CN_ID_RE = /(?<!\d)\d{17}[\dXx](?!\d)/g

// CN mobile (13-19 + 9 digits, optional +86), intl E.164-like phone, CN/US dashed phone
const PHONE_RES: readonly RegExp[] = [
  /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d(?:[-\s]?\d{4}){2}(?!\d)/g,
  /(?<!\d)\+\d{1,3}[-\s.]?\(?\d{2,4}\)?[-\s.]?\d{3,4}[-\s.]?\d{3,4}(?!\d)/g,
  /(?<!\d)(?:0\d{2,3}[-\s]\d{7,8}|\(\d{3}\)\s?\d{3}[-\s]\d{4}|\d{3}[-\s]\d{3}[-\s]\d{4})(?!\d)/g,
]

const HOST_PATH_RES: readonly RegExp[] = [
  /file:\/\/\/[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]+/gi,
  /\\\\[A-Za-z0-9._-]+\\[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]+/g,
  /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/(?!\/))[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]+/g,
  /(?:^|(?<=[\s"'`([{:：=（【《]))\/(?:Users|home|tmp|var|etc|opt|app|private|root)\/[^\s"'`<>()[\]（）【】《》，,。.;；！？!?]+/gi,
]

// Long verbatim quotes (>= 120 chars inside quote pairs) likely copied from customer documents
const LONG_QUOTED_EXCERPT_RE =
  /(?:“[^”]{120,}”|「[^」]{120,}」|『[^』]{120,}』|"[^"\r\n]{120,}")/g

// Multi-line markdown blockquote (>= 3 consecutive quote lines)
const MULTILINE_BLOCKQUOTE_RE = /(?:^[ \t]*>[^\r\n]*(?:\r?\n|$)){3,}/gm

const FORBIDDEN_CONTEXT_KEY_RE =
  /(?:secret|token|password|passwd|auth|cookie|apikey|api_key|private_?key|raw|excerpt|document_?body|file_?content|full_?text|transcript|prompt|env)/i

const MAX_CONTEXT_KEYS = 12
const MAX_CONTEXT_KEY_CHARS = 48
const MAX_CONTEXT_VALUE_CHARS = 160
const MAX_CONTEXT_DEPTH = 2
const MAX_CONTEXT_SERIALIZED_CHARS = 1000

export function truncateCodePoints(
  text: string,
  maxChars: number,
): { value: string; truncated: boolean } {
  const chars = Array.from(text)
  if (chars.length <= maxChars) {
    return { value: text, truncated: false }
  }
  if (maxChars <= 1) {
    return { value: chars.slice(0, Math.max(0, maxChars)).join(''), truncated: true }
  }
  return {
    value: `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`,
    truncated: true,
  }
}

export function sanitizeFeedbackText(
  raw: string | null | undefined,
  options: SanitizeTextOptions = {},
): SanitizeTextResult {
  if (!raw) {
    return { text: '', redactions: [], scrubbed: false, truncated: false }
  }

  const maxChars = Math.max(16, Math.floor(options.maxChars ?? 500))
  const preserveNewlines = options.preserveNewlines ?? false
  const redactionSet = new Set<string>()

  let text = String(raw)

  // 1. Strip control characters and Unicode bidi overrides
  CONTROL_AND_BIDI_RE.lastIndex = 0
  if (CONTROL_AND_BIDI_RE.test(text)) {
    redactionSet.add('control_chars')
    CONTROL_AND_BIDI_RE.lastIndex = 0
    text = text.replace(CONTROL_AND_BIDI_RE, ' ')
  }

  // 2. Strip pseudo-system prompt-injection wrapper tags
  PROMPT_SPOOF_TAG_RE.lastIndex = 0
  if (PROMPT_SPOOF_TAG_RE.test(text)) {
    redactionSet.add('prompt_tag')
    PROMPT_SPOOF_TAG_RE.lastIndex = 0
    text = text.replace(PROMPT_SPOOF_TAG_RE, ' ')
  }

  // 3. Scrub fenced code/document dumps
  FENCED_BLOCK_RE.lastIndex = 0
  if (FENCED_BLOCK_RE.test(text)) {
    redactionSet.add('raw_excerpt')
    FENCED_BLOCK_RE.lastIndex = 0
    text = text.replace(FENCED_BLOCK_RE, ' [REDACTED_EXCERPT] ')
  }

  // 4. Scrub multi-line blockquotes & long verbatim document quotes
  MULTILINE_BLOCKQUOTE_RE.lastIndex = 0
  if (MULTILINE_BLOCKQUOTE_RE.test(text)) {
    redactionSet.add('raw_excerpt')
    MULTILINE_BLOCKQUOTE_RE.lastIndex = 0
    text = text.replace(MULTILINE_BLOCKQUOTE_RE, ' [REDACTED_EXCERPT] ')
  }
  LONG_QUOTED_EXCERPT_RE.lastIndex = 0
  if (LONG_QUOTED_EXCERPT_RE.test(text)) {
    redactionSet.add('raw_excerpt')
    LONG_QUOTED_EXCERPT_RE.lastIndex = 0
    text = text.replace(LONG_QUOTED_EXCERPT_RE, '[REDACTED_EXCERPT]')
  }

  // 5. Scrub secrets, API keys, Bearer/Basic auth, JWTs, DSNs, private keys
  for (const { label, re } of SECRET_PATTERNS) {
    re.lastIndex = 0
    if (re.test(text)) {
      redactionSet.add(label)
      re.lastIndex = 0
      text = text.replace(re, '[REDACTED_SECRET]')
    }
  }

  // 6. Scrub PII: emails, 18-char CN national IDs, phone numbers
  EMAIL_RE.lastIndex = 0
  if (EMAIL_RE.test(text)) {
    redactionSet.add('email')
    EMAIL_RE.lastIndex = 0
    text = text.replace(EMAIL_RE, '[REDACTED_EMAIL]')
  }

  CN_ID_RE.lastIndex = 0
  if (CN_ID_RE.test(text)) {
    redactionSet.add('national_id')
    CN_ID_RE.lastIndex = 0
    text = text.replace(CN_ID_RE, '[REDACTED_ID]')
  }

  for (const re of PHONE_RES) {
    re.lastIndex = 0
    if (re.test(text)) {
      redactionSet.add('phone')
      re.lastIndex = 0
      text = text.replace(re, '[REDACTED_PHONE]')
    }
  }

  // 7. Scrub local host filesystem paths
  for (const re of HOST_PATH_RES) {
    re.lastIndex = 0
    if (re.test(text)) {
      redactionSet.add('host_path')
      re.lastIndex = 0
      text = text.replace(re, '[REDACTED_PATH]')
    }
  }

  // 8. Normalize whitespace cleanly
  if (preserveNewlines) {
    text = text
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  } else {
    text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  }

  // 9. Enforce strict code-point truncation
  const { value, truncated } = truncateCodePoints(text, maxChars)
  if (truncated) {
    redactionSet.add('truncated')
  }

  return {
    text: value,
    redactions: [...redactionSet],
    scrubbed: redactionSet.size > 0,
    truncated,
  }
}

function sanitizeContextValue(
  value: unknown,
  depth: number,
  redactionSet: Set<string>,
): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'string') {
    const res = sanitizeFeedbackText(value, { maxChars: MAX_CONTEXT_VALUE_CHARS })
    for (const r of res.redactions) redactionSet.add(r)
    return res.text
  }
  if (depth >= MAX_CONTEXT_DEPTH) {
    redactionSet.add('context_depth_trimmed')
    return '[TRIMMED]'
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, 8)
    if (value.length > 8) redactionSet.add('context_array_trimmed')
    return sliced.map((item) => sanitizeContextValue(item, depth + 1, redactionSet))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_CONTEXT_KEYS) {
        redactionSet.add('context_keys_trimmed')
        break
      }
      const cleanKey = sanitizeFeedbackText(rawKey, { maxChars: MAX_CONTEXT_KEY_CHARS }).text
      if (!cleanKey) continue
      if (FORBIDDEN_CONTEXT_KEY_RE.test(cleanKey)) {
        redactionSet.add('forbidden_context_key')
        continue
      }
      out[cleanKey] = sanitizeContextValue(rawVal, depth + 1, redactionSet)
      count += 1
    }
    return out
  }
  return null
}

/**
 * Sanitize optional feedback `context` payload (accepts either a record or a short string).
 * Drops sensitive/raw-excerpt keys, scrubs secrets/PII, bounds depth/keys, and caps serialized length <= 1000 chars.
 */
export function sanitizeFeedbackContext(raw: unknown): {
  context: Record<string, unknown>
  redactions: string[]
  scrubbed: boolean
} {
  if (raw === null || raw === undefined) {
    return { context: {}, redactions: [], scrubbed: false }
  }
  const redactionSet = new Set<string>()

  let normalized: Record<string, unknown>
  if (typeof raw === 'string') {
    const res = sanitizeFeedbackText(raw, { maxChars: 240 })
    for (const r of res.redactions) redactionSet.add(r)
    normalized = res.text ? { note: res.text } : {}
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    normalized = sanitizeContextValue(raw, 0, redactionSet) as Record<string, unknown>
  } else {
    redactionSet.add('context_invalid_type')
    normalized = {}
  }

  // Enforce hard 1000-char ceiling on serialized context (V5_MODULE_CONTRACTS.md §3.2)
  let serialized = JSON.stringify(normalized)
  if (Array.from(serialized).length > MAX_CONTEXT_SERIALIZED_CHARS) {
    redactionSet.add('context_size_trimmed')
    const bounded: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(normalized)) {
      const candidate = { ...bounded, [k]: v }
      if (Array.from(JSON.stringify(candidate)).length > MAX_CONTEXT_SERIALIZED_CHARS) {
        break
      }
      bounded[k] = v
    }
    normalized = bounded
    serialized = JSON.stringify(normalized)
  }

  return {
    context: normalized,
    redactions: [...redactionSet],
    scrubbed: redactionSet.size > 0,
  }
}

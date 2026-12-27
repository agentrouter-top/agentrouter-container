// Pure formatting, secret scrubbing, URL validation, idempotency hashing, and per-endpoint
// sliding-window rate-limiting helpers for `channel-reply-service.ts`.
import { createHash } from 'node:crypto'
import { EXTERNAL_INGEST_DEFAULTS } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import type { WechatIlinkStoredCredentials } from './wechat-ilink-connector.ts'

const MAX_CACHE_ENTRIES = 5_000
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const FUTURE_CLOCK_SKEW_MS = 60_000

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g

const INTERNAL_XML_TAG_NAMES = [
  'think',
  'thought',
  'workspace_hint',
  'directory_index',
  'meeting_handoff_hint',
  'dual_pool_notice',
  'entitlement_notice',
  'office_verify_result',
  'agent_mesh_message',
  'external_ingest_hint',
] as const

const INTERNAL_XML_PAIR_REGEXES: readonly RegExp[] = INTERNAL_XML_TAG_NAMES.map(
  (tag) => new RegExp(`<${tag}\\b[^>]*>(?:(?!<\\/?${tag}\\b)[\\s\\S])*?<\\/${tag}\\s*>`, 'gi'),
)
const INTERNAL_XML_TAG_GROUP = INTERNAL_XML_TAG_NAMES.join('|')
const INTERNAL_XML_UNCLOSED_RE = new RegExp(`<(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*>[\\s\\S]*$`, 'gi')
const INTERNAL_XML_STRAY_RE = new RegExp(`<\\/?(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*>`, 'gi')
const INTERNAL_XML_TRUNCATED_RE = new RegExp(`<\\/?(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*$`, 'gi')

const PROMPT_SPOOF_TAG_RE =
  /<\s*\/?\s*(?:system|system_message|user_request|instructions|assistant|developer|tool_call|tool_result|think|thought|workspace_hint|directory_index|meeting_handoff_hint|dual_pool_notice|entitlement_notice|office_verify_result|agent_mesh_message|external_ingest_hint)\b[^>]*>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/gi

const SECRET_SCRUB_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s"'`<>)}\]]+/gi,
  /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9._-]{6,}\b/gi,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:ar_brg|ar_adm|ar_op|nap|whsec)_[A-Za-z0-9._-]{4,}\b/gi,
  /\bard1\.[A-Za-z0-9._-]{12,}\b/g,
  /\b(?:DATABASE_URL|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|SESSION_SECRET|BRIDGE_TOKEN|OPERATOR_TOKEN|ADMIN_TOKEN|WEBHOOK_SECRET|EXTERNAL_ENDPOINT_MASTER_KEY|BOT_TOKEN|CONTEXT_TOKEN|PRIVATE_KEY)\s*[:=]\s*[^\s"'`,;)}\]]+/gi,
]

/** Strips Markdown syntax noise into crisp plain text suitable for WeChat chat bubbles. */
export function stripMarkdownForWechat(raw: string): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n')
  text = text.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_m, inner: string) => inner.trim())
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim())
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_m, label: string, url: string) => {
      const cleanLabel = label.trim()
      const cleanUrl = url.trim()
      return !cleanLabel || cleanLabel === cleanUrl ? cleanUrl : `${cleanLabel} (${cleanUrl})`
    },
  )
  text = text
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '• ')
  text = text
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(?<![A-Za-z0-9*])\*([^*\n]+)\*(?![A-Za-z0-9*])/g, '$1')

  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Scrubs secrets, tokens, control/bidi chars, and explicit sensitive values before `sendmessage`. */
export function scrubOutboundWechatText(
  rawText: string,
  extraSecrets: readonly string[] = [],
): { text: string; scrubApplied: boolean } {
  let text = String(rawText ?? '')
  let scrubApplied = false

  CONTROL_AND_BIDI_RE.lastIndex = 0
  if (CONTROL_AND_BIDI_RE.test(text)) {
    scrubApplied = true
    CONTROL_AND_BIDI_RE.lastIndex = 0
    text = text.replace(CONTROL_AND_BIDI_RE, ' ')
  }

  const beforeXml = text
  let prevXml: string
  do {
    prevXml = text
    for (const pairRe of INTERNAL_XML_PAIR_REGEXES) {
      pairRe.lastIndex = 0
      text = text.replace(pairRe, ' ')
    }
  } while (text !== prevXml)
  if (text !== beforeXml) {
    scrubApplied = true
  }
  for (const tailRe of [INTERNAL_XML_UNCLOSED_RE, INTERNAL_XML_STRAY_RE, INTERNAL_XML_TRUNCATED_RE]) {
    tailRe.lastIndex = 0
    const nextText = text.replace(tailRe, ' ')
    if (nextText !== text) {
      scrubApplied = true
      text = nextText
    }
  }

  PROMPT_SPOOF_TAG_RE.lastIndex = 0
  if (PROMPT_SPOOF_TAG_RE.test(text)) {
    scrubApplied = true
    PROMPT_SPOOF_TAG_RE.lastIndex = 0
    text = text.replace(PROMPT_SPOOF_TAG_RE, '')
  }

  for (const rawSecret of extraSecrets) {
    const s = typeof rawSecret === 'string' ? rawSecret.trim() : ''
    if (s.length >= 6 && text.includes(s)) {
      scrubApplied = true
      text = text.split(s).join('[REDACTED]')
    }
  }

  for (const re of SECRET_SCRUB_PATTERNS) {
    re.lastIndex = 0
    if (re.test(text)) {
      scrubApplied = true
      re.lastIndex = 0
      text = text.replace(re, '[REDACTED]')
    }
  }

  return { text: text.trim(), scrubApplied }
}

/** Checks whether stored WeChat credentials have a valid, unexpired (< 24h) `context_token`. */
export function isWechatContextTokenFresh(
  creds: WechatIlinkStoredCredentials | null | undefined,
  nowMs: number = Date.now(),
  ttlMs: number = EXTERNAL_INGEST_DEFAULTS.WECHAT_CONTEXT_TOKEN_TTL_MS,
): boolean {
  if (!creds) return false
  if (!creds.bot_token?.trim() || !creds.ilink_user_id?.trim() || !creds.context_token?.trim()) {
    return false
  }
  const updatedRaw = creds.context_token_updated_at?.trim()
  if (!updatedRaw) return false
  const updatedMs = Date.parse(updatedRaw)
  if (!Number.isFinite(updatedMs)) return false
  if (updatedMs > nowMs + FUTURE_CLOCK_SKEW_MS) return false
  return nowMs - updatedMs <= ttlMs
}

/** Strictly validates an external `publicBaseUrl` (`http:`/`https:` only, no creds/query/hash/controls). */
export function normalizePublicBaseUrl(rawBaseUrl: string | null | undefined): string {
  const trimmed = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : ''
  if (!trimmed) {
    throw new HttpError(
      503,
      'public_base_url_unconfigured',
      'Public base URL is not configured; cannot generate clickable deliverable share links',
    )
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new HttpError(400, 'invalid_public_base_url', 'Malformed public base URL')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpError(400, 'invalid_public_base_url', 'Malformed public base URL')
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new HttpError(
      400,
      'invalid_public_base_url',
      'Public base URL must be a valid http(s) origin without credentials, query, or fragment',
    )
  }
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${cleanPath}`
}

export function computeReplyIdempotencyPayloadHash(parsed: {
  text?: string
  shareArtifactIds?: string[]
  shareFileIds?: string[]
  attachFileIds?: string[]
  attachArtifactIds?: string[]
  fallbackToShareLink?: boolean
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        text: parsed.text ?? '',
        shareArtifactIds: parsed.shareArtifactIds ?? [],
        shareFileIds: parsed.shareFileIds ?? [],
        attachFileIds: parsed.attachFileIds ?? [],
        attachArtifactIds: parsed.attachArtifactIds ?? [],
        fallbackToShareLink: parsed.fallbackToShareLink ?? true,
      }),
    )
    .digest('hex')
}

export function composeOutboundWechatReplyText(input: {
  rawText: string
  sharedLinks: ReadonlyArray<{ artifactId: string; title: string; url: string }>
  fallbackSection: string
  runtimeSecrets: readonly string[]
  maxChars: number
}): { finalMessageText: string; scrubApplied: boolean } {
  const hasUserText = input.rawText.trim().length > 0
  const stripped = hasUserText ? stripMarkdownForWechat(input.rawText) : ''
  const scrubbed = hasUserText
    ? scrubOutboundWechatText(stripped, input.runtimeSecrets)
    : { text: '', scrubApplied: false }
  const cleanBody = hasUserText ? scrubbed.text || '（消息内容已脱敏）' : ''

  let linkSection = ''
  let linkTitleScrubbed = false
  if (input.sharedLinks.length > 0) {
    const linkLines: string[] = hasUserText ? ['', '相关成果链接：'] : ['相关成果链接：']
    for (const item of input.sharedLinks) {
      const cleanTitle = scrubOutboundWechatText(item.title, input.runtimeSecrets)
      if (cleanTitle.scrubApplied) linkTitleScrubbed = true
      linkLines.push(`• ${cleanTitle.text || '查看成果'}`, item.url)
    }
    linkSection = linkLines.join('\n')
  }

  const combinedLinkSections = `${linkSection}${input.fallbackSection}`
  let finalMessageText = ''
  if (cleanBody) {
    const maxBodyChars = Math.max(120, input.maxChars - combinedLinkSections.length)
    const boundedBody =
      cleanBody.length > maxBodyChars
        ? `${cleanBody.slice(0, maxBodyChars - 1).trimEnd()}…`
        : cleanBody
    finalMessageText = `${boundedBody}${combinedLinkSections}`
  } else if (combinedLinkSections) {
    finalMessageText = combinedLinkSections.slice(0, input.maxChars)
  }

  return {
    finalMessageText,
    scrubApplied: scrubbed.scrubApplied || linkTitleScrubbed,
  }
}

export class ChannelReplyRateLimiter {
  private readonly perMinLimit: number
  private readonly perDayLimit: number
  private readonly buckets = new Map<string, number[]>()

  constructor(
    perMinLimit: number = EXTERNAL_INGEST_DEFAULTS.EXTERNAL_REPLY_RATE_LIMIT_PER_MIN,
    perDayLimit: number = EXTERNAL_INGEST_DEFAULTS.EXTERNAL_REPLY_RATE_LIMIT_PER_DAY,
  ) {
    this.perMinLimit = Math.max(1, Math.floor(perMinLimit))
    this.perDayLimit = Math.max(this.perMinLimit, Math.floor(perDayLimit))
  }

  checkAndConsume(endpointId: string, nowMs: number = Date.now()): void {
    const dayCutoff = nowMs - DAY_MS
    const minCutoff = nowMs - MINUTE_MS
    const existing = this.buckets.get(endpointId) ?? []
    const inDay = existing.filter((ts) => ts > dayCutoff)
    const inMin = inDay.filter((ts) => ts > minCutoff)

    if (inMin.length >= this.perMinLimit) {
      const oldest = inMin[0] ?? nowMs
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + MINUTE_MS - nowMs) / 1000))
      this.buckets.set(endpointId, inDay)
      throw new HttpError(
        429,
        'external_reply_rate_limited',
        `External channel reply rate limit exceeded (max ${this.perMinLimit} per minute)`,
        { retryAfterSeconds, limit: this.perMinLimit, windowSeconds: 60 },
      )
    }

    if (inDay.length >= this.perDayLimit) {
      const oldest = inDay[0] ?? nowMs
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + DAY_MS - nowMs) / 1000))
      this.buckets.set(endpointId, inDay)
      throw new HttpError(
        429,
        'external_reply_daily_limit_exceeded',
        `External channel daily reply limit exceeded (max ${this.perDayLimit} per 24h)`,
        { retryAfterSeconds, limit: this.perDayLimit, windowSeconds: 86_400 },
      )
    }

    inDay.push(nowMs)
    this.buckets.set(endpointId, inDay)

    if (this.buckets.size > MAX_CACHE_ENTRIES) {
      for (const [k, arr] of this.buckets.entries()) {
        if (arr.length === 0 || arr[arr.length - 1]! <= dayCutoff) {
          this.buckets.delete(k)
        }
        if (this.buckets.size <= MAX_CACHE_ENTRIES - 500) break
      }
    }
  }

  reset(): void {
    this.buckets.clear()
  }
}

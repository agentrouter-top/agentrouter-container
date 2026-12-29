// Constants, lossless uint64 JSON scanner, SSRF host/URL validators, and status helpers for WeChat iLink.
import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import type {
  WechatIlinkQrRawStatus,
  WechatQrUxStatus,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_ILINK_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com'
export const ILINK_APP_ID = 'bot'
export const ILINK_CHANNEL_VERSION = '2.4.10'
export const ILINK_CLIENT_VERSION = '132106' // ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff)
export const ILINK_BOT_AGENT = 'XuZhang/1.0.0'
export const ILINK_STALE_TOKEN_ERRCODE = -14
export const ILINK_DEFAULT_GETUPDATES_TIMEOUT_MS = 35_000
export const ILINK_DEFAULT_QR_STATUS_TIMEOUT_MS = 35_000
export const ILINK_DEFAULT_API_TIMEOUT_MS = 15_000
export const ILINK_MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024 // 4 MiB hard upstream OOM cap

export const ILINK_MESSAGE_ITEM_TYPE = Object.freeze({ TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 })

const STRICT_DNS_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const UINT64_JSON_KEYS = new Set(['message_id', 'msg_id', 'svr_id'])
const VALID_RAW_QR_STATUSES = new Set<WechatIlinkQrRawStatus>([
  'wait', 'scaned', 'scaned_but_redirect', 'need_verifycode',
  'verify_code_blocked', 'binded_redirect', 'expired', 'confirmed',
])

const isJsonWs = (ch: string) => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'

/**
 * Pre-quotes bare integer values of `"message_id"`, `"msg_id"`, and `"svr_id"` JSON properties
 * BEFORE `JSON.parse()` so 64-bit unsigned integer IDs NEVER lose precision, ignoring string literals.
 */
export function preQuoteUint64JsonFields(rawText: string): string {
  const len = rawText.length
  let out = ''
  let i = 0
  while (i < len) {
    const ch = rawText[i]!
    if (ch !== '"') {
      out += ch
      i += 1
      continue
    }
    const strStart = i
    i += 1
    while (i < len) {
      const c = rawText[i]!
      if (c === '\\') { i += 2; continue }
      if (c === '"') { i += 1; break }
      i += 1
    }
    const strToken = rawText.slice(strStart, i)
    out += strToken
    if (strToken.length < 4 || strToken.length > 24) continue
    if (!UINT64_JSON_KEYS.has(strToken.slice(1, -1))) continue

    let j = i
    while (j < len && isJsonWs(rawText[j]!)) j += 1
    if (j >= len || rawText[j] !== ':') continue
    j += 1
    while (j < len && isJsonWs(rawText[j]!)) j += 1
    if (j >= len) continue

    let numEnd = j
    if (rawText[numEnd] === '-' && numEnd + 1 < len && rawText[numEnd + 1]! >= '0' && rawText[numEnd + 1]! <= '9') {
      numEnd += 1
    }
    const digitStart = numEnd
    while (numEnd < len && rawText[numEnd]! >= '0' && rawText[numEnd]! <= '9') numEnd += 1
    if (numEnd === digitStart) continue
    const after = numEnd < len ? rawText[numEnd] : ''
    if (after === '.' || after === 'e' || after === 'E') continue

    out += `${rawText.slice(i, j)}"${rawText.slice(j, numEnd)}"`
    i = numEnd
  }
  return out
}

/** Parses iLink JSON response text with lossless uint64 preservation for message IDs. */
export function parseWeixinApiJson<T = Record<string, unknown>>(rawText: string): T {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) return {} as T
  try {
    return JSON.parse(preQuoteUint64JsonFields(trimmed)) as T
  } catch {
    throw new HttpError(502, 'wechat_ilink_invalid_json', 'WeChat iLink upstream returned malformed JSON')
  }
}

/** Returns true ONLY for valid subdomains of `weixin.qq.com` (rejects bare/spoofed domains & IPs). */
export function isAllowedWechatIlinkHost(rawHost: string): boolean {
  const host = String(rawHost ?? '').trim().toLowerCase()
  if (!host || host.length > 253 || isIP(host) !== 0) return false
  return STRICT_DNS_HOSTNAME_RE.test(host) && host.endsWith('.weixin.qq.com')
}

/** Validates a Tencent `redirect_host` value (from `scaned_but_redirect`) and returns `https://<host>`. */
export function resolveValidatedRedirectBaseUrl(
  rawRedirectHost: string | undefined | null,
  allowedOriginsForTest?: ReadonlySet<string>,
): string {
  const trimmed = String(rawRedirectHost ?? '').trim()
  if (!trimmed || /[\s/?#\\@\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new HttpError(400, 'wechat_ilink_redirect_blocked', 'Blocked invalid or unsafe WeChat redirect host')
  }
  if (allowedOriginsForTest && allowedOriginsForTest.size > 0) {
    for (const candidate of [`http://${trimmed}`, `https://${trimmed}`]) {
      try {
        const parsedTest = new URL(candidate)
        if (allowedOriginsForTest.has(parsedTest.origin) && parsedTest.pathname === '/') {
          return parsedTest.origin
        }
      } catch { /* fall through */ }
    }
  }
  let parsed: URL
  try {
    parsed = new URL(`https://${trimmed}`)
  } catch {
    throw new HttpError(400, 'wechat_ilink_redirect_blocked', 'Blocked malformed WeChat redirect host')
  }
  if (
    parsed.protocol !== 'https:' || parsed.username || parsed.password ||
    parsed.pathname !== '/' || parsed.search || parsed.hash ||
    (parsed.port && parsed.port !== '443') || !isAllowedWechatIlinkHost(parsed.hostname)
  ) {
    throw new HttpError(400, 'wechat_ilink_redirect_blocked', 'Blocked non-allowlisted WeChat redirect host')
  }
  return `https://${parsed.hostname.toLowerCase()}`
}

/** Validates an explicit `baseurl` (e.g. from `confirmed` payload) against strict Tencent allowlist. */
export function validateWechatIlinkBaseUrl(
  rawBaseUrl: string | undefined | null,
  allowedOriginsForTest?: ReadonlySet<string>,
): string {
  const trimmed = String(rawBaseUrl ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) throw new HttpError(400, 'wechat_ilink_invalid_baseurl', 'Empty WeChat iLink base URL')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new HttpError(400, 'wechat_ilink_invalid_baseurl', 'Malformed WeChat iLink base URL')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HttpError(400, 'wechat_ilink_invalid_baseurl', 'Unsafe WeChat iLink base URL')
  }
  const suffix = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')
  if (allowedOriginsForTest && allowedOriginsForTest.has(parsed.origin)) {
    return `${parsed.origin}${suffix}`
  }
  if (parsed.protocol !== 'https:' || (parsed.port && parsed.port !== '443') || !isAllowedWechatIlinkHost(parsed.hostname)) {
    throw new HttpError(400, 'wechat_ilink_redirect_blocked', 'Blocked non-allowlisted WeChat iLink base URL')
  }
  return `${parsed.origin}${suffix}`
}

export function generateWechatUinHeader(): string {
  const uin = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uin), 'utf8').toString('base64')
}

export function isStaleTokenResponse(resp: { ret?: number; errcode?: number } | null | undefined): boolean {
  return Boolean(resp && (resp.errcode === ILINK_STALE_TOKEN_ERRCODE || resp.ret === ILINK_STALE_TOKEN_ERRCODE))
}

export function normalizeWechatQrRawStatus(raw: unknown): WechatIlinkQrRawStatus {
  const str = String(raw ?? '').trim() as WechatIlinkQrRawStatus
  return VALID_RAW_QR_STATUSES.has(str) ? str : 'wait'
}

export function mapRawQrStatusToUxStatus(rawStatus: WechatIlinkQrRawStatus): WechatQrUxStatus {
  switch (rawStatus) {
    case 'wait': return 'waiting'
    case 'scaned':
    case 'scaned_but_redirect': return 'scanned'
    case 'need_verifycode': return 'needs_verify_code'
    case 'verify_code_blocked': return 'blocked'
    case 'expired': return 'expired'
    case 'confirmed':
    case 'binded_redirect': return 'confirmed'
  }
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown; cause?: unknown }
  const name = typeof e.name === 'string' ? e.name : ''
  const code = typeof e.code === 'string' ? e.code : ''
  if (
    name === 'AbortError' || name === 'TimeoutError' ||
    code === 'ABORT_ERR' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return true
  }
  return Boolean(e.cause && e.cause !== err && isAbortOrTimeoutError(e.cause))
}

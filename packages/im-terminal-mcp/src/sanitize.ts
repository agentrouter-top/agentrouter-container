// Secret redaction and untrusted external IM content sanitization.

const FORGED_SYSTEM_TAG_RE =
  /<\s*(\/?\s*(?:system|system_message|user_request|rule(?:\[[^\]]*\])?|instructions?|assistant|developer|tool_call|tool_result|untrusted_signals?|prompt|context|antml:[^>\s]+)\b[^>]*)>/giu

/**
 * Neutralize forged system/control tags in untrusted external messages so raw
 * Matrix payloads cannot impersonate runtime or harness control wrappers.
 */
export function sanitizeUntrustedText(text: string): string {
  return text.replace(FORGED_SYSTEM_TAG_RE, (_match, inner: string) => `[sanitized-tag:${inner.trim()}]`)
}

/**
 * Recursively sanitize all string leaves inside an untrusted JSON-like payload
 * without mutating the input object.
 */
export function sanitizeUntrustedValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeUntrustedText(value)
  if (Array.isArray(value)) return value.map((item) => sanitizeUntrustedValue(item))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeUntrustedValue(v)
    }
    return out
  }
  return value
}

export function sanitizeUntrustedContent(content: Record<string, unknown>): Record<string, unknown> {
  return sanitizeUntrustedValue(content) as Record<string, unknown>
}

/**
 * Redact known access tokens and bearer/query token patterns from error messages.
 */
export function redactSecret(
  text: string,
  secret?: string | null | ReadonlyArray<string | null | undefined>,
): string {
  let out = text
  if (Array.isArray(secret)) {
    for (const s of secret) {
      if (typeof s === 'string' && s.length > 0) {
        out = out.split(s).join('[REDACTED]')
      }
    }
  } else if (typeof secret === 'string' && secret.length > 0) {
    out = out.split(secret).join('[REDACTED]')
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
  out = out.replace(/([?&]access_token=)[^&\s]+/gi, '$1[REDACTED]')
  out = out.replace(/("access_token"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2')
  return out
}

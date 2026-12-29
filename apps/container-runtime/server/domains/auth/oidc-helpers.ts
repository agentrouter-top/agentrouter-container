// Safe OIDC returnTo sanitization (open-redirect & loop prevention) and callback error UX mapping.
import { HttpError } from '../../errors.ts'

const MAX_RETURN_TO_LENGTH = 1024
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const SAFE_AUTH_ERROR_CODE_RE = /^[a-z0-9_]{1,64}$/
const OIDC_LOOP_PREFIX = '/api/container/v1/auth/oidc/'
const SYNTHETIC_ORIGIN = 'http://container.local'

/**
 * Validates and normalizes an OIDC post-login redirect target.
 * Accepts ONLY strictly relative same-origin paths (single leading `/`, no `//`, no `\`,
 * no control characters, no `/api/container/v1/auth/oidc/*` loop). Falls back to `'/'`.
 */
export function sanitizeOidcReturnTo(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '/'
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_RETURN_TO_LENGTH) return '/'
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) return '/'
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/'

  try {
    const parsed = new URL(trimmed, SYNTHETIC_ORIGIN)
    if (parsed.origin !== SYNTHETIC_ORIGIN) return '/'
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return '/'
    if (parsed.pathname.startsWith(OIDC_LOOP_PREFIX)) return '/'
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return '/'
  }
}

/**
 * Maps provider callback errors or runtime OIDC exceptions to stable, customer-safe query error codes
 * for `/?auth_error=...` redirects (never leaks stack traces or raw upstream details).
 */
export function mapOidcCallbackErrorCode(input: {
  providerError?: string | null
  err?: unknown
}): string {
  const providerError = input.providerError?.trim().toLowerCase()
  if (providerError) {
    if (
      providerError === 'access_denied' ||
      providerError === 'cancelled' ||
      providerError === 'canceled' ||
      providerError === 'user_cancelled' ||
      providerError === 'login_required' ||
      providerError === 'interaction_required'
    ) {
      return 'oidc_cancelled'
    }
    return 'oidc_error'
  }

  if (input.err instanceof HttpError) {
    switch (input.err.code) {
      case 'invalid_oidc_state':
        return 'oidc_state_expired'
      case 'invalid_oidc_callback':
        return 'oidc_invalid_callback'
      case 'oidc_token_exchange_failed':
      case 'oidc_missing_token':
      case 'invalid_token':
        return 'oidc_login_failed'
      default:
        return 'oidc_error'
    }
  }

  return 'oidc_login_failed'
}

export function buildOidcErrorRedirectLocation(errorCode: string): string {
  const safeCode = SAFE_AUTH_ERROR_CODE_RE.test(errorCode) ? errorCode : 'oidc_error'
  return `/?auth_error=${encodeURIComponent(safeCode)}`
}

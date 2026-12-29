// Lightweight progressive modular alignment & optional worker dispatch focus helpers.
import type { StudioDispatchRequest } from './types.ts'

export const MAX_DISPATCH_FOCUS_CHARS = 240
export const MAX_MILESTONE_FOCUS_CHARS = 48
export const DEFAULT_DISPATCH_CUSTOMER_MILESTONE = '已派出后台专才并行处理…'

const INTERNAL_JARGON_IN_FOCUS_RE =
  /(?:^|[\s/\\([{"'`:;,])(?:(?:working|inputs|deliverables|sections|\.ar-studio[^\s/\\]*)[/\\]|(?:prj|fil|ann|art|shr|mtg|per|prv|dsp|wav)_[a-z0-9_-]*|container_[a-z0-9_]+|cloud_mcp|mcp\b|doc-project\.json|vault-links\.json|\.?doc-?ci\.json)|\.(?:md|json|docx|xlsx|pptx|pdf|ts|js|mjs|cjs|py|sh|ya?ml|xml|html|css)\b|<[^>]+>|`/i

/**
 * Normalize an optional plain-language dispatch focus note into a single clean line.
 */
export function sanitizeDispatchFocus(
  raw: unknown,
  maxLen: number = MAX_DISPATCH_FOCUS_CHARS,
): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return undefined
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

/**
 * Concise, fluid Frontdesk Lead alignment guidance for default autonomous turns.
 * Stays inactive during consult pre-payment and hard `chat_first` mode.
 */
export function buildFrontdeskAlignmentRhythmLines(opts: {
  isResuming: boolean
  isConsultPrePayment: boolean
  isChatFirst: boolean
}): string[] {
  if (opts.isConsultPrePayment || opts.isChatFirst) return []
  if (opts.isResuming) {
    return [
      '- **Alignment Rhythm**: Do not auto-pilot undecided pieces after one pick — offer 2–3 concrete options on the next piece and delegate only agreed scope (or proceed directly if the customer asks).',
    ]
  }
  return [
    '- **Progressive Alignment & Selective Dispatch**: For multi-part or open-ended work, split naturally into clear modular pieces and keep offering 2–3 concrete design options (A/B/C with a recommendation and crisp trade-offs) across key pieces — never auto-pilot the remaining undecided pieces after the customer picks once. Delegate each agreed piece via `container_dispatch_specialist` (with an optional plain-language `focus` note so background work stays on the agreed piece rather than jumping ahead on undecided parts) while continuing to align the next piece in the foreground. Stay fluid: for small/localized requests, natural cross-module edits, or when the customer asks "直接按推荐全做", proceed smoothly with zero friction.',
  ]
}

/**
 * Optional, non-bureaucratic worker focus cue derived from `dispatch.focus`.
 * Returns null when `focus` is omitted (100% backward-compatible).
 */
export function buildWorkerDispatchFocusLine(
  dispatch: Pick<StudioDispatchRequest, 'focus'>,
): string | null {
  const clean = sanitizeDispatchFocus(dispatch.focus)
  if (!clean) return null
  return `- **Agreed Focus**: Focus on ${clean} — complete this agreed piece cleanly and avoid jumping ahead on undecided parts unless they directly belong to it.`
}

/**
 * Format a calm, jargon-free Chinese customer milestone for `container_dispatch_specialist`.
 * Falls back cleanly to the default label when `focus` is omitted or contains internal tokens.
 */
export function formatDispatchCustomerMilestone(focus?: unknown): string {
  const full = sanitizeDispatchFocus(focus)
  if (!full || INTERNAL_JARGON_IN_FOCUS_RE.test(full)) {
    return DEFAULT_DISPATCH_CUSTOMER_MILESTONE
  }
  const clean = sanitizeDispatchFocus(full, MAX_MILESTONE_FOCUS_CHARS)
  return clean ? `已按选定的「${clean}」派出后台专才处理…` : DEFAULT_DISPATCH_CUSTOMER_MILESTONE
}

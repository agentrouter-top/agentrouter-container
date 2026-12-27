// Canonical Single Source of Truth (SSOT) for all 12 internal XML prompt/telemetry tags.
// Consumed across Bridge edge-filter, Watch prompt-safety, Mesh prompt-format, and WeChat outbound
// reply scrubbers so internal tags can NEVER leak to customer-facing UIs or chat bubbles.

export const INTERNAL_XML_TAG_NAMES = [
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
  'agent_pulse',
  'im_sender_context',
] as const

export type InternalXmlTagName = (typeof INTERNAL_XML_TAG_NAMES)[number]

export const INTERNAL_XML_TAG_GROUP = INTERNAL_XML_TAG_NAMES.join('|')

const INTERNAL_XML_PAIR_REGEXES: readonly RegExp[] = INTERNAL_XML_TAG_NAMES.map(
  (tag) => new RegExp(`<${tag}\\b[^>]*>(?:(?!<\\/?${tag}\\b)[\\s\\S])*?<\\/${tag}\\s*>`, 'gi'),
)

const INTERNAL_XML_UNCLOSED_RE = new RegExp(
  `<(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*>[\\s\\S]*$`,
  'gi',
)

const INTERNAL_XML_STRAY_RE = new RegExp(
  `<\\/?(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*>`,
  'gi',
)

const INTERNAL_XML_TRUNCATED_RE = new RegExp(
  `<\\/?(?:${INTERNAL_XML_TAG_GROUP})\\b[^>]*$`,
  'gi',
)

/**
 * Iteratively strips all 12 internal XML blocks (innermost-out for nested tags), plus any
 * unclosed opening block, stray open/close tag, or truncated trailing tag without `>`.
 */
export function stripInternalXmlTagsWithReport(raw: string): { text: string; stripped: boolean } {
  let text = String(raw ?? '')
  const original = text
  let prev: string
  do {
    prev = text
    for (const pairRe of INTERNAL_XML_PAIR_REGEXES) {
      pairRe.lastIndex = 0
      text = text.replace(pairRe, ' ')
    }
  } while (text !== prev)

  INTERNAL_XML_UNCLOSED_RE.lastIndex = 0
  text = text.replace(INTERNAL_XML_UNCLOSED_RE, ' ')
  INTERNAL_XML_STRAY_RE.lastIndex = 0
  text = text.replace(INTERNAL_XML_STRAY_RE, ' ')
  INTERNAL_XML_TRUNCATED_RE.lastIndex = 0
  text = text.replace(INTERNAL_XML_TRUNCATED_RE, ' ')

  return { text, stripped: text !== original }
}

export function stripInternalXmlTags(raw: string): string {
  return stripInternalXmlTagsWithReport(raw).text
}

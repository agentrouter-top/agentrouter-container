// Markdown-preserving security sanitizer, unified line diff, target scope guard, and row mappers
// for the local PG parity Persona Registry domain (`SPEC.md §2.3, §4.1`).
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  PERSONA_BODY_MAX_CHARS,
  PERSONA_ID_REGEX,
  containsSecretMaterial,
  stripInternalXmlTagsWithReport,
  type PersonaBinding,
  type PersonaProfile,
  type PersonaProposal,
  type PersonaProvenance,
  type PersonaRelation,
  type PersonaScope,
  type PersonaStatus,
  type PersonaSubmitterRole,
  type PersonaTargetType,
  type PersonaVersion,
  type PersonaVersionSummary,
  type PersonaVertical,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g

const PROMPT_SPOOF_TAG_RE =
  /<\/?(?:system|system_message|user_request|instructions|assistant|developer|tool_call|tool_result|prompt|platform_ops_reply)\b[^>]*>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]/gi

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi

const SECRET_REPLACEMENT_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'private_key', re: PRIVATE_KEY_BLOCK_RE },
  {
    label: 'dsn',
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s"'`<>)}\]]+/gi,
  },
  { label: 'auth_header', re: /\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+\S+/gi },
  { label: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi },
  { label: 'basic_auth', re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi },
  { label: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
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
const CN_ID_RE = /(?<!\d)\d{17}[\dXx](?!\d)/g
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

export interface SanitizePersonaMarkdownResult {
  text: string
  sha256: string
  scrubApplied: boolean
  redactions: string[]
  truncated: boolean
}

function truncateChars(text: string, maxChars: number): { value: string; truncated: boolean } {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return { value: text, truncated: false }
  return { value: chars.slice(0, maxChars).join('').trimEnd(), truncated: true }
}

/**
 * Sanitizes Card-Format Markdown while preserving headings, tables, checkboxes, blockquotes,
 * and formatting examples. Strips control/bidi chars, all 12 internal XML tags, prompt-spoof tags,
 * credentials/tokens, emails, CN national IDs, phone numbers, and host OS paths.
 */
export function sanitizePersonaMarkdown(
  raw: string,
  options: { maxChars?: number } = {},
): SanitizePersonaMarkdownResult {
  const maxChars = Math.max(
    1,
    Math.min(PERSONA_BODY_MAX_CHARS, options.maxChars ?? PERSONA_BODY_MAX_CHARS),
  )
  const redactionSet = new Set<string>()
  let text = String(raw ?? '')

  CONTROL_AND_BIDI_RE.lastIndex = 0
  if (CONTROL_AND_BIDI_RE.test(text)) {
    redactionSet.add('control_chars')
    CONTROL_AND_BIDI_RE.lastIndex = 0
    text = text.replace(CONTROL_AND_BIDI_RE, ' ')
  }

  const xmlRes = stripInternalXmlTagsWithReport(text)
  if (xmlRes.stripped) {
    redactionSet.add('internal_xml')
    text = xmlRes.text
  }

  PROMPT_SPOOF_TAG_RE.lastIndex = 0
  if (PROMPT_SPOOF_TAG_RE.test(text)) {
    redactionSet.add('prompt_tag')
    PROMPT_SPOOF_TAG_RE.lastIndex = 0
    text = text.replace(PROMPT_SPOOF_TAG_RE, ' ')
  }

  for (const { label, re } of SECRET_REPLACEMENT_PATTERNS) {
    re.lastIndex = 0
    if (re.test(text)) {
      redactionSet.add(label)
      re.lastIndex = 0
      text = text.replace(re, '[REDACTED_SECRET]')
    }
  }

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

  for (const re of HOST_PATH_RES) {
    re.lastIndex = 0
    if (re.test(text)) {
      redactionSet.add('host_path')
      re.lastIndex = 0
      text = text.replace(re, '[REDACTED_PATH]')
    }
  }

  text = text.replace(/\r\n?/g, '\n').replace(/\n{4,}/g, '\n\n').trim()
  const { value, truncated } = truncateChars(text, maxChars)
  if (truncated) redactionSet.add('truncated')

  const sha256 = createHash('sha256').update(value, 'utf8').digest('hex')
  return {
    text: value,
    sha256,
    scrubApplied: redactionSet.size > 0,
    redactions: [...redactionSet],
    truncated,
  }
}

export function sanitizePersonaShortText(
  raw: string | null | undefined,
  maxChars: number,
): { text: string; scrubApplied: boolean } {
  if (!raw) return { text: '', scrubApplied: false }
  const res = sanitizePersonaMarkdown(raw, {
    maxChars: Math.min(maxChars * 2, PERSONA_BODY_MAX_CHARS),
  })
  const singleLine = res.text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  const { value, truncated } = truncateChars(singleLine, maxChars)
  return { text: value, scrubApplied: res.scrubApplied || truncated }
}

export function sanitizeProvenance(
  raw: PersonaProvenance | undefined,
): { provenance: PersonaProvenance; scrubApplied: boolean } {
  if (!raw) return { provenance: {}, scrubApplied: false }
  const out: PersonaProvenance = {}
  let scrubApplied = false
  for (const key of ['sourceThreadId', 'sourceSignalId', 'sourceMessageId'] as const) {
    const val = raw[key]?.trim()
    if (!val) continue
    if (containsSecretMaterial(val)) {
      throw new HttpError(
        400,
        'INVALID_REQUEST',
        `provenance.${key} contains disallowed secret material`,
      )
    }
    out[key] = val.slice(0, 128)
  }
  if (raw.evidenceNote !== undefined && raw.evidenceNote.trim().length > 0) {
    const cleaned = sanitizePersonaShortText(raw.evidenceNote, 400)
    scrubApplied = cleaned.scrubApplied
    if (cleaned.text) out.evidenceNote = cleaned.text
  }
  return { provenance: out, scrubApplied }
}

export function computeUnifiedLineDiff(
  fromText: string,
  toText: string,
  fromLabel: string,
  toLabel: string,
): { unifiedDiff: string; changed: boolean } {
  if (fromText === toText) return { unifiedDiff: '', changed: false }
  const a = fromText.split('\n')
  const b = toText.split('\n')
  const out: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`]
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(` ${a[i]}`)
      i += 1
      j += 1
      continue
    }
    let foundA = -1
    let foundB = -1
    for (let k = 1; k <= 8; k += 1) {
      if (foundB === -1 && j + k < b.length && i < a.length && a[i] === b[j + k]) foundB = j + k
      if (foundA === -1 && i + k < a.length && j < b.length && a[i + k] === b[j]) foundA = i + k
    }
    if (foundB !== -1 && (foundA === -1 || foundB - j <= foundA - i)) {
      while (j < foundB) {
        out.push(`+${b[j]}`)
        j += 1
      }
    } else if (foundA !== -1) {
      while (i < foundA) {
        out.push(`-${a[i]}`)
        i += 1
      }
    } else {
      if (i < a.length) {
        out.push(`-${a[i]}`)
        i += 1
      }
      if (j < b.length) {
        out.push(`+${b[j]}`)
        j += 1
      }
    }
  }
  return { unifiedDiff: out.join('\n'), changed: true }
}

export function assertCleanMetadata(
  slug: string | undefined,
  tags: readonly string[] | undefined,
): void {
  if (slug && containsSecretMaterial(slug)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'slug must not contain secret material')
  }
  if (tags) {
    for (const tag of tags) {
      if (containsSecretMaterial(tag)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'tag must not contain secret or spoof material')
      }
    }
  }
}

export function enforceTargetScope(
  targetType: PersonaTargetType,
  rawTargetId: string | undefined,
  subject: string,
  projectId: string,
): string {
  if (targetType === 'project') {
    const resolved = rawTargetId?.trim() || projectId
    if (resolved !== projectId) {
      throw new HttpError(
        403,
        'PERSONA_TARGET_FORBIDDEN',
        `Cannot target project "${resolved}" from project "${projectId}"`,
      )
    }
    return resolved
  }
  if (targetType === 'account') {
    const resolved = rawTargetId?.trim() || subject
    if (resolved !== subject) {
      throw new HttpError(
        403,
        'PERSONA_TARGET_FORBIDDEN',
        'Cannot target another tenant account in persona bindings',
      )
    }
    return resolved
  }
  const resolved = rawTargetId?.trim() || ''
  if (!resolved) {
    throw new HttpError(
      400,
      'INVALID_REQUEST',
      `targetId is required when targetType="${targetType}"`,
    )
  }
  if (containsSecretMaterial(resolved)) {
    throw new HttpError(400, 'INVALID_REQUEST', 'targetId must not contain secret material')
  }
  return resolved
}

export function newPersonaPrefixedId(prefix: 'per' | 'prv' | 'prp' | 'prb'): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

export function mapProfileRow(row: Record<string, unknown>): PersonaProfile {
  return {
    id: String(row.id),
    slug: String(row.slug),
    scope: row.scope as PersonaScope,
    subject: row.subject ? String(row.subject) : null,
    projectId: row.project_id ? String(row.project_id) : null,
    vertical: row.vertical as PersonaVertical,
    displayName: String(row.display_name),
    summary: String(row.summary ?? ''),
    tags: Array.isArray(row.tags) ? row.tags.map((t) => String(t)) : [],
    parentPersonaId: row.parent_persona_id ? String(row.parent_persona_id) : null,
    parentVersion:
      row.parent_version !== null && row.parent_version !== undefined
        ? Number(row.parent_version)
        : null,
    activeVersion: Number(row.active_version),
    latestVersion: Number(row.latest_version),
    status: row.status as PersonaStatus,
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function mapProvenanceJson(raw: unknown): PersonaProvenance {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const obj = raw as Record<string, unknown>
  const out: PersonaProvenance = {}
  if (typeof obj.sourceThreadId === 'string' && obj.sourceThreadId) out.sourceThreadId = obj.sourceThreadId
  if (typeof obj.sourceSignalId === 'string' && obj.sourceSignalId) out.sourceSignalId = obj.sourceSignalId
  if (typeof obj.sourceMessageId === 'string' && obj.sourceMessageId) out.sourceMessageId = obj.sourceMessageId
  if (typeof obj.evidenceNote === 'string' && obj.evidenceNote) out.evidenceNote = obj.evidenceNote
  return out
}

export function mapVersionSummaryRow(row: Record<string, unknown>): PersonaVersionSummary {
  return {
    id: String(row.id),
    personaId: String(row.persona_id),
    version: Number(row.version),
    sha256: String(row.sha256),
    changeSummary: String(row.change_summary ?? ''),
    provenance: mapProvenanceJson(row.provenance_json),
    scrubApplied: Boolean(row.scrub_applied),
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
  }
}

export function mapVersionRow(row: Record<string, unknown>): PersonaVersion {
  return { ...mapVersionSummaryRow(row), bodyMd: String(row.body_md) }
}

export function mapProposalRow(row: Record<string, unknown>): PersonaProposal {
  return {
    id: String(row.id),
    personaId: String(row.persona_id),
    baseVersion: Number(row.base_version),
    proposedBodyMd: String(row.proposed_body_md),
    sha256: String(row.sha256),
    changeSummary: String(row.change_summary),
    provenance: mapProvenanceJson(row.provenance_json),
    status: row.status as PersonaProposal['status'],
    submittedByRole: row.submitted_by_role as PersonaSubmitterRole,
    submittedById: String(row.submitted_by_id),
    submittedSubject: row.submitted_subject ? String(row.submitted_subject) : null,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewNote:
      row.review_note !== null && row.review_note !== undefined ? String(row.review_note) : null,
    promotedVersion:
      row.promoted_version !== null && row.promoted_version !== undefined
        ? Number(row.promoted_version)
        : null,
    scrubApplied: Boolean(row.scrub_applied),
    createdAt: toIso(row.created_at),
    reviewedAt: toIsoOrNull(row.reviewed_at),
  }
}

export function mapBindingRow(row: Record<string, unknown>): PersonaBinding {
  return {
    id: String(row.id),
    subject: String(row.subject),
    targetType: row.target_type as PersonaTargetType,
    targetId: String(row.target_id),
    relation: row.relation as PersonaRelation,
    personaId: String(row.persona_id),
    pinnedVersion:
      row.pinned_version !== null && row.pinned_version !== undefined
        ? Number(row.pinned_version)
        : null,
    note: row.note !== null && row.note !== undefined ? String(row.note) : null,
    createdBy: String(row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export async function resolveReadableProfile(
  queryable: Pool | PoolClient,
  subject: string,
  projectId: string,
  idOrSlug: string,
  forUpdate = false,
): Promise<PersonaProfile | null> {
  const lockClause = forUpdate ? ' FOR UPDATE' : ''
  if (PERSONA_ID_REGEX.test(idOrSlug)) {
    const { rows } = await queryable.query(
      `SELECT * FROM persona_profiles
       WHERE id = $1
         AND (
           scope = 'platform'
           OR (scope = 'account' AND subject = $2)
           OR (scope = 'project' AND subject = $2 AND project_id = $3)
         )${lockClause}`,
      [idOrSlug, subject, projectId],
    )
    return rows[0] ? mapProfileRow(rows[0]) : null
  }
  const { rows } = await queryable.query(
    `SELECT * FROM persona_profiles
     WHERE slug = $1
       AND (
         (scope = 'project' AND subject = $2 AND project_id = $3)
         OR (scope = 'account' AND subject = $2)
         OR (scope = 'platform' AND status = 'active')
       )
     ORDER BY CASE scope WHEN 'project' THEN 0 WHEN 'account' THEN 1 ELSE 2 END ASC
     LIMIT 1${lockClause}`,
    [idOrSlug, subject, projectId],
  )
  return rows[0] ? mapProfileRow(rows[0]) : null
}

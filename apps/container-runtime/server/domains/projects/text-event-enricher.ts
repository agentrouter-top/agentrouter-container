// Tenant/project-scoped quote-reply (`replyToSeq` / `replyToExcerpt`) resolution
// and server-verified `fileReceipts` validation for `text` timeline events.
import type { PoolClient } from 'pg'
import type { FileReceipt, Project, ProjectEvent } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { mapProjectEvent } from '../shared/mappers.ts'
import { MANUAL_RELEASE_HIDDEN_EVENT_KINDS } from '../shared/types.ts'

export const MAX_REPLY_TO_EXCERPT_CHARS = 240
export const MAX_FILE_RECEIPT_SECTION_CHARS = 200
export const MAX_FILE_RECEIPTS_PER_EVENT = 12

export function normalizeBoundedText(raw: string, maxChars: number): string {
  const cleaned = String(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  const chars = Array.from(cleaned)
  if (chars.length <= maxChars) return cleaned
  if (maxChars <= 1) return chars.slice(0, maxChars).join('')
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
}

export function deriveReplyExcerptFromEvent(event: ProjectEvent): string {
  const p = event.payload
  let raw = ''
  switch (p.kind) {
    case 'text':
      raw =
        p.body.trim() ||
        (p.attachments.length > 0
          ? `[附件] ${p.attachments.map((a) => a.filename).slice(0, 3).join('、')}`
          : '')
      break
    case 'card':
      raw = p.card.title
      break
    case 'card_response':
      raw = p.comment?.trim() || `卡片回应：${p.action}`
      break
    case 'annotation':
      raw = p.comment?.trim() || p.presetLabel
      break
    case 'annotation_batch':
      raw = p.summary?.trim() || `提交了 ${p.annotationIds.length} 条批注`
      break
    case 'annotation_resolution':
      raw = p.note?.trim() || `已处理 ${p.annotationIds.length} 条批注`
      break
    case 'file_updated':
      raw = p.summary?.trim() || p.filename
      break
    case 'milestone':
      raw = p.summary?.trim() || p.label
      break
    default:
      raw = ''
      break
  }
  return normalizeBoundedText(raw, MAX_REPLY_TO_EXCERPT_CHARS) || `消息 #${event.seq}`
}

async function isEventHiddenUnderManualReleaseTx(
  client: PoolClient,
  projectId: string,
  evt: ProjectEvent,
): Promise<boolean> {
  const payload = evt.payload
  if (MANUAL_RELEASE_HIDDEN_EVENT_KINDS.has(payload.kind)) {
    return true
  }
  if (payload.kind === 'file_updated') {
    const area = (payload as Record<string, unknown>).area
    if (area === 'working') return true
    const res = await client.query(
      `SELECT 1 FROM sandbox_files WHERE project_id = $1 AND id = $2 AND area = 'working' LIMIT 1`,
      [projectId, payload.fileId],
    )
    return Boolean(res.rows[0])
  }
  if (payload.kind === 'annotation' && payload.anchor.targetKind === 'file') {
    const res = await client.query(
      `SELECT 1 FROM sandbox_files WHERE project_id = $1 AND id = $2 AND area = 'working' LIMIT 1`,
      [projectId, payload.anchor.targetId],
    )
    return Boolean(res.rows[0])
  }
  return false
}

/**
 * Strictly validates `replyToSeq` within `project.id` (making cross-project seq injection
 * impossible) and backfills `replyToExcerpt` server-side from the referenced event when omitted.
 */
export async function resolveReplyToQuoteTx(
  client: PoolClient,
  project: Project,
  input: {
    replyToSeq?: number
    replyToExcerpt?: string
    hideWorking?: boolean
  },
): Promise<{ replyToSeq?: number; replyToExcerpt?: string }> {
  const explicitExcerpt =
    typeof input.replyToExcerpt === 'string'
      ? normalizeBoundedText(input.replyToExcerpt, MAX_REPLY_TO_EXCERPT_CHARS)
      : ''

  if (input.replyToSeq === undefined) {
    return explicitExcerpt ? { replyToExcerpt: explicitExcerpt } : {}
  }

  const refRes = await client.query(
    `SELECT * FROM project_events WHERE project_id = $1 AND seq = $2 LIMIT 1`,
    [project.id, input.replyToSeq],
  )
  const refRow = refRes.rows[0]
  if (!refRow) {
    throw new HttpError(
      400,
      'invalid_reply_to_seq',
      `Referenced replyToSeq #${input.replyToSeq} was not found in this project`,
    )
  }

  const refEvent = mapProjectEvent(refRow)
  if (input.hideWorking && (await isEventHiddenUnderManualReleaseTx(client, project.id, refEvent))) {
    throw new HttpError(
      400,
      'invalid_reply_to_seq',
      `Referenced replyToSeq #${input.replyToSeq} was not found in this project`,
    )
  }

  const finalExcerpt = explicitExcerpt || deriveReplyExcerptFromEvent(refEvent)
  return {
    replyToSeq: refEvent.seq,
    ...(finalExcerpt ? { replyToExcerpt: finalExcerpt } : {}),
  }
}

interface VerifiedFileRecord {
  id: string
  filename: string
  path: string
  deleted: boolean
}

function matchFileByNameOrPath(
  candidates: readonly VerifiedFileRecord[],
  rawFilename: string,
  allowDeleted: boolean,
): VerifiedFileRecord | null {
  const target = rawFilename.trim()
  if (!target) return null
  const normalizedTarget = target.replace(/\\/g, '/').replace(/^\/+/, '')
  const basenameTarget = normalizedTarget.split('/').pop() ?? normalizedTarget
  const eligible = candidates.filter((c) => allowDeleted || !c.deleted)

  const exactPath = eligible.find((c) => c.path.replace(/\\/g, '/') === normalizedTarget)
  if (exactPath) return exactPath
  const exactFilename = eligible.find((c) => c.filename === target || c.filename === basenameTarget)
  if (exactFilename) return exactFilename
  const lowerBasename = basenameTarget.toLowerCase()
  return eligible.find((c) => c.filename.toLowerCase() === lowerBasename) ?? null
}

/**
 * Verifies agent-reported `fileReceipts` against authoritative project `sandbox_files` and
 * tenant-authorized `space_files`.
 * - Explicit `fileId` MUST belong to this project or authorized shared space (400 on cross-project/spoofed ID).
 * - Filename-only receipts are backfilled with authoritative `fileId` + canonical `filename`,
 *   and dropped if no matching file exists (preventing fabricated/unverified receipts).
 */
export async function verifyFileReceiptsTx(
  client: PoolClient,
  project: Project,
  rawReceipts: readonly FileReceipt[] | undefined,
): Promise<FileReceipt[] | undefined> {
  if (!rawReceipts || rawReceipts.length === 0) return undefined
  const bounded = rawReceipts.slice(0, MAX_FILE_RECEIPTS_PER_EVENT)

  const explicitIds = Array.from(
    new Set(bounded.map((r) => r.fileId?.trim()).filter((v): v is string => Boolean(v))),
  )
  const hasFilenameOnly = bounded.some((r) => !r.fileId?.trim())

  const byId = new Map<string, VerifiedFileRecord>()
  const projectCandidates: VerifiedFileRecord[] = []
  const sharedCandidates: VerifiedFileRecord[] = []

  if (hasFilenameOnly) {
    const sbRes = await client.query(
      `SELECT id, filename, path, (deleted_at IS NOT NULL) AS deleted
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL
       ORDER BY (deleted_at IS NULL) DESC, created_at DESC
       LIMIT 500`,
      [project.id],
    )
    for (const row of sbRes.rows) {
      const rec: VerifiedFileRecord = {
        id: String(row.id),
        filename: String(row.filename),
        path: String(row.path),
        deleted: Boolean(row.deleted),
      }
      byId.set(rec.id, rec)
      projectCandidates.push(rec)
    }

    const spRes = await client.query(
      `SELECT id, filename, path
       FROM space_files
       WHERE scope = 'shared_studio'
          OR (scope = 'shared_customer' AND owner_subject = $1)
       ORDER BY updated_at DESC
       LIMIT 500`,
      [project.subject],
    )
    for (const row of spRes.rows) {
      const rec: VerifiedFileRecord = {
        id: String(row.id),
        filename: String(row.filename),
        path: String(row.path),
        deleted: false,
      }
      if (!byId.has(rec.id)) byId.set(rec.id, rec)
      sharedCandidates.push(rec)
    }
  } else if (explicitIds.length > 0) {
    const sbRes = await client.query(
      `SELECT id, filename, path, (deleted_at IS NOT NULL) AS deleted
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND id = ANY($2::text[])`,
      [project.id, explicitIds],
    )
    for (const row of sbRes.rows) {
      const rec: VerifiedFileRecord = {
        id: String(row.id),
        filename: String(row.filename),
        path: String(row.path),
        deleted: Boolean(row.deleted),
      }
      byId.set(rec.id, rec)
    }

    const remainingIds = explicitIds.filter((id) => !byId.has(id))
    if (remainingIds.length > 0) {
      const spRes = await client.query(
        `SELECT id, filename, path
         FROM space_files
         WHERE id = ANY($1::text[])
           AND (scope = 'shared_studio' OR (scope = 'shared_customer' AND owner_subject = $2))`,
        [remainingIds, project.subject],
      )
      for (const row of spRes.rows) {
        const rec: VerifiedFileRecord = {
          id: String(row.id),
          filename: String(row.filename),
          path: String(row.path),
          deleted: false,
        }
        byId.set(rec.id, rec)
      }
    }
  }

  const verified: FileReceipt[] = []
  const seen = new Set<string>()

  for (const raw of bounded) {
    const allowDeleted = raw.action === 'archive'
    const explicitId = raw.fileId?.trim()
    let matched: VerifiedFileRecord | null = null

    if (explicitId) {
      const found = byId.get(explicitId) ?? null
      if (!found || (!allowDeleted && found.deleted)) {
        throw new HttpError(
          400,
          'invalid_file_receipt',
          `File receipt references unknown or unauthorized fileId: ${explicitId}`,
        )
      }
      matched = found
    } else {
      matched =
        matchFileByNameOrPath(projectCandidates, raw.filename, allowDeleted) ??
        matchFileByNameOrPath(sharedCandidates, raw.filename, false)
      if (!matched) {
        // Drop unverified filename-only receipts so fabricated claims never reach the timeline.
        continue
      }
    }

    const section = raw.section
      ? normalizeBoundedText(raw.section, MAX_FILE_RECEIPT_SECTION_CHARS) || undefined
      : undefined
    const dedupeKey = `${raw.action}|${matched.id}|${section ?? ''}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    verified.push({
      action: raw.action,
      filename: matched.filename,
      ...(section ? { section } : {}),
      fileId: matched.id,
    })
  }

  return verified.length > 0 ? verified : undefined
}

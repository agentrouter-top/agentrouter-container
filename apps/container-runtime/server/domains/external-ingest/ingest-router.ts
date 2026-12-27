// Deterministic 0-Token External Ingest Router & Filename / Magic-Byte Sanitizer.
// Precedence:
// 1. Explicit target `projectId` (strictly same-tenant, active, non-purged)
// 2. `#项目名` prefix override from inbound text (exact case-insensitive, then unique substring)
// 3. Endpoint bound `defaultProjectId` (active, same-tenant)
// 4. Personal Space External Inbox fallback (`space_files`, `外部收件箱/YYYY-MM-DD_<kind>_<shortId>/...`)
import path from 'node:path'
import type { Pool } from 'pg'
import { SafeRelativePathSchema } from '@agentrouter-top/container-protocol'
import type {
  ExternalEndpointKind,
  ExternalIngestTargetKind,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeSegment } from '../../path-safety.ts'
import {
  DANGEROUS_SPACE_EXTENSIONS,
  DANGEROUS_SPACE_MIMES,
  inferSpaceMimeType,
} from '../shared/types.ts'
import { parseProjectIdFromTargetUri } from './channel-authority.ts'

const HASH_PROJECT_TAG_RE = /^#([^\s#]{1,64})(?:\s+|$)/

export interface ParsedHashProjectTag {
  tag: string | null
  strippedText: string
}

/** Extracts an optional leading `#项目名` routing prefix with 0 LLM tokens. */
export function parseHashProjectTag(rawText?: string | null): ParsedHashProjectTag {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) {
    return { tag: null, strippedText: '' }
  }
  const match = trimmed.match(HASH_PROJECT_TAG_RE)
  if (!match?.[1]) {
    return { tag: null, strippedText: trimmed }
  }
  return {
    tag: match[1].trim(),
    strippedText: trimmed.slice(match[0].length).trim(),
  }
}

export interface ResolvedIngestDestination {
  targetKind: ExternalIngestTargetKind
  targetProjectId: string | null
  targetProjectTitle: string | null
  matchedBy:
    | 'explicit_project'
    | 'hash_tag'
    | 'endpoint_default'
    | 'single_active_project'
    | 'personal_space_fallback'
  fallbackReason: string | null
  batchKey: string
}

export interface ResolveIngestDestinationInput {
  endpointId: string
  ownerSubject: string
  explicitProjectId?: string | null
  routingText?: string | null
  endpointDefaultProjectId?: string | null
  endpointDefaultTargetUri?: string | null
  /** When true (channel endpoints like `wechat_ilink`), auto-routes to the user's sole active project when unpinned. */
  enableSingleActiveProjectAutoRoute?: boolean
}

/**
 * Deterministically resolves the same-tenant archive target for an external ingest item.
 * Never crosses tenant boundaries (`ownerSubject`); explicitly requested cross-tenant projects fail closed (`403`).
 */
export async function resolveIngestDestination(
  pool: Pool,
  input: ResolveIngestDestinationInput,
): Promise<ResolvedIngestDestination> {
  const { endpointId, ownerSubject } = input

  // 1. Explicit projectId (e.g. `POST /api/container/v1/ingest/url` with `projectId`)
  const explicitPid = input.explicitProjectId?.trim() || null
  if (explicitPid) {
    const res = await pool.query(
      `SELECT id, subject, title, status, purged_at, archived_at
       FROM projects
       WHERE id = $1`,
      [explicitPid],
    )
    const row = res.rows[0]
    if (!row) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${explicitPid}`)
    }
    if (String(row.subject) !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
    }
    if (row.purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${explicitPid} has been purged`)
    }
    const status = String(row.status)
    if (status === 'cancelled' || status === 'completed') {
      throw new HttpError(
        409,
        'project_closed',
        `Project ${explicitPid} is ${status} and can no longer accept external materials`,
      )
    }
    return {
      targetKind: 'project',
      targetProjectId: String(row.id),
      targetProjectTitle: String(row.title),
      matchedBy: 'explicit_project',
      fallbackReason: null,
      batchKey: `${endpointId}:${String(row.id)}`,
    }
  }

  let fallbackReason: string | null = null

  // 2. `#项目名` prefix override from inbound text
  const { tag } = parseHashProjectTag(input.routingText)
  if (tag) {
    const activeRes = await pool.query(
      `SELECT id, title
       FROM projects
       WHERE subject = $1
         AND purged_at IS NULL
         AND archived_at IS NULL
         AND status NOT IN ('cancelled', 'completed')
       ORDER BY updated_at DESC`,
      [ownerSubject],
    )
    const needle = tag.toLowerCase()
    const exactMatches = activeRes.rows.filter(
      (r) => String(r.title ?? '').trim().toLowerCase() === needle,
    )
    if (exactMatches.length === 1) {
      const hit = exactMatches[0]!
      return {
        targetKind: 'project',
        targetProjectId: String(hit.id),
        targetProjectTitle: String(hit.title),
        matchedBy: 'hash_tag',
        fallbackReason: null,
        batchKey: `${endpointId}:${String(hit.id)}`,
      }
    }
    if (exactMatches.length > 1) {
      fallbackReason = 'hash_tag_ambiguous'
    } else {
      const subMatches = activeRes.rows.filter((r) =>
        String(r.title ?? '').trim().toLowerCase().includes(needle),
      )
      if (subMatches.length === 1) {
        const hit = subMatches[0]!
        return {
          targetKind: 'project',
          targetProjectId: String(hit.id),
          targetProjectTitle: String(hit.title),
          matchedBy: 'hash_tag',
          fallbackReason: null,
          batchKey: `${endpointId}:${String(hit.id)}`,
        }
      }
      fallbackReason = subMatches.length > 1 ? 'hash_tag_ambiguous' : 'hash_tag_not_found'
    }
  }

  // 3. Endpoint bound main Agent (`defaultTargetUri` -> project OR `defaultProjectId`)
  const parsedTargetProj = parseProjectIdFromTargetUri(input.endpointDefaultTargetUri)
  const boundPid = parsedTargetProj?.projectId ?? (input.endpointDefaultProjectId?.trim() || null)
  if (boundPid) {
    const res = await pool.query(
      `SELECT id, subject, title, status, purged_at, archived_at
       FROM projects
       WHERE id = $1`,
      [boundPid],
    )
    const row = res.rows[0]
    if (
      row &&
      String(row.subject) === ownerSubject &&
      !row.purged_at &&
      !row.archived_at &&
      String(row.status) !== 'cancelled' &&
      String(row.status) !== 'completed'
    ) {
      return {
        targetKind: 'project',
        targetProjectId: String(row.id),
        targetProjectTitle: String(row.title),
        matchedBy: 'endpoint_default',
        fallbackReason,
        batchKey: `${endpointId}:${String(row.id)}`,
      }
    }
    fallbackReason = fallbackReason ?? 'default_project_unavailable'
  }

  // 4. Smart Zero-Burden Auto-Route for unpinned channel endpoints:
  // If user didn't explicitly pin a project and didn't specify a `#项目名` tag,
  // auto-route directly when they have EXACTLY 1 active non-archived project;
  // if they have multiple active projects (or 0), archive safely into Personal Space `外部收件箱/`!
  if (input.enableSingleActiveProjectAutoRoute && !tag && !boundPid) {
    const activeRes = await pool.query(
      `SELECT id, title
       FROM projects
       WHERE subject = $1
         AND purged_at IS NULL
         AND archived_at IS NULL
         AND status NOT IN ('cancelled', 'completed')
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 2`,
      [ownerSubject],
    )
    if (activeRes.rows.length === 1) {
      const sole = activeRes.rows[0]!
      return {
        targetKind: 'project',
        targetProjectId: String(sole.id),
        targetProjectTitle: String(sole.title),
        matchedBy: 'single_active_project',
        fallbackReason: null,
        batchKey: `${endpointId}:${String(sole.id)}`,
      }
    }
  }

  // 5. Personal Space External Inbox fallback
  return {
    targetKind: 'personal_space',
    targetProjectId: null,
    targetProjectTitle: null,
    matchedBy: 'personal_space_fallback',
    fallbackReason,
    batchKey: `${endpointId}:personal_space`,
  }
}

// ---- Magic-Byte & Filename Sanitization ------------------------------------------------------------------

function startsWithBytes(buf: Uint8Array, sig: readonly number[]): boolean {
  if (buf.byteLength < sig.length) return false
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false
  }
  return true
}

function hasDangerousExecutableMagic(buf: Uint8Array, baseMime: string): boolean {
  if (buf.byteLength < 2) return false
  // Windows PE ("MZ")
  if (buf[0] === 0x4d && buf[1] === 0x5a && !baseMime.startsWith('text/')) return true
  // Linux ELF ("\x7fELF")
  if (startsWithBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return true
  // Mach-O 32/64 & universal fat binary
  if (
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWithBytes(buf, [0xce, 0xfa, 0xed, 0xfe]) ||
    startsWithBytes(buf, [0xcf, 0xfa, 0xed, 0xfe]) ||
    startsWithBytes(buf, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return true
  }
  // Shebang script masquerading as binary/document (non-plain-text)
  if (buf[0] === 0x23 && buf[1] === 0x21 && baseMime === 'application/octet-stream') {
    return true
  }
  return false
}

function hasDisguisedHtmlOrSvgMagic(buf: Uint8Array, baseMime: string): boolean {
  if (
    baseMime !== 'application/octet-stream' &&
    baseMime !== 'application/xml' &&
    baseMime !== 'text/xml' &&
    !baseMime.startsWith('image/') &&
    !baseMime.startsWith('audio/') &&
    !baseMime.startsWith('video/')
  ) {
    return false
  }
  const head = Buffer.from(buf.subarray(0, 512))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase()
  if (!head) return false
  if (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<script') ||
    head.startsWith('<svg') ||
    head.startsWith('<iframe')
  ) {
    return true
  }
  return (
    (head.startsWith('<?xml') || head.startsWith('<!--')) &&
    /<(?:!doctype\s+html|html|svg|script|iframe)\b/i.test(head)
  )
}

export function verifyExternalFileMagicBytes(mimeType: string, data: Uint8Array): void {
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (hasDangerousExecutableMagic(data, baseMime)) {
    throw new HttpError(
      415,
      'disallowed_file_magic',
      'Executable binary payloads are not permitted in external ingest',
    )
  }
  if (hasDisguisedHtmlOrSvgMagic(data, baseMime)) {
    throw new HttpError(
      415,
      'disallowed_file_magic',
      'HTML/SVG payloads disguised as binary or media files are not permitted in external ingest',
    )
  }

  if (baseMime === 'application/pdf') {
    // Allow optional leading whitespace/BOM before %PDF- (within first 16 bytes)
    const head = Buffer.from(data.subarray(0, 16)).toString('ascii')
    if (!head.includes('%PDF-')) {
      throw new HttpError(415, 'invalid_pdf_magic', 'Declared application/pdf payload failed %PDF- magic check')
    }
  } else if (baseMime === 'image/png') {
    if (!startsWithBytes(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
      throw new HttpError(415, 'invalid_image_magic', 'Declared image/png payload failed PNG magic check')
    }
  } else if (baseMime === 'image/jpeg') {
    if (!startsWithBytes(data, [0xff, 0xd8, 0xff])) {
      throw new HttpError(415, 'invalid_image_magic', 'Declared image/jpeg payload failed JPEG magic check')
    }
  } else if (baseMime === 'image/gif') {
    const head = Buffer.from(data.subarray(0, 6)).toString('ascii')
    if (head !== 'GIF87a' && head !== 'GIF89a') {
      throw new HttpError(415, 'invalid_image_magic', 'Declared image/gif payload failed GIF magic check')
    }
  } else if (baseMime === 'image/webp') {
    const riff = Buffer.from(data.subarray(0, 4)).toString('ascii')
    const webp = Buffer.from(data.subarray(8, 12)).toString('ascii')
    if (riff !== 'RIFF' || webp !== 'WEBP') {
      throw new HttpError(415, 'invalid_image_magic', 'Declared image/webp payload failed WEBP magic check')
    }
  }
}

export function sanitizeExternalIngestFile(input: {
  filename: string
  mimeType?: string
  data: Uint8Array
}): { safeFilename: string; mimeType: string } {
  const rawBase = path.posix.basename(String(input.filename ?? '').replace(/\\/g, '/'))
  let safeFilename = sanitizeSegment(rawBase || 'item.txt')
  if (safeFilename.startsWith('.ar-')) {
    safeFilename = `ar_${safeFilename.slice(4)}`
  }
  if (safeFilename.startsWith('.')) {
    safeFilename = `file_${safeFilename.replace(/^\.+/, '') || 'item'}`
  }
  if (safeFilename.length > 100) {
    const ext = path.extname(safeFilename)
    safeFilename =
      ext && ext.length <= 16
        ? `${safeFilename.slice(0, 100 - ext.length)}${ext}`
        : safeFilename.slice(0, 100)
  }

  const ext = path.extname(safeFilename).toLowerCase()
  if (ext && DANGEROUS_SPACE_EXTENSIONS.has(ext)) {
    throw new HttpError(
      415,
      'disallowed_file_type',
      `File extension "${ext}" is not permitted in external ingest`,
    )
  }

  const mimeType = inferSpaceMimeType(safeFilename, input.mimeType)
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (DANGEROUS_SPACE_MIMES.has(baseMime)) {
    throw new HttpError(
      415,
      'disallowed_file_type',
      `MIME type "${baseMime}" is not permitted in external ingest`,
    )
  }

  verifyExternalFileMagicBytes(mimeType, input.data)
  return { safeFilename, mimeType }
}

// ---- Archive Path & Canonical URI Builders ---------------------------------------------------------------

function formatUtcDateYmd(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function buildArchiveFolderPath(input: {
  targetKind: ExternalIngestTargetKind
  sourceKind: ExternalEndpointKind
  batchId: string
  now?: Date
}): string {
  const datePart = formatUtcDateYmd(input.now ?? new Date())
  const shortBatch = sanitizeSegment(input.batchId.replace(/^eib_/, '')).slice(0, 8) || 'batch'
  const safeKind = sanitizeSegment(input.sourceKind)
  const leaf = `${datePart}_${safeKind}_${shortBatch}`
  const folder =
    input.targetKind === 'project' ? `01-原始资料/外部收件/${leaf}` : `外部收件箱/${leaf}`
  return SafeRelativePathSchema.parse(folder)
}

export function buildArchiveFilePath(input: {
  folderPath: string
  indexOneBased: number
  safeFilename: string
}): { relativePath: string; filename: string } {
  const prefix = String(Math.max(1, Math.floor(input.indexOneBased))).padStart(2, '0')
  const filename = sanitizeSegment(`${prefix}_${input.safeFilename}`)
  const relativePath = SafeRelativePathSchema.parse(`${input.folderPath}/${filename}`)
  return { relativePath, filename }
}

/** Formats canonical `source://<encSubject>/<kind>/<endpointId>` URI matching SPEC.md §2.1. */
export function buildSourceEndpointUri(
  ownerSubject: string,
  kind: ExternalEndpointKind,
  endpointId: string,
): string {
  return `source://${encodeURIComponent(ownerSubject)}/${kind}/${endpointId}`
}

/** Formats canonical destination URI (`agent://project/<pid>/frontdesk` or `human://<encSub>/web`). */
export function buildTargetEndpointUri(
  targetProjectId: string | null,
  ownerSubject: string,
): string {
  if (targetProjectId) {
    return `agent://project/${targetProjectId}/frontdesk`
  }
  return `human://${encodeURIComponent(ownerSubject)}/web`
}

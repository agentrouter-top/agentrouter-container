// Agent-Owned Contact & Alias Notebook Repository (`agent_contacts`).
// Enforces strict `owner_subject` tenant isolation, atomic monotonic `revision` bumps for
// KV-cache-safe delta context injection, 1-click `resetOwnerDefaults`, and safe raster-only
// avatar validation/serving (blocking `.ar-*`, dotfiles, SVG/HTML, and cross-tenant IDOR).
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Pool, PoolClient } from 'pg'
import {
  ImContactPatchRequestSchema,
  ImContactUpsertRequestSchema,
  canonicalizeImParticipantUri,
  formatWebHumanUri,
  parseEndpointUri,
  stripInternalXmlTags,
  type AgentContact,
  type ImContactKind,
  type ImContactListResponse,
  type ImContactUpsertResponse,
  type ImFriendshipStatus,
  type ImResetOwnerDefaultsResponse,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import { isDisallowedOutboundAttachmentFile } from '../external-ingest/channel-reply-attachments.ts'
import {
  detectWechatMediaMagic,
  hasDangerousHtmlOrSvgMagic,
} from '../external-ingest/wechat-ilink-media.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import { ensureAgentImSchema } from './im-schema.ts'

export const IM_AVATAR_MAX_BYTES = 5 * 1024 * 1024 // 5 MiB

const SAFE_AVATAR_EXT_TO_MIME: ReadonlyMap<string, string> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

const ALLOWED_AVATAR_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

export function mapAgentContactRow(row: Record<string, unknown>): AgentContact {
  return {
    id: String(row.id),
    ownerSubject: String(row.owner_subject),
    contactUri: String(row.contact_uri),
    contactKind: String(row.contact_kind) as ImContactKind,
    displayName: row.display_name !== null && row.display_name !== undefined ? String(row.display_name) : null,
    avatarFileId: row.avatar_file_id !== null && row.avatar_file_id !== undefined ? String(row.avatar_file_id) : null,
    alias: row.alias !== null && row.alias !== undefined ? String(row.alias) : null,
    relationshipLabel:
      row.relationship_label !== null && row.relationship_label !== undefined
        ? String(row.relationship_label)
        : null,
    vibeNotes: row.vibe_notes !== null && row.vibe_notes !== undefined ? String(row.vibe_notes) : null,
    isOwnerSelf: Boolean(row.is_owner_self),
    isAgentSelf: Boolean(row.is_agent_self),
    muted: Boolean(row.muted),
    blocked: Boolean(row.blocked),
    friendshipStatus: String(row.friendship_status ?? 'none') as ImFriendshipStatus,
    friendRequestNote:
      row.friend_request_note !== null && row.friend_request_note !== undefined
        ? String(row.friend_request_note)
        : null,
    peerLinkId: row.peer_link_id !== null && row.peer_link_id !== undefined ? String(row.peer_link_id) : null,
    peerAppId: row.peer_app_id !== null && row.peer_app_id !== undefined ? String(row.peer_app_id) : null,
    transportEndpointId:
      row.transport_endpoint_id !== null && row.transport_endpoint_id !== undefined
        ? String(row.transport_endpoint_id)
        : null,
    revision: Math.max(1, Number(row.revision ?? 1)),
    updatedBy: (row.updated_by === 'owner' || row.updated_by === 'system'
      ? row.updated_by
      : 'agent') as AgentContact['updatedBy'],
    lastInteractionAt: toIsoOrNull(row.last_interaction_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

function scrubOptionalContactField(
  raw: string | null | undefined,
  maxChars: number,
): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const stripped = stripInternalXmlTags(raw)
  const sanitized = sanitizeFeedbackText(stripped, { maxChars })
  const clean = sanitized.text.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return clean.length > 0 ? clean.slice(0, maxChars) : null
}

function inferContactKindFromUri(canonicalUri: string): ImContactKind {
  const parsed = parseEndpointUri(canonicalUri)
  if (parsed.kind === 'human' || parsed.kind === 'human_actor') return 'human'
  if (parsed.kind === 'platform_agent') return 'platform_agent'
  if (parsed.kind === 'project_agent' || parsed.kind === 'owner_agent') return 'peer_agent'
  throw new HttpError(
    400,
    'invalid_contact_uri',
    `Endpoint scheme "${parsed.kind}" cannot be stored as an IM contact`,
  )
}

function detectSelfFlags(
  ownerSubject: string,
  canonicalUri: string,
  ownerWechatUris?: ReadonlySet<string>,
): { isOwnerSelf: boolean; isAgentSelf: boolean } {
  const parsed = parseEndpointUri(canonicalUri)
  const webSelfUri = formatWebHumanUri(ownerSubject)
  const isOwnerWeb = canonicalUri === webSelfUri
  const isOwnerWechat = Boolean(ownerWechatUris && ownerWechatUris.has(canonicalUri))
  const isAgentSelf = parsed.kind === 'owner_agent' && parsed.tenantSubject === ownerSubject
  return {
    isOwnerSelf: isOwnerWeb || isOwnerWechat,
    isAgentSelf,
  }
}

interface ResolvedAvatarFileRow {
  fileId: string
  filename: string
  path: string
  mimeType: string
  bytes: number
  sha256: string
  storageRelPath: string
}

async function lookupOwnedAvatarFileRecord(
  queryable: Pool | PoolClient,
  ownerSubject: string,
  avatarFileId: string,
): Promise<ResolvedAvatarFileRow> {
  const sfRes = await queryable.query(
    `SELECT id, subject, filename, path, mime_type, bytes, sha256, storage_rel_path, deleted_at, purged_at
     FROM sandbox_files
     WHERE id = $1
     LIMIT 1`,
    [avatarFileId],
  )
  const sf = sfRes.rows[0]
  if (sf) {
    if (String(sf.subject) !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'Avatar file belongs to a different tenant subject')
    }
    if (sf.deleted_at || sf.purged_at) {
      throw new HttpError(404, 'avatar_not_found', `Avatar file not found: ${avatarFileId}`)
    }
    return {
      fileId: String(sf.id),
      filename: String(sf.filename),
      path: String(sf.path),
      mimeType: String(sf.mime_type),
      bytes: Math.max(0, Number(sf.bytes ?? 0)),
      sha256: String(sf.sha256 ?? ''),
      storageRelPath: String(sf.storage_rel_path ?? ''),
    }
  }

  const spRes = await queryable.query(
    `SELECT id, scope, owner_subject, filename, path, mime_type, size_bytes, sha256, storage_rel_path
     FROM space_files
     WHERE id = $1
     LIMIT 1`,
    [avatarFileId],
  )
  const sp = spRes.rows[0]
  if (sp) {
    if (String(sp.scope) !== 'shared_customer' || String(sp.owner_subject ?? '') !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'Avatar file belongs to a different tenant subject')
    }
    return {
      fileId: String(sp.id),
      filename: String(sp.filename),
      path: String(sp.path),
      mimeType: String(sp.mime_type),
      bytes: Math.max(0, Number(sp.size_bytes ?? 0)),
      sha256: String(sp.sha256 ?? ''),
      storageRelPath: String(sp.storage_rel_path ?? ''),
    }
  }

  throw new HttpError(404, 'avatar_not_found', `Avatar file not found: ${avatarFileId}`)
}

function assertAvatarFileMetadataSafe(file: ResolvedAvatarFileRow): string {
  if (
    isDisallowedOutboundAttachmentFile({
      filename: file.filename,
      path: file.path,
      mimeType: file.mimeType,
    })
  ) {
    throw new HttpError(
      403,
      'avatar_file_disallowed',
      'Hidden, internal, or disallowed files cannot be used as avatars',
    )
  }
  const ext = path.extname(file.filename.trim()).toLowerCase()
  const expectedMime = SAFE_AVATAR_EXT_TO_MIME.get(ext)
  if (!expectedMime) {
    throw new HttpError(
      415,
      'invalid_avatar_media_type',
      `Avatar must be a raster image (.png, .jpg, .jpeg, .webp, .gif); rejected "${ext || file.mimeType}"`,
    )
  }
  if (file.bytes > IM_AVATAR_MAX_BYTES) {
    throw new HttpError(
      413,
      'avatar_too_large',
      `Avatar exceeds maximum allowed size (${IM_AVATAR_MAX_BYTES} bytes)`,
    )
  }
  return expectedMime
}

function assertAvatarBytesRasterSafe(bytes: Uint8Array, expectedMime: string): string {
  if (bytes.byteLength === 0 || bytes.byteLength > IM_AVATAR_MAX_BYTES) {
    throw new HttpError(
      bytes.byteLength === 0 ? 415 : 413,
      bytes.byteLength === 0 ? 'invalid_avatar_media_type' : 'avatar_too_large',
      bytes.byteLength === 0 ? 'Avatar image is empty' : 'Avatar exceeds maximum allowed size',
    )
  }
  if (hasDangerousHtmlOrSvgMagic(bytes)) {
    throw new HttpError(
      415,
      'invalid_avatar_media_type',
      'Refused HTML/SVG payload disguised as an avatar image',
    )
  }
  const detected = detectWechatMediaMagic(bytes)
  if (
    detected.category !== 'image' ||
    !ALLOWED_AVATAR_MIMES.has(detected.mimeType) ||
    detected.mimeType !== expectedMime
  ) {
    throw new HttpError(
      415,
      'invalid_avatar_media_type',
      `Avatar image bytes failed raster magic-byte verification (expected ${expectedMime})`,
    )
  }
  return detected.mimeType
}

async function readBoundedAvatarBytes(
  storage: SandboxStorage,
  fileRec: ResolvedAvatarFileRow,
): Promise<Uint8Array> {
  if (fileRec.storageRelPath) {
    const head = await storage.headStoredFile(fileRec.storageRelPath)
    if (head && head.bytes > IM_AVATAR_MAX_BYTES) {
      throw new HttpError(
        413,
        'avatar_too_large',
        `Avatar exceeds maximum allowed size (${IM_AVATAR_MAX_BYTES} bytes)`,
      )
    }
  }
  return storage.readStoredFile(fileRec.storageRelPath, fileRec.sha256)
}

export interface UpsertContactOptions {
  updatedBy?: 'agent' | 'owner' | 'system'
  ownerWechatUris?: ReadonlySet<string>
  storage?: SandboxStorage
}

export async function upsertContact(
  pool: Pool,
  ownerSubject: string,
  rawInput: unknown,
  options: UpsertContactOptions = {},
): Promise<ImContactUpsertResponse> {
  const parsed = ImContactUpsertRequestSchema.parse(rawInput ?? {})
  const canonicalUri = canonicalizeImParticipantUri(parsed.contactUri)
  const contactKind = inferContactKindFromUri(canonicalUri)
  const { isOwnerSelf, isAgentSelf } = detectSelfFlags(
    ownerSubject,
    canonicalUri,
    options.ownerWechatUris,
  )

  const displayName = scrubOptionalContactField(parsed.displayName, 80)
  const alias = scrubOptionalContactField(parsed.alias, 32)
  const relationshipLabel = scrubOptionalContactField(parsed.relationshipLabel, 40)
  const vibeNotes = scrubOptionalContactField(parsed.vibeNotes, 240)
  const avatarFileId =
    parsed.avatarFileId === undefined
      ? undefined
      : parsed.avatarFileId === null
        ? null
        : parsed.avatarFileId.trim() || null
  const transportEndpointId =
    parsed.transportEndpointId === undefined
      ? undefined
      : parsed.transportEndpointId === null
        ? null
        : parsed.transportEndpointId.trim() || null

  await ensureAgentImSchema(pool)

  if (avatarFileId) {
    const fileRec = await lookupOwnedAvatarFileRecord(pool, ownerSubject, avatarFileId)
    const expectedMime = assertAvatarFileMetadataSafe(fileRec)
    if (options.storage && fileRec.storageRelPath) {
      const bytes = await readBoundedAvatarBytes(options.storage, fileRec)
      assertAvatarBytesRasterSafe(bytes, expectedMime)
    }
  }

  const updatedBy = options.updatedBy ?? 'agent'

  const result = await withTransaction(pool, async (client) => {
    const existingRes = await client.query(
      `SELECT * FROM agent_contacts WHERE owner_subject = $1 AND contact_uri = $2 FOR UPDATE`,
      [ownerSubject, canonicalUri],
    )
    const existing = existingRes.rows[0]
    if (!existing) {
      const id = `imc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const insRes = await client.query(
        `INSERT INTO agent_contacts (
           id, owner_subject, contact_uri, contact_kind,
           display_name, avatar_file_id, alias, relationship_label, vibe_notes,
           is_owner_self, is_agent_self, muted, blocked,
           transport_endpoint_id, revision, updated_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9,
           $10, $11, $12, $13,
           $14, 1, $15, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
         ) RETURNING *`,
        [
          id,
          ownerSubject,
          canonicalUri,
          contactKind,
          displayName ?? null,
          avatarFileId ?? null,
          alias ?? null,
          relationshipLabel ?? null,
          vibeNotes ?? null,
          isOwnerSelf,
          isAgentSelf,
          parsed.muted ?? false,
          parsed.blocked ?? false,
          transportEndpointId ?? null,
          updatedBy,
        ],
      )
      return { contact: mapAgentContactRow(insRes.rows[0]!), created: true }
    }

    const nextDisplayName = displayName !== undefined ? displayName : existing.display_name
    const nextAvatarFileId = avatarFileId !== undefined ? avatarFileId : existing.avatar_file_id
    const nextAlias = alias !== undefined ? alias : existing.alias
    const nextRel =
      relationshipLabel !== undefined ? relationshipLabel : existing.relationship_label
    const nextVibe = vibeNotes !== undefined ? vibeNotes : existing.vibe_notes
    const nextMuted = parsed.muted !== undefined ? parsed.muted : Boolean(existing.muted)
    const nextBlocked = parsed.blocked !== undefined ? parsed.blocked : Boolean(existing.blocked)
    const nextEndpointId =
      transportEndpointId !== undefined ? transportEndpointId : existing.transport_endpoint_id
    const nextIsOwnerSelf = Boolean(existing.is_owner_self) || isOwnerSelf
    const nextIsAgentSelf = Boolean(existing.is_agent_self) || isAgentSelf

    const updRes = await client.query(
      `UPDATE agent_contacts
       SET contact_kind = $3,
           display_name = $4,
           avatar_file_id = $5,
           alias = $6,
           relationship_label = $7,
           vibe_notes = $8,
           is_owner_self = $9,
           is_agent_self = $10,
           muted = $11,
           blocked = $12,
           friendship_status = CASE WHEN $12 = FALSE AND friendship_status = 'blocked' THEN 'none' ELSE friendship_status END,
           transport_endpoint_id = $13,
           revision = revision + 1,
           updated_by = $14,
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 AND owner_subject = $2
       RETURNING *`,
      [
        String(existing.id),
        ownerSubject,
        contactKind,
        nextDisplayName ?? null,
        nextAvatarFileId ?? null,
        nextAlias ?? null,
        nextRel ?? null,
        nextVibe ?? null,
        nextIsOwnerSelf,
        nextIsAgentSelf,
        nextMuted,
        nextBlocked,
        nextEndpointId ?? null,
        updatedBy,
      ],
    )
    return { contact: mapAgentContactRow(updRes.rows[0]!), created: false }
  })

  return { ok: true, contact: result.contact, created: result.created }
}

export async function patchContactById(
  pool: Pool,
  ownerSubject: string,
  contactId: string,
  rawInput: unknown,
  options: { storage?: SandboxStorage } = {},
): Promise<ImContactUpsertResponse> {
  const parsed = ImContactPatchRequestSchema.parse(rawInput ?? {})
  await ensureAgentImSchema(pool)

  const displayName = scrubOptionalContactField(parsed.displayName, 80)
  const alias = scrubOptionalContactField(parsed.alias, 32)
  const relationshipLabel = scrubOptionalContactField(parsed.relationshipLabel, 40)
  const vibeNotes = scrubOptionalContactField(parsed.vibeNotes, 240)
  const avatarFileId =
    parsed.avatarFileId === undefined
      ? undefined
      : parsed.avatarFileId === null
        ? null
        : parsed.avatarFileId.trim() || null

  if (avatarFileId) {
    const fileRec = await lookupOwnedAvatarFileRecord(pool, ownerSubject, avatarFileId)
    const expectedMime = assertAvatarFileMetadataSafe(fileRec)
    if (options.storage && fileRec.storageRelPath) {
      const bytes = await readBoundedAvatarBytes(options.storage, fileRec)
      assertAvatarBytesRasterSafe(bytes, expectedMime)
    }
  }

  const updated = await withTransaction(pool, async (client) => {
    const curRes = await client.query(
      `SELECT * FROM agent_contacts WHERE id = $1 AND owner_subject = $2 FOR UPDATE`,
      [contactId, ownerSubject],
    )
    const existing = curRes.rows[0]
    if (!existing) {
      throw new HttpError(404, 'im_contact_not_found', `IM contact not found: ${contactId}`)
    }
    const updRes = await client.query(
      `UPDATE agent_contacts
       SET display_name = $3,
           avatar_file_id = $4,
           alias = $5,
           relationship_label = $6,
           vibe_notes = $7,
           muted = $8,
           blocked = $9,
           friendship_status = CASE WHEN $9 = FALSE AND friendship_status = 'blocked' THEN 'none' ELSE friendship_status END,
           revision = revision + 1,
           updated_by = 'owner',
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 AND owner_subject = $2
       RETURNING *`,
      [
        contactId,
        ownerSubject,
        displayName !== undefined ? displayName : existing.display_name,
        avatarFileId !== undefined ? avatarFileId : existing.avatar_file_id,
        alias !== undefined ? alias : existing.alias,
        relationshipLabel !== undefined ? relationshipLabel : existing.relationship_label,
        vibeNotes !== undefined ? vibeNotes : existing.vibe_notes,
        parsed.muted !== undefined ? parsed.muted : Boolean(existing.muted),
        parsed.blocked !== undefined ? parsed.blocked : Boolean(existing.blocked),
      ],
    )
    return mapAgentContactRow(updRes.rows[0]!)
  })

  return { ok: true, contact: updated, created: false }
}

export interface ListContactsFilters {
  query?: string
  kind?: ImContactKind
  friendshipStatus?: ImFriendshipStatus
  includeBlocked?: boolean
  contactUri?: string
  limit?: number
}

export async function listContacts(
  pool: Pool,
  ownerSubject: string,
  filters: ListContactsFilters = {},
): Promise<ImContactListResponse> {
  await ensureAgentImSchema(pool)
  const where: string[] = ['owner_subject = $1']
  const params: unknown[] = [ownerSubject]

  if (filters.contactUri) {
    const canonical = canonicalizeImParticipantUri(filters.contactUri)
    params.push(canonical)
    where.push(`contact_uri = $${params.length}`)
  }
  if (filters.kind) {
    params.push(filters.kind)
    where.push(`contact_kind = $${params.length}`)
  }
  if (filters.friendshipStatus) {
    params.push(filters.friendshipStatus)
    where.push(`friendship_status = $${params.length}`)
  }
  if (filters.includeBlocked === false) {
    where.push(`blocked = FALSE`)
  }
  if (filters.query && filters.query.trim()) {
    params.push(`%${filters.query.trim().toLowerCase()}%`)
    const idx = params.length
    where.push(
      `(LOWER(COALESCE(display_name, '')) LIKE $${idx}
        OR LOWER(COALESCE(alias, '')) LIKE $${idx}
        OR LOWER(COALESCE(relationship_label, '')) LIKE $${idx}
        OR LOWER(contact_uri) LIKE $${idx})`,
    )
  }

  const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 100)))
  params.push(limit)
  const { rows } = await pool.query(
    `SELECT * FROM agent_contacts
     WHERE ${where.join(' AND ')}
     ORDER BY is_agent_self DESC, is_owner_self DESC, updated_at DESC, id DESC
     LIMIT $${params.length}`,
    params,
  )
  const contacts = rows.map(mapAgentContactRow)
  const ownerSelfContacts = contacts.filter((c) => c.isOwnerSelf)
  const agentSelfProfile = contacts.find((c) => c.isAgentSelf) ?? null
  const pendingCntRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt
     FROM agent_contacts
     WHERE owner_subject = $1 AND friendship_status = 'pending_inbound' AND blocked = FALSE`,
    [ownerSubject],
  )
  const pendingInboundCount = Number(pendingCntRes.rows[0]?.cnt ?? 0)
  return {
    ok: true,
    contacts,
    ownerSelfContacts,
    agentSelfProfile,
    agentSelfContact: agentSelfProfile,
    pendingInboundCount,
  }
}

export async function getContactById(
  pool: Pool,
  ownerSubject: string,
  contactId: string,
): Promise<AgentContact | null> {
  await ensureAgentImSchema(pool)
  const { rows } = await pool.query(
    `SELECT * FROM agent_contacts WHERE id = $1 AND owner_subject = $2 LIMIT 1`,
    [contactId, ownerSubject],
  )
  return rows[0] ? mapAgentContactRow(rows[0]) : null
}

export async function getContactByPeerUri(
  pool: Pool,
  ownerSubject: string,
  peerUri: string,
): Promise<AgentContact | null> {
  await ensureAgentImSchema(pool)
  const canonical = canonicalizeImParticipantUri(peerUri)
  const { rows } = await pool.query(
    `SELECT * FROM agent_contacts WHERE owner_subject = $1 AND contact_uri = $2 LIMIT 1`,
    [ownerSubject, canonical],
  )
  return rows[0] ? mapAgentContactRow(rows[0]) : null
}

export async function getAgentSelfProfile(
  pool: Pool,
  ownerSubject: string,
): Promise<AgentContact | null> {
  await ensureAgentImSchema(pool)
  const { rows } = await pool.query(
    `SELECT * FROM agent_contacts
     WHERE owner_subject = $1 AND is_agent_self = TRUE
     ORDER BY updated_at DESC
     LIMIT 1`,
    [ownerSubject],
  )
  return rows[0] ? mapAgentContactRow(rows[0]) : null
}

/**
 * 1-Click Anti-Embarrassment Reset: atomically clears `alias` and `vibe_notes` on all
 * `is_owner_self = TRUE` contacts for `ownerSubject` and bumps `revision = revision + 1`
 * so Watch's tail `<im_sender_context>` updates on the very next turn with zero process respawn.
 */
export async function resetOwnerDefaults(
  pool: Pool,
  ownerSubject: string,
  options: { ownerWechatUris?: ReadonlySet<string> } = {},
): Promise<ImResetOwnerDefaultsResponse> {
  await ensureAgentImSchema(pool)
  const selfUris = [formatWebHumanUri(ownerSubject), ...(options.ownerWechatUris ?? [])]

  const updatedContacts = await withTransaction(pool, async (client) => {
    if (selfUris.length > 0) {
      await client.query(
        `UPDATE agent_contacts
         SET is_owner_self = TRUE
         WHERE owner_subject = $1 AND contact_uri = ANY($2::text[]) AND is_owner_self = FALSE`,
        [ownerSubject, selfUris],
      )
    }
    const res = await client.query(
      `UPDATE agent_contacts
       SET alias = NULL,
           vibe_notes = NULL,
           revision = revision + 1,
           updated_by = 'owner',
           updated_at = date_trunc('milliseconds', NOW())
       WHERE owner_subject = $1 AND is_owner_self = TRUE
       RETURNING *`,
      [ownerSubject],
    )
    return res.rows.map(mapAgentContactRow)
  })

  return {
    ok: true,
    resetCount: updatedContacts.length,
    contacts: updatedContacts,
  }
}

export async function touchContactInteraction(
  pool: Pool,
  ownerSubject: string,
  contactUri: string,
): Promise<void> {
  await ensureAgentImSchema(pool)
  const canonical = canonicalizeImParticipantUri(contactUri)
  await pool
    .query(
      `UPDATE agent_contacts
       SET last_interaction_at = date_trunc('milliseconds', NOW())
       WHERE owner_subject = $1 AND contact_uri = $2`,
      [ownerSubject, canonical],
    )
    .catch(() => {})
}

export async function resolveContactAvatarBytes(
  pool: Pool,
  storage: SandboxStorage,
  ownerSubject: string,
  contactId: string,
): Promise<{ bytes: Uint8Array; mimeType: string; filename: string }> {
  await ensureAgentImSchema(pool)
  const contactRes = await pool.query(
    `SELECT id, owner_subject, avatar_file_id
     FROM agent_contacts
     WHERE id = $1
     LIMIT 1`,
    [contactId],
  )
  const row = contactRes.rows[0]
  if (!row) {
    throw new HttpError(404, 'im_contact_not_found', `IM contact not found: ${contactId}`)
  }
  if (String(row.owner_subject) !== ownerSubject) {
    throw new HttpError(403, 'forbidden', 'IM contact belongs to a different tenant subject')
  }
  const avatarFileId =
    row.avatar_file_id !== null && row.avatar_file_id !== undefined
      ? String(row.avatar_file_id).trim()
      : ''
  if (!avatarFileId) {
    throw new HttpError(404, 'avatar_not_found', `No avatar configured for contact: ${contactId}`)
  }

  const fileRec = await lookupOwnedAvatarFileRecord(pool, ownerSubject, avatarFileId)
  const expectedMime = assertAvatarFileMetadataSafe(fileRec)
  const bytes = await readBoundedAvatarBytes(storage, fileRec)
  const verifiedMime = assertAvatarBytesRasterSafe(bytes, expectedMime)
  return {
    bytes,
    mimeType: verifiedMime,
    filename: fileRec.filename,
  }
}

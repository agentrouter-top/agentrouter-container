// Helper routines for Unified QQ IM Send Router (`im-send-helpers.ts`):
// - Strict WeChat endpoint verification (`owner_subject` + decrypted `ilink_user_id` match, ZERO fallback)
// - Bounded raster image pre-validation (extension + `headStoredFile` size cap before reading bytes)
// - PR #98 read-only artifact/file share-link minting for Web & Peer Agent transfers
import path from 'node:path'
import type { Pool } from 'pg'
import type { ImSendSharedLink } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import type { ExternalIngestDomain } from '../external-ingest/index.ts'
import {
  isDisallowedOutboundAttachmentFile,
  type ValidatedAttachmentTarget,
} from '../external-ingest/channel-reply-attachments.ts'
import { normalizePublicBaseUrl } from '../external-ingest/channel-reply-helpers.ts'
import { parseWechatStoredCredentials } from '../external-ingest/wechat-ilink-connector.ts'
import { classifyOutboundWechatAttachmentKind } from '../external-ingest/wechat-ilink-upload.ts'

export const IM_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const ALLOWED_IM_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

export function dedupeIds(lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const raw of list) {
      const s = raw.trim()
      if (!s || seen.has(s)) continue
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

export async function resolveWechatEndpointForTarget(
  pool: Pool,
  externalIngest: ExternalIngestDomain,
  ownerSubject: string,
  ilinkUserId: string,
  explicitEndpointId?: string | null,
  contactEndpointId?: string | null,
): Promise<{ endpointId: string; verifiedIlinkUserId: string }> {
  const decryptUserId = (row: Record<string, unknown>, strictOwnership: boolean): string | null => {
    const id = String(row.id)
    if (String(row.owner_subject ?? '') !== ownerSubject) {
      if (strictOwnership) {
        throw new HttpError(403, 'forbidden', 'WeChat endpoint does not belong to this owner')
      }
      return null
    }
    if (String(row.kind ?? '') !== 'wechat_ilink') {
      if (strictOwnership) {
        throw new HttpError(400, 'invalid_endpoint_kind', 'Endpoint is not a WeChat channel')
      }
      return null
    }
    if (!row.encrypted_credentials_json) return null
    try {
      const raw = externalIngest.vault.decryptEndpointCredentials(
        String(row.encrypted_credentials_json),
        { endpointId: id, ownerSubject, kind: 'wechat_ilink' },
      )
      const creds = parseWechatStoredCredentials(raw)
      return creds?.ilink_user_id ? String(creds.ilink_user_id) : null
    } catch {
      return null
    }
  }

  const pinnedId = explicitEndpointId || contactEndpointId || null
  if (pinnedId) {
    const { rows } = await pool.query(
      `SELECT id, owner_subject, kind, status, encrypted_credentials_json
       FROM external_endpoints WHERE id = $1 LIMIT 1`,
      [pinnedId],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'endpoint_not_found', `WeChat endpoint not found: ${pinnedId}`)
    }
    const rowUserId = decryptUserId(row, true)
    if (!rowUserId || rowUserId !== ilinkUserId) {
      throw new HttpError(
        403,
        'endpoint_recipient_mismatch',
        'WeChat endpoint recipient does not match target human://wechat URI',
      )
    }
    if (String(row.status) !== 'active') {
      throw new HttpError(
        409,
        'endpoint_not_active',
        `WeChat endpoint ${pinnedId} is not active (status=${String(row.status)})`,
      )
    }
    return { endpointId: String(row.id), verifiedIlinkUserId: rowUserId }
  }

  const { rows } = await pool.query(
    `SELECT id, owner_subject, kind, status, encrypted_credentials_json
     FROM external_endpoints
     WHERE owner_subject = $1 AND kind = 'wechat_ilink' AND status != 'revoked'
     ORDER BY updated_at DESC`,
    [ownerSubject],
  )
  let matchedInactiveStatus: string | null = null
  for (const row of rows) {
    const rowUserId = decryptUserId(row, false)
    if (rowUserId !== ilinkUserId) continue
    const status = String(row.status)
    if (status === 'active') {
      return { endpointId: String(row.id), verifiedIlinkUserId: rowUserId }
    }
    if (!matchedInactiveStatus) matchedInactiveStatus = status
  }
  if (matchedInactiveStatus) {
    throw new HttpError(
      409,
      'endpoint_not_active',
      `Matched WeChat endpoint for recipient is not active (status=${matchedInactiveStatus})`,
    )
  }
  throw new HttpError(
    404,
    'endpoint_not_found',
    'No active WeChat channel endpoint matched target recipient',
  )
}

export async function assertImageTargetsAreVerifiedRasters(input: {
  imageFileIds: readonly string[]
  targets: readonly ValidatedAttachmentTarget[]
  projectId: string
  ownerSubject: string
  isWechatTarget: boolean
  fallbackToShareLink: boolean
  storage?: SandboxStorage
  store: ContainerStore
}): Promise<void> {
  if (input.imageFileIds.length === 0) return
  const byId = new Map(input.targets.map((t) => [t.fileId, t]))
  for (const fid of input.imageFileIds) {
    const target = byId.get(fid)
    if (!target) continue
    const ext = path.extname(target.filename.trim()).toLowerCase()
    if (!ALLOWED_IM_IMAGE_EXTS.has(ext)) {
      throw new HttpError(
        415,
        'invalid_image_magic',
        `File "${target.filename}" passed in attachImageFileIds is not a supported raster image`,
      )
    }
    const head =
      input.storage && target.storageRelPath && typeof input.storage.headStoredFile === 'function'
        ? await input.storage.headStoredFile(target.storageRelPath)
        : null
    const actualBytes = Math.max(target.bytes, head?.bytes ?? 0)
    if (actualBytes > IM_IMAGE_MAX_BYTES) {
      if (input.isWechatTarget && input.fallbackToShareLink) continue
      throw new HttpError(
        413,
        'image_too_large',
        `Image "${target.filename}" exceeds maximum allowed size (${IM_IMAGE_MAX_BYTES} bytes)`,
      )
    }
    // WeChat ChannelReplyService enforces rate limits & outboundFileMaxBytes before reading & checking raster magic.
    if (input.isWechatTarget) continue
    const bytes =
      input.storage && target.storageRelPath
        ? await input.storage.readStoredFile(target.storageRelPath, target.sha256)
        : (await input.store.getFileForDownload(input.projectId, target.fileId, input.ownerSubject))
            .bytes
    if (bytes.byteLength > IM_IMAGE_MAX_BYTES) {
      throw new HttpError(
        413,
        'image_too_large',
        `Image "${target.filename}" exceeds maximum allowed size (${IM_IMAGE_MAX_BYTES} bytes)`,
      )
    }
    if (classifyOutboundWechatAttachmentKind(target.filename, bytes) !== 'image') {
      throw new HttpError(
        415,
        'invalid_image_magic',
        `File "${target.filename}" passed in attachImageFileIds is not a verified raster image`,
      )
    }
  }
}

export async function mintReadOnlyShareLinksForPeer(input: {
  pool: Pool
  store: ContainerStore
  projectId: string
  ownerSubject: string
  manualReleaseActive: boolean
  shareArtifactIds: readonly string[]
  shareFileIds: readonly string[]
  publicBaseUrl?: string | null
}): Promise<ImSendSharedLink[]> {
  const artIds = dedupeIds([input.shareArtifactIds])
  const fileIds = dedupeIds([input.shareFileIds])
  if (artIds.length === 0 && fileIds.length === 0) return []

  const sharePolicy = input.store.artifacts.getConfig().sharePolicy
  if (!sharePolicy.enabled || (!sharePolicy.allowLiveHead && !sharePolicy.allowLockedSnapshot)) {
    throw new HttpError(403, 'artifact_shares_disabled', 'Artifact sharing is disabled')
  }
  const normalizedBase =
    input.publicBaseUrl && input.publicBaseUrl.trim()
      ? normalizePublicBaseUrl(input.publicBaseUrl)
      : ''
  const versionMode = sharePolicy.allowLiveHead ? 'live_head' : 'locked_snapshot'
  const out: ImSendSharedLink[] = []
  const emittedArtIds = new Set<string>()

  for (const aid of artIds) {
    const res = await input.pool.query(
      `SELECT pa.id, pa.project_id, pa.status, sf.area, sf.filename, sf.path, sf.mime_type, sf.deleted_at, sf.purged_at
       FROM project_artifacts pa
       INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
       WHERE pa.id = $1 LIMIT 1`,
      [aid],
    )
    const row = res.rows[0]
    if (!row || String(row.status) !== 'active' || row.deleted_at || row.purged_at) {
      throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${aid}`)
    }
    if (String(row.project_id) !== input.projectId) {
      throw new HttpError(403, 'forbidden', `Artifact ${aid} does not belong to ${input.projectId}`)
    }
    if (String(row.area) === 'inputs') {
      throw new HttpError(403, 'inputs_not_shareable', 'Original inputs cannot be shared')
    }
    if (input.manualReleaseActive && String(row.area) === 'working') {
      throw new HttpError(403, 'working_area_hidden', 'Working files cannot be shared in manual release mode')
    }
    if (isDisallowedOutboundAttachmentFile({ filename: String(row.filename), path: String(row.path), mimeType: String(row.mime_type) })) {
      throw new HttpError(403, 'hidden_file_not_shareable', 'Hidden files cannot be shared')
    }
    if (emittedArtIds.has(aid)) continue
    emittedArtIds.add(aid)
    const minted = await input.store.artifactShares.createShare(input.projectId, input.ownerSubject, {
      scope: 'single_artifact',
      artifactId: aid,
      versionMode,
      allowDownload: sharePolicy.defaultAllowDownload,
    })
    out.push({
      kind: 'artifact',
      sourceId: aid,
      artifactId: aid,
      shareId: minted.share.id,
      title: minted.share.title,
      sharePath: minted.shareUrl,
      url: normalizedBase ? `${normalizedBase}${minted.shareUrl}` : minted.shareUrl,
      reused: false,
    })
  }

  for (const fid of fileIds) {
    const fRes = await input.pool.query(
      `SELECT id, project_id, area, filename, path, mime_type, deleted_at, purged_at
       FROM sandbox_files WHERE id = $1 LIMIT 1`,
      [fid],
    )
    const fRow = fRes.rows[0]
    if (!fRow || fRow.deleted_at || fRow.purged_at) {
      throw new HttpError(404, 'file_not_found', `File not found: ${fid}`)
    }
    if (String(fRow.project_id) !== input.projectId) {
      throw new HttpError(403, 'forbidden', `File ${fid} does not belong to ${input.projectId}`)
    }
    if (String(fRow.area) === 'inputs') {
      throw new HttpError(403, 'inputs_not_shareable', 'Original inputs cannot be shared')
    }
    if (input.manualReleaseActive && String(fRow.area) === 'working') {
      throw new HttpError(403, 'working_area_hidden', 'Working files cannot be shared in manual release mode')
    }
    if (isDisallowedOutboundAttachmentFile({ filename: String(fRow.filename), path: String(fRow.path), mimeType: String(fRow.mime_type) })) {
      throw new HttpError(403, 'hidden_file_not_shareable', 'Hidden files cannot be shared')
    }
    const upserted = await input.store.artifacts.upsertArtifact(
      input.projectId,
      { fileId: fid },
      { createdBy: 'agent', expectedAccess: input.ownerSubject },
    )
    const aid = upserted.artifact.id
    if (emittedArtIds.has(aid)) continue
    emittedArtIds.add(aid)
    const minted = await input.store.artifactShares.createShare(input.projectId, input.ownerSubject, {
      scope: 'single_artifact',
      artifactId: aid,
      versionMode,
      allowDownload: sharePolicy.defaultAllowDownload,
    })
    out.push({
      kind: 'file',
      sourceId: fid,
      artifactId: aid,
      shareId: minted.share.id,
      title: minted.share.title,
      sharePath: minted.shareUrl,
      url: normalizedBase ? `${normalizedBase}${minted.shareUrl}` : minted.shareUrl,
      reused: false,
    })
  }

  return out
}

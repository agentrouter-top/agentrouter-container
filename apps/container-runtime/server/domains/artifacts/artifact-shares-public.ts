// Public Read-Only Artifact Share Resolution & Helpers (`artifact_share_links`).
// Enforces constant-time hash verification, 404 vs 410 semantics, passcode brute-force
// throttling, strict allowlist DTO output, and zero-leak soft-delete isolation.
import { timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import {
  LockedManifestItemSchema,
  PublicArtifactShareViewSchema,
  UnlockArtifactShareRequestSchema,
  classifyArtifactPreviewKind,
  type ArtifactShareLinkSummary,
  type ArtifactShareScope,
  type ArtifactShareStatus,
  type ArtifactShareVersionMode,
  type ArtifactSubstrateConfig,
  type LockedManifestItem,
  type PublicArtifactShareItem,
  type PublicArtifactShareView,
  type SandboxArea,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import { isGotenbergConvertibleFile } from '../personal-space/preview-classifier.ts'
import {
  assertUnlockRateLimitAllowed,
  buildUnlockRateKey,
  clearUnlockFailures,
  hashShareToken,
  recordUnlockFailure,
  signShareAccessToken,
  verifyShareAccessToken,
  verifySharePasscode,
} from '../personal-space/share-links-crypto.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import type { ArtifactsDomain, ResolvedArtifactRevision } from './artifacts-repo.ts'
import {
  buildPackDownloadFilename,
  resolveEffectivePackMaxBytes,
  type ZipPackPolicyLimits,
  type ZipPackSourceEntry,
} from './zip-pack.ts'

const SHARE_ACCESS_MAX_TTL_SECONDS = 3600 // 1 hour max access cookie/token TTL

export function artifactShareAccessCookieName(shareId: string): string {
  const safeId = shareId.replace(/[^a-zA-Z0-9_-]/g, '')
  return `ar_ashr_${safeId}`
}

export function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (!aHex || !bHex || aHex.length !== bHex.length || aHex.length % 2 !== 0) return false
  const a = Buffer.from(aHex, 'hex')
  const b = Buffer.from(bHex, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function parseLockedManifest(raw: unknown): LockedManifestItem[] {
  if (!Array.isArray(raw)) return []
  const items: LockedManifestItem[] = []
  for (const entry of raw) {
    const parsed = LockedManifestItemSchema.safeParse(entry)
    if (parsed.success) items.push(parsed.data)
  }
  return items
}

export function mapShareLinkSummary(
  row: Record<string, unknown>,
  nowMs = Date.now(),
): ArtifactShareLinkSummary {
  const expiresAt = toIsoOrNull(row.expires_at)
  const revokedAt = toIsoOrNull(row.revoked_at)
  const status: ArtifactShareStatus = revokedAt
    ? 'revoked'
    : expiresAt && Date.parse(expiresAt) <= nowMs
      ? 'expired'
      : 'active'

  const versionMode = String(row.version_mode) as ArtifactShareVersionMode
  const manifest = versionMode === 'locked_snapshot' ? parseLockedManifest(row.locked_manifest_json) : []

  return {
    id: String(row.id),
    projectId: String(row.project_id),
    tokenPrefix: String(row.token_prefix),
    scope: String(row.scope) as ArtifactShareScope,
    artifactId: row.artifact_id ? String(row.artifact_id) : null,
    packKind: row.pack_kind ? String(row.pack_kind) : null,
    title: String(row.title ?? ''),
    versionMode,
    allowDownload: Boolean(row.allow_download),
    hasPasscode: Boolean(row.passcode_hash),
    status,
    expiresAt,
    revokedAt,
    viewCount: Number(row.view_count ?? 0),
    lastViewedAt: toIsoOrNull(row.last_viewed_at),
    lockedItemCount: versionMode === 'locked_snapshot' ? manifest.length : null,
    lockedVersionLabel:
      versionMode === 'locked_snapshot' && manifest.length === 1
        ? manifest[0]!.versionLabel
        : null,
    createdBy: String(row.created_by ?? 'customer'),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at ?? row.created_at),
  }
}

export interface ResolvedPublicShareRecord {
  shareId: string
  projectId: string
  subject: string
  projectTitle: string
  tokenHash: string
  scope: ArtifactShareScope
  artifactId: string | null
  packKind: string | null
  title: string
  versionMode: ArtifactShareVersionMode
  lockedManifest: LockedManifestItem[]
  allowDownload: boolean
  passcodeHash: string | null
  expiresAt: string | null
  manualReleaseActive: boolean
}

interface ResolvedPublicArtifactEntry {
  artifactId: string
  fileId: string
  kind: string
  kindLabel: string
  title: string
  summary: string
  filename: string
  mimeType: string
  bytes: number
  sha256: string
  versionNum: number
  versionLabel: string
  updatedAt: string
  expectedSha256: string | null
  requestedVersionNum: number | null
}

export async function lookupShareIdByRawTokenForCookieQuery(
  pool: Pool,
  rawToken: string,
): Promise<string | null> {
  const trimmed = String(rawToken || '').trim()
  if (!trimmed || trimmed.length > 256) return null
  const tokenHash = hashShareToken(trimmed)
  const { rows } = await pool.query(
    `SELECT id, token_hash FROM artifact_share_links WHERE token_hash = $1 LIMIT 1`,
    [tokenHash],
  )
  const row = rows[0]
  if (!row || !timingSafeHexEqual(tokenHash, String(row.token_hash))) return null
  return String(row.id)
}

export async function resolveActivePublicShareByToken(
  ctx: StoreDomainContext,
  rawToken: string,
): Promise<ResolvedPublicShareRecord> {
  const trimmed = String(rawToken || '').trim()
  if (!trimmed || trimmed.length > 256) {
    throw new HttpError(404, 'share_not_found', '分享链接不存在或已失效')
  }
  const tokenHash = hashShareToken(trimmed)
  const { rows } = await ctx.pool.query(
    `SELECT s.*, p.purged_at AS project_purged_at, p.title AS project_title
     FROM artifact_share_links s
     INNER JOIN projects p ON p.id = s.project_id
     WHERE s.token_hash = $1
     LIMIT 1`,
    [tokenHash],
  )
  const row = rows[0]
  if (!row || !timingSafeHexEqual(tokenHash, String(row.token_hash)) || row.project_purged_at) {
    throw new HttpError(404, 'share_not_found', '分享链接不存在或已失效')
  }
  if (row.revoked_at) {
    throw new HttpError(410, 'share_revoked', '分享链接已被分享人撤销')
  }
  const expiresAt = toIsoOrNull(row.expires_at)
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    throw new HttpError(410, 'share_expired', '分享链接已过期')
  }

  const project = await ctx.getProjectOrThrow(String(row.project_id))
  const versionMode = String(row.version_mode) as ArtifactShareVersionMode

  return {
    shareId: String(row.id),
    projectId: project.id,
    subject: project.subject,
    projectTitle: project.title,
    tokenHash,
    scope: String(row.scope) as ArtifactShareScope,
    artifactId: row.artifact_id ? String(row.artifact_id) : null,
    packKind: row.pack_kind ? String(row.pack_kind) : null,
    title: String(row.title ?? ''),
    versionMode,
    lockedManifest: versionMode === 'locked_snapshot' ? parseLockedManifest(row.locked_manifest_json) : [],
    allowDownload: Boolean(row.allow_download),
    passcodeHash: row.passcode_hash ? String(row.passcode_hash) : null,
    expiresAt,
    manualReleaseActive: project.deliveryReleaseMode === 'manual_release',
  }
}

export function isShareUnlocked(
  share: ResolvedPublicShareRecord,
  accessToken: string | null | undefined,
  sessionSecret: string,
): boolean {
  if (!share.passcodeHash) return true
  return verifyShareAccessToken(accessToken, share.shareId, share.tokenHash, sessionSecret)
}

export async function resolvePublicEntries(
  ctx: StoreDomainContext,
  config: ArtifactSubstrateConfig,
  share: ResolvedPublicShareRecord,
): Promise<ResolvedPublicArtifactEntry[]> {
  const catLabelById = new Map(config.categories.map((c) => [c.id, c.label]))

  if (share.versionMode === 'locked_snapshot') {
    if (share.lockedManifest.length === 0) {
      throw new HttpError(404, 'share_content_unavailable', '分享内容已下线或暂不可访问')
    }
    const fileIds = share.lockedManifest.map((m) => m.fileId)
    const artIds = share.lockedManifest.map((m) => m.artifactId)
    const filesRes = await ctx.pool.query(
      `SELECT id, area, deleted_at, purged_at, updated_at
       FROM sandbox_files
       WHERE project_id = $1 AND id = ANY($2::text[])`,
      [share.projectId, fileIds],
    )
    const fileById = new Map(filesRes.rows.map((r) => [String(r.id), r]))

    const artsRes = await ctx.pool.query(
      `SELECT id, summary, updated_at FROM project_artifacts
       WHERE project_id = $1 AND id = ANY($2::text[])`,
      [share.projectId, artIds],
    )
    const artById = new Map(artsRes.rows.map((r) => [String(r.id), r]))

    const resolved: ResolvedPublicArtifactEntry[] = []
    for (const item of share.lockedManifest) {
      const fRow = fileById.get(item.fileId)
      // Zero-leak soft-delete & manual_release enforcement even for locked_snapshot!
      if (!fRow || fRow.deleted_at || fRow.purged_at) continue
      const area = String(fRow.area) as SandboxArea
      if (area === 'inputs' || (share.manualReleaseActive && area === 'working')) continue
      if (
        !config.sharePolicy.allowHtmlDraftShare &&
        classifyArtifactPreviewKind(item.filename, item.mimeType) === 'html_draft'
      ) {
        continue
      }

      const artMeta = artById.get(item.artifactId)
      resolved.push({
        artifactId: item.artifactId,
        fileId: item.fileId,
        kind: item.kind,
        kindLabel: catLabelById.get(item.kind) ?? item.kind,
        title: item.title,
        summary: artMeta?.summary ? String(artMeta.summary) : '',
        filename: item.filename,
        mimeType: item.mimeType,
        bytes: item.bytes,
        sha256: item.sha256,
        versionNum: item.versionNum,
        versionLabel: item.versionLabel,
        updatedAt: toIso(artMeta?.updated_at ?? fRow.updated_at),
        expectedSha256: item.sha256,
        requestedVersionNum: item.versionNum,
      })
    }

    if (resolved.length === 0) {
      throw new HttpError(404, 'share_content_unavailable', '分享内容已下线或暂不可访问')
    }
    return resolved
  }

  // live_head resolution
  const params: unknown[] = [share.projectId]
  const clauses: string[] = [
    `pa.project_id = $1`,
    `pa.status = 'active'`,
    `sf.deleted_at IS NULL`,
    `sf.purged_at IS NULL`,
    `sf.area <> 'inputs'`,
  ]
  if (share.manualReleaseActive) clauses.push(`sf.area <> 'working'`)
  if (share.scope === 'single_artifact') {
    if (!share.artifactId) {
      throw new HttpError(404, 'share_content_unavailable', '分享内容已下线或暂不可访问')
    }
    params.push(share.artifactId)
    clauses.push(`pa.id = $${params.length}`)
  } else {
    const pk = (share.packKind || 'official').toLowerCase()
    if (pk === 'official') {
      clauses.push(`pa.include_in_pack = TRUE`)
    } else if (pk !== 'all') {
      params.push(pk)
      clauses.push(`pa.kind = $${params.length}`)
    }
  }

  const { rows } = await ctx.pool.query(
    `SELECT pa.id, pa.file_id, pa.kind, pa.title, pa.summary, pa.pin_mode, pa.pinned_version_num,
            pa.updated_at AS art_updated_at,
            sf.filename, sf.mime_type, sf.bytes, sf.sha256, sf.version, sf.version_num,
            sf.updated_at AS file_updated_at,
            sfv.filename AS pinned_filename, sfv.mime_type AS pinned_mime_type,
            sfv.bytes AS pinned_bytes, sfv.sha256 AS pinned_sha256,
            sfv.version_label AS pinned_version_label
     FROM project_artifacts pa
     INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
     LEFT JOIN sandbox_file_versions sfv
       ON sfv.file_id = pa.file_id
      AND sfv.project_id = pa.project_id
      AND pa.pin_mode = 'pinned_version'
      AND sfv.version_num = pa.pinned_version_num
     WHERE ${clauses.join(' AND ')}
     ORDER BY pa.display_order ASC, pa.created_at ASC`,
    params,
  )

  const resolved: ResolvedPublicArtifactEntry[] = []
  for (const r of rows) {
    const isPinned =
      String(r.pin_mode) === 'pinned_version' &&
      r.pinned_version_num !== null &&
      r.pinned_version_num !== undefined
    const pinnedNum = isPinned ? Number(r.pinned_version_num) : null
    const curNum = Math.max(1, Number(r.version_num ?? 1))
    const useHist = isPinned && pinnedNum !== null && pinnedNum !== curNum

    const filename = useHist && r.pinned_filename ? String(r.pinned_filename) : String(r.filename)
    const mimeType = useHist && r.pinned_mime_type ? String(r.pinned_mime_type) : String(r.mime_type)
    if (
      !config.sharePolicy.allowHtmlDraftShare &&
      classifyArtifactPreviewKind(filename, mimeType) === 'html_draft'
    ) {
      continue
    }

    const versionNum = useHist && pinnedNum ? pinnedNum : curNum
    const versionLabel =
      useHist && r.pinned_version_label
        ? String(r.pinned_version_label)
        : r.version
          ? String(r.version)
          : `v${versionNum}`
    const sha256 = useHist && r.pinned_sha256 ? String(r.pinned_sha256) : String(r.sha256)
    const bytes =
      useHist && r.pinned_bytes !== null && r.pinned_bytes !== undefined
        ? Number(r.pinned_bytes)
        : Number(r.bytes ?? 0)
    const kind = String(r.kind)

    resolved.push({
      artifactId: String(r.id),
      fileId: String(r.file_id),
      kind,
      kindLabel: catLabelById.get(kind) ?? kind,
      title: String(r.title),
      summary: String(r.summary ?? ''),
      filename,
      mimeType,
      bytes,
      sha256,
      versionNum,
      versionLabel,
      updatedAt: toIso(r.art_updated_at ?? r.file_updated_at),
      expectedSha256: null,
      requestedVersionNum: isPinned ? pinnedNum : null,
    })
  }

  if (resolved.length === 0) {
    throw new HttpError(404, 'share_content_unavailable', '分享内容已下线或暂不可访问')
  }
  return resolved
}

export async function getPublicShareViewQuery(
  ctx: StoreDomainContext,
  artifacts: ArtifactsDomain,
  rawToken: string,
  options: { accessToken?: string | null; sessionSecret: string; gotenbergEnabled?: boolean },
): Promise<PublicArtifactShareView> {
  const share = await resolveActivePublicShareByToken(ctx, rawToken)
  const requiresPasscode = Boolean(share.passcodeHash)
  const unlocked = isShareUnlocked(share, options.accessToken, options.sessionSecret)

  if (requiresPasscode && !unlocked) {
    return PublicArtifactShareViewSchema.parse({
      shareKind: 'artifact',
      scope: share.scope,
      title: share.title,
      versionMode: share.versionMode,
      allowDownload: share.allowDownload,
      requiresPasscode: true,
      unlocked: false,
      expiresAt: share.expiresAt,
      packDownloadUrl: null,
      artifacts: [],
    })
  }

  const entries = await resolvePublicEntries(ctx, artifacts.getConfig(), share)
  await ctx.pool.query(
    `UPDATE artifact_share_links
     SET view_count = view_count + 1, last_viewed_at = NOW()
     WHERE id = $1`,
    [share.shareId],
  )

  const encToken = encodeURIComponent(rawToken)
  const items: PublicArtifactShareItem[] = entries.map((e) => {
    const previewKind = classifyArtifactPreviewKind(e.filename, e.mimeType)
    const encAid = encodeURIComponent(e.artifactId)
    const isHtml = previewKind === 'html_draft'
    const isOfficePdf =
      !isHtml &&
      options.gotenbergEnabled !== false &&
      isGotenbergConvertibleFile(e.filename, e.mimeType)
    return {
      artifactId: e.artifactId,
      kind: e.kind,
      kindLabel: e.kindLabel,
      title: e.title,
      summary: e.summary,
      filename: e.filename,
      mimeType: e.mimeType,
      previewKind,
      bytes: e.bytes,
      sha256: e.sha256,
      versionNum: e.versionNum,
      versionLabel: e.versionLabel,
      updatedAt: e.updatedAt,
      contentUrl: `/api/public/v1/shares/${encToken}/artifacts/${encAid}/content`,
      previewPdfUrl: isOfficePdf
        ? `/api/public/v1/shares/${encToken}/artifacts/${encAid}/preview-pdf`
        : null,
      htmlPreviewUrl: isHtml
        ? `/api/public/v1/shares/${encToken}/artifacts/${encAid}/html-preview`
        : null,
    }
  })

  // Strict allowlist validation guarantees zero tenant/internal keys leak publicly!
  return PublicArtifactShareViewSchema.parse({
    shareKind: 'artifact',
    scope: share.scope,
    title: share.title,
    versionMode: share.versionMode,
    allowDownload: share.allowDownload,
    requiresPasscode,
    unlocked: true,
    expiresAt: share.expiresAt,
    packDownloadUrl:
      share.scope === 'pack' && share.allowDownload
        ? `/api/public/v1/shares/${encToken}/pack.zip`
        : null,
    artifacts: items,
  })
}

export async function unlockPublicShareQuery(
  ctx: StoreDomainContext,
  rawToken: string,
  rawBody: unknown,
  options: { clientIp: string; sessionSecret: string; cookieSecure: boolean },
): Promise<{
  ok: true
  unlocked: true
  shareAccessToken: string
  cookieHeader: string
  expiresAt: string
}> {
  const body = UnlockArtifactShareRequestSchema.parse(rawBody ?? {})
  const trimmedToken = String(rawToken || '').trim()
  const rateKey = buildUnlockRateKey(options.clientIp, hashShareToken(trimmedToken))
  assertUnlockRateLimitAllowed(rateKey)

  const share = await resolveActivePublicShareByToken(ctx, trimmedToken)
  if (share.passcodeHash) {
    const ok = verifySharePasscode(body.passcode, share.passcodeHash)
    if (!ok) {
      recordUnlockFailure(rateKey)
      throw new HttpError(403, 'invalid_passcode', '访问密码不正确')
    }
  }
  clearUnlockFailures(rateKey)

  const nowSec = Math.floor(Date.now() / 1000)
  const linkExpSec = share.expiresAt
    ? Math.floor(Date.parse(share.expiresAt) / 1000)
    : nowSec + SHARE_ACCESS_MAX_TTL_SECONDS
  const tokenExpSec = Math.min(nowSec + SHARE_ACCESS_MAX_TTL_SECONDS, linkExpSec)
  const ttlSec = Math.max(1, tokenExpSec - nowSec)

  const shareAccessToken = signShareAccessToken(
    {
      v: 1,
      shareId: share.shareId,
      tokenHash: share.tokenHash,
      exp: tokenExpSec,
    },
    options.sessionSecret,
  )

  const cookieParts = [
    `${artifactShareAccessCookieName(share.shareId)}=${encodeURIComponent(shareAccessToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ttlSec}`,
  ]
  if (options.cookieSecure) cookieParts.push('Secure')

  return {
    ok: true,
    unlocked: true,
    shareAccessToken,
    cookieHeader: cookieParts.join('; '),
    expiresAt: new Date(tokenExpSec * 1000).toISOString(),
  }
}

export async function resolvePublicShareArtifactBytesQuery(
  ctx: StoreDomainContext,
  artifacts: ArtifactsDomain,
  rawToken: string,
  requestedArtifactId: string | null,
  options: {
    accessToken?: string | null
    sessionSecret: string
    forDownload?: boolean
  },
): Promise<{
  share: ResolvedPublicShareRecord
  revision: ResolvedArtifactRevision
  config: ArtifactSubstrateConfig
}> {
  const share = await resolveActivePublicShareByToken(ctx, rawToken)
  if (!isShareUnlocked(share, options.accessToken, options.sessionSecret)) {
    throw new HttpError(403, 'passcode_required', '该分享链接受访问密码保护，请先验证密码')
  }
  if (options.forDownload && !share.allowDownload) {
    throw new HttpError(403, 'download_disabled', '分享人已禁止下载此分享内容')
  }

  const config = artifacts.getConfig()
  const entries = await resolvePublicEntries(ctx, config, share)
  let chosen: ResolvedPublicArtifactEntry | undefined
  if (requestedArtifactId === null) {
    if (share.scope !== 'single_artifact') {
      throw new HttpError(400, 'artifact_id_required', '整套分享请指定具体制品 ID')
    }
    chosen = entries[0]
  } else {
    // Strict scope membership check — blocks cross-artifact & cross-tenant breakout!
    chosen = entries.find((e) => e.artifactId === requestedArtifactId)
  }

  if (!chosen) {
    throw new HttpError(404, 'share_content_unavailable', '分享内容不存在或不在当前分享范围内')
  }

  const revision = await artifacts.resolveArtifactRevisionBytes({
    projectId: share.projectId,
    fileId: chosen.fileId,
    requestedVersionNum: chosen.requestedVersionNum,
    expectedSha256: chosen.expectedSha256,
    forPublicShare: true,
    manualReleaseActive: share.manualReleaseActive,
  })
  return { share, revision, config }
}

export async function resolvePublicSharePackEntriesQuery(
  ctx: StoreDomainContext,
  artifacts: ArtifactsDomain,
  rawToken: string,
  options: { accessToken?: string | null; sessionSecret: string },
): Promise<{
  projectId: string
  downloadFilename: string
  entries: ZipPackSourceEntry[]
  limits: ZipPackPolicyLimits
}> {
  const share = await resolveActivePublicShareByToken(ctx, rawToken)
  if (!isShareUnlocked(share, options.accessToken, options.sessionSecret)) {
    throw new HttpError(403, 'passcode_required', '该分享链接受访问密码保护，请先验证密码')
  }
  if (share.scope !== 'pack') {
    throw new HttpError(400, 'pack_not_applicable', '单件分享不支持整套 ZIP 打包下载')
  }
  if (!share.allowDownload) {
    throw new HttpError(403, 'download_disabled', '分享人已禁止下载此分享包')
  }

  const config = artifacts.getConfig()
  const resolved = await resolvePublicEntries(ctx, config, share)
  const pk = (share.packKind || 'official').toLowerCase()
  const useSubfolders = pk === 'all' && config.packPolicy.includeCategorySubfoldersWhenAll

  const entries: ZipPackSourceEntry[] = resolved.map((item) => ({
    filename: item.filename,
    folder: useSubfolders ? item.kindLabel : undefined,
    declaredBytes: item.bytes,
    modifiedAt: item.updatedAt,
    readBytes: async () => {
      const rev = await artifacts.resolveArtifactRevisionBytes({
        projectId: share.projectId,
        fileId: item.fileId,
        requestedVersionNum: item.requestedVersionNum,
        expectedSha256: item.expectedSha256,
        forPublicShare: true,
        manualReleaseActive: share.manualReleaseActive,
      })
      return rev.bytes
    },
  }))

  const cat = config.categories.find((c) => c.id === pk)
  const kindLabel = pk === 'all' ? '全部制品' : (cat?.label ?? '正式正件')
  const downloadFilename = buildPackDownloadFilename(
    config.packPolicy.filenameTemplate,
    share.title || share.projectTitle,
    kindLabel,
  )
  const limits: ZipPackPolicyLimits = {
    maxFiles: config.packPolicy.maxFiles,
    maxTotalBytes: resolveEffectivePackMaxBytes(config.packPolicy.maxTotalBytes),
  }

  return {
    projectId: share.projectId,
    downloadFilename,
    entries,
    limits,
  }
}

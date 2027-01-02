// Cryptographically Hashed Public Read-Only Artifact Share Links (`artifact_share_links`).
// Owner CRUD (`createShare`, `listShares`, `updateShare`, `revokeShare`, `buildLockedManifestTx`)
// plus thin delegation to `artifact-shares-public.ts` for unauthenticated public resolution.
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  CreateArtifactShareRequestSchema,
  ListArtifactSharesQuerySchema,
  LockedManifestItemSchema,
  UpdateArtifactShareRequestSchema,
  classifyArtifactPreviewKind,
  type ArtifactShareLinkSummary,
  type ArtifactShareScope,
  type ArtifactShareVersionMode,
  type ArtifactSubstrateConfig,
  type LockedManifestItem,
  type PublicArtifactShareView,
  type SandboxArea,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  generateRawShareToken,
  hashSharePasscode,
  hashShareToken,
} from '../personal-space/share-links-crypto.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import {
  shouldHideWorkingArea,
  type ProjectAccessContext,
  type StoreDomainContext,
} from '../shared/types.ts'
import {
  artifactShareAccessCookieName,
  getPublicShareViewQuery,
  lookupShareIdByRawTokenForCookieQuery,
  mapShareLinkSummary,
  resolvePublicShareArtifactBytesQuery,
  resolvePublicSharePackEntriesQuery,
  unlockPublicShareQuery,
  type ResolvedPublicShareRecord,
} from './artifact-shares-public.ts'
import type {
  CreatePublicShareCommentResponse,
  ProjectShareComment,
  ProjectShareCommentsListResponse,
  PublicShareCommentsListResponse,
  ShareCommentWakeupPolicy,
} from '@agentrouter-top/container-protocol'
import {
  createPublicShareCommentQuery,
  listProjectShareCommentsQuery,
  listPublicShareCommentsQuery,
  updateProjectShareCommentSettingsQuery,
  updateProjectShareCommentStatusQuery,
} from './share-comments-repo.ts'
import type { ArtifactsDomain, ResolvedArtifactRevision } from './artifacts-repo.ts'
import type { ZipPackPolicyLimits, ZipPackSourceEntry } from './zip-pack.ts'

export { artifactShareAccessCookieName }

export class ArtifactSharesDomain {
  private readonly ctx: StoreDomainContext
  private readonly artifacts: ArtifactsDomain

  constructor(ctx: StoreDomainContext, artifacts: ArtifactsDomain) {
    this.ctx = ctx
    this.artifacts = artifacts
  }

  private getConfig(): ArtifactSubstrateConfig {
    return this.artifacts.getConfig()
  }

  private resolveExpiresAt(
    requestedDays: number | null | undefined,
    config: ArtifactSubstrateConfig,
  ): string | null {
    const policy = config.sharePolicy
    const effectiveDays = requestedDays !== undefined ? requestedDays : policy.defaultExpiresDays
    if (effectiveDays === null) {
      if (!policy.allowNeverExpire) {
        throw new HttpError(400, 'never_expire_not_allowed', '当前应用策略不允许创建永不过期的分享链接')
      }
      return null
    }
    const clamped = Math.max(1, Math.min(policy.maxExpiresDays, Math.floor(effectiveDays)))
    return new Date(Date.now() + clamped * 86_400_000).toISOString()
  }

  private async buildLockedManifestTx(
    client: PoolClient,
    input: {
      projectId: string
      scope: ArtifactShareScope
      artifactId: string | null
      packKind: string | null
      hideWorking: boolean
      allowHtmlDraftShare: boolean
    },
  ): Promise<LockedManifestItem[]> {
    const params: unknown[] = [input.projectId]
    const clauses: string[] = [
      `pa.project_id = $1`,
      `pa.status = 'active'`,
      `sf.deleted_at IS NULL`,
      `sf.purged_at IS NULL`,
      `sf.area <> 'inputs'`,
    ]
    if (input.hideWorking) clauses.push(`sf.area <> 'working'`)
    if (input.scope === 'single_artifact') {
      params.push(input.artifactId)
      clauses.push(`pa.id = $${params.length}`)
    } else {
      const pk = (input.packKind || 'official').toLowerCase()
      if (pk === 'official') {
        clauses.push(`pa.include_in_pack = TRUE`)
      } else if (pk !== 'all') {
        params.push(pk)
        clauses.push(`pa.kind = $${params.length}`)
      }
    }

    const { rows } = await client.query(
      `SELECT pa.id, pa.file_id, pa.kind, pa.title, pa.pin_mode, pa.pinned_version_num,
              sf.filename, sf.mime_type, sf.bytes, sf.sha256, sf.version, sf.version_num,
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
       ORDER BY pa.display_order ASC, pa.created_at ASC
       FOR UPDATE OF pa`,
      params,
    )

    const items: LockedManifestItem[] = []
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
      if (!input.allowHtmlDraftShare && classifyArtifactPreviewKind(filename, mimeType) === 'html_draft') {
        if (input.scope === 'single_artifact') {
          throw new HttpError(403, 'html_draft_share_disabled', '当前应用不允许对外分享 HTML 设计稿')
        }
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

      // Strict Zod validation ensures zero `storageRelPath`/`subject`/`projectId`/`path` enters DB JSONB
      items.push(
        LockedManifestItemSchema.parse({
          artifactId: String(r.id),
          fileId: String(r.file_id),
          kind: String(r.kind),
          title: String(r.title),
          versionNum,
          versionLabel,
          sha256,
          filename,
          mimeType,
          bytes,
        }),
      )
    }

    if (items.length === 0) {
      throw new HttpError(409, 'no_shareable_artifacts', '当前没有可供锁定快照的有效制品')
    }
    return items
  }

  // ---- Authenticated Owner CRUD -------------------------------------------------------------------------

  async createShare(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ share: ArtifactShareLinkSummary; token: string; shareUrl: string }> {
    const body = CreateArtifactShareRequestSchema.parse(rawBody ?? {})
    const config = this.getConfig()
    const policy = config.sharePolicy
    if (!policy.enabled) {
      throw new HttpError(403, 'artifact_shares_disabled', '当前应用已禁用公开只读分享功能')
    }
    if (body.scope === 'pack' && !policy.allowPackShare) {
      throw new HttpError(403, 'pack_share_disabled', '当前应用不允许整套打包分享')
    }

    const versionMode: ArtifactShareVersionMode = body.versionMode ?? policy.defaultVersionMode
    if (versionMode === 'live_head' && !policy.allowLiveHead) {
      throw new HttpError(403, 'live_head_share_disabled', '当前应用仅允许创建锁定版本快照分享')
    }
    if (versionMode === 'locked_snapshot' && !policy.allowLockedSnapshot) {
      throw new HttpError(403, 'locked_snapshot_disabled', '当前应用不支持锁定快照分享')
    }

    const cleanPasscode = body.passcode?.trim() || ''
    if (policy.requirePasscode && !cleanPasscode) {
      throw new HttpError(400, 'passcode_required', '当前应用安全策略要求公开分享必须设置访问密码')
    }

    const allowDownload = body.allowDownload ?? policy.defaultAllowDownload
    const expiresAt = this.resolveExpiresAt(body.expiresInDays, config)
    const rawToken = generateRawShareToken()
    const tokenHash = hashShareToken(rawToken)
    const tokenPrefix = rawToken.slice(0, 8)
    const passcodeHash = cleanPasscode ? hashSharePasscode(cleanPasscode) : null
    const shareId = `shr_${randomUUID().slice(0, 12)}`

    const share = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      if (projRes.rows[0].purged_at) {
        throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      const actingSubject = this.ctx.requireProjectAccess(project, expectedAccess)
      if (project.status === 'cancelled') {
        throw new HttpError(409, 'project_closed', '已取消的项目不可创建公开分享链接')
      }
      const hideWorkingForPublic =
        shouldHideWorkingArea(project, expectedAccess) ||
        project.deliveryReleaseMode === 'manual_release'

      let artifactId: string | null = null
      let packKind: string | null = null
      let defaultTitle = project.title

      if (body.scope === 'single_artifact') {
        const artRes = await client.query(
          `SELECT pa.id, pa.title, pa.status, sf.area, sf.filename, sf.mime_type,
                  sf.deleted_at, sf.purged_at
           FROM project_artifacts pa
           INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
           WHERE pa.id = $1 AND pa.project_id = $2
           FOR UPDATE OF pa`,
          [body.artifactId!, project.id],
        )
        const artRow = artRes.rows[0]
        if (!artRow || String(artRow.status) !== 'active' || artRow.deleted_at || artRow.purged_at) {
          throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${body.artifactId}`)
        }
        const area = String(artRow.area) as SandboxArea
        if (area === 'inputs') {
          throw new HttpError(403, 'inputs_not_shareable', '原始输入材料不可直接对外公开分享')
        }
        if (hideWorkingForPublic && area === 'working') {
          throw new HttpError(403, 'working_area_hidden', '人工把关模式下过程文件不可直接对外分享')
        }
        if (
          !policy.allowHtmlDraftShare &&
          classifyArtifactPreviewKind(String(artRow.filename), String(artRow.mime_type)) === 'html_draft'
        ) {
          throw new HttpError(403, 'html_draft_share_disabled', '当前应用不允许对外分享 HTML 设计稿')
        }
        artifactId = String(artRow.id)
        defaultTitle = String(artRow.title)
      } else {
        packKind = (body.packKind?.trim() || config.packPolicy.defaultKind || 'official').toLowerCase()
        const cat = config.categories.find((c) => c.id === packKind)
        const packLabel = packKind === 'all' ? '全部制品' : (cat?.label ?? '正式正件')
        defaultTitle = `${project.title} · ${packLabel}`
      }

      let lockedManifest: LockedManifestItem[] | null = null
      if (versionMode === 'locked_snapshot') {
        lockedManifest = await this.buildLockedManifestTx(client, {
          projectId: project.id,
          scope: body.scope,
          artifactId,
          packKind,
          hideWorking: hideWorkingForPublic,
          allowHtmlDraftShare: policy.allowHtmlDraftShare,
        })
      } else if (body.scope === 'pack') {
        await this.buildLockedManifestTx(client, {
          projectId: project.id,
          scope: 'pack',
          artifactId: null,
          packKind,
          hideWorking: hideWorkingForPublic,
          allowHtmlDraftShare: policy.allowHtmlDraftShare,
        })
      }

      const finalTitle = body.title?.trim() || defaultTitle
      const { rows } = await client.query(
        `INSERT INTO artifact_share_links (
           id, project_id, subject, token_hash, token_prefix, scope,
           artifact_id, pack_kind, title, version_mode, locked_manifest_json,
           allow_download, passcode_hash, expires_at, revoked_at,
           view_count, last_viewed_at, created_by, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11::jsonb,
           $12, $13, $14::timestamptz, NULL,
           0, NULL, $15, NOW(), NOW()
         )
         RETURNING *`,
        [
          shareId,
          project.id,
          project.subject,
          tokenHash,
          tokenPrefix,
          body.scope,
          artifactId,
          packKind,
          finalTitle,
          versionMode,
          lockedManifest ? JSON.stringify(lockedManifest) : null,
          allowDownload,
          passcodeHash,
          expiresAt,
          actingSubject,
        ],
      )
      return mapShareLinkSummary(rows[0]!)
    })

    return {
      share,
      token: rawToken,
      shareUrl: `/share/${encodeURIComponent(rawToken)}`,
    }
  }

  async listShares(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawQuery: unknown,
  ): Promise<{ projectId: string; shares: ArtifactShareLinkSummary[] }> {
    const query = ListArtifactSharesQuerySchema.parse(rawQuery ?? {})
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)

    const params: unknown[] = [project.id]
    const clauses: string[] = ['project_id = $1']
    if (query.artifactId) {
      params.push(query.artifactId)
      clauses.push(`artifact_id = $${params.length}`)
    }
    if (query.scope) {
      params.push(query.scope)
      clauses.push(`scope = $${params.length}`)
    }
    if (!query.includeRevoked) clauses.push(`revoked_at IS NULL`)

    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM artifact_share_links
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC`,
      params,
    )
    return { projectId: project.id, shares: rows.map((r) => mapShareLinkSummary(r)) }
  }

  async updateShare(
    projectId: string,
    shareId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ share: ArtifactShareLinkSummary }> {
    const body = UpdateArtifactShareRequestSchema.parse(rawBody ?? {})
    const config = this.getConfig()
    const policy = config.sharePolicy

    const share = await withTransaction(this.ctx.pool, async (client) => {
      const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
        projectId,
      ])
      if (!projRes.rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const project = this.ctx.mapProjectRow(projRes.rows[0])
      this.ctx.requireProjectAccess(project, expectedAccess)

      const sRes = await client.query(
        `SELECT * FROM artifact_share_links WHERE id = $1 AND project_id = $2 FOR UPDATE`,
        [shareId, project.id],
      )
      const row = sRes.rows[0]
      if (!row) {
        throw new HttpError(404, 'share_not_found', `Artifact share link not found: ${shareId}`)
      }
      if (row.revoked_at) {
        throw new HttpError(410, 'share_revoked', '已撤销的分享链接不可修改')
      }

      const curMode = String(row.version_mode) as ArtifactShareVersionMode
      const nextMode = body.versionMode ?? curMode
      const scope = String(row.scope) as ArtifactShareScope
      const artifactId = row.artifact_id ? String(row.artifact_id) : null
      const packKind = row.pack_kind ? String(row.pack_kind) : null

      if (nextMode === 'live_head' && !policy.allowLiveHead) {
        throw new HttpError(403, 'live_head_share_disabled', '当前应用不允许切换为永指最新 HEAD 模式')
      }
      if (nextMode === 'locked_snapshot' && !policy.allowLockedSnapshot) {
        throw new HttpError(403, 'locked_snapshot_disabled', '当前应用不允许锁定快照模式')
      }

      const hideWorkingForPublic =
        shouldHideWorkingArea(project, expectedAccess) ||
        project.deliveryReleaseMode === 'manual_release'

      let nextManifestJson: string | null =
        row.locked_manifest_json !== null && row.locked_manifest_json !== undefined
          ? JSON.stringify(row.locked_manifest_json)
          : null

      if (nextMode === 'locked_snapshot' && (curMode !== 'locked_snapshot' || body.refreshSnapshot)) {
        const manifest = await this.buildLockedManifestTx(client, {
          projectId: project.id,
          scope,
          artifactId,
          packKind,
          hideWorking: hideWorkingForPublic,
          allowHtmlDraftShare: policy.allowHtmlDraftShare,
        })
        nextManifestJson = JSON.stringify(manifest)
      } else if (nextMode === 'live_head') {
        nextManifestJson = null
      }

      const nextAllowDownload =
        body.allowDownload !== undefined ? body.allowDownload : Boolean(row.allow_download)
      const nextTitle = body.title?.trim() || String(row.title ?? '')
      const nextExpiresAt =
        body.expiresInDays !== undefined
          ? this.resolveExpiresAt(body.expiresInDays, config)
          : toIsoOrNull(row.expires_at)

      const updRes = await client.query(
        `UPDATE artifact_share_links
         SET version_mode = $3,
             locked_manifest_json = $4::jsonb,
             allow_download = $5,
             title = $6,
             expires_at = $7::timestamptz,
             updated_at = NOW()
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [
          shareId,
          project.id,
          nextMode,
          nextManifestJson,
          nextAllowDownload,
          nextTitle,
          nextExpiresAt,
        ],
      )
      return mapShareLinkSummary(updRes.rows[0]!)
    })

    return { share }
  }

  async revokeShare(
    projectId: string,
    shareId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ revoked: true; id: string; shareId: string; revokedAt: string }> {
    const project = await this.ctx.getProjectOrThrow(projectId, expectedAccess)
    const { rows } = await this.ctx.pool.query(
      `UPDATE artifact_share_links
       SET revoked_at = COALESCE(revoked_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND project_id = $2
       RETURNING id, revoked_at`,
      [shareId, project.id],
    )
    if (!rows[0]) {
      throw new HttpError(404, 'share_not_found', `Artifact share link not found: ${shareId}`)
    }
    const id = String(rows[0].id)
    return { revoked: true, id, shareId: id, revokedAt: toIso(rows[0].revoked_at) }
  }

  // ---- Public Read-Only Resolution Delegation -----------------------------------------------------------

  async lookupShareIdByRawTokenForCookie(rawToken: string): Promise<string | null> {
    return lookupShareIdByRawTokenForCookieQuery(this.ctx.pool, rawToken)
  }

  async getPublicShareView(
    rawToken: string,
    options: { accessToken?: string | null; sessionSecret: string; gotenbergEnabled?: boolean },
  ): Promise<PublicArtifactShareView> {
    return getPublicShareViewQuery(this.ctx, this.artifacts, rawToken, options)
  }

  async unlockPublicShare(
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
    return unlockPublicShareQuery(this.ctx, rawToken, rawBody, options)
  }

  async resolvePublicShareArtifactBytes(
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
    return resolvePublicShareArtifactBytesQuery(
      this.ctx,
      this.artifacts,
      rawToken,
      requestedArtifactId,
      options,
    )
  }

  async resolvePublicSharePackEntries(
    rawToken: string,
    options: { accessToken?: string | null; sessionSecret: string },
  ): Promise<{
    projectId: string
    downloadFilename: string
    entries: ZipPackSourceEntry[]
    limits: ZipPackPolicyLimits
  }> {
    return resolvePublicSharePackEntriesQuery(this.ctx, this.artifacts, rawToken, options)
  }

  // ---- Preview/Share Public Feedback Inbox Delegation ---------------------------------------------------

  async listPublicShareComments(
    rawToken: string,
    options: { accessToken?: string | null; sessionSecret: string },
  ): Promise<PublicShareCommentsListResponse> {
    return listPublicShareCommentsQuery(this.ctx, rawToken, options)
  }

  async createPublicShareComment(
    rawToken: string,
    rawBody: unknown,
    options: {
      clientIp: string
      accessToken?: string | null
      sessionSecret: string
      perIpShareLimit?: number
      perShareLimit?: number
    },
  ): Promise<CreatePublicShareCommentResponse> {
    return createPublicShareCommentQuery(this.ctx, this.artifacts, rawToken, rawBody, options)
  }

  async listProjectShareComments(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    query: { status?: string | null; shareId?: string | null } = {},
  ): Promise<ProjectShareCommentsListResponse> {
    return listProjectShareCommentsQuery(this.ctx, projectId, expectedAccess, query)
  }

  async updateProjectShareCommentSettings(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ projectId: string; wakeupPolicy: ShareCommentWakeupPolicy }> {
    return updateProjectShareCommentSettingsQuery(this.ctx, projectId, expectedAccess, rawBody)
  }

  async updateProjectShareCommentStatus(
    projectId: string,
    commentId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ comment: ProjectShareComment }> {
    return updateProjectShareCommentStatusQuery(
      this.ctx,
      projectId,
      commentId,
      expectedAccess,
      rawBody,
    )
  }
}

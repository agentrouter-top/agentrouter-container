// Read-Only Deliverable Share Links (`project_share_links`) repository & security primitives.
// Self-bootstraps via idempotent `CREATE TABLE IF NOT EXISTS` cached per Pool (zero `server/db.ts` edits).
// Security invariants:
// - 256-bit cryptographic URL-safe token; ONLY SHA-256 `token_hash` is persisted (raw token returned ONCE).
// - Optional passcode hashed with per-link random salt + `crypto.scryptSync`, verified with `timingSafeEqual`.
// - Per-IP + per-token sliding-window rate limiting on unlock attempts.
// - Strictly read-only public views; ZERO leak of chat/events/other repos/owner identity; suppresses `working/` under `manual_release`.
import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { ArtifactAnchor, SandboxArea, SandboxFile } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { isDocxFile, isMarkdownOrTextFile } from '../../docx-export.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import { classifyPreviewKind, type PreviewKind } from './preview-classifier.ts'
import { getProjectReadme } from './repo-readme-service.ts'
import {
  assertUnlockRateLimitAllowed,
  buildUnlockRateKey,
  clearUnlockFailures,
  generateRawShareToken,
  hashSharePasscode,
  hashShareToken,
  recordUnlockFailure,
  shareAccessCookieName,
  signShareAccessToken,
  verifyShareAccessToken,
  verifySharePasscode,
} from './share-links-crypto.ts'

export {
  hashSharePasscode,
  hashShareToken,
  shareAccessCookieName,
  signShareAccessToken,
  verifyShareAccessToken,
  verifySharePasscode,
}

export type ShareLinkScope = 'doc' | 'readme'
export type ShareLinkStatus = 'active' | 'expired' | 'revoked'

export interface ShareLinkSummary {
  id: string
  projectId: string
  scope: ShareLinkScope
  fileId: string | null
  title: string
  includeMarginNotes: boolean
  hasPasscode: boolean
  status: ShareLinkStatus
  expiresAt: string
  revokedAt: string | null
  viewCount: number
  createdAt: string
}

export interface CreatedShareLinkResult {
  share: ShareLinkSummary
  token: string
  shareUrl: string
}

export interface PublicShareMarginNote {
  id: string
  presetLabel: string
  intent: string
  comment: string | null
  status: string
  anchor: ArtifactAnchor
  resolutionNote: string | null
  createdAt: string
}

export interface PublicShareViewResponse {
  title: string
  scope: ShareLinkScope
  requiresPasscode: boolean
  unlocked: boolean
  expiresAt: string
  includeMarginNotes: boolean
  document?: {
    fileId: string
    filename: string
    mimeType: string
    previewKind: PreviewKind
    bytes: number
    sha256: string
    version: string | null
    createdAt: string
    exportDocxUrl: string | null
  }
  readme?: {
    title: string
    markdown: string
    source: 'file' | 'generated'
    version: string
    updatedAt: string
  }
  marginNotes?: PublicShareMarginNote[]
  downloadUrl?: string
}

export interface ShareUnlockResponse {
  ok: true
  unlocked: true
  shareAccessToken: string
  cookieHeader: string
  expiresAt: string
}

const DEFAULT_EXPIRES_HOURS = 168 // 7 days
const MAX_EXPIRES_HOURS = 720 // 30 days
const SHARE_ACCESS_MAX_TTL_SECONDS = 3600 // 1 hour max access token TTL

export const CreateShareLinkBodySchema = z
  .object({
    scope: z.enum(['doc', 'readme']).default('doc'),
    fileId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    includeMarginNotes: z.boolean().default(true),
    expiresInHours: z.number().int().min(1).max(MAX_EXPIRES_HOURS).optional(),
    expiresInDays: z.number().int().min(1).max(30).optional(),
    passcode: z
      .string()
      .trim()
      .refine(
        (v) => v.length === 0 || (v.length >= 4 && v.length <= 32 && !/[\u0000-\u001f\u007f]/.test(v)),
        '访问密码长度需为 4 至 32 位可见字符',
      )
      .nullable()
      .optional(),
  })
  .default({ scope: 'doc', includeMarginNotes: true })

export const UnlockShareBodySchema = z.object({
  passcode: z.string().trim().min(1, '请输入访问密码').max(64),
})

const schemaInitCache = new WeakMap<Pool, Promise<void>>()

export function ensureShareLinksSchema(pool: Pool): Promise<void> {
  const existing = schemaInitCache.get(pool)
  if (existing) return existing

  const initPromise = withTransaction(pool, async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS project_share_links (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        owner_subject TEXT NOT NULL,
        file_id TEXT,
        scope TEXT NOT NULL CHECK (scope IN ('doc', 'readme')),
        title TEXT NOT NULL,
        include_margin_notes BOOLEAN NOT NULL DEFAULT TRUE,
        passcode_hash TEXT,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ,
        view_count INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_project_share_links_project
        ON project_share_links (project_id, created_at DESC)
    `)
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_project_share_links_owner
        ON project_share_links (owner_subject, created_at DESC)
    `)
  }).catch((err) => {
    schemaInitCache.delete(pool)
    throw err
  })

  schemaInitCache.set(pool, initPromise)
  return initPromise
}

function mapShareLinkSummary(row: Record<string, unknown>, nowMs = Date.now()): ShareLinkSummary {
  const expiresAt = toIso(row.expires_at)
  const revokedAt = toIsoOrNull(row.revoked_at)
  const status: ShareLinkStatus = revokedAt
    ? 'revoked'
    : Date.parse(expiresAt) <= nowMs
      ? 'expired'
      : 'active'

  return {
    id: String(row.id),
    projectId: String(row.project_id),
    scope: row.scope as ShareLinkScope,
    fileId: row.file_id ? String(row.file_id) : null,
    title: String(row.title),
    includeMarginNotes: Boolean(row.include_margin_notes),
    hasPasscode: Boolean(row.passcode_hash),
    status,
    expiresAt,
    revokedAt,
    viewCount: Number(row.view_count ?? 0),
    createdAt: toIso(row.created_at),
  }
}

function pickDefaultShareableDoc(files: SandboxFile[], isManualRelease: boolean): SandboxFile | null {
  const areaRank: Record<SandboxArea, number> = {
    deliverables: 0,
    working: 1,
    inputs: 2,
  }
  const kindRank: Record<PreviewKind, number> = {
    a4_doc: 0,
    pdf: 1,
    markdown: 2,
    spreadsheet: 3,
    image: 4,
    code: 5,
    binary: 6,
  }

  const candidates = files.filter((f) => {
    if (f.filename.toLowerCase() === 'readme.md') return false
    if (isManualRelease && f.area === 'working') return false
    if (f.mimeType.toLowerCase().startsWith('audio/')) return false
    return true
  })
  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    const aDiff = areaRank[a.area] - areaRank[b.area]
    if (aDiff !== 0) return aDiff
    const kDiff =
      kindRank[classifyPreviewKind(a.filename, a.mimeType)] -
      kindRank[classifyPreviewKind(b.filename, b.mimeType)]
    if (kDiff !== 0) return kDiff
    return b.createdAt.localeCompare(a.createdAt)
  })
  return candidates[0] ?? null
}

// ---- Owner Share Management APIs ------------------------------------------------------------------------

export async function createProjectShareLink(
  store: ContainerStore,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<CreatedShareLinkResult> {
  const body = CreateShareLinkBodySchema.parse(rawBody ?? {})
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  const ownerSubject =
    typeof expectedAccess === 'string' ? expectedAccess : expectedAccess.subject

  const projMetaRes = await store.pool.query(`SELECT purged_at FROM projects WHERE id = $1`, [
    project.id,
  ])
  if (projMetaRes.rows[0]?.purged_at) {
    throw new HttpError(409, 'project_purged', `Project ${project.id} has been purged`)
  }
  if (project.status === 'cancelled') {
    throw new HttpError(409, 'project_closed', `Cancelled project cannot create share links`)
  }

  await ensureShareLinksSchema(store.pool)

  const isManualRelease = project.deliveryReleaseMode === 'manual_release'
  let resolvedFileId: string | null = null
  let defaultTitle = project.title

  if (body.scope === 'doc') {
    const visibleFiles = await store.listProjectFiles(project.id, expectedAccess)
    let chosen: SandboxFile | null = null
    if (body.fileId) {
      chosen = visibleFiles.find((f) => f.id === body.fileId) ?? null
      if (!chosen) {
        throw new HttpError(404, 'file_not_found', `Share target file not found: ${body.fileId}`)
      }
      if (isManualRelease && chosen.area === 'working') {
        throw new HttpError(
          403,
          'working_area_hidden',
          '人工把关模式下内部工作区文档不可直接对外生成公开分享链接',
        )
      }
    } else {
      chosen = pickDefaultShareableDoc(visibleFiles, isManualRelease)
      if (!chosen) {
        throw new HttpError(
          400,
          'no_shareable_document',
          '当前仓库暂无可对外分享的文档，请先生成交付成果或切换分享「项目简报」',
        )
      }
    }
    resolvedFileId = chosen.id
    defaultTitle = chosen.filename
  }

  const expiresInHours =
    body.expiresInHours ??
    (body.expiresInDays !== undefined ? body.expiresInDays * 24 : DEFAULT_EXPIRES_HOURS)
  const clampedHours = Math.max(1, Math.min(MAX_EXPIRES_HOURS, expiresInHours))
  const expiresAt = new Date(Date.now() + clampedHours * 3600 * 1000).toISOString()

  const rawToken = generateRawShareToken()
  const tokenHash = hashShareToken(rawToken)
  const shareId = `shr_${randomUUID().slice(0, 12)}`
  const cleanPasscode = body.passcode?.trim() || ''
  const passcodeHash = cleanPasscode ? hashSharePasscode(cleanPasscode) : null
  const finalTitle = body.title?.trim() || defaultTitle

  const { rows } = await store.pool.query(
    `INSERT INTO project_share_links (
       id, token_hash, project_id, owner_subject, file_id, scope,
       title, include_margin_notes, passcode_hash, expires_at, revoked_at, view_count, created_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10::timestamptz, NULL, 0, NOW()
     )
     RETURNING *`,
    [
      shareId,
      tokenHash,
      project.id,
      ownerSubject,
      resolvedFileId,
      body.scope,
      finalTitle,
      body.includeMarginNotes,
      passcodeHash,
      expiresAt,
    ],
  )

  return {
    share: mapShareLinkSummary(rows[0]!),
    token: rawToken,
    shareUrl: `/share/${encodeURIComponent(rawToken)}`,
  }
}

export async function listProjectShareLinks(
  store: ContainerStore,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{ projectId: string; shares: ShareLinkSummary[] }> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  await ensureShareLinksSchema(store.pool)

  const { rows } = await store.pool.query(
    `SELECT * FROM project_share_links
     WHERE project_id = $1
     ORDER BY created_at DESC`,
    [project.id],
  )
  return {
    projectId: project.id,
    shares: rows.map((r) => mapShareLinkSummary(r)),
  }
}

export async function revokeProjectShareLink(
  store: ContainerStore,
  projectId: string,
  shareId: string,
  expectedAccess: string | ProjectAccessContext,
): Promise<{ revoked: true; id: string; shareId: string; revokedAt: string }> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  await ensureShareLinksSchema(store.pool)

  const { rows } = await store.pool.query(
    `UPDATE project_share_links
     SET revoked_at = COALESCE(revoked_at, NOW())
     WHERE id = $1 AND project_id = $2
     RETURNING id, revoked_at`,
    [shareId, project.id],
  )
  if (!rows[0]) {
    throw new HttpError(404, 'share_not_found', `Share link not found: ${shareId}`)
  }
  const revokedId = String(rows[0].id)
  return {
    revoked: true,
    id: revokedId,
    shareId: revokedId,
    revokedAt: toIso(rows[0].revoked_at),
  }
}

// ---- Public Read-Only Share Resolution & Streaming ------------------------------------------------------

interface ResolvedPublicShareRow {
  row: Record<string, unknown>
  tokenHash: string
  projectId: string
  ownerSubject: string
  scope: ShareLinkScope
  fileId: string | null
  title: string
  includeMarginNotes: boolean
  passcodeHash: string | null
  expiresAt: string
  deliveryReleaseMode: 'auto' | 'manual_release'
}

async function resolveActivePublicShareByToken(
  store: ContainerStore,
  rawToken: string,
): Promise<ResolvedPublicShareRow> {
  const trimmed = String(rawToken || '').trim()
  if (!trimmed || trimmed.length > 256) {
    throw new HttpError(404, 'share_not_found', '分享链接不存在或已撤销')
  }
  await ensureShareLinksSchema(store.pool)
  const tokenHash = hashShareToken(trimmed)

  const { rows } = await store.pool.query(
    `SELECT s.*, p.purged_at AS project_purged_at, p.delivery_release_mode AS project_release_mode
     FROM project_share_links s
     INNER JOIN projects p ON p.id = s.project_id
     WHERE s.token_hash = $1`,
    [tokenHash],
  )
  const row = rows[0]
  if (!row || row.revoked_at || row.project_purged_at) {
    throw new HttpError(404, 'share_not_found', '分享链接不存在或已撤销')
  }

  const expiresAt = toIso(row.expires_at)
  if (Date.parse(expiresAt) <= Date.now()) {
    throw new HttpError(410, 'share_expired', '分享链接已过期')
  }

  // Re-verify effective release mode via store (honors AUTO_RELEASE_SUBJECTS cleanly)
  const project = await store.getProjectOrThrow(String(row.project_id))

  return {
    row,
    tokenHash,
    projectId: project.id,
    ownerSubject: project.subject,
    scope: row.scope as ShareLinkScope,
    fileId: row.file_id ? String(row.file_id) : null,
    title: String(row.title),
    includeMarginNotes: Boolean(row.include_margin_notes),
    passcodeHash: row.passcode_hash ? String(row.passcode_hash) : null,
    expiresAt,
    deliveryReleaseMode: project.deliveryReleaseMode ?? 'auto',
  }
}

function buildPublicCustomerAccess(ownerSubject: string): ProjectAccessContext {
  // Explicitly non-operator so `manual_release` ALWAYS suppresses `working/` files/READMEs publicly
  return {
    subject: ownerSubject,
    isOperator: false,
    isGuest: false,
    isExplicitOperator: false,
  }
}

export async function getPublicShareView(
  store: ContainerStore,
  rawToken: string,
  options: {
    accessToken?: string | null
    sessionSecret: string
  },
): Promise<PublicShareViewResponse> {
  const resolved = await resolveActivePublicShareByToken(store, rawToken)
  const requiresPasscode = Boolean(resolved.passcodeHash)
  const unlocked =
    !requiresPasscode ||
    verifyShareAccessToken(
      options.accessToken,
      String(resolved.row.id),
      resolved.tokenHash,
      options.sessionSecret,
    )

  if (requiresPasscode && !unlocked) {
    return {
      title: resolved.title,
      scope: resolved.scope,
      requiresPasscode: true,
      unlocked: false,
      expiresAt: resolved.expiresAt,
      includeMarginNotes: resolved.includeMarginNotes,
    }
  }

  const publicAccess = buildPublicCustomerAccess(resolved.ownerSubject)
  const encodedToken = encodeURIComponent(rawToken)
  const downloadUrl = `/api/shares/${encodedToken}/content?download=1`

  if (resolved.scope === 'readme') {
    const readme = await getProjectReadme(store, resolved.projectId, publicAccess)
    await store.pool.query(
      `UPDATE project_share_links SET view_count = view_count + 1 WHERE id = $1`,
      [String(resolved.row.id)],
    )
    return {
      title: resolved.title,
      scope: 'readme',
      requiresPasscode,
      unlocked: true,
      expiresAt: resolved.expiresAt,
      includeMarginNotes: resolved.includeMarginNotes,
      readme: {
        title: readme.title,
        markdown: readme.markdown,
        source: readme.source,
        version: readme.version,
        updatedAt: readme.updatedAt,
      },
      marginNotes: [],
      downloadUrl,
    }
  }

  // scope === 'doc'
  if (!resolved.fileId) {
    throw new HttpError(404, 'share_content_unavailable', '分享文档不可用')
  }
  const { meta } = await store.getFileForDownload(
    resolved.projectId,
    resolved.fileId,
    publicAccess,
  )
  if (resolved.deliveryReleaseMode === 'manual_release' && meta.area === 'working') {
    throw new HttpError(404, 'share_content_unavailable', '分享文档暂不可公开访问')
  }

  let marginNotes: PublicShareMarginNote[] = []
  if (resolved.includeMarginNotes) {
    const annRes = await store.pool.query(
      `SELECT id, preset_label, intent, comment, status, anchor_json, resolution_note, created_at
       FROM project_annotations
       WHERE project_id = $1 AND target_kind = 'file' AND target_id = $2 AND status <> 'dismissed'
       ORDER BY created_at ASC`,
      [resolved.projectId, meta.id],
    )
    marginNotes = annRes.rows.map((r) => ({
      id: String(r.id),
      presetLabel: String(r.preset_label),
      intent: String(r.intent),
      comment: r.comment !== null && r.comment !== undefined ? String(r.comment) : null,
      status: String(r.status),
      anchor: r.anchor_json as ArtifactAnchor,
      resolutionNote:
        r.resolution_note !== null && r.resolution_note !== undefined
          ? String(r.resolution_note)
          : null,
      createdAt: toIso(r.created_at),
    }))
  }

  await store.pool.query(
    `UPDATE project_share_links SET view_count = view_count + 1 WHERE id = $1`,
    [String(resolved.row.id)],
  )

  const canExportDocx =
    isDocxFile(meta.filename, meta.mimeType) || isMarkdownOrTextFile(meta.filename, meta.mimeType)

  return {
    title: resolved.title,
    scope: 'doc',
    requiresPasscode,
    unlocked: true,
    expiresAt: resolved.expiresAt,
    includeMarginNotes: resolved.includeMarginNotes,
    document: {
      fileId: meta.id,
      filename: meta.filename,
      mimeType: meta.mimeType,
      previewKind: classifyPreviewKind(meta.filename, meta.mimeType),
      bytes: meta.bytes,
      sha256: meta.sha256,
      version: meta.version ?? null,
      createdAt: meta.createdAt,
      exportDocxUrl: canExportDocx
        ? `/api/shares/${encodedToken}/export?format=docx`
        : null,
    },
    marginNotes,
    downloadUrl,
  }
}

export async function unlockPublicShare(
  store: ContainerStore,
  rawToken: string,
  rawBody: unknown,
  options: {
    clientIp: string
    sessionSecret: string
    cookieSecure: boolean
  },
): Promise<ShareUnlockResponse> {
  const body = UnlockShareBodySchema.parse(rawBody ?? {})
  const tokenHash = hashShareToken(String(rawToken || '').trim())
  const rateKey = buildUnlockRateKey(options.clientIp, tokenHash)
  assertUnlockRateLimitAllowed(rateKey)

  const resolved = await resolveActivePublicShareByToken(store, rawToken)
  if (resolved.passcodeHash) {
    const ok = verifySharePasscode(body.passcode, resolved.passcodeHash)
    if (!ok) {
      recordUnlockFailure(rateKey)
      throw new HttpError(403, 'invalid_passcode', '访问密码不正确')
    }
  }
  clearUnlockFailures(rateKey)

  const nowSec = Math.floor(Date.now() / 1000)
  const linkExpSec = Math.floor(Date.parse(resolved.expiresAt) / 1000)
  const tokenExpSec = Math.min(nowSec + SHARE_ACCESS_MAX_TTL_SECONDS, linkExpSec)
  const ttlSec = Math.max(1, tokenExpSec - nowSec)

  const shareId = String(resolved.row.id)
  const shareAccessToken = signShareAccessToken(
    {
      v: 1,
      shareId,
      tokenHash: resolved.tokenHash,
      exp: tokenExpSec,
    },
    options.sessionSecret,
  )

  const cookieParts = [
    `${shareAccessCookieName(shareId)}=${encodeURIComponent(shareAccessToken)}`,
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

export async function getPublicShareContent(
  store: ContainerStore,
  rawToken: string,
  options: {
    accessToken?: string | null
    sessionSecret: string
  },
): Promise<{
  shareId: string
  filename: string
  mimeType: string
  sha256: string
  version: string | null
  bytes: Uint8Array
}> {
  const resolved = await resolveActivePublicShareByToken(store, rawToken)
  const shareId = String(resolved.row.id)

  if (resolved.passcodeHash) {
    const unlocked = verifyShareAccessToken(
      options.accessToken,
      shareId,
      resolved.tokenHash,
      options.sessionSecret,
    )
    if (!unlocked) {
      throw new HttpError(403, 'passcode_required', '该分享链接受访问密码保护，请先验证密码')
    }
  }

  const publicAccess = buildPublicCustomerAccess(resolved.ownerSubject)

  if (resolved.scope === 'readme') {
    const readme = await getProjectReadme(store, resolved.projectId, publicAccess)
    const buf = Buffer.from(readme.markdown, 'utf8')
    const sha256 = createHash('sha256').update(buf).digest('hex')
    return {
      shareId,
      filename: 'README.md',
      mimeType: 'text/markdown; charset=utf-8',
      sha256,
      version: readme.version,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    }
  }

  if (!resolved.fileId) {
    throw new HttpError(404, 'share_content_unavailable', '分享文档不可用')
  }
  const { meta, bytes } = await store.getFileForDownload(
    resolved.projectId,
    resolved.fileId,
    publicAccess,
  )
  if (resolved.deliveryReleaseMode === 'manual_release' && meta.area === 'working') {
    throw new HttpError(404, 'share_content_unavailable', '分享文档暂不可公开访问')
  }

  return {
    shareId,
    filename: meta.filename,
    mimeType: meta.mimeType,
    sha256: meta.sha256,
    version: meta.version ?? null,
    bytes,
  }
}

export async function lookupShareIdByRawTokenForCookie(
  store: ContainerStore,
  rawToken: string,
): Promise<string | null> {
  const trimmed = String(rawToken || '').trim()
  if (!trimmed || trimmed.length > 256) return null
  await ensureShareLinksSchema(store.pool)
  const tokenHash = hashShareToken(trimmed)
  const { rows } = await store.pool.query(
    `SELECT id FROM project_share_links WHERE token_hash = $1`,
    [tokenHash],
  )
  return rows[0]?.id ? String(rows[0].id) : null
}

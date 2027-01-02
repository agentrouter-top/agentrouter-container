// Unified Space HTML Preview Surface Resolver (`GET /api/container/v1/projects/:id`).
// Aggregates safe external isolated `webPreviews[]` (`https://` only, zero same-origin/private IPs)
// alongside prioritized visible `.html`/`.htm` candidates and share-feedback inbox summary.
import path from 'node:path'
import type { Pool } from 'pg'
import type {
  ProjectArtifactView,
  SandboxFile,
  ShowcasePreviewUrlValidationOptions,
  SpaceHtmlPreviewCandidate,
  SpacePreviewFeedbackSummary,
  SpaceWebPreviewItem,
} from '@agentrouter-top/container-protocol'
import {
  validateShowcasePreviewUrl,
  validateShowcasePreviewUrlStructure,
} from '@agentrouter-top/container-protocol'
import type { SandboxStorage } from '../../storage.ts'
import { isHiddenProjectFile } from '../spaces/tree-taxonomy.ts'
import { isHtmlDraftFilename } from './html-sandbox.ts'
import { getProjectShareCommentsSummaryQuery } from './share-comments-repo.ts'

const PREFERRED_HTML_NAMES = new Set(['index.html', 'preview.html', 'index.htm', 'preview.htm'])
const DISALLOWED_PREVIEW_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  'desk.agentrouter.top',
  'api.agentrouter.top',
])

function isPrivateIpv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a === 10 || a === 127 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

export function isSafeExternalWebPreviewUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 1024) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  const host = parsed.hostname.toLowerCase()
  if (!host || !host.includes('.')) return false
  if (DISALLOWED_PREVIEW_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    return false
  }
  if (isPrivateIpv4(host) || host.startsWith('[')) return false
  return true
}

function scoreHtmlCandidate(file: SandboxFile): number {
  const lower = path.posix.basename(file.filename || '').toLowerCase()
  const isPreferredName = PREFERRED_HTML_NAMES.has(lower)
  if (file.area === 'deliverables' && isPreferredName) return 400
  if (file.area === 'deliverables') return 300
  if (file.area === 'working' && isPreferredName) return 200
  if (file.area === 'working') return 150
  if (isPreferredName) return 100
  return 50
}

function normalizeIsoOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const ts = Date.parse(raw)
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null
}

async function resolveOpsDecisionWebPreviews(
  pool: Pool,
  storage: SandboxStorage,
  projectId: string,
  files: readonly SandboxFile[],
): Promise<SpaceWebPreviewItem[]> {
  const opsFile = files.find((f) => {
    const normPath = String(f.path || '').replace(/\\/g, '/').toLowerCase()
    return (
      normPath === 'deliverables/ops-decision.json' ||
      (f.area === 'deliverables' && f.filename.toLowerCase() === 'ops-decision.json')
    )
  })
  if (!opsFile) return []

  try {
    const res = await pool.query(
      `SELECT storage_rel_path, sha256, bytes
       FROM sandbox_files
       WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL AND purged_at IS NULL
       LIMIT 1`,
      [opsFile.id, projectId],
    )
    const row = res.rows[0]
    if (!row || Number(row.bytes ?? 0) > 256 * 1024) return []
    const bytes = await storage.readStoredFile(String(row.storage_rel_path), String(row.sha256))
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>
    const rawList = Array.isArray(parsed.webPreviews)
      ? parsed.webPreviews
      : parsed.webPreview
        ? [parsed.webPreview]
        : []
    const items: SpaceWebPreviewItem[] = []
    for (let i = 0; i < rawList.length; i += 1) {
      const entry = rawList[i]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const obj = entry as Record<string, unknown>
      if (!isSafeExternalWebPreviewUrl(obj.url)) continue
      const label =
        typeof obj.label === 'string' && obj.label.trim()
          ? obj.label.trim().slice(0, 160)
          : `在线预览 #${i + 1}`
      items.push({
        id: `ops:${i}:${obj.url.trim()}`,
        label,
        url: obj.url.trim(),
        source: 'ops_decision',
        version: typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim().slice(0, 160) : null,
        status: typeof obj.status === 'string' && obj.status.trim() ? obj.status.trim().slice(0, 64) : null,
        updatedAt: normalizeIsoOrNull(obj.updatedAt) ?? opsFile.updatedAt ?? opsFile.createdAt,
      })
    }
    return items
  } catch {
    return []
  }
}

async function resolveDevopsTargetWebPreviews(
  pool: Pool,
  projectId: string,
): Promise<SpaceWebPreviewItem[]> {
  try {
    const tbl = await pool.query(`SELECT to_regclass('public.project_devops_targets') AS tbl`)
    if (!tbl.rows[0]?.tbl) return []
    const { rows } = await pool.query(
      `SELECT id, label, config_json, updated_at
       FROM project_devops_targets
       WHERE project_id = $1 AND kind = 'agentdeploy_app'
       ORDER BY updated_at DESC
       LIMIT 12`,
      [projectId],
    )
    const items: SpaceWebPreviewItem[] = []
    for (const row of rows) {
      const cfg =
        typeof row.config_json === 'string'
          ? (JSON.parse(row.config_json) as Record<string, unknown>)
          : ((row.config_json ?? {}) as Record<string, unknown>)
      const candidateUrl = cfg.publicUrl ?? cfg.previewUrl ?? cfg.url
      if (!isSafeExternalWebPreviewUrl(candidateUrl)) continue
      items.push({
        id: `devops:${String(row.id)}`,
        label: String(row.label || '在线部署预览').slice(0, 160),
        url: candidateUrl.trim(),
        source: 'devops_target',
        version: typeof cfg.environment === 'string' ? cfg.environment.slice(0, 64) : null,
        status: 'deployed',
        updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : null,
      })
    }
    return items
  } catch {
    return []
  }
}

function resolveShowcaseIntakeWebPreviews(
  intakeData: Record<string, unknown> | null | undefined,
  projectUpdatedAt: string | null | undefined,
  previewPolicy?: ShowcasePreviewUrlValidationOptions,
): SpaceWebPreviewItem[] {
  if (!intakeData || typeof intakeData !== 'object' || Array.isArray(intakeData)) return []

  const items: SpaceWebPreviewItem[] = []
  const validateUrl = (raw: unknown): string | null => {
    if (!isSafeExternalWebPreviewUrl(raw)) return null
    const check = previewPolicy
      ? validateShowcasePreviewUrl(raw, previewPolicy)
      : validateShowcasePreviewUrlStructure(raw)
    return check.ok ? check.normalizedUrl : null
  }

  const rawList = Array.isArray(intakeData.webPreviews) ? intakeData.webPreviews : []
  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const safeUrl = validateUrl(obj.url)
    if (!safeUrl) continue
    const label =
      typeof obj.label === 'string' && obj.label.trim()
        ? obj.label.trim().slice(0, 160)
        : typeof intakeData.showcaseTitle === 'string' && intakeData.showcaseTitle.trim()
          ? intakeData.showcaseTitle.trim().slice(0, 160)
          : `作品预览 #${i + 1}`
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().slice(0, 120)
        : `showcase:${i}:${safeUrl}`
    items.push({
      id,
      label,
      url: safeUrl,
      source: 'showcase_fork',
      version: typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim().slice(0, 160) : 'remix',
      status: typeof obj.status === 'string' && obj.status.trim() ? obj.status.trim().slice(0, 64) : 'ready',
      updatedAt: normalizeIsoOrNull(obj.updatedAt) ?? normalizeIsoOrNull(projectUpdatedAt),
    })
  }

  if (items.length === 0 && typeof intakeData.showcasePreviewUrl === 'string') {
    const safeUrl = validateUrl(intakeData.showcasePreviewUrl)
    if (safeUrl) {
      const slug =
        typeof intakeData.forkedFromSlug === 'string' && intakeData.forkedFromSlug.trim()
          ? intakeData.forkedFromSlug.trim()
          : 'item'
      const label =
        typeof intakeData.showcaseTitle === 'string' && intakeData.showcaseTitle.trim()
          ? intakeData.showcaseTitle.trim().slice(0, 160)
          : '在线作品预览'
      items.push({
        id: `showcase:${slug}`,
        label,
        url: safeUrl,
        source: 'showcase_fork',
        version: 'remix',
        status: 'ready',
        updatedAt: normalizeIsoOrNull(projectUpdatedAt),
      })
    }
  }

  return items
}

export async function resolveSpacePreviewSurface(input: {
  pool: Pool
  storage: SandboxStorage
  projectId: string
  files: readonly SandboxFile[]
  artifacts: readonly ProjectArtifactView[]
  hideWorking: boolean
  intakeData?: Record<string, unknown> | null
  projectUpdatedAt?: string | null
  previewPolicy?: ShowcasePreviewUrlValidationOptions
}): Promise<{
  webPreviews: SpaceWebPreviewItem[]
  latestHtmlPreview: SpaceHtmlPreviewCandidate | null
  htmlPreviewCandidates: SpaceHtmlPreviewCandidate[]
  previewFeedbackSummary: SpacePreviewFeedbackSummary
}> {
  const {
    pool,
    storage,
    projectId,
    files,
    artifacts,
    hideWorking,
    intakeData,
    projectUpdatedAt,
    previewPolicy,
  } = input

  const artifactIdByFileId = new Map<string, string>()
  for (const art of artifacts) {
    if (art.status === 'active' && art.fileState === 'available') {
      artifactIdByFileId.set(art.fileId, art.id)
    }
  }

  const encPid = encodeURIComponent(projectId)
  const visibleHtmlFiles = files.filter((f) => {
    if (hideWorking && f.area === 'working') return false
    if (isHiddenProjectFile({ filename: f.filename, path: f.path, mimeType: f.mimeType })) {
      return false
    }
    return isHtmlDraftFilename(f.filename)
  })

  const htmlPreviewCandidates: SpaceHtmlPreviewCandidate[] = visibleHtmlFiles
    .slice()
    .sort((a, b) => {
      const scoreDiff = scoreHtmlCandidate(b) - scoreHtmlCandidate(a)
      if (scoreDiff !== 0) return scoreDiff
      const tsA = Date.parse(a.updatedAt ?? a.createdAt) || 0
      const tsB = Date.parse(b.updatedAt ?? b.createdAt) || 0
      return tsB - tsA
    })
    .map((f) => ({
      fileId: f.id,
      artifactId: artifactIdByFileId.get(f.id) ?? null,
      filename: f.filename,
      path: f.path,
      area: f.area,
      version: f.version ?? null,
      versionNum: Math.max(1, Number((f as { versionNum?: number }).versionNum ?? 1)),
      sha256: f.sha256,
      updatedAt: f.updatedAt ?? f.createdAt,
      htmlPreviewUrl: `/api/container/v1/projects/${encPid}/files/${encodeURIComponent(f.id)}/html-preview`,
    }))

  const [opsWebPreviews, devopsWebPreviews, previewFeedbackSummary] = await Promise.all([
    resolveOpsDecisionWebPreviews(pool, storage, projectId, files),
    resolveDevopsTargetWebPreviews(pool, projectId),
    getProjectShareCommentsSummaryQuery(pool, projectId),
  ])

  const showcaseWebPreviews = resolveShowcaseIntakeWebPreviews(
    intakeData,
    projectUpdatedAt,
    previewPolicy,
  )

  // Deduplicate webPreviews by URL preserving ops-decision & deployed targets ahead of initial showcase preview
  const seenUrls = new Set<string>()
  const webPreviews: SpaceWebPreviewItem[] = []
  for (const item of [...opsWebPreviews, ...devopsWebPreviews, ...showcaseWebPreviews]) {
    const key = item.url.replace(/\/+$/, '').toLowerCase()
    if (seenUrls.has(key)) continue
    seenUrls.add(key)
    webPreviews.push(item)
  }

  return {
    webPreviews,
    latestHtmlPreview: htmlPreviewCandidates[0] ?? null,
    htmlPreviewCandidates,
    previewFeedbackSummary,
  }
}

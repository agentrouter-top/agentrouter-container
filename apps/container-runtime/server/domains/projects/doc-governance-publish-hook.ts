// Advisory Server-Side Document CI Auto-Refresh & Optional Pre-Publish Gate Hook.
// Ensures direct HTTP deliverable publishes (`POST /api/bridge/v1/projects/:id/deliverables`)
// and in-place deliverable updates keep `lastCiRun` fresh automatically when `.docci.json`
// exists — with 0ms fast-path overhead when absent, non-blocking by default, and blocking
// ONLY when `.docci.json` explicitly sets `prePublishGate: true` AND `errorCount > 0`.
import path from 'node:path'
import {
  CHECKABLE_DOC_EXTENSIONS,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  MAX_DOC_CI_FILES,
  PublishDeliverablesRequestSchema,
  SafeDocRelPathSchema,
} from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import {
  canonicalAreaPath,
  loadProjectGovernanceFiles,
  type ProjectSandboxRow,
} from './doc-governance-loader.ts'
import { runProjectDocCi } from './doc-governance-service.ts'

export interface PublishDocCiSummary {
  passed: boolean
  ok: boolean
  blocked: boolean
  prePublishGate: boolean
  bypassed: boolean
  bypassReason?: string
  configPath: string
  errorCount: number
  warnCount: number
  filesChecked: string[]
  rulesExecuted: string[]
  durationMs: number
  ranAt: string
}

interface DocCiPresence {
  subject: string
  hasDocCiConfig: boolean
}

async function queryProjectDocCiPresence(
  store: ContainerStore,
  projectId: string,
): Promise<DocCiPresence | null> {
  const { rows } = await store.pool.query(
    `SELECT p.subject, sf.id AS docci_file_id
       FROM projects p
       LEFT JOIN sandbox_files sf
         ON sf.project_id = p.id
        AND sf.purged_at IS NULL
        AND sf.deleted_at IS NULL
        AND LOWER(sf.filename) IN ($2, $3)
      WHERE p.id = $1
      LIMIT 1`,
    [projectId, DOC_CI_PRIMARY_FILENAME, DOC_CI_LEGACY_FILENAME],
  )
  const row = rows[0]
  if (!row) return null
  return {
    subject: String(row.subject),
    hasDocCiConfig: Boolean(row.docci_file_id),
  }
}

function extractBypassCiReason(rawBody: unknown): string | undefined {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return undefined
  const raw = (rawBody as Record<string, unknown>).bypassCiReason
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed.slice(0, 500) : undefined
}

function resolvePublishTargetPaths(
  configuredTargets: readonly string[] | undefined,
  publishedRows: readonly ProjectSandboxRow[],
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushIfSafe = (rel: string) => {
    if (out.length >= MAX_DOC_CI_FILES) return
    const key = rel.toLowerCase()
    if (seen.has(key)) return
    if (!SafeDocRelPathSchema.safeParse(rel).success) return
    seen.add(key)
    out.push(rel)
  }

  for (const target of configuredTargets ?? []) {
    pushIfSafe(target)
  }
  for (const row of publishedRows) {
    if (!CHECKABLE_DOC_EXTENSIONS.has(path.extname(row.filename).toLowerCase())) continue
    pushIfSafe(canonicalAreaPath(row.area, row.path))
  }
  return out
}

/**
 * Evaluate server-side Document CI and refresh `lastCiRun` before publishing deliverables.
 * - Returns `null` immediately (0 S3 reads) when the project has no `.docci.json` / `.doc-ci.json`,
 *   when the publish payload is malformed or references missing files (letting `publishDeliverables`
 *   emit standard 400/404 errors), or on idempotent replay.
 * - Non-blocking by default (`prePublishGate !== true`).
 * - Blocks with `422 doc_ci_gate_blocked` ONLY when `prePublishGate === true && errorCount > 0`
 *   and no audited `bypassCiReason` is supplied.
 */
export async function evaluateAndRefreshDocCiForPublish(
  store: ContainerStore,
  params: { projectId: string; rawBody: unknown },
): Promise<PublishDocCiSummary | null> {
  const presence = await queryProjectDocCiPresence(store, params.projectId)
  if (!presence || !presence.hasDocCiConfig) {
    return null
  }

  const parsed = PublishDeliverablesRequestSchema.safeParse(params.rawBody)
  if (!parsed.success) {
    return null
  }

  if (parsed.data.idempotencyKey) {
    const dupRes = await store.pool.query(
      `SELECT 1 FROM project_events WHERE project_id = $1 AND idempotency_key = $2 LIMIT 1`,
      [params.projectId, parsed.data.idempotencyKey],
    )
    if (dupRes.rows.length > 0) {
      return null
    }
  }

  const loaded = await loadProjectGovernanceFiles(store, params.projectId)
  if (!loaded.docCi || !loaded.docCiRow) {
    return null
  }

  const rowsById = new Map(loaded.rows.map((r) => [r.id, r]))
  const publishedRows: ProjectSandboxRow[] = []
  for (const ref of parsed.data.files) {
    const row = rowsById.get(ref.fileId)
    if (!row) {
      return null
    }
    publishedRows.push(row)
  }

  const targetPaths = resolvePublishTargetPaths(loaded.docCi.targets, publishedRows)
  const ciResult = await runProjectDocCi(
    store,
    params.projectId,
    { subject: presence.subject, isOperator: true, isGuest: false },
    targetPaths.length > 0 ? { paths: targetPaths } : {},
  )

  const prePublishGate = loaded.docCi.prePublishGate === true
  const bypassReason = extractBypassCiReason(params.rawBody)
  const shouldBlock = prePublishGate && ciResult.errorCount > 0 && !bypassReason
  const bypassed = Boolean(prePublishGate && ciResult.errorCount > 0 && bypassReason)

  const summary: PublishDocCiSummary = {
    passed: ciResult.passed,
    ok: ciResult.ok,
    blocked: shouldBlock,
    prePublishGate,
    bypassed,
    ...(bypassReason && bypassed ? { bypassReason } : {}),
    configPath: ciResult.configPath ?? canonicalAreaPath(loaded.docCiRow.area, loaded.docCiRow.path),
    errorCount: ciResult.errorCount,
    warnCount: ciResult.warnCount,
    filesChecked: ciResult.filesChecked,
    rulesExecuted: ciResult.rulesExecuted,
    durationMs: ciResult.durationMs,
    ranAt: ciResult.ranAt,
  }

  if (shouldBlock) {
    throw new HttpError(
      422,
      'doc_ci_gate_blocked',
      `Document CI pre-publish gate blocked deliverable publish (${ciResult.errorCount} error(s), ${ciResult.warnCount} warning(s)). Fix findings or provide bypassCiReason.`,
      {
        docCiSummary: summary,
        findings: ciResult.findings.slice(0, 20),
      },
    )
  }

  return summary
}

/**
 * Best-effort non-blocking advisory `lastCiRun` refresh after an agent writes/uploads a
 * checkable deliverable file (`area === 'deliverables'`). Never throws or blocks file writes,
 * and incurs 0ms/0-S3 overhead when no `.docci.json` / `.doc-ci.json` exists.
 */
export async function refreshAdvisoryDocCiOnDeliverableWrite(
  store: ContainerStore,
  params: { projectId: string; area: string; filename: string; unchanged?: boolean },
): Promise<boolean> {
  if (params.area !== 'deliverables' || params.unchanged) return false
  if (!CHECKABLE_DOC_EXTENSIONS.has(path.extname(params.filename).toLowerCase())) return false
  try {
    const presence = await queryProjectDocCiPresence(store, params.projectId)
    if (!presence || !presence.hasDocCiConfig) return false
    await runProjectDocCi(
      store,
      params.projectId,
      { subject: presence.subject, isOperator: true, isGuest: false },
      {},
    )
    return true
  } catch {
    return false
  }
}
